import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { useFiAction } from "@/hooks/useFinancialIntelligence";
import { todayIso } from "@/lib/dateRanges";
import { centsToDecimalString, parseMoney, toCents } from "@/lib/money";
import { ARAP_WORDS, type ArapDetail, type ArapKind } from "@/lib/arap";

/** Adds an invoice or bill, or corrects one. */
export function DocumentForm({ open, onClose, businessId, kind, doc, names }: {
  open: boolean; onClose: () => void; businessId: string; kind: ArapKind; doc?: ArapDetail; names: string[];
}) {
  const w = ARAP_WORDS[kind];
  const action = useFiAction();
  const [f, setF] = useState({ party: "", number: "", date: "", due: "", amount: "", memo: "" });
  useEffect(() => {
    if (open) setF({
      party: doc?.party ?? "", number: doc?.number ?? "", date: doc?.doc_date ?? todayIso(), due: doc?.due_date ?? "",
      amount: doc ? centsToDecimalString(toCents(doc.amount)) : "", memo: doc?.memo ?? "",
    });
  }, [open, doc]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const cents = parseMoney(f.amount);
  const lateFirst = !!f.due && !!f.date && f.due < f.date;
  const valid = f.party.trim() && f.date && cents !== null && cents > 0 && !lateFirst;
  const save = () => action.mutate({
    run: () => supabase.rpc("arap_save", {
      p_business_id: businessId, p_kind: kind, p_party: f.party, p_number: f.number, p_doc_date: f.date, p_due_date: f.due || null,
      p_amount: centsToDecimalString(cents!) as unknown as number, p_memo: f.memo, ...(doc ? { p_document_id: doc.id } : {}),
    }),
    success: doc ? "Changes saved" : `${w.doc === "bill" ? "Bill" : "Invoice"} added`,
  }, { onSuccess: onClose });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{doc ? `Edit ${w.doc}` : `Add ${w.doc}`}</DialogTitle>
          <DialogDescription>This is for tracking only. It doesn't post anything to the books.</DialogDescription>
        </DialogHeader>
        <form id="arap-form" className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (valid && !action.isPending) save(); }}>
          <div className="space-y-1 sm:col-span-2"><Label htmlFor="arap-party">{kind === "invoice" ? "Customer" : "Vendor"}</Label>
            <Input id="arap-party" list="arap-names" value={f.party} maxLength={200} onChange={set("party")} autoComplete="off" />
            <datalist id="arap-names">{names.map((n) => <option key={n} value={n} />)}</datalist></div>
          <div className="space-y-1"><Label htmlFor="arap-number">Number (optional)</Label><Input id="arap-number" value={f.number} maxLength={60} onChange={set("number")} /></div>
          <div className="space-y-1"><Label htmlFor="arap-amount">Amount</Label><Input id="arap-amount" inputMode="decimal" value={f.amount} onChange={set("amount")} placeholder="0.00" aria-invalid={!!f.amount && (cents === null || cents <= 0)} /></div>
          <div className="space-y-1"><Label htmlFor="arap-date">{kind === "invoice" ? "Invoice date" : "Bill date"}</Label><Input id="arap-date" type="date" value={f.date} onChange={set("date")} /></div>
          <div className="space-y-1"><Label htmlFor="arap-due">Due date</Label><Input id="arap-due" type="date" value={f.due} onChange={set("due")} aria-invalid={lateFirst} />
            {lateFirst ? <p className="text-xs text-destructive">The due date is before the {w.doc} date.</p> : <p className="text-xs text-muted-foreground">Without one it's never counted as overdue.</p>}</div>
          <div className="space-y-1 sm:col-span-2"><Label htmlFor="arap-memo">Note (optional)</Label><Textarea id="arap-memo" rows={2} maxLength={1000} value={f.memo} onChange={set("memo")} /></div>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="arap-form" disabled={!valid || action.isPending}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
