import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { usePermissions } from "@/hooks/usePermissions";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import Layout from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { useToast } from "@/hooks/use-toast";
import { ArrowLeft, Ban, Copy, DollarSign, Download, Plus, Send, Trash2 } from "lucide-react";
import { exportInvoiceToPDF } from "@/lib/invoiceExport";
import { formatMoney, toCents } from "@/lib/money";
import {
  INVOICE_STATUS_CLASS,
  INVOICE_STATUS_LABEL,
  invoiceBalanceCents,
  invoiceDisplayStatus,
  invoiceTotals,
  lineAmountCents,
  todayISO,
} from "@/lib/invoices";
import RecordPaymentDialog from "@/components/RecordPaymentDialog";
import { InvoicePayments } from "@/components/invoices/InvoicePayments";
import { InvoiceHistory } from "@/components/invoices/InvoiceHistory";
import { ReasonDialog } from "@/components/invoices/ReasonDialog";
import { accountLabel, useInvoiceAccounts } from "@/components/invoices/useInvoiceAccounts";

interface Line {
  key: string;
  description: string;
  quantity: string;
  rate: string;
  income_account_id: string; // "" = Sales
}

interface ClientOption { id: string; client_name: string; business_name: string | null; email: string | null }

const TERMS: [string, number | null][] = [
  ["Due on receipt", 0], ["Net 15", 15], ["Net 30", 30], ["Net 45", 45], ["Net 60", 60],
];
const DEFAULT_INCOME = "default";
const NO_CLIENT = "none";
const CUSTOM_TAX = "custom";

const addDays = (iso: string, days: number) => {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
};
const blankLine = (): Line => ({ key: crypto.randomUUID(), description: "", quantity: "1", rate: "", income_account_id: "" });
const clientLabel = (c: ClientOption) => c.business_name?.trim() || c.client_name;

/**
 * Create, edit and manage one invoice. Saving goes through save_invoice():
 * the invoice and its lines are written in one transaction, totals are
 * computed on the server, and a sent invoice is posted to the firm's books
 * (Dr Accounts Receivable / Cr income / Cr sales tax) exactly once.
 */
