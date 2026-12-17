import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { centsToDecimalString, formatMoney, parseMoney, type Cents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";
import { statementProblem, type AccountKind } from "@/lib/reconciliation";

export interface StatementValues { periodEnd: string; endingBalance: Cents; periodStart: string | null }

/** Statement date and ending balance, to start a reconciliation or correct one. */
export function StatementDialog({
  open, onOpenChange, accountName, kind, lastReconciled, beginning, initial, saving, mode, onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountName: string;
  kind: AccountKind;
  lastReconciled: string | null;
  beginning: Cents;
  initial: { periodEnd: string; endingBalance: Cents | null; periodStart: string | null };
  saving: boolean;
  mode: "start" | "edit";
  onSubmit: (v: StatementValues) => void;
}) {
  const [end, setEnd] = useState(initial.periodEnd);
  const [start, setStart] = useState(initial.periodStart ?? "");
  const [balance, setBalance] = useState(initial.endingBalance === null ? "" : centsToDecimalString(initial.endingBalance));
  useEffect(() => {
    if (!open) return;
    setEnd(initial.periodEnd);
    setStart(initial.periodStart ?? "");
    setBalance(initial.endingBalance === null ? "" : centsToDecimalString(initial.endingBalance));
  }, [open, initial.periodEnd, initial.periodStart, initial.endingBalance]);

  const cents = balance.trim() === "" ? null : parseMoney(balance);
  const problem = statementProblem({ periodEnd: end, endingBalance: cents, periodStart: start }, lastReconciled);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (problem || cents === null) return;
    onSubmit({ periodEnd: end, endingBalance: cents, periodStart: start || null });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{mode === "start" ? `Reconcile ${accountName}` : "Edit statement info"}</DialogTitle>
          <DialogDescription>
            Enter the figures from the {kind === "card" ? "card" : "bank"} statement.
            {lastReconciled
              ? ` Last reconciled through ${formatIsoDate(lastReconciled)}; this statement starts from ${formatMoney(beginning, { parentheses: true })}.`
              : " This is the first reconciliation of this account, so it starts from $0.00 — tick the opening balance along with the statement's transactions."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="st-start">Statement start date <span className="text-muted-foreground">(optional)</span></Label>
              <Input id="st-start" type="date" value={start} onChange={(e) => setStart(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="st-end">Statement ending date</Label>
              <Input id="st-end" type="date" value={end} required onChange={(e) => setEnd(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="st-bal">{kind === "card" ? "Ending balance owed" : "Ending balance"}</Label>
            <Input id="st-bal" inputMode="decimal" placeholder="0.00" value={balance} autoFocus required
              onChange={(e) => setBalance(e.target.value)} />
            {kind === "card" && <p className="text-xs text-muted-foreground">Enter what the statement says is owed (a credit balance is negative).</p>}
          </div>
          {problem && (end || balance) && <p className="text-sm text-destructive">{problem}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={saving || !!problem}>
              {saving ? "Saving…" : mode === "start" ? "Start reconciling" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
