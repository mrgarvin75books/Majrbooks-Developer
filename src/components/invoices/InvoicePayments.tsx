import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { centsToDecimalString, formatMoney, parseMoney, toCents } from "@/lib/money";
import { formatInvoiceDate, todayISO } from "@/lib/invoices";
import { ReasonDialog } from "./ReasonDialog";
import { accountLabel, useInvoiceAccounts } from "./useInvoiceAccounts";

interface Row {
  kind: "payment" | "refund";
  id: string;
  date: string;
  amount: number;
  method: string | null;
  reference: string | null;
  notes: string | null;
  voided_at: string | null;
  void_reason: string | null;
}

/**
 * Payments and refunds on one invoice, with void and refund. Voids keep the
 * record and reverse its journal entry; the database updates the invoice's
 * paid amount and status.
 */
export function InvoicePayments({ invoiceId, invoiceNumber, canEdit, onChanged }: {
  invoiceId: string;
  invoiceNumber: string;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const [voiding, setVoiding] = useState<Row | null>(null);
  const [refundOpen, setRefundOpen] = useState(false);

  const rows = useQuery({
    queryKey: ["invoice-payments", invoiceId],
    queryFn: async (): Promise<Row[]> => {
      const [p, r] = await Promise.all([
        supabase.from("invoice_payments")
          .select("id, payment_date, amount, payment_method, reference, notes, voided_at, void_reason")
          .eq("invoice_id", invoiceId),
        supabase.from("invoice_refunds")
          .select("id, refund_date, amount, method, reference, notes, voided_at, void_reason")
          .eq("invoice_id", invoiceId),
      ]);
      if (p.error) throw p.error;
      if (r.error) throw r.error;
      return [
        ...(p.data ?? []).map((x) => ({ kind: "payment" as const, id: x.id, date: x.payment_date, amount: Number(x.amount), method: x.payment_method, reference: x.reference, notes: x.notes, voided_at: x.voided_at, void_reason: x.void_reason })),
        ...(r.data ?? []).map((x) => ({ kind: "refund" as const, id: x.id, date: x.refund_date, amount: Number(x.amount), method: x.method, reference: x.reference, notes: x.notes, voided_at: x.voided_at, void_reason: x.void_reason })),
      ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    },
  });

  const refresh = () => { rows.refetch(); onChanged(); };
  const live = (rows.data ?? []).filter((r) => !r.voided_at);
  const netPaid = live.reduce((s, r) => s + (r.kind === "payment" ? 1 : -1) * toCents(r.amount), 0);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Payments and refunds</h3>
        {canEdit && netPaid > 0 && (
          <Button size="sm" variant="outline" onClick={() => setRefundOpen(true)}>Record refund</Button>
        )}
      </div>
      {rows.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (rows.data ?? []).length === 0 ? (
        <p className="text-sm text-muted-foreground">No payments recorded yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Method / reference</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(rows.data ?? []).map((r) => (
              <TableRow key={r.kind + r.id} className={r.voided_at ? "text-muted-foreground" : ""}>
                <TableCell>{formatInvoiceDate(r.date)}</TableCell>
                <TableCell>
                  {r.kind === "payment" ? "Payment" : "Refund"}
                  {r.voided_at && <Badge variant="outline" className="ml-2" title={r.void_reason ?? ""}>Void</Badge>}
                </TableCell>
                <TableCell className="text-sm">
                  {[r.method?.replace(/_/g, " "), r.reference].filter(Boolean).join(" · ") || "—"}
                  {r.voided_at && r.void_reason && <div className="text-xs">Voided: {r.void_reason}</div>}
                </TableCell>
                <TableCell className={`text-right tabular-nums ${r.voided_at ? "line-through" : ""}`}>
                  {formatMoney((r.kind === "refund" ? -1 : 1) * toCents(r.amount), { parentheses: true })}
                </TableCell>
                <TableCell className="text-right">
                  {canEdit && !r.voided_at && (
                    <Button size="sm" variant="ghost" onClick={() => setVoiding(r)}>Void</Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <ReasonDialog
        open={!!voiding}
        onOpenChange={(o) => !o && setVoiding(null)}
        title={voiding?.kind === "refund" ? "Void refund" : "Void payment"}
        description={`The ${voiding?.kind ?? "payment"} of ${formatMoney(toCents(voiding?.amount ?? 0))} on invoice ${invoiceNumber} is kept on record, marked void, and its journal entry is reversed.`}
        confirmLabel="Void"
        onConfirm={async (reason) => {
          const res = voiding!.kind === "payment"
            ? await supabase.rpc("void_invoice_payment", { p_payment_id: voiding!.id, p_reason: reason })
            : await supabase.rpc("void_invoice_refund", { p_refund_id: voiding!.id, p_reason: reason });
          if (res.error) {
            toast({ title: "Not voided", description: ledgerErrorMessage(res.error), variant: "destructive" });
            throw res.error;
          }
          toast({ title: voiding!.kind === "payment" ? "Payment voided" : "Refund voided" });
          refresh();
        }}
      />
      <RefundDialog open={refundOpen} onOpenChange={setRefundOpen} invoiceId={invoiceId} maxCents={netPaid} onDone={refresh} />
    </div>
  );
}

function RefundDialog({ open, onOpenChange, invoiceId, maxCents, onDone }: {
  open: boolean; onOpenChange: (o: boolean) => void; invoiceId: string; maxCents: number; onDone: () => void;
}) {
  const { toast } = useToast();
  const accounts = useInvoiceAccounts();
  const [form, setForm] = useState({ date: todayISO(), amount: "", account: "", method: "check", reference: "", notes: "" });
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const cents = parseMoney(form.amount);
    if (cents === null || cents <= 0 || cents > maxCents) {
      toast({ title: "Invalid amount", description: `Refund between $0.01 and ${formatMoney(maxCents)}.`, variant: "destructive" });
      return;
    }
    setBusy(true);
    const { error } = await supabase.rpc("record_invoice_refund", {
      p_invoice_id: invoiceId, p_refund_date: form.date, p_amount: Number(centsToDecimalString(cents)),
      p_account_id: form.account || null, p_method: form.method, p_reference: form.reference || null, p_notes: form.notes || null,
    });
    setBusy(false);
    if (error) {
      toast({ title: "Refund not recorded", description: ledgerErrorMessage(error), variant: "destructive" });
      return;
    }
    toast({ title: "Refund recorded", description: "The invoice balance has been reopened by the refund." });
    onOpenChange(false);
    setForm({ date: todayISO(), amount: "", account: "", method: "check", reference: "", notes: "" });
    onDone();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>Record refund</DialogTitle>
          <DialogDescription>Money paid back to the client: Dr Accounts Receivable, Cr the account it is paid from. Up to {formatMoney(maxCents)}.</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label htmlFor="refund-date">Date</Label>
            <Input id="refund-date" type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="refund-amount">Amount</Label>
            <Input id="refund-amount" inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
          </div>
          <div className="space-y-2 col-span-2">
            <Label>Paid from</Label>
            <Select value={form.account} onValueChange={(v) => setForm({ ...form, account: v })}>
              <SelectTrigger><SelectValue placeholder="Undeposited Funds" /></SelectTrigger>
              <SelectContent>
                {(accounts.data?.deposit ?? []).map((a) => <SelectItem key={a.id} value={a.id}>{accountLabel(a)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="refund-method">Method</Label>
            <Input id="refund-method" value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value })} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="refund-ref">Reference</Label>
            <Input id="refund-ref" value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} />
          </div>
          <div className="space-y-2 col-span-2">
            <Label htmlFor="refund-notes">Notes</Label>
            <Input id="refund-notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>{busy ? "Recording…" : "Record refund"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
