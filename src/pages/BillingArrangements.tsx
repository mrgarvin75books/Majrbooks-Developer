import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Package, Pause, Pencil, Play, Plus, Repeat, XCircle } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { usePermissions } from "@/hooks/usePermissions";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { useToast } from "@/hooks/use-toast";
import Layout from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { accountLabel, useInvoiceAccounts } from "@/components/invoices/useInvoiceAccounts";
import { billingClientLabel, useBillingClients } from "@/components/invoices/useBillingLookups";
import { formatMoney, parseMoney, toCents } from "@/lib/money";
import { formatInvoiceDate, todayISO } from "@/lib/invoices";
import { SCHEDULE_STATUS_CLASS, SCHEDULE_STATUS_LABEL, describeFrequency, type ScheduleStatus } from "@/lib/billing";

type BillingType = "fixed" | "hourly" | "package";
const TYPE_LABEL: Record<BillingType, string> = { fixed: "Fixed fee", hourly: "Hourly", package: "Package" };
const CYCLES = ["weekly", "biweekly", "monthly", "quarterly", "yearly"] as const;
const CYCLE_LABEL: Record<string, string> = {
  weekly: "Weekly", biweekly: "Every 2 weeks", monthly: "Monthly", quarterly: "Quarterly", yearly: "Yearly",
  annual: "Yearly", annually: "Yearly", one_time: "One time",
};
const ARR_STATUS_CLASS: Record<string, string> = {
  active: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  paused: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300",
  cancelled: "bg-muted text-muted-foreground",
  past_due: "bg-red-100 text-red-800",
};

interface Arrangement {
  id: string;
  client_id: string | null;
  plan_name: string;
  description: string | null;
  billing_type: BillingType;
  billing_cycle: string;
  price: number;
  hourly_rate: number | null;
  status: string;
  next_billing_date: string;
  service_package_id: string | null;
  recurring_invoice_id: string | null;
}

interface ServicePackage {
  id: string;
  name: string;
  description: string | null;
  billing_type: BillingType;
  price: number;
  hourly_rate: number | null;
  billing_cycle: string;
  income_account_id: string | null;
  is_active: boolean;
}

/**
 * Billing arrangements (what each client is billed: a fixed fee, an hourly
 * rate or a service package) and the firm's service packages. A fixed fee or
 * package starts billing as a recurring invoice; hourly work is billed from
 * time entries.
 */
