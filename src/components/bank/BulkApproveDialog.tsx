import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCheck, ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { approveInBatches, groupForBulk, type BulkLine } from "@/lib/bulkApprove";
import { reasonCounts, type ApproveResult } from "@/lib/consolidatedImport";
import { formatMoney, toCents } from "@/lib/money";
import { supabase } from "@/integrations/supabase/client";
import { accountLabel, type PickerAccount } from "./AccountPicker";

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  booksName: string;
  accounts: PickerAccount[];
  /** Every line under review that fits the page's filters. */
  loadLines: () => Promise<BulkLine[]>;
  filtered: boolean;
  onApproved: () => Promise<void>;
}

/** Approve lines under review by category, choosing one bank account for those that have none. */
export function BulkApproveDialog({ open, onOpenChange, booksName, accounts, loadLines, filtered, onApproved }: Props) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState<string | null>(null);
  const [bank, setBank] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
  const [result, setResult] = useState<ApproveResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const banks = useMemo(() => accounts.filter((a) => a.is_bank_account && a.is_active), [accounts]);
  const byId = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const linesQ = useQuery({ queryKey: ["bulk-approve-lines", open], enabled: open, queryFn: loadLines, gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false });
  const { groups, noCategory, pendingInFile } = useMemo(() => groupForBulk(linesQ.data ?? []), [linesQ.data]);

  useEffect(() => {
    if (!open) return;
    setPicked(new Set()); setShown(null); setBank(null); setProgress(null); setResult(null); setError(null);
  }, [open]);

  const chosen = groups.flatMap((g) => g.lines).filter((l) => picked.has(l.id));
  const needBank = chosen.filter((l) => !l.bank_account_id).length;
  const busy = progress !== null;

  const toggle = (ids: string[], on: boolean) => setPicked((cur) => {
    const n = new Set(cur);
    ids.forEach((id) => (on ? n.add(id) : n.delete(id)));
    return n;
  });

  const approve = async () => {
    setError(null);
    setProgress({ done: 0, of: chosen.length });
    try {
      setResult(await approveInBatches(supabase, chosen.map((l) => l.id), bank, (done) => setProgress({ done, of: chosen.length })));
    } catch (e) {
      const partial = (e as { partial?: ApproveResult }).partial;
      setError(`Approving stopped: ${ledgerErrorMessage(e)} ${partial?.approved ?? 0} were posted before that.`);
      setResult(partial ?? { approved: 0, skipped: [] });
    } finally {
      setProgress(null);
      await onApproved();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-w-3xl max-h-[90vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Approve by category</DialogTitle>
          <DialogDescription>
            {booksName}: choose the categories that are right. Each transaction is posted to the books with its own category.
          </DialogDescription>
        </DialogHeader>

        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}

        {result ? (
          <div className="space-y-3 text-sm">
            <p className="text-base font-medium">{result.approved.toLocaleString()} transaction{result.approved === 1 ? "" : "s"} approved and posted to the books.</p>
            {result.skipped.length > 0 && (
              <div>
                <p>{result.skipped.length.toLocaleString()} left for review:</p>
                <ul className="list-disc pl-5">{reasonCounts(result.skipped).map(([reason, n]) => <li key={reason}>{n} {reason}</li>)}</ul>
              </div>
            )}
            <DialogFooter><Button onClick={() => onOpenChange(false)}>Done</Button></DialogFooter>
          </div>
        ) : linesQ.isLoading ? (
          <div className="space-y-2">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
        ) : linesQ.error ? (
          <Alert variant="destructive"><AlertDescription>{ledgerErrorMessage(linesQ.error)}</AlertDescription></Alert>
        ) : (
          <>
            {filtered && <p className="text-sm text-muted-foreground">Only transactions that fit the page's filters are listed.</p>}
            <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
              {groups.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">No transactions with a category are waiting for review.</p>}
              {groups.map((g) => {
                const ids = g.lines.map((l) => l.id);
                const n = ids.filter((id) => picked.has(id)).length;
                const account = byId.get(g.key);
                const name = g.key === "split" ? "Split between categories" : accountLabel(account) || "Unknown category";
                const isOpen = shown === g.key;
                return (
                  <div key={g.key} className="border-b last:border-b-0">
                    <div className="flex items-center gap-3 p-3 text-sm">
                      <Checkbox aria-label={`Select ${name}`} disabled={busy} checked={n === 0 ? false : n === ids.length ? true : "indeterminate"}
                        onCheckedChange={() => toggle(ids, n < ids.length)} />
                      <button type="button" className="flex min-w-0 flex-1 items-center gap-1 text-left" aria-expanded={isOpen}
                        onClick={() => setShown(isOpen ? null : g.key)}>
                        {isOpen ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
                        <span className="min-w-0">
                          <span className="block truncate font-medium">{name}</span>
                          <span className="block text-xs text-muted-foreground">
                            {n > 0 && n < ids.length ? `${n} of ` : ""}{ids.length.toLocaleString()} transaction{ids.length === 1 ? "" : "s"}
                            {account?.is_bank_account && " · posts as a transfer to this account"}
                          </span>
                        </span>
                      </button>
                      <span className="text-right font-mono text-xs">
                        {g.outCents > 0 && <span className="block">{formatMoney(g.outCents)} out</span>}
                        {g.inCents > 0 && <span className="block text-success">{formatMoney(g.inCents)} in</span>}
                      </span>
                    </div>
                    {isOpen && (
                      <ul className="max-h-72 overflow-y-auto border-t bg-muted/30 px-3 py-1 text-xs">
                        {g.lines.map((l) => (
                          <li key={l.id}>
                            <label className="flex cursor-pointer items-center gap-3 py-1.5">
                              <Checkbox disabled={busy} checked={picked.has(l.id)} onCheckedChange={(v) => toggle([l.id], v === true)} />
                              <span className="w-20 shrink-0">{l.txn_date}</span>
                              <span className="min-w-0 flex-1 truncate" title={l.description}>{l.description}</span>
                              <span className="shrink-0 font-mono">{l.direction === "in" ? "+" : "−"}{formatMoney(toCents(l.amount))}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>Open a category to see its transactions. Untick anything personal or in the wrong category; it stays for review.</p>
              {noCategory > 0 && <p>{noCategory.toLocaleString()} more {noCategory === 1 ? "has" : "have"} no category yet.</p>}
              {pendingInFile > 0 && <p>{pendingInFile.toLocaleString()} more {pendingInFile === 1 ? "is" : "are"} marked not approved in the imported file, so approve {pendingInFile === 1 ? "it" : "them"} from the list.</p>}
            </div>
            {needBank > 0 && (
              <div className="space-y-1">
                <Label>Bank account for the {needBank.toLocaleString()} without one</Label>
                {banks.length === 0 ? <p className="text-sm text-destructive">Add the client's bank account on the Bank accounts page first.</p> : (
                  <Select value={bank ?? ""} onValueChange={setBank} disabled={busy}>
                    <SelectTrigger aria-label="Bank account for transactions without one"><SelectValue placeholder="Choose the account these transactions came from" /></SelectTrigger>
                    <SelectContent>{banks.map((a) => <SelectItem key={a.id} value={a.id}>{accountLabel(a)}</SelectItem>)}</SelectContent>
                  </Select>
                )}
              </div>
            )}
            {progress && (
              <div className="space-y-1" role="status">
                <Progress value={(progress.done / progress.of) * 100} />
                <p className="text-xs text-muted-foreground">Checked {progress.done.toLocaleString()} of {progress.of.toLocaleString()}. Keep this page open.</p>
              </div>
            )}
            <DialogFooter className="gap-2 sm:justify-between">
              <Button variant="ghost" disabled={busy || !groups.length}
                onClick={() => (picked.size ? setPicked(new Set()) : toggle(groups.flatMap((g) => g.lines.map((l) => l.id)), true))}>
                {picked.size ? "Clear all" : "Select all categories"}
              </Button>
              <Button onClick={approve} disabled={busy || !chosen.length || (needBank > 0 && !bank)}>
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <CheckCheck className="mr-2 h-4 w-4" />}
                Approve {chosen.length.toLocaleString()} transaction{chosen.length === 1 ? "" : "s"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