const InvoiceEditor = () => {
  const { id: routeId } = useParams();
  const id = routeId && routeId !== "new" ? routeId : undefined;
  const [searchParams] = useSearchParams();
  const presetClientId = searchParams.get("clientId");
  const { user, firmId } = useAuth();
  const { hasModuleAccess, isLoading: permsLoading } = usePermissions();
  const canEdit = hasModuleAccess("invoices", "edit");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const accounts = useInvoiceAccounts();

  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [voidOpen, setVoidOpen] = useState(false);

  const [clientId, setClientId] = useState<string>(presetClientId ?? NO_CLIENT);
  const [clientName, setClientName] = useState("");
  const [clientEmail, setClientEmail] = useState("");
  const [form, setForm] = useState({
    invoice_number: "",
    issue_date: todayISO(),
    due_date: addDays(todayISO(), 30),
    terms: "Net 30",
    notes: "",
    reference: "",
    discount: "",
    tax_choice: "", // tax_rates.id, CUSTOM_TAX or ""
    tax_rate: "",
    tax_name: "",
  });
  const [lines, setLines] = useState<Line[]>([blankLine()]);

  const clients = useQuery({
    queryKey: ["invoice-clients", firmId],
    enabled: !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase.from("clients")
        .select("id, client_name, business_name, email").eq("user_id", firmId as string).order("client_name");
      if (error) throw error;
      return (data ?? []) as ClientOption[];
    },
  });
  const taxRates = useQuery({
    queryKey: ["tax-rates", firmId],
    enabled: !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase.from("tax_rates")
        .select("id, name, rate").eq("user_id", firmId as string).eq("is_active", true).order("name");
      if (error) throw error;
      return data ?? [];
    },
  });
  const invoice = useQuery({
    queryKey: ["invoice", id],
    enabled: !!id,
    queryFn: async () => {
      const { data, error } = await supabase.from("invoices").select("*").eq("id", id as string).single();
      if (error) throw error;
      const { data: items, error: itemsError } = await supabase.from("invoice_line_items")
        .select("*").eq("invoice_id", id as string).order("position", { nullsFirst: false }).order("created_at");
      if (itemsError) throw itemsError;
      return { invoice: data, items: items ?? [] };
    },
  });

  // Load an existing invoice into the form.
  useEffect(() => {
    const d = invoice.data;
    if (!d) return;
    const inv = d.invoice;
    setClientId(inv.client_id ?? NO_CLIENT);
    setClientName(inv.client_name);
    setClientEmail(inv.client_email ?? "");
    setForm({
      invoice_number: inv.invoice_number,
      issue_date: inv.issue_date,
      due_date: inv.due_date,
      terms: inv.terms ?? "",
      notes: inv.notes ?? "",
      reference: inv.reference ?? "",
      discount: Number(inv.discount ?? 0) ? String(inv.discount) : "",
      tax_choice: inv.tax_rate_id ?? (Number(inv.tax_rate ?? 0) > 0 ? CUSTOM_TAX : ""),
      tax_rate: Number(inv.tax_rate ?? 0) ? String(inv.tax_rate) : "",
      tax_name: inv.tax_name ?? "",
    });
    setLines(d.items.length
      ? d.items.map((it) => ({ key: it.id, description: it.description, quantity: String(it.quantity), rate: String(it.rate), income_account_id: it.income_account_id ?? "" }))
      : [{ ...blankLine(), description: "Services", rate: String(Number(inv.amount) - Number(inv.tax ?? 0) + Number(inv.discount ?? 0)) }]);
  }, [invoice.data]);

  // A client chosen from the list fills the name and email.
  useEffect(() => {
    if (clientId === NO_CLIENT || !clients.data) return;
    const c = clients.data.find((x) => x.id === clientId);
    if (c && (!id || invoice.data?.invoice.client_id !== clientId)) {
      setClientName(clientLabel(c));
      setClientEmail(c.email ?? "");
    }
  }, [clientId, clients.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const inv = invoice.data?.invoice;
  const status = inv ? invoiceDisplayStatus(inv) : "draft";
  const isDraft = !inv || inv.status === "draft";
  const isVoid = inv?.status === "void" || inv?.status === "cancelled";
  const readOnly = !canEdit || isVoid;
  const amountPaid = Number(inv?.amount_paid ?? 0);
  const totals = useMemo(() => invoiceTotals(lines, form.discount || 0, form.tax_rate || 0), [lines, form.discount, form.tax_rate]);

  const setLine = (key: string, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const save = async (status: "draft" | "sent") => {
    if (clientId === NO_CLIENT && !clientName.trim()) {
      toast({ title: "Choose a client", description: "Pick a client or type the name to bill.", variant: "destructive" });
      return;
    }
    const filled = lines.filter((l) => l.description.trim() || Number(l.rate));
    if (!filled.length || filled.some((l) => !l.description.trim())) {
      toast({ title: "Check the lines", description: "Every line needs a description.", variant: "destructive" });
      return;
    }
    if (totals.total <= 0) {
      toast({ title: "Invalid total", description: "The invoice total must be greater than zero.", variant: "destructive" });
      return;
    }
    if (inv && totals.total < toCents(amountPaid)) {
      toast({ title: "Total below payments", description: `${formatMoney(toCents(amountPaid))} has already been paid.`, variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      const taxRateRow = taxRates.data?.find((t) => t.id === form.tax_choice);
      const { data: savedId, error } = await supabase.rpc("save_invoice", {
        p_invoice_id: id ?? null,
        p_invoice: {
          firm_id: firmId,
          client_id: clientId === NO_CLIENT ? null : clientId,
          client_name: clientName.trim(),
          client_email: clientEmail.trim(),
          invoice_number: form.invoice_number.trim(),
          issue_date: form.issue_date,
          due_date: form.due_date,
          terms: form.terms,
          notes: form.notes,
          reference: form.reference,
          discount: form.discount || "0",
          tax_rate: form.tax_rate || null,
          tax_name: taxRateRow?.name ?? (form.tax_name || null),
          tax_rate_id: taxRateRow?.id ?? null,
          status,
        },
        p_lines: filled.map((l) => ({
          description: l.description.trim(),
          quantity: l.quantity || "1",
          rate: l.rate || "0",
          income_account_id: l.income_account_id || null,
        })),
      });
      if (error) throw error;
      await linkPortalAccount(savedId as string);
      queryClient.invalidateQueries({ queryKey: ["invoice"] });
      queryClient.invalidateQueries({ queryKey: ["invoice-history"] });
      toast({
        title: status === "draft" ? "Draft saved" : id && !isDraft ? "Invoice updated" : "Invoice saved and posted",
        description: status === "draft" ? "Drafts are not in the books until sent." : "Accounts Receivable is up to date.",
      });
      if (!id) navigate(`/invoice/${savedId}`, { replace: true });
    } catch (error) {
      toast({ title: "Invoice not saved", description: ledgerErrorMessage(error), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  // Clients with a portal account see their invoices there.
  const linkPortalAccount = async (invoiceId: string) => {
    if (!clientEmail.trim() || !firmId) return;
    const { data: invitation } = await supabase.from("client_invitations").select("client_user_id")
      .eq("user_id", firmId).eq("client_email", clientEmail.trim()).eq("status", "accepted")
      .not("client_user_id", "is", null).maybeSingle();
    if (invitation?.client_user_id) {
      await supabase.from("invoices").update({ client_user_id: invitation.client_user_id }).eq("id", invoiceId);
    }
  };

  const rpcAction = async (fn: () => PromiseLike<{ error: unknown }>, done: string) => {
    const { error } = await fn();
    if (error) {
      toast({ title: "Not done", description: ledgerErrorMessage(error), variant: "destructive" });
      throw error;
    }
    toast({ title: done });
    invoice.refetch();
    queryClient.invalidateQueries({ queryKey: ["invoice-history"] });
  };

  const markSent = () => rpcAction(() => supabase.rpc("mark_invoice_sent", { p_invoice_id: id as string }), "Marked as sent and posted").catch(() => {});

  const duplicate = async () => {
    const { data, error } = await supabase.rpc("duplicate_invoice", { p_invoice_id: id as string });
    if (error) return toast({ title: "Not duplicated", description: ledgerErrorMessage(error), variant: "destructive" });
    toast({ title: "Duplicated", description: "A new draft dated today." });
    navigate(`/invoice/${data}`);
  };

  const remove = async () => {
    if (!window.confirm(`Delete draft ${form.invoice_number}? This cannot be undone.`)) return;
    const { error } = await supabase.from("invoices").delete().eq("id", id as string);
    if (error) return toast({ title: "Not deleted", description: ledgerErrorMessage(error), variant: "destructive" });
    toast({ title: "Draft deleted" });
    navigate("/invoices");
  };

  const email = async () => {
    if (!clientEmail) return toast({ title: "No email", description: "Add the client's email address first.", variant: "destructive" });
    setSending(true);
    const { error } = await supabase.functions.invoke("send-invoice", { body: { invoiceId: id } });
    setSending(false);
    if (error) return toast({ title: "Not sent", description: "The email could not be sent.", variant: "destructive" });
    toast({ title: "Invoice emailed", description: `Sent to ${clientEmail}.` });
    invoice.refetch();
  };

  const exportPdf = async () => {
    if (!inv) return;
    const [{ data: clientData }, { data: profile }] = await Promise.all([
      inv.client_id
        ? supabase.from("clients").select("client_name, contact_name, email, phone, business_name, address").eq("id", inv.client_id).maybeSingle()
        : Promise.resolve({ data: null }),
      supabase.from("profiles").select("business_name, email").eq("id", firmId as string).maybeSingle(),
    ]);
    exportInvoiceToPDF(
      { ...inv, amount: Number(inv.amount), subtotal: Number(inv.subtotal ?? 0), discount: Number(inv.discount ?? 0), tax: Number(inv.tax ?? 0), amount_paid: amountPaid },
      clientData ?? undefined,
      profile ? { name: profile.business_name || "", email: profile.email || "" } : undefined,
      lines.map((l) => ({ description: l.description, quantity: Number(l.quantity), rate: Number(l.rate) })),
    );
  };

  if (!user || (id && invoice.isLoading) || permsLoading) {
    return <Layout><div className="flex items-center justify-center h-64 text-muted-foreground">Loading…</div></Layout>;
  }
  if (id && invoice.isError) {
    return <Layout><div className="p-6 text-muted-foreground">This invoice could not be found.</div></Layout>;
  }

  const incomeAccounts = accounts.data?.income ?? [];
  const salesAccount = incomeAccounts.find((a) => a.system_key === "sales");

  return (
    <Layout>
      <div className="max-w-7xl mx-auto p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div className="flex items-center gap-3">
            <Button variant="ghost" size="icon" aria-label="Back" onClick={() => navigate(presetClientId ? `/client/${presetClientId}` : "/invoices")}>
              <ArrowLeft className="h-5 w-5" />
            </Button>
            <h1 className="text-3xl font-bold">{id ? `Invoice ${form.invoice_number}` : "New invoice"}</h1>
            <Badge className={INVOICE_STATUS_CLASS[status]}>{INVOICE_STATUS_LABEL[status]}</Badge>
          </div>
          <div className="flex flex-wrap gap-2">
            {!readOnly && isDraft && (
              <Button variant="outline" onClick={() => save("draft")} disabled={saving}>Save draft</Button>
            )}
            {!readOnly && (
              <Button onClick={() => save("sent")} disabled={saving}>
                {isDraft ? "Save and post" : "Save changes"}
              </Button>
            )}
            {id && (
              <>
                {canEdit && !isVoid && !isDraft && invoiceBalanceCents(inv!) > 0 && (
                  <Button variant="outline" onClick={() => setPaymentOpen(true)}><DollarSign className="h-4 w-4 mr-1" />Record payment</Button>
                )}
                {canEdit && isDraft && <Button variant="outline" onClick={markSent}>Mark sent</Button>}
                <Button variant="outline" onClick={exportPdf}><Download className="h-4 w-4 mr-1" />PDF</Button>
                {canEdit && !isVoid && (
                  <Button variant="outline" onClick={email} disabled={sending || !clientEmail}><Send className="h-4 w-4 mr-1" />{sending ? "Sending…" : "Email"}</Button>
                )}
                {canEdit && <Button variant="outline" onClick={duplicate}><Copy className="h-4 w-4 mr-1" />Duplicate</Button>}
                {canEdit && !isVoid && !isDraft && amountPaid === 0 && (
                  <Button variant="outline" onClick={() => setVoidOpen(true)}><Ban className="h-4 w-4 mr-1" />Void</Button>
                )}
                {canEdit && isDraft && hasModuleAccess("invoices", "delete") && (
                  <Button variant="ghost" onClick={remove}><Trash2 className="h-4 w-4 mr-1" />Delete</Button>
                )}
              </>
            )}
          </div>
        </div>

        {isVoid && (
          <div className="mb-4 rounded-md border bg-muted p-3 text-sm">
            This invoice is void{inv?.void_reason ? `: ${inv.void_reason}` : ""}. It is no longer in the books and cannot be edited; duplicate it to bill again.
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-6">
            <Card>
              <CardContent className="p-6 space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-3">
                    <h3 className="font-semibold">Bill to</h3>
                    <div>
                      <Label>Client</Label>
                      <Select value={clientId} onValueChange={setClientId} disabled={readOnly}>
                        <SelectTrigger><SelectValue placeholder="Choose a client" /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_CLIENT}>Not in the client list</SelectItem>
                          {(clients.data ?? []).map((c) => <SelectItem key={c.id} value={c.id}>{clientLabel(c)}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <Label htmlFor="client-name">Name on invoice</Label>
                      <Input id="client-name" value={clientName} disabled={readOnly} onChange={(e) => setClientName(e.target.value)} />
                    </div>
                    <div>
                      <Label htmlFor="client-email">Email</Label>
                      <Input id="client-email" type="email" value={clientEmail} disabled={readOnly} onChange={(e) => setClientEmail(e.target.value)} />
                    </div>
                  </div>
                  <div className="space-y-3">
                    <div>
                      <Label htmlFor="invoice-number">Invoice number</Label>
                      <Input id="invoice-number" value={form.invoice_number} placeholder="Assigned when saved" disabled={readOnly}
                        onChange={(e) => setForm({ ...form, invoice_number: e.target.value })} />
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <Label htmlFor="issue-date">Invoice date</Label>
                        <Input id="issue-date" type="date" value={form.issue_date} disabled={readOnly}
                          onChange={(e) => {
                            const days = TERMS.find(([t]) => t === form.terms)?.[1];
                            setForm({ ...form, issue_date: e.target.value, due_date: days != null && e.target.value ? addDays(e.target.value, days) : form.due_date });
                          }} />
                      </div>
                      <div>
                        <Label htmlFor="due-date">Due date</Label>
                        <Input id="due-date" type="date" value={form.due_date} disabled={readOnly}
                          onChange={(e) => setForm({ ...form, due_date: e.target.value })} />
                      </div>
                    </div>
                    <div>
                      <Label>Payment terms</Label>
                      <Select value={TERMS.some(([t]) => t === form.terms) ? form.terms : "other"} disabled={readOnly}
                        onValueChange={(v) => {
                          const days = TERMS.find(([t]) => t === v)?.[1];
                          setForm({ ...form, terms: v === "other" ? "" : v, due_date: days != null ? addDays(form.issue_date, days) : form.due_date });
                        }}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {TERMS.map(([t]) => <SelectItem key={t} value={t}>{t}</SelectItem>)}
                          <SelectItem value="other">Other</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>

                <Separator />

                <div className="space-y-2">
                  <div className="hidden md:grid grid-cols-12 gap-3 text-sm font-medium text-muted-foreground">
                    <div className="col-span-4">Service</div>
                    <div className="col-span-3">Income account</div>
                    <div className="col-span-1">Qty</div>
                    <div className="col-span-2">Rate</div>
                    <div className="col-span-2 text-right">Amount</div>
                  </div>
                  {lines.map((l) => (
                    <div key={l.key} className="grid grid-cols-12 gap-3 items-start">
                      <Input className="col-span-12 md:col-span-4" placeholder="Description of the service" value={l.description} disabled={readOnly}
                        aria-label="Description" onChange={(e) => setLine(l.key, { description: e.target.value })} />
                      <div className="col-span-12 md:col-span-3">
                        <Select value={l.income_account_id || DEFAULT_INCOME} disabled={readOnly}
                          onValueChange={(v) => setLine(l.key, { income_account_id: v === DEFAULT_INCOME ? "" : v })}>
                          <SelectTrigger aria-label="Income account"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value={DEFAULT_INCOME}>{salesAccount ? accountLabel(salesAccount) : "Sales"}</SelectItem>
                            {incomeAccounts.filter((a) => a.id !== salesAccount?.id).map((a) => <SelectItem key={a.id} value={a.id}>{accountLabel(a)}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      </div>
                      <Input className="col-span-3 md:col-span-1" inputMode="decimal" value={l.quantity} disabled={readOnly} aria-label="Quantity"
                        onChange={(e) => setLine(l.key, { quantity: e.target.value })} />
                      <Input className="col-span-4 md:col-span-2" inputMode="decimal" placeholder="0.00" value={l.rate} disabled={readOnly} aria-label="Rate"
                        onChange={(e) => setLine(l.key, { rate: e.target.value })} />
                      <div className="col-span-4 md:col-span-1 text-right pt-2 tabular-nums">{formatMoney(lineAmountCents(l))}</div>
                      <div className="col-span-1">
                        {!readOnly && (
                          <Button variant="ghost" size="icon" aria-label="Remove line" disabled={lines.length === 1}
                            onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                  {!readOnly && (
                    <Button variant="outline" size="sm" onClick={() => setLines((ls) => [...ls, blankLine()])}>
                      <Plus className="h-4 w-4 mr-1" />Add line
                    </Button>
                  )}
                </div>

                <Separator />

                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-3">
                    <div>
                      <Label htmlFor="discount">Discount ($)</Label>
                      <Input id="discount" inputMode="decimal" placeholder="0.00" value={form.discount} disabled={readOnly}
                        onChange={(e) => setForm({ ...form, discount: e.target.value })} />
                    </div>
                    <div>
                      <Label>Sales tax</Label>
                      <Select value={form.tax_choice || "none"} disabled={readOnly}
                        onValueChange={(v) => {
                          const row = taxRates.data?.find((t) => t.id === v);
                          setForm({ ...form, tax_choice: v === "none" ? "" : v, tax_rate: row ? String(row.rate) : v === CUSTOM_TAX ? form.tax_rate : "", tax_name: row?.name ?? form.tax_name });
                        }}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">No tax</SelectItem>
                          {(taxRates.data ?? []).map((t) => <SelectItem key={t.id} value={t.id}>{t.name} ({Number(t.rate)}%)</SelectItem>)}
                          <SelectItem value={CUSTOM_TAX}>Other rate…</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {form.tax_choice === CUSTOM_TAX && (
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <Label htmlFor="tax-rate">Rate (%)</Label>
                          <Input id="tax-rate" inputMode="decimal" value={form.tax_rate} disabled={readOnly} onChange={(e) => setForm({ ...form, tax_rate: e.target.value })} />
                        </div>
                        <div>
                          <Label htmlFor="tax-name">Name</Label>
                          <Input id="tax-name" value={form.tax_name} disabled={readOnly} onChange={(e) => setForm({ ...form, tax_name: e.target.value })} />
                        </div>
                      </div>
                    )}
                  </div>
                  <dl className="space-y-1 text-sm self-end">
                    <div className="flex justify-between"><dt>Subtotal</dt><dd className="tabular-nums">{formatMoney(totals.subtotal)}</dd></div>
                    {totals.discount > 0 && <div className="flex justify-between"><dt>Discount</dt><dd className="tabular-nums">−{formatMoney(totals.discount)}</dd></div>}
                    <div className="flex justify-between"><dt>Tax{form.tax_rate ? ` (${form.tax_rate}%)` : ""}</dt><dd className="tabular-nums">{formatMoney(totals.tax)}</dd></div>
                    <Separator />
                    <div className="flex justify-between font-semibold"><dt>Total</dt><dd className="tabular-nums">{formatMoney(totals.total)}</dd></div>
                    <div className="flex justify-between"><dt>Paid</dt><dd className="tabular-nums">{formatMoney(toCents(amountPaid))}</dd></div>
                    <div className="flex justify-between text-base font-bold"><dt>Balance due</dt><dd className="tabular-nums">{formatMoney(isVoid ? 0 : totals.total - toCents(amountPaid))}</dd></div>
                  </dl>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-6 grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="notes">Notes to the client</Label>
                  <Textarea id="notes" rows={3} className="mt-1" value={form.notes} disabled={readOnly} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
                </div>
                <div>
                  <Label htmlFor="reference">Reference / PO number</Label>
                  <Input id="reference" className="mt-1" value={form.reference} disabled={readOnly} onChange={(e) => setForm({ ...form, reference: e.target.value })} />
                  {!TERMS.some(([t]) => t === form.terms) && (
                    <div className="mt-3">
                      <Label htmlFor="terms">Terms</Label>
                      <Input id="terms" className="mt-1" value={form.terms} disabled={readOnly} onChange={(e) => setForm({ ...form, terms: e.target.value })} />
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>

          <div className="space-y-6">
            {id && inv ? (
              <>
                <Card><CardContent className="p-4">
                  <InvoicePayments invoiceId={id} invoiceNumber={inv.invoice_number} canEdit={canEdit} onChanged={() => invoice.refetch()} />
                </CardContent></Card>
                <Card><CardContent className="p-4"><InvoiceHistory invoiceId={id} /></CardContent></Card>
              </>
            ) : (
              <Card><CardContent className="p-4 text-sm text-muted-foreground space-y-2">
                <p><strong>Save draft</strong> keeps the invoice out of the books so you can keep editing it.</p>
                <p><strong>Save and post</strong> records it: Accounts Receivable goes up by the total, each line's income account is credited, and sales tax goes to Sales Tax Payable.</p>
                <p>Leave the number blank to get the next one in sequence.</p>
              </CardContent></Card>
            )}
          </div>
        </div>
      </div>

      {inv && (
        <>
          <RecordPaymentDialog
            invoice={{ id: inv.id, invoice_number: inv.invoice_number, amount: Number(inv.amount), amount_paid: amountPaid }}
            open={paymentOpen}
            onOpenChange={setPaymentOpen}
            onSuccess={() => { invoice.refetch(); queryClient.invalidateQueries({ queryKey: ["invoice-payments", inv.id] }); queryClient.invalidateQueries({ queryKey: ["invoice-history"] }); }}
          />
          <ReasonDialog
            open={voidOpen}
            onOpenChange={setVoidOpen}
            title={`Void invoice ${inv.invoice_number}`}
            description="The invoice is kept, marked void, and its journal entry is reversed, so it no longer counts in Accounts Receivable or revenue."
            confirmLabel="Void invoice"
            onConfirm={(reason) => rpcAction(() => supabase.rpc("void_invoice", { p_invoice_id: inv.id, p_reason: reason }), "Invoice voided")}
          />
        </>
      )}
    </Layout>
  );
};

export default InvoiceEditor;
