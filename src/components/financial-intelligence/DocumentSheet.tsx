import { useEffect, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { supabase } from "@/integrations/supabase/client";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { useArapDocument } from "@/hooks/useArap";
import { useFiAction } from "@/hooks/useFinancialIntelligence";
import { todayIso } from "@/lib/dateRanges";
import { centsToDecimalString, formatMoney, parseMoney, toCents, type Cents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";
import { ARAP_WORDS, docStatus, type ArapPayment } from "@/lib/arap";
import { DocumentForm } from "./DocumentForm";

const KIND: Record<ArapPayment["kind"], string> = { payment: "Payment", credit: "Credit or write-off", earlier: "Settled before an import" };

/** One invoice or bill: payments, bank transactions that may have paid it, corrections. */
export function DocumentSheet({ id, onClose, names }: { id: string | null; onClose: () => void; names: string[] }) {
  const q = useArapDocument(id);
  const d = q.data;
  const w = ARAP_WORDS[d?.kind ?? "invoice"];
  const action = useFiAction();
  const [editing, setEditing] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [reason, setReason] = useState("");
  const [pay, setPay] = useState({ amount: "", date: todayIso(), kind: "payment", note: "" });
  const open = toCents(d?.open);
  useEffect(() => { setEditing(false); setVoiding(false); setReason(""); }, [id]);
  useEffect(() => { setPay({ amount: centsToDecimalString(open), date: todayIso(), kind: "payment", note: "" }); }, [id, open]);
  const cents = parseMoney(pay.amount);
  const canPay = cents !== null && cents > 0 && cents <= open && !!pay.date;

  const add = (amount: Cents, extra: { p_paid_on?: string; p_kind?: string; p_bank_line_id?: string; p_note?: string }) => action.mutate({
    run: () => supabase.rpc("arap_add_payment", { p_document_id: d!.id, p_amount: centsToDecimalString(amount) as unknown as number, ...extra }),
    success: extra.p_kind === "credit" ? "Credit recorded" : "Payment recorded",
  });

  return (
    <Sheet open={!!id} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        {q.isError ? <div className="pt-8"><SheetTitle>Not available</SheetTitle><SheetDescription>{ledgerErrorMessage(q.error)}</SheetDescription></div>
          : !d ? <div className="space-y-4 pt-8"><SheetTitle className="sr-only">Loading</SheetTitle><Skeleton className="h-8 w-2/3" /><Skeleton className="h-48" /></div> : (
            <div className="space-y-6">
              <SheetHeader className="space-y-1 pr-6 text-left">
                <SheetTitle className="text-xl">{d.party}</SheetTitle>
                <SheetDescription>{w.doc === "bill" ? "Bill" : "Invoice"}{d.number ? ` ${d.number}` : ""} · {docStatus({ ...d, paid_on: null }, todayIso()).text}</SheetDescription>
              </SheetHeader>
              <dl className="grid grid-cols-2 gap-4 text-sm">
                {([["Amount", formatMoney(toCents(d.amount))], ["Still open", formatMoney(open)], ["Date", formatIsoDate(d.doc_date!)], ["Due", d.due_date ? formatIsoDate(d.due_date) : "Not given"]] as const).map(([l, v]) => (
                  <div key={l}><dt className="text-muted-foreground">{l}</dt><dd className="mt-0.5 font-medium tabular-nums">{v}</dd></div>
                ))}
                {d.memo && <div className="col-span-2"><dt className="text-muted-foreground">Note</dt><dd className="mt-0.5 whitespace-pre-line">{d.memo}</dd></div>}
                {d.void && <div className="col-span-2"><dt className="text-muted-foreground">Voided because</dt><dd className="mt-0.5">{d.void_reason}</dd></div>}
              </dl>

              {d.matches.length > 0 && (
                <section>
                  <h3 className="text-sm font-semibold">{d.kind === "invoice" ? "Deposits" : "Bank payments"} that may have paid this</h3>
                  <ul className="mt-2 divide-y rounded-lg border">
                    {d.matches.map((m) => {
                      const use = Math.min(open, toCents(m.available));
                      return (
                        <li key={m.bank_line_id} className="flex items-center justify-between gap-3 p-3 text-sm">
                          <div className="min-w-0"><p className="break-words">{m.label}</p>
                            <p className="text-xs text-muted-foreground">{formatIsoDate(m.line_date)} · {formatMoney(toCents(m.amount))} · {m.same_amount && m.same_name ? "Same amount and name" : m.same_amount ? "Same amount" : "Similar name"}</p></div>
                          {d.can_edit && <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => add(use, { p_bank_line_id: m.bank_line_id })}>Use {formatMoney(use)}</Button>}
                        </li>
                      );
                    })}
                  </ul>
                  <p className="mt-2 text-xs text-muted-foreground">Using one marks the {w.doc} as paid. The bank transaction and its category stay as they are.</p>
                </section>
              )}

              <section>
                <h3 className="text-sm font-semibold">Payments</h3>
                {d.payments.length === 0 ? <p className="mt-1 text-sm text-muted-foreground">None recorded.</p> : (
                  <ul className="mt-2 divide-y">
                    {d.payments.map((p) => (
                      <li key={p.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                        <div className="min-w-0"><p>{KIND[p.kind]}{p.kind !== "earlier" && <span className="text-muted-foreground"> · {formatIsoDate(p.paid_on)}</span>}</p>
                          {(p.bank_line || (p.note && p.kind !== "earlier")) && <p className="break-words text-xs text-muted-foreground">{[p.bank_line, p.kind !== "earlier" && p.note].filter(Boolean).join(" · ")}</p>}</div>
                        <span className="flex items-center gap-1 tabular-nums">{formatMoney(toCents(p.amount))}
                          {d.can_edit && !d.void && <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Remove ${KIND[p.kind].toLowerCase()} of ${formatMoney(toCents(p.amount))}`} disabled={action.isPending}
                            onClick={() => action.mutate({ run: () => supabase.rpc("arap_remove_payment", { p_payment_id: p.id }), success: "Removed" })}><Trash2 className="h-4 w-4" /></Button>}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {d.can_edit && open > 0 && (
                <form className="space-y-3 rounded-lg border p-4" onSubmit={(e) => { e.preventDefault(); if (canPay && !action.isPending) add(cents!, { p_paid_on: pay.date, p_kind: pay.kind, p_note: pay.note }); }}>
                  <h3 className="text-sm font-semibold">Record a payment or credit</h3>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1 sm:col-span-2"><Label className="text-xs">Type</Label>
                      <Select value={pay.kind} onValueChange={(v) => setPay({ ...pay, kind: v })}><SelectTrigger aria-label="Type"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value="payment">Payment {w.paid}</SelectItem><SelectItem value="credit">Credit or write-off</SelectItem></SelectContent></Select></div>
                    <div className="space-y-1"><Label htmlFor="pay-amount" className="text-xs">Amount</Label><Input id="pay-amount" inputMode="decimal" value={pay.amount} aria-invalid={cents === null || cents <= 0 || cents > open} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></div>
                    <div className="space-y-1"><Label htmlFor="pay-date" className="text-xs">Date</Label><Input id="pay-date" type="date" max={todayIso()} value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} /></div>
                  </div>
                  <Input aria-label="Payment note" placeholder="Note (optional)" maxLength={500} value={pay.note} onChange={(e) => setPay({ ...pay, note: e.target.value })} />
                  {cents !== null && cents > open && <p className="text-xs text-destructive">Only {formatMoney(open)} is still open.</p>}
                  <Button size="sm" type="submit" disabled={!canPay || action.isPending}>Record</Button>
                </form>
              )}

              {d.can_edit && !d.void && (
                <div className="space-y-3 border-t pt-4">
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => setEditing(true)}><Pencil className="mr-2 h-4 w-4" />Edit</Button>
                    <Button size="sm" variant="outline" onClick={() => setVoiding(true)}>Void</Button>
                  </div>
                  {voiding && (
                    <div className="space-y-2">
                      <Label htmlFor="void-reason">Why is this {w.doc} being voided?</Label>
                      <Input id="void-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                      <p className="text-xs text-muted-foreground">It stays on record but no longer counts. This can't be undone.</p>
                      <div className="flex gap-2">
                        <Button size="sm" variant="destructive" disabled={!reason.trim() || action.isPending}
                          onClick={() => action.mutate({ run: () => supabase.rpc("arap_void", { p_document_id: d.id, p_reason: reason }), success: "Voided" }, { onSuccess: onClose })}>Void {w.doc}</Button>
                        <Button size="sm" variant="outline" onClick={() => setVoiding(false)}>Cancel</Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              <DocumentForm open={editing} onClose={() => setEditing(false)} businessId={d.business_id} kind={d.kind} doc={d} names={names} />
            </div>
          )}
      </SheetContent>
    </Sheet>
  );
}