const BillingArrangements = () => {
  const { firmId } = useAuth();
  const { hasModuleAccess } = usePermissions();
  const canEdit = hasModuleAccess("invoices", "edit");
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const clients = useBillingClients();
  const [editing, setEditing] = useState<Arrangement | "new" | null>(null);
  const [starting, setStarting] = useState<Arrangement | null>(null);
  const [cancelling, setCancelling] = useState<Arrangement | null>(null);
  const [pkgEditing, setPkgEditing] = useState<ServicePackage | "new" | null>(null);

  const arrangements = useQuery({
    queryKey: ["arrangements", firmId],
    enabled: !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase.from("client_subscriptions").select("*")
        .eq("user_id", firmId as string).order("created_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as unknown as Arrangement[];
    },
  });
  const packages = useQuery({
    queryKey: ["service-packages", firmId],
    enabled: !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase.from("service_packages").select("*").eq("user_id", firmId as string).order("name");
      if (error) throw error;
      return (data ?? []) as unknown as ServicePackage[];
    },
  });
  const scheduleIds = (arrangements.data ?? []).map((a) => a.recurring_invoice_id).filter(Boolean) as string[];
  const schedules = useQuery({
    queryKey: ["arrangement-schedules", scheduleIds.join(",")],
    enabled: scheduleIds.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase.from("recurring_invoices")
        .select("id, status, next_run_date, frequency, interval_count, interval_unit, amount").in("id", scheduleIds);
      if (error) throw error;
      return new Map((data ?? []).map((s) => [s.id, s]));
    },
  });

  const clientName = (id: string | null) => {
    const c = clients.data?.find((x) => x.id === id);
    return c ? billingClientLabel(c) : "No client";
  };
  const refresh = () => {
    for (const k of ["arrangements", "arrangement-schedules", "service-packages", "recurring-invoices", "invoice-dashboard"]) {
      queryClient.invalidateQueries({ queryKey: [k] });
    }
  };

  const setStatus = async (a: Arrangement, status: "active" | "paused" | "cancelled") => {
    const { error } = await supabase.rpc("set_arrangement_status", { p_id: a.id, p_status: status, p_skip_missed: true });
    if (error) {
      toast({ title: "The arrangement was not changed", description: ledgerErrorMessage(error), variant: "destructive" });
      return;
    }
    refresh();
    toast({ title: status === "active" ? "Arrangement resumed" : status === "paused" ? "Arrangement paused" : "Arrangement cancelled",
      description: a.recurring_invoice_id ? "Its recurring invoice was changed too." : undefined });
  };

  const rows = arrangements.data ?? [];
  const activeCount = rows.filter((a) => a.status === "active").length;

  return (
    <Layout>
      <div className="space-y-6">
        <div>
          <h1 className="text-4xl font-bold mb-2">Billing arrangements</h1>
          <p className="text-muted-foreground">How each client is billed: fixed fees, hourly rates and service packages</p>
        </div>

        <Tabs defaultValue="arrangements">
          <TabsList>
            <TabsTrigger value="arrangements">Client arrangements ({activeCount} active)</TabsTrigger>
            <TabsTrigger value="packages">Service packages</TabsTrigger>
          </TabsList>

          <TabsContent value="arrangements" className="space-y-4">
            {canEdit && (
              <div className="flex justify-end">
                <Button className="gap-2" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New arrangement</Button>
              </div>
            )}
            <Card>
              <CardContent className="pt-6">
                {arrangements.isLoading ? <div className="py-12 text-center text-muted-foreground">Loading…</div>
                  : arrangements.isError ? <div className="py-12 text-center text-destructive">{ledgerErrorMessage(arrangements.error)}</div>
                  : rows.length === 0 ? (
                    <div className="py-12 text-center text-muted-foreground">
                      <Repeat className="h-12 w-12 mx-auto mb-4 opacity-50" />
                      <p>No billing arrangements yet.</p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Client</TableHead>
                            <TableHead>Service</TableHead>
                            <TableHead>Type</TableHead>
                            <TableHead className="text-right">Amount</TableHead>
                            <TableHead>Billing</TableHead>
                            <TableHead>Status</TableHead>
                            <TableHead className="text-right">Actions</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {rows.map((a) => {
                            const sched = a.recurring_invoice_id ? schedules.data?.get(a.recurring_invoice_id) : undefined;
                            const billing = sched && (sched.status === "active" || sched.status === "paused");
                            const canStart = a.billing_type !== "hourly" && a.status === "active" && !billing;
                            return (
                              <TableRow key={a.id}>
                                <TableCell className="font-medium">{a.client_id ? <Link className="hover:underline" to={`/client/${a.client_id}`}>{clientName(a.client_id)}</Link> : "No client"}</TableCell>
                                <TableCell>
                                  <div>{a.plan_name}</div>
                                  {a.description && <div className="text-sm text-muted-foreground truncate max-w-[260px]">{a.description}</div>}
                                </TableCell>
                                <TableCell>{TYPE_LABEL[a.billing_type] ?? a.billing_type}</TableCell>
                                <TableCell className="text-right tabular-nums whitespace-nowrap">
                                  {a.billing_type === "hourly" ? `${formatMoney(toCents(a.hourly_rate ?? 0))}/hr` : `${formatMoney(toCents(a.price))} ${(CYCLE_LABEL[a.billing_cycle] ?? a.billing_cycle).toLowerCase()}`}
                                </TableCell>
                                <TableCell className="text-sm">
                                  {a.billing_type === "hourly" ? <span className="text-muted-foreground">Billed from time entries</span>
                                    : billing && sched ? (
                                      <Link to={`/recurring-invoices?client=${a.client_id ?? ""}&tab=all`} className="inline-flex items-center gap-2 hover:underline">
                                        <Badge className={SCHEDULE_STATUS_CLASS[sched.status as ScheduleStatus]}>{SCHEDULE_STATUS_LABEL[sched.status as ScheduleStatus]}</Badge>
                                        {sched.status === "active" ? `next ${formatInvoiceDate(sched.next_run_date)}` : describeFrequency(sched.frequency, sched.interval_count, sched.interval_unit)}
                                      </Link>
                                    ) : <span className="text-muted-foreground">Not billing yet</span>}
                                </TableCell>
                                <TableCell><Badge className={ARR_STATUS_CLASS[a.status] ?? ""}>{a.status === "past_due" ? "Past due" : a.status.charAt(0).toUpperCase() + a.status.slice(1)}</Badge></TableCell>
                                <TableCell className="text-right">
                                  {canEdit && a.status !== "cancelled" && (
                                    <div className="flex justify-end gap-2">
                                      {canStart && <Button size="sm" variant="outline" onClick={() => setStarting(a)}>Start billing</Button>}
                                      <DropdownMenu>
                                        <DropdownMenuTrigger asChild>
                                          <Button variant="ghost" size="icon" aria-label={`Actions for ${a.plan_name}`}><MoreHorizontal className="h-4 w-4" /></Button>
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="end">
                                          <DropdownMenuItem onClick={() => setEditing(a)}><Pencil className="h-4 w-4 mr-2" />Edit</DropdownMenuItem>
                                          <DropdownMenuSeparator />
                                          {a.status === "active"
                                            ? <DropdownMenuItem onClick={() => setStatus(a, "paused")}><Pause className="h-4 w-4 mr-2" />Pause</DropdownMenuItem>
                                            : <DropdownMenuItem onClick={() => setStatus(a, "active")}><Play className="h-4 w-4 mr-2" />Resume</DropdownMenuItem>}
                                          <DropdownMenuItem className="text-destructive" onClick={() => setCancelling(a)}><XCircle className="h-4 w-4 mr-2" />Cancel</DropdownMenuItem>
                                        </DropdownMenuContent>
                                      </DropdownMenu>
                                    </div>
                                  )}
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="packages" className="space-y-4">
            {canEdit && (
              <div className="flex justify-end">
                <Button className="gap-2" onClick={() => setPkgEditing("new")}><Plus className="h-4 w-4" />New package</Button>
              </div>
            )}
            <Card>
              <CardHeader><CardTitle>Service packages</CardTitle></CardHeader>
              <CardContent>
                {packages.isLoading ? <div className="py-12 text-center text-muted-foreground">Loading…</div>
                  : (packages.data ?? []).length === 0 ? (
                    <div className="py-12 text-center text-muted-foreground">
                      <Package className="h-12 w-12 mx-auto mb-4 opacity-50" />
                      <p>No service packages yet. A package is a named service with a set price, used for arrangements and invoice lines.</p>
                    </div>
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Package</TableHead>
                          <TableHead>Type</TableHead>
                          <TableHead className="text-right">Price</TableHead>
                          <TableHead>Billed</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead className="text-right" />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {packages.data!.map((p) => (
                          <TableRow key={p.id}>
                            <TableCell>
                              <div className="font-medium">{p.name}</div>
                              {p.description && <div className="text-sm text-muted-foreground">{p.description}</div>}
                            </TableCell>
                            <TableCell>{TYPE_LABEL[p.billing_type]}</TableCell>
                            <TableCell className="text-right tabular-nums">{p.billing_type === "hourly" ? `${formatMoney(toCents(p.hourly_rate ?? 0))}/hr` : formatMoney(toCents(p.price))}</TableCell>
                            <TableCell>{CYCLE_LABEL[p.billing_cycle] ?? p.billing_cycle}</TableCell>
                            <TableCell><Badge variant={p.is_active ? "default" : "secondary"}>{p.is_active ? "Active" : "Inactive"}</Badge></TableCell>
                            <TableCell className="text-right">
                              {canEdit && <Button variant="ghost" size="sm" onClick={() => setPkgEditing(p)}><Pencil className="h-4 w-4 mr-1" />Edit</Button>}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>

      <ArrangementDialog
        value={editing}
        onOpenChange={(o) => !o && setEditing(null)}
        packages={(packages.data ?? []).filter((p) => p.is_active)}
        onSaved={refresh}
      />
      <StartBillingDialog arrangement={starting} onOpenChange={(o) => !o && setStarting(null)} onStarted={refresh} />
      <PackageDialog value={pkgEditing} onOpenChange={(o) => !o && setPkgEditing(null)} onSaved={refresh} />

      <AlertDialog open={!!cancelling} onOpenChange={(o) => !o && setCancelling(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel this arrangement?</AlertDialogTitle>
            <AlertDialogDescription>
              {cancelling?.recurring_invoice_id ? "Its recurring invoice is cancelled too, so no more invoices are created. " : ""}
              Invoices already created are not changed. A cancelled arrangement can't be restarted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { const a = cancelling; setCancelling(null); if (a) await setStatus(a, "cancelled"); }}>Cancel arrangement</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Layout>
  );
};

function ArrangementDialog({ value, onOpenChange, packages, onSaved }: {
  value: Arrangement | "new" | null; onOpenChange: (o: boolean) => void; packages: ServicePackage[]; onSaved: () => void;
}) {
  const { firmId } = useAuth();
  const { toast } = useToast();
  const clients = useBillingClients();
  const editing = value && value !== "new" ? value : null;
  const blank = { client_id: "", billing_type: "fixed" as BillingType, service_package_id: "", plan_name: "", description: "", price: "", hourly_rate: "", billing_cycle: "monthly", next_billing_date: todayISO() };
  const [f, setF] = useState(blank);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!value) return;
    setF(editing ? {
      client_id: editing.client_id ?? "", billing_type: editing.billing_type, service_package_id: editing.service_package_id ?? "",
      plan_name: editing.plan_name, description: editing.description ?? "", price: Number(editing.price) ? String(editing.price) : "",
      hourly_rate: editing.hourly_rate ? String(editing.hourly_rate) : "", billing_cycle: CYCLES.includes(editing.billing_cycle as typeof CYCLES[number]) ? editing.billing_cycle : "monthly",
      next_billing_date: editing.next_billing_date,
    } : blank);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const choosePackage = (id: string) => {
    const p = packages.find((x) => x.id === id);
    if (!p) { setF({ ...f, service_package_id: "" }); return; }
    setF({
      ...f, service_package_id: p.id, plan_name: f.plan_name || p.name, description: f.description || (p.description ?? ""),
      billing_type: p.billing_type, price: p.billing_type === "hourly" ? "" : String(p.price),
      hourly_rate: p.hourly_rate ? String(p.hourly_rate) : f.hourly_rate,
      billing_cycle: CYCLES.includes(p.billing_cycle as typeof CYCLES[number]) ? p.billing_cycle : f.billing_cycle,
    });
  };

  const save = async () => {
    const price = parseMoney(f.price || "0");
    const rate = f.hourly_rate ? parseMoney(f.hourly_rate) : null;
    const problem = !f.client_id ? "Choose a client."
      : !f.plan_name.trim() ? "Give the arrangement a name."
      : f.billing_type === "hourly" ? (!rate || rate <= 0 ? "Enter the hourly rate." : null)
      : price === null || price <= 0 ? "Enter a price above zero." : null;
    if (problem) { toast({ title: "Check the arrangement", description: problem, variant: "destructive" }); return; }
    setSaving(true);
    const row = {
      client_id: f.client_id, billing_type: f.billing_type, service_package_id: f.service_package_id || null,
      plan_name: f.plan_name.trim(), description: f.description.trim() || null,
      price: f.billing_type === "hourly" ? 0 : (price as number) / 100, hourly_rate: rate === null ? null : rate / 100,
      billing_cycle: f.billing_cycle, next_billing_date: f.next_billing_date,
    };
    const { error } = editing
      ? await supabase.from("client_subscriptions").update(row).eq("id", editing.id)
      : await supabase.from("client_subscriptions").insert({ ...row, user_id: firmId as string, status: "active" });
    setSaving(false);
    if (error) { toast({ title: "The arrangement was not saved", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
    toast({ title: editing ? "Arrangement updated" : "Arrangement added" });
    onSaved();
    onOpenChange(false);
  };

  return (
    <Dialog open={!!value} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit arrangement" : "New billing arrangement"}</DialogTitle>
          <DialogDescription>
            {editing?.recurring_invoice_id ? "This arrangement is already billing. Changes here don't change its recurring invoice; edit that schedule to change what is billed." : "Fixed fees and packages are billed on a schedule once you start billing. Hourly work is billed from time entries."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Client</Label>
            <Select value={f.client_id || undefined} onValueChange={(v) => setF({ ...f, client_id: v })}>
              <SelectTrigger aria-label="Client"><SelectValue placeholder="Choose a client" /></SelectTrigger>
              <SelectContent>{(clients.data ?? []).map((c) => <SelectItem key={c.id} value={c.id}>{billingClientLabel(c)}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {packages.length > 0 && (
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Service package (optional)</Label>
              <Select value={f.service_package_id || "none"} onValueChange={(v) => choosePackage(v === "none" ? "" : v)}>
                <SelectTrigger aria-label="Service package"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No package</SelectItem>
                  {packages.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Type</Label>
            <Select value={f.billing_type} onValueChange={(v) => setF({ ...f, billing_type: v as BillingType })}>
              <SelectTrigger aria-label="Type"><SelectValue /></SelectTrigger>
              <SelectContent>{(Object.keys(TYPE_LABEL) as BillingType[]).map((t) => <SelectItem key={t} value={t}>{TYPE_LABEL[t]}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="arr-name">Name</Label>
            <Input id="arr-name" value={f.plan_name} placeholder="Monthly bookkeeping" onChange={(e) => setF({ ...f, plan_name: e.target.value })} />
          </div>
          {f.billing_type === "hourly" ? (
            <div className="space-y-1.5">
              <Label htmlFor="arr-rate">Hourly rate ($)</Label>
              <Input id="arr-rate" inputMode="decimal" value={f.hourly_rate} onChange={(e) => setF({ ...f, hourly_rate: e.target.value })} />
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="arr-price">Price ($)</Label>
                <Input id="arr-price" inputMode="decimal" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label>Billed</Label>
                <Select value={f.billing_cycle} onValueChange={(v) => setF({ ...f, billing_cycle: v })}>
                  <SelectTrigger aria-label="Billed"><SelectValue /></SelectTrigger>
                  <SelectContent>{CYCLES.map((c) => <SelectItem key={c} value={c}>{CYCLE_LABEL[c]}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="arr-date">First invoice date</Label>
                <Input id="arr-date" type="date" value={f.next_billing_date} onChange={(e) => setF({ ...f, next_billing_date: e.target.value })} />
              </div>
            </>
          )}
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="arr-desc">Description on invoices</Label>
            <Textarea id="arr-desc" rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StartBillingDialog({ arrangement, onOpenChange, onStarted }: {
  arrangement: Arrangement | null; onOpenChange: (o: boolean) => void; onStarted: () => void;
}) {
  const { toast } = useToast();
  const [start, setStart] = useState(todayISO());
  const [autoSend, setAutoSend] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (arrangement) { setStart(arrangement.next_billing_date || todayISO()); setAutoSend(false); } }, [arrangement]);
  const go = async () => {
    if (!arrangement) return;
    setBusy(true);
    const { error } = await supabase.rpc("start_arrangement_billing", { p_subscription_id: arrangement.id, p_start: start, p_auto_send: autoSend });
    setBusy(false);
    if (error) { toast({ title: "Billing was not started", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
    toast({ title: "Billing started", description: `The first invoice is on ${formatInvoiceDate(start)}. It's listed under Recurring invoices.` });
    onStarted();
    onOpenChange(false);
  };
  return (
    <Dialog open={!!arrangement} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>Start billing · {arrangement?.plan_name}</DialogTitle>
          <DialogDescription>
            Creates a recurring invoice for {arrangement ? formatMoney(toCents(arrangement.price)) : ""} {(CYCLE_LABEL[arrangement?.billing_cycle ?? ""] ?? "").toLowerCase()}.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="start-date">First invoice date</Label>
            <Input id="start-date" type="date" value={start} onChange={(e) => setStart(e.target.value)} />
          </div>
          <div className="flex items-start gap-3">
            <Switch id="start-auto" checked={autoSend} onCheckedChange={setAutoSend} />
            <Label htmlFor="start-auto" className="font-normal leading-snug">Post and email each invoice automatically (otherwise drafts are created for review)</Label>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={go} disabled={busy || !start}>{busy ? "Starting…" : "Start billing"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PackageDialog({ value, onOpenChange, onSaved }: { value: ServicePackage | "new" | null; onOpenChange: (o: boolean) => void; onSaved: () => void }) {
  const { firmId } = useAuth();
  const { toast } = useToast();
  const accounts = useInvoiceAccounts();
  const editing = value && value !== "new" ? value : null;
  const blank = { name: "", description: "", billing_type: "fixed" as BillingType, price: "", hourly_rate: "", billing_cycle: "monthly", income_account_id: "", is_active: true };
  const [f, setF] = useState(blank);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!value) return;
    setF(editing ? {
      name: editing.name, description: editing.description ?? "", billing_type: editing.billing_type,
      price: Number(editing.price) ? String(editing.price) : "", hourly_rate: editing.hourly_rate ? String(editing.hourly_rate) : "",
      billing_cycle: editing.billing_cycle, income_account_id: editing.income_account_id ?? "", is_active: editing.is_active,
    } : blank);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const income = useMemo(() => accounts.data?.income ?? [], [accounts.data]);

  const save = async () => {
    const price = parseMoney(f.price || "0");
    const rate = f.hourly_rate ? parseMoney(f.hourly_rate) : null;
    const problem = !f.name.trim() ? "Give the package a name."
      : price === null || price < 0 ? "Enter a valid price."
      : f.billing_type === "hourly" && (!rate || rate <= 0) ? "Enter the hourly rate." : null;
    if (problem) { toast({ title: "Check the package", description: problem, variant: "destructive" }); return; }
    setSaving(true);
    const row = {
      name: f.name.trim(), description: f.description.trim() || null, billing_type: f.billing_type,
      price: (price as number) / 100, hourly_rate: rate === null ? null : rate / 100, billing_cycle: f.billing_cycle,
      income_account_id: f.income_account_id || null, is_active: f.is_active,
    };
    const { error } = editing
      ? await supabase.from("service_packages").update(row).eq("id", editing.id)
      : await supabase.from("service_packages").insert({ ...row, user_id: firmId as string });
    setSaving(false);
    if (error) {
      const dup = /service_packages_name_per_firm|duplicate key/i.test(error.message);
      toast({ title: "The package was not saved", description: dup ? "A package with that name already exists." : ledgerErrorMessage(error), variant: "destructive" });
      return;
    }
    toast({ title: editing ? "Package updated" : "Package added" });
    onSaved();
    onOpenChange(false);
  };

  return (
    <Dialog open={!!value} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit package" : "New service package"}</DialogTitle>
          <DialogDescription>A named service with a set price. Changing it later doesn't change invoices or schedules already created.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="pkg-name">Name</Label>
            <Input id="pkg-name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label>Type</Label>
            <Select value={f.billing_type} onValueChange={(v) => setF({ ...f, billing_type: v as BillingType })}>
              <SelectTrigger aria-label="Type"><SelectValue /></SelectTrigger>
              <SelectContent>{(Object.keys(TYPE_LABEL) as BillingType[]).map((t) => <SelectItem key={t} value={t}>{TYPE_LABEL[t]}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Billed</Label>
            <Select value={f.billing_cycle} onValueChange={(v) => setF({ ...f, billing_cycle: v })}>
              <SelectTrigger aria-label="Billed"><SelectValue /></SelectTrigger>
              <SelectContent>{[...CYCLES, "one_time"].map((c) => <SelectItem key={c} value={c}>{CYCLE_LABEL[c]}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {f.billing_type === "hourly" ? (
            <div className="space-y-1.5">
              <Label htmlFor="pkg-rate">Hourly rate ($)</Label>
              <Input id="pkg-rate" inputMode="decimal" value={f.hourly_rate} onChange={(e) => setF({ ...f, hourly_rate: e.target.value })} />
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="pkg-price">Price ($)</Label>
              <Input id="pkg-price" inputMode="decimal" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} />
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Income account</Label>
            <Select value={f.income_account_id || "default"} onValueChange={(v) => setF({ ...f, income_account_id: v === "default" ? "" : v })}>
              <SelectTrigger aria-label="Income account"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="default">Sales (default)</SelectItem>
                {income.filter((a) => a.system_key !== "sales").map((a) => <SelectItem key={a.id} value={a.id}>{accountLabel(a)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="pkg-desc">Description</Label>
            <Textarea id="pkg-desc" rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
          </div>
          <div className="flex items-center gap-2 sm:col-span-2">
            <Switch id="pkg-active" checked={f.is_active} onCheckedChange={(v) => setF({ ...f, is_active: v })} />
            <Label htmlFor="pkg-active">Active (offered for new arrangements)</Label>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default BillingArrangements;
