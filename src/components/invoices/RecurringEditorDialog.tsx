import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { formatMoney } from "@/lib/money";
import { invoiceTotals, lineAmountCents, todayISO } from "@/lib/invoices";
import { FREQUENCY_LABEL, UNIT_LABEL, describeFrequency, type Frequency, type IntervalUnit } from "@/lib/billing";
import { accountLabel, useInvoiceAccounts } from "@/components/invoices/useInvoiceAccounts";
import { billingClientLabel, useBillingClients, useTaxRates } from "@/components/invoices/useBillingLookups";

interface Line { key: string; description: string; quantity: string; rate: string; income_account_id: string }
const blankLine = (): Line => ({ key: crypto.randomUUID(), description: "", quantity: "1", rate: "", income_account_id: "" });
const DEFAULT_INCOME = "default";
const NO_TAX = "none";
const CUSTOM_TAX = "custom";
const DUE_OPTIONS: [string, number][] = [["Due on receipt", 0], ["Net 15", 15], ["Net 30", 30], ["Net 45", 45], ["Net 60", 60]];

const blankForm = (clientId?: string | null) => ({
  client_id: clientId ?? "",
  frequency: "monthly" as Frequency,
  interval_count: "1",
  interval_unit: "month" as IntervalUnit,
  start_date: todayISO(),
  end_date: "",
  due_days: "30",
  invoice_number_prefix: "INV",
  discount: "",
  tax_choice: NO_TAX,
  tax_rate: "",
  tax_name: "",
  notes: "",
  terms: "",
  auto_send: false,
});

/**
 * Creates or edits a recurring invoice. The schedule and its lines are saved
 * together by save_recurring_invoice(), which checks everything again and
 * works out the amounts the same way each generated invoice will.
 */
