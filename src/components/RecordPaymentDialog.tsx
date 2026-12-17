import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { centsToDecimalString, formatMoney, parseMoney } from "@/lib/money";
import { invoiceBalanceCents, todayISO } from "@/lib/invoices";
import { accountLabel, useInvoiceAccounts } from "@/components/invoices/useInvoiceAccounts";

interface RecordPaymentDialogProps {
  invoice: {
    id: string;
    invoice_number: string;
    amount: number;
    amount_paid: number | null;
  } | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
}

const METHODS = [
  ["check", "Check"],
  ["ach", "ACH / bank transfer"],
  ["credit_card", "Credit card"],
  ["debit_card", "Debit card"],
  ["cash", "Cash"],
  ["other", "Other"],
] as const;

const UNDEPOSITED = "undeposited";

/**
 * Records a payment against an invoice. The database posts Dr the chosen
 * account (or Undeposited Funds) / Cr Accounts Receivable, refuses more than
 * the balance, and updates the invoice's paid amount and status.
 */
const RecordPaymentDialog = ({ invoice, open, onOpenChange, onSuccess }: RecordPaymentDialogProps) => {
  const { firmId } = useAuth();
  const { toast } = useToast();
  const accounts = useInvoiceAccounts();
  const [loading, setLoading] = useState(false);
  const remaining = invoice ? invoiceBalanceCents(invoice) : 0;
  const blank = () => ({
    payment_date: todayISO(),
    amount: centsToDecimalString(Math.max(remaining, 0)),
    payment_method: "check",
    reference: "",
    deposit_account_id: UNDEPOSITED,
    notes: "",
  });
  const [form, setForm] = useState(blank);

  useEffect(() => {
    if (open) setForm(blank());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, invoice?.id]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!invoice || !firmId) return;
    const cents = parseMoney(form.amount);
    if (cents === null || cents <= 0) {
      toast({ title: "Invalid amount", description: "Enter the amount received.", variant: "destructive" });
      return;
    }
    if (cents > remaining) {
      toast({ title: "Amount too large", description: `The balance is ${formatMoney(remaining)}.`, variant: "destructive" });
      return;
    }
    setLoading(true);
    try {
      const { data: payment, error } = await supabase
        .from("invoice_payments")
        .insert({
          invoice_id: invoice.id,
          user_id: firmId,
          payment_date: form.payment_date,
          amount: Number(centsToDecimalString(cents)),
          payment_method: form.payment_method,
          reference: form.reference.trim() || null,
          deposit_account_id: form.deposit_account_id === UNDEPOSITED ? null : form.deposit_account_id,
          notes: form.notes.trim() || null,
        })
        .select("id")
        .single();
      if (error) throw error;

      supabase.functions
        .invoke("trigger-payment-workflow", { body: { paymentId: payment.id, invoiceId: invoice.id, userId: firmId } })
        .catch((err) => console.error("Error triggering payment workflow:", err));

      toast({
        title: "Payment recorded",
        description: cents === remaining ? `Invoice ${invoice.invoice_number} is paid.` : `${formatMoney(remaining - cents)} still owed.`,
      });
      onSuccess();
      onOpenChange(false);
    } catch (error) {
      toast({ title: "Payment not recorded", description: ledgerErrorMessage(error), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  const deposit = (accounts.data?.deposit ?? []).filter((a) => a.system_key !== "undeposited_funds");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Record payment</DialogTitle>
          {invoice && (
            <DialogDescription>
              Invoice {invoice.invoice_number}: total {formatMoney(Math.round(Number(invoice.amount) * 100))}, paid{" "}
              {formatMoney(Math.round(Number(invoice.amount_paid ?? 0) * 100))}, balance{" "}
              <span className="font-semibold text-foreground">{formatMoney(remaining)}</span>
            </DialogDescription>
          )}
        </DialogHeader>

        {invoice && (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="payment_date">Payment date</Label>
                <Input id="payment_date" type="date" value={form.payment_date} required
                  onChange={(e) => setForm({ ...form, payment_date: e.target.value })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="payment_amount">Amount</Label>
                <Input id="payment_amount" inputMode="decimal" value={form.amount} required
                  onChange={(e) => setForm({ ...form, amount: e.target.value })} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Method</Label>
                <Select value={form.payment_method} onValueChange={(v) => setForm({ ...form, payment_method: v })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {METHODS.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="payment_reference">Reference</Label>
                <Input id="payment_reference" placeholder="Check no., transaction ID" value={form.reference}
                  onChange={(e) => setForm({ ...form, reference: e.target.value })} />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Deposit to</Label>
              <Select value={form.deposit_account_id} onValueChange={(v) => setForm({ ...form, deposit_account_id: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={UNDEPOSITED}>Undeposited Funds</SelectItem>
                  {deposit.map((a) => <SelectItem key={a.id} value={a.id}>{accountLabel(a)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="payment_notes">Notes</Label>
              <Textarea id="payment_notes" rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={loading || remaining <= 0}>{loading ? "Recording…" : "Record payment"}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default RecordPaymentDialog;
