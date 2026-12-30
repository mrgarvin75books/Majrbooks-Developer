import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCheck, ChevronDown, ChevronRight, Landmark, Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { approveInBatches, groupForBulk, setBankInBatches, type BulkLine, type BulkResult } from "@/lib/bulkApprove";
import { reasonCounts } from "@/lib/consolidatedImport";
import { formatMoney, toCents } from "@/lib/money";
import { supabase } from "@/integrations/supabase/client";
import { accountLabel, type PickerAccount } from "./AccountPicker";

interface Props {
  /** Approve lines, only set their bank account, or closed. */
  mode: "approve" | "bank" | null;
  onOpenChange: (o: boolean) => void;
  booksName: string;
  accounts: PickerAccount[];
  /** Every line under review that fits the page's filters. */
  loadLines: () => Promise<BulkLine[]>;
  /** Lines picked on the page: only these are listed, already ticked. */
  preselected: BulkLine[] | null;
  filtered: boolean;
  onChanged: () => Promise<void>;
}

/** Works on lines under review by category: approve them, or only set their bank account. */
export function BulkLinesDialog({ mode, onOpenChange, booksName, accounts, loadLines, preselected, filtered, onChanged }: Props) {
  const open = mode !== null;
  // Kept while the dialog closes, so its words don't change on the way out.
  const [bankOnly, setBankOnly] = useState(false);
  const [replace, setReplace] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState<string | null>(null);
  const [bank, setBank] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
  const [result, setResult] = useState<BulkResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const banks = useMemo(() => accounts.filter((a) => a.is_bank_account && a.is_active), [accounts]);
  const byId = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const linesQ = useQuery({ queryKey: ["bulk-approve-lines", open], enabled: open, queryFn: async () => preselected ?? loadLines(), gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false });
  const withBank = bankOnly ? (linesQ.data ?? []).filter((l) => l.bank_account_id).length : 0;
  const { groups, noCategory, pendingInFile } = useMemo(
    () => groupForBulk((linesQ.data ?? []).filter((l) => !bankOnly || replace || !l.bank_account_id), bankOnly), [linesQ.data, bankOnly, replace]);

  useEffect(() => {
    if (!mode) return;
    setBankOnly(mode === "bank"); setReplace(preselected !== null);
    setPicked(new Set(preselected?.map((l) => l.id))); setShown(null); setBank(null); setProgress(null); setResult(null); setError(null);
  }, [mode, preselected]);

  const chosen = groups.flatMap((g) => g.lines).filter((l) => picked.has(l.id));
  const needBank = bankOnly ? chosen.length : chosen.filter((l) => !l.bank_account_id).length;
  const busy = progress !== null;

  const toggle = (ids: string[], on: boolean) => setPicked((cur) => {
    const n = new Set(cur);
    ids.forEach((id) => (on ? n.add(id) : n.delete(id)));
    return n;
  });

  const run = async () => {
    setError(null);
    setProgress({ done: 0, of: chosen.length });
    try {
      const ids = chosen.map((l) => l.id), onProgress = (done: number) => setProgress({ done, of: ids.length });
      setResult(bankOnly ? await setBankInBatches(supabase, ids, bank!, onProgress) : await approveInBatches(supabase, ids, bank, onProgress));
    } catch (e) {
      const partial = (e as { partial?: BulkResult }).partial;
      setError(`${bankOnly ? "Saving" : "Approving"} stopped: ${ledgerErrorMessage(e)} ${partial?.changed ?? 0} were done before that.`);
      setResult(partial ?? { changed: 0, skipped: [] });
    } finally {
      setProgress(null);
      await onChanged();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-w-3xl max-h-[90vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>{bankOnly ? "Set bank account" : "Approve by category"}</DialogTitle>
          <DialogDescription>
            {booksName}: {bankOnly
              ? "choose the transactions and the bank account they belong to. Nothing is approved, and categories stay the same."
              : "choose the categories that are right. Each transaction is posted to the books with its own category."}
          </DialogDescription>
        </DialogHeader>

        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}

        {result ? (
          <div className="space-y-3 text-sm">
            <p className="text-base font-medium">{result.changed.toLocaleString()} transaction{result.changed === 1 ? "" : "s"} {bankOnly ? `now in ${byId.get(bank ?? "")?.name ?? "the bank account"}. They are still for review.` : "approved and posted to the books."}</p>
            {result.skipped.length > 0 && (
              <div>
                <p>{result.skipped.length.toLocaleString()} {bankOnly ? "not changed" : "left for review"}:</p>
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
            {withBank > 0 && !preselected && (
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox checked={replace} disabled={busy} onCheckedChange={(v) => { setReplace(v === true); setPicked(new Set()); }} />
                Also list the {withBank.toLocaleString()} that already {withBank === 1 ? "has" : "have"} a bank account, to change it
              </label>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
              {groups.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">{bankOnly ? "Every transaction for review already has a bank account." : "No transactions with a category are waiting for review."}</p>}
              {groups.map((g) => {
                const ids = g.lines.map((l) => l.id);
                const n = ids.filter((id) => picked.has(id)).length;
                const account = byId.get(g.key);
                const name = g.key === "split" ? "Split between categories" : g.key === "none" ? "No category yet" : accountLabel(account) || "Unknown category";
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
                            {!bankOnly && account?.is_bank_account && " · posts as a transfer to this account"}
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
              <p>Open a category to see its transactions. {bankOnly ? "Untick any from another bank account." : "Untick anything personal or in the wrong category; it stays for review."}</p>
              {noCategory > 0 && <p>{noCategory.toLocaleString()} more {noCategory === 1 ? "has" : "have"} no category yet.</p>}
              {pendingInFile > 0 && <p>{pendingInFile.toLocaleString()} more {pendingInFile === 1 ? "is" : "are"} marked not approved in the imported file, so approve {pendingInFile === 1 ? "it" : "them"} from the list.</p>}
            </div>
            {(needBank > 0 || bankOnly) && (
              <div className="space-y-1">
                <Label>{bankOnly ? "Bank account" : `Bank account for the ${needBank.toLocaleString()} without one`}</Label>
                {banks.length === 0 ? <p className="text-sm text-destructive">Add the client's bank account on the Bank accounts page first.</p> : (
                  <Select value={bank ?? ""} onValueChange={setBank} disabled={busy}>
                    <SelectTrigger aria-label="Bank account for these transactions"><SelectValue placeholder="Choose the account these transactions came from" /></SelectTrigger>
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
              <Button onClick={run} disabled={busy || !chosen.length || (needBank > 0 && !bank)}>
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : bankOnly ? <Landmark className="mr-2 h-4 w-4" /> : <CheckCheck className="mr-2 h-4 w-4" />}
                {bankOnly ? "Set account for" : "Approve"} {chosen.length.toLocaleString()} transaction{chosen.length === 1 ? "" : "s"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