export function RecurringEditorDialog({ open, onOpenChange, scheduleId, presetClientId, onSaved }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scheduleId?: string | null;
  presetClientId?: string | null;
  onSaved?: (id: string) => void;
}) {
  const { toast } = useToast();
  const clients = useBillingClients();
  const taxRates = useTaxRates();
  const accounts = useInvoiceAccounts();
  const [form, setForm] = useState(blankForm(presetClientId));
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [saving, setSaving] = useState(false);
  const [hasRuns, setHasRuns] = useState(false);

  const existing = useQuery({
    queryKey: ["recurring-invoice", scheduleId],
    enabled: open && !!scheduleId,
    queryFn: async () => {
      const [{ data: row, error }, { data: items, error: e2 }, { count, error: e3 }] = await Promise.all([
        supabase.from("recurring_invoices").select("*").eq("id", scheduleId as string).single(),
        supabase.from("recurring_invoice_line_items").select("*").eq("recurring_invoice_id", scheduleId as string)
          .order("position", { nullsFirst: false }).order("created_at"),
        supabase.from("recurring_invoice_runs").select("id", { count: "exact", head: true }).eq("recurring_invoice_id", scheduleId as string),
      ]);
      if (error) throw error;
      if (e2) throw e2;
      if (e3) throw e3;
      return { row, items: items ?? [], runs: count ?? 0 };
    },
  });

  useEffect(() => {
    if (!open) return;
    if (!scheduleId) {
      setForm(blankForm(presetClientId));
      setLines([blankLine()]);
      setHasRuns(false);
    }
  }, [open, scheduleId, presetClientId]);

  useEffect(() => {
    const d = existing.data;
    if (!open || !d) return;
    const r = d.row;
    const rate = Number(r.tax_rate ?? 0);
    const match = taxRates.data?.find((t) => Number(t.rate) === rate && (!r.tax_name || t.name === r.tax_name));
    setForm({
      client_id: r.client_id ?? "",
      frequency: r.frequency as Frequency,
      interval_count: String(r.interval_count ?? 1),
      interval_unit: (r.interval_unit ?? "month") as IntervalUnit,
      start_date: r.start_date,
      end_date: r.end_date ?? "",
      due_days: String(r.due_days ?? 30),
      invoice_number_prefix: r.invoice_number_prefix || "INV",
      discount: Number(r.discount ?? 0) ? String(r.discount) : "",
      tax_choice: rate > 0 ? (match?.id ?? CUSTOM_TAX) : NO_TAX,
      tax_rate: rate > 0 ? String(rate) : "",
      tax_name: r.tax_name ?? "",
      notes: r.notes ?? "",
      terms: r.terms ?? "",
      auto_send: !!r.auto_send,
    });
    setLines(d.items.length
      ? d.items.map((i) => ({ key: i.id, description: i.description, quantity: String(i.quantity), rate: String(i.rate), income_account_id: i.income_account_id ?? "" }))
      : [{ ...blankLine(), description: r.notes || "Services", rate: String(Number(r.amount) - Number(r.tax ?? 0)) }]);
    setHasRuns(d.runs > 0);
  }, [open, existing.data, taxRates.data]);

  const client = clients.data?.find((c) => c.id === form.client_id);
  const totals = useMemo(() => invoiceTotals(lines, form.discount || 0, form.tax_choice === NO_TAX ? 0 : form.tax_rate || 0), [lines, form.discount, form.tax_choice, form.tax_rate]);
  const setLine = (key: string, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const problems: string[] = [];
  if (!form.client_id) problems.push("Choose a client.");
  if (!form.start_date) problems.push("Choose a start date.");
  if (form.end_date && form.end_date < form.start_date) problems.push("The end date is before the start date.");
  if (lines.some((l) => !l.description.trim())) problems.push("Every line needs a description.");
  if (lines.some((l) => !(Number(l.quantity) > 0))) problems.push("Quantities must be above zero.");
  if (totals.discount > totals.subtotal) problems.push("The discount is larger than the subtotal.");
  if (totals.total <= 0) problems.push("The invoice total must be above zero.");
  if (form.auto_send && !client?.email) problems.push("Automatic sending needs the client's email address.");
  if (form.frequency === "custom" && !(Number(form.interval_count) >= 1 && Number(form.interval_count) <= 366)) problems.push("Repeat every 1 to 366.");

  const save = async () => {
    if (problems.length) {
      toast({ title: "Check the schedule", description: problems[0], variant: "destructive" });
      return;
    }
    setSaving(true);
    const payload = {
      client_id: form.client_id,
      frequency: form.frequency,
      interval_count: form.frequency === "custom" ? Number(form.interval_count) : 1,
      interval_unit: form.frequency === "custom" ? form.interval_unit : null,
      start_date: form.start_date,
      end_date: form.end_date || null,
      due_days: Number(form.due_days),
      invoice_number_prefix: form.invoice_number_prefix,
      discount: form.discount || 0,
      tax_rate: form.tax_choice === NO_TAX ? 0 : form.tax_rate || 0,
      tax_name: form.tax_choice === NO_TAX ? null : form.tax_name || null,
      notes: form.notes,
      terms: form.terms,
      auto_send: form.auto_send,
    };
    const { data, error } = await supabase.rpc("save_recurring_invoice", {
      p_id: scheduleId ?? null,
      p_data: payload as unknown as Json,
      p_lines: lines.map((l) => ({ description: l.description.trim(), quantity: l.quantity, rate: l.rate || 0, income_account_id: l.income_account_id || null })) as unknown as Json,
    });
    setSaving(false);
    if (error) {
      toast({ title: "The schedule was not saved", description: ledgerErrorMessage(error), variant: "destructive" });
      return;
    }
    toast({ title: scheduleId ? "Schedule updated" : "Schedule created", description: `${describeFrequency(form.frequency, Number(form.interval_count), form.interval_unit)}, ${formatMoney(totals.total)} per invoice.` });
    onSaved?.(data as string);
    onOpenChange(false);
  };

  const dueIsPreset = DUE_OPTIONS.some(([, d]) => String(d) === form.due_days);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[860px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{scheduleId ? "Edit recurring invoice" : "New recurring invoice"}</DialogTitle>
          <DialogDescription>
            An invoice is created on each billing date, as a draft for review or sent automatically.
            Each billing period is invoiced once, however often generation runs.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Client</Label>
            <Select value={form.client_id || undefined} onValueChange={(v) => setForm({ ...form, client_id: v })}>
              <SelectTrigger aria-label="Client"><SelectValue placeholder="Choose a client" /></SelectTrigger>
              <SelectContent>
                {(clients.data ?? []).map((c) => <SelectItem key={c.id} value={c.id}>{billingClientLabel(c)}</SelectItem>)}
              </SelectContent>
            </Select>
            {client && <p className="text-xs text-muted-foreground">{client.email ? `Invoices go to ${client.email}` : "This client has no email address on file."}</p>}
          </div>

          <div className="space-y-1.5">
            <Label>Repeats</Label>
            <Select value={form.frequency} onValueChange={(v) => setForm({ ...form, frequency: v as Frequency })}>
              <SelectTrigger aria-label="Repeats"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(Object.keys(FREQUENCY_LABEL) as Frequency[]).map((f) => <SelectItem key={f} value={f}>{FREQUENCY_LABEL[f]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {form.frequency === "custom" ? (
            <div className="space-y-1.5">
              <Label htmlFor="rec-every">Every</Label>
              <div className="flex gap-2">
                <Input id="rec-every" type="number" min={1} max={366} className="w-24" value={form.interval_count}
                  onChange={(e) => setForm({ ...form, interval_count: e.target.value })} />
                <Select value={form.interval_unit} onValueChange={(v) => setForm({ ...form, interval_unit: v as IntervalUnit })}>
                  <SelectTrigger aria-label="Unit"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(Object.keys(UNIT_LABEL) as IntervalUnit[]).map((u) => <SelectItem key={u} value={u}>{UNIT_LABEL[u][1]}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </div>
          ) : <div className="hidden sm:block" />}

          <div className="space-y-1.5">
            <Label htmlFor="rec-start">First invoice date</Label>
            <Input id="rec-start" type="date" value={form.start_date} onChange={(e) => setForm({ ...form, start_date: e.target.value })} />
            {hasRuns && <p className="text-xs text-muted-foreground">Invoices already created stay as they are; the next date follows the new schedule.</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="rec-end">End date (optional)</Label>
            <Input id="rec-end" type="date" value={form.end_date} onChange={(e) => setForm({ ...form, end_date: e.target.value })} />
          </div>

          <div className="space-y-1.5">
            <Label>Payment terms</Label>
            <Select value={dueIsPreset ? form.due_days : "custom"} onValueChange={(v) => setForm({ ...form, due_days: v === "custom" ? form.due_days : v })}>
              <SelectTrigger aria-label="Payment terms"><SelectValue /></SelectTrigger>
              <SelectContent>
                {DUE_OPTIONS.map(([label, d]) => <SelectItem key={d} value={String(d)}>{label}</SelectItem>)}
                <SelectItem value="custom">Other…</SelectItem>
              </SelectContent>
            </Select>
            {!dueIsPreset && (
              <Input type="number" min={0} max={365} aria-label="Days until due" value={form.due_days}
                onChange={(e) => setForm({ ...form, due_days: e.target.value })} />
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="rec-prefix">Invoice number prefix</Label>
            <Input id="rec-prefix" maxLength={10} value={form.invoice_number_prefix}
              onChange={(e) => setForm({ ...form, invoice_number_prefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "") })} />
            <p className="text-xs text-muted-foreground">Numbers follow the firm's sequence, e.g. {form.invoice_number_prefix || "INV"}-00042.</p>
          </div>
        </div>

        <Separator />

        <div className="space-y-2">
          <div className="hidden md:grid grid-cols-[1fr_190px_80px_110px_100px_32px] gap-2 text-xs font-medium text-muted-foreground">
            <span>Service</span><span>Income account</span><span>Qty</span><span>Rate</span><span className="text-right">Amount</span><span />
          </div>
          {lines.map((l) => (
            <div key={l.key} className="grid gap-2 md:grid-cols-[1fr_190px_80px_110px_100px_32px] items-center">
              <Input aria-label="Description" placeholder="Description" value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} />
              <Select value={l.income_account_id || DEFAULT_INCOME} onValueChange={(v) => setLine(l.key, { income_account_id: v === DEFAULT_INCOME ? "" : v })}>
                <SelectTrigger aria-label="Income account"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_INCOME}>Sales (default)</SelectItem>
                  {(accounts.data?.income ?? []).filter((a) => a.system_key !== "sales").map((a) => <SelectItem key={a.id} value={a.id}>{accountLabel(a)}</SelectItem>)}
                </SelectContent>
              </Select>
              <Input aria-label="Quantity" inputMode="decimal" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} />
              <Input aria-label="Rate" inputMode="decimal" placeholder="0.00" value={l.rate} onChange={(e) => setLine(l.key, { rate: e.target.value })} />
              <span className="text-right tabular-nums">{formatMoney(lineAmountCents(l))}</span>
              <Button variant="ghost" size="icon" aria-label="Remove line" disabled={lines.length === 1}
                onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          ))}
          <Button variant="outline" size="sm" onClick={() => setLines((ls) => [...ls, blankLine()])}><Plus className="h-4 w-4 mr-1" />Add line</Button>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="rec-discount">Discount ($)</Label>
              <Input id="rec-discount" inputMode="decimal" placeholder="0.00" value={form.discount} onChange={(e) => setForm({ ...form, discount: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label>Sales tax</Label>
              <Select value={form.tax_choice} onValueChange={(v) => {
                const row = taxRates.data?.find((t) => t.id === v);
                setForm({ ...form, tax_choice: v, tax_rate: row ? String(row.rate) : v === CUSTOM_TAX ? form.tax_rate : "", tax_name: row?.name ?? (v === CUSTOM_TAX ? form.tax_name : "") });
              }}>
                <SelectTrigger aria-label="Sales tax"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_TAX}>No tax</SelectItem>
                  {(taxRates.data ?? []).map((t) => <SelectItem key={t.id} value={t.id}>{t.name} ({Number(t.rate)}%)</SelectItem>)}
                  <SelectItem value={CUSTOM_TAX}>Other rate…</SelectItem>
                </SelectContent>
              </Select>
              {form.tax_choice === CUSTOM_TAX && (
                <div className="flex gap-2">
                  <Input aria-label="Tax rate (%)" placeholder="Rate %" inputMode="decimal" value={form.tax_rate} onChange={(e) => setForm({ ...form, tax_rate: e.target.value })} />
                  <Input aria-label="Tax name" placeholder="Name" value={form.tax_name} onChange={(e) => setForm({ ...form, tax_name: e.target.value })} />
                </div>
              )}
            </div>
          </div>
          <dl className="space-y-1 text-sm self-end">
            <div className="flex justify-between"><dt>Subtotal</dt><dd className="tabular-nums">{formatMoney(totals.subtotal)}</dd></div>
            {totals.discount > 0 && <div className="flex justify-between"><dt>Discount</dt><dd className="tabular-nums">-{formatMoney(totals.discount)}</dd></div>}
            {totals.tax > 0 && <div className="flex justify-between"><dt>Tax</dt><dd className="tabular-nums">{formatMoney(totals.tax)}</dd></div>}
            <div className="flex justify-between font-semibold border-t pt-1"><dt>Each invoice</dt><dd className="tabular-nums" data-testid="recurring-total">{formatMoney(totals.total)}</dd></div>
          </dl>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="rec-notes">Notes to the client</Label>
            <Textarea id="rec-notes" rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="rec-terms">Terms</Label>
            <Textarea id="rec-terms" rows={2} value={form.terms} onChange={(e) => setForm({ ...form, terms: e.target.value })} />
          </div>
        </div>

        <div className="flex items-start gap-3 rounded-md border p-3">
          <Switch id="rec-auto" checked={form.auto_send} onCheckedChange={(v) => setForm({ ...form, auto_send: v })} />
          <div>
            <Label htmlFor="rec-auto">Post and email each invoice automatically</Label>
            <p className="text-xs text-muted-foreground">Off: invoices are created as drafts for you to review and send. On: they are posted to the books and emailed to the client.</p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={save} disabled={saving || (!!scheduleId && existing.isLoading)}>{saving ? "Saving…" : "Save schedule"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
