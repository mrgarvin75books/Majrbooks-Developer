import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Pencil, Search, Trash2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AccountPicker, type PickerAccount } from "@/components/bank/AccountPicker";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { centsToDecimalString, formatMoney, toCents, type Cents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";
import {
  accountKind, filterLines, kindLabels, lineLabel, reconPeriodText, reconTotals, summaryTotals,
  type LineFilter, type ReconLine, type ReconSummary,
} from "@/lib/reconciliation";
import { cn } from "@/lib/utils";
import { reconKeys } from "./useReconciliation";
import { StatementDialog, type StatementValues } from "./StatementDialog";

type Side = "all" | "increases" | "decreases";

/** The reconcile worksheet: tick what is on the statement until the difference is 0.00. */
export function ReconcileWorkspace({ summary, lines, lastReconciled, onDone, onDiscarded }: {
  summary: ReconSummary;
  lines: ReconLine[];
  /** End date of the account's last completed reconciliation. */
  lastReconciled: string | null;
  onDone: () => void;
  onDiscarded: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const kind = accountKind(summary.account_class);
  const lab = kindLabels(kind);
  const server = summaryTotals(summary);

  // Local ticks so the totals move as soon as a box is ticked; writes are
  // queued and sent in order. The server stays the authority.
  const [cleared, setCleared] = useState<Set<string>>(() => new Set(lines.filter((l) => l.cleared).map((l) => l.line_id)));
  const pending = useRef(0);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (pending.current === 0) setCleared(new Set(lines.filter((l) => l.cleared).map((l) => l.line_id)));
  }, [lines]);

  const refresh = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: reconKeys.summary(summary.id) }),
      queryClient.invalidateQueries({ queryKey: reconKeys.lines(summary.id) }),
    ]);
  }, [queryClient, summary.id]);

  const send = useCallback((ids: string[], on: boolean) => {
    if (ids.length === 0) return;
    setCleared((prev) => {
      const next = new Set(prev);
      for (const id of ids) { if (on) next.add(id); else next.delete(id); }
      return next;
    });
    pending.current++;
    setBusy(true);
    chain.current = chain.current.then(async () => {
      const { error } = await supabase.rpc("set_reconciliation_lines", {
        p_reconciliation_id: summary.id, p_line_ids: ids, p_cleared: on,
      });
      pending.current--;
      if (error) {
        toast({ title: "Couldn't save that tick", description: ledgerErrorMessage(error), variant: "destructive" });
      }
      if (pending.current === 0) {
        setBusy(false);
        await refresh();
      }
    });
  }, [summary.id, toast, refresh]);

  const totals = reconTotals(server.beginning, server.ending, lines, cleared);
  const ties = totals.difference === 0;

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<LineFilter>("all");
  const [side, setSide] = useState<Side>("all");
  const visible = useMemo(() => filterLines(lines, search, filter, cleared)
    .filter((l) => side === "all" || (side === "increases") === (toCents(l.amount) >= 0)), [lines, search, filter, cleared, side]);
  const allVisibleTicked = visible.length > 0 && visible.every((l) => cleared.has(l.line_id));

  // Statement info
  const [editOpen, setEditOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const saveStatement = async (v: StatementValues) => {
    setSaving(true);
    await chain.current;
    const { error } = await supabase.rpc("update_reconciliation", {
      p_reconciliation_id: summary.id, p_period_end: v.periodEnd,
      p_statement_ending_balance: Number(centsToDecimalString(v.endingBalance)), p_period_start: v.periodStart,
    });
    setSaving(false);
    if (error) { toast({ title: "Couldn't save the statement", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
    setEditOpen(false);
    await refresh();
  };

  // Finish
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [adjustAccount, setAdjustAccount] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const accountsQuery = useQuery({
    queryKey: ["coa-picker", summary.business_id],
    enabled: adjustOpen,
    queryFn: async (): Promise<PickerAccount[]> => {
      const { data, error } = await supabase.from("chart_of_accounts")
        .select("id, name, account_number, account_class, is_bank_account, is_active")
        .eq("business_id", summary.business_id);
      if (error) throw error;
      return (data ?? []) as PickerAccount[];
    },
  });

  const finish = async (withAdjustment: boolean) => {
    setFinishing(true);
    await chain.current;
    const { error } = await supabase.rpc("complete_reconciliation", {
      p_reconciliation_id: summary.id,
      p_adjustment_reason: withAdjustment ? reason.trim() : null,
      p_adjustment_account_id: withAdjustment ? adjustAccount : null,
    });
    setFinishing(false);
    if (error) {
      await refresh();
      toast({ title: "Not reconciled", description: ledgerErrorMessage(error), variant: "destructive" });
      return;
    }
    setAdjustOpen(false);
    toast({ title: "Reconciled", description: `${summary.account_name} is reconciled through ${formatIsoDate(summary.period_end)}.` });
    onDone();
  };

  // Discard
  const [discardOpen, setDiscardOpen] = useState(false);
  const discard = async () => {
    await chain.current;
    const { error } = await supabase.rpc("delete_reconciliation", { p_reconciliation_id: summary.id });
    if (error) { toast({ title: "Couldn't discard", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
    toast({ title: "Reconciliation discarded" });
    onDiscarded();
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardContent className="pt-6 space-y-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div>
              <h2 className="text-xl font-semibold">{summary.account_name}</h2>
              <p className="text-sm text-muted-foreground">{reconPeriodText(summary)}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => setEditOpen(true)}><Pencil className="h-4 w-4 mr-2" />Edit statement info</Button>
              <Button variant="outline" size="sm" onClick={() => setDiscardOpen(true)}><Trash2 className="h-4 w-4 mr-2" />Discard</Button>
              <Button size="sm" disabled={finishing || busy}
                onClick={() => (ties ? finish(false) : setAdjustOpen(true))}>
                <CheckCircle2 className="h-4 w-4 mr-2" />{ties ? "Finish now" : "Finish with adjustment…"}
              </Button>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Figure label={kind === "card" ? "Statement ending balance owed" : "Statement ending balance"} value={totals.ending} />
            <Figure label="Cleared balance" value={totals.clearedBalance} />
            <Figure label="Difference" value={totals.difference} strong ok={ties} />
            <div className="rounded-md border p-3 text-sm space-y-0.5" aria-label="How the cleared balance is worked out">
              <Row label="Beginning balance" value={totals.beginning} />
              <Row label={`${lab.increases} (${lines.filter((l) => cleared.has(l.line_id) && toCents(l.amount) >= 0).length})`} value={totals.clearedIncreases} sign="+" />
              <Row label={`${lab.decreases} (${lines.filter((l) => cleared.has(l.line_id) && toCents(l.amount) < 0).length})`} value={totals.clearedDecreases} sign="−" />
            </div>
          </div>
          {busy && <p className="text-xs text-muted-foreground" role="status">Saving…</p>}
          {!lastReconciled && lines.some((l) => l.source_type === "opening_balance" && !cleared.has(l.line_id)) && (
            <Alert>
              <AlertDescription>
                First reconciliation of this account: it starts from $0.00. Tick the opening balance if the statement's
                beginning balance includes it.
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="space-y-3">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <CardTitle className="text-base">Transactions through {formatIsoDate(summary.period_end)}</CardTitle>
            <Tabs value={side} onValueChange={(v) => setSide(v as Side)}>
              <TabsList>
                <TabsTrigger value="all">All</TabsTrigger>
                <TabsTrigger value="decreases">Payments</TabsTrigger>
                <TabsTrigger value="increases">{kind === "card" ? "Charges" : "Deposits"}</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input className="pl-8" placeholder="Search description, entry number or amount" value={search}
                onChange={(e) => setSearch(e.target.value)} aria-label="Search transactions" />
            </div>
            <Tabs value={filter} onValueChange={(v) => setFilter(v as LineFilter)}>
              <TabsList>
                <TabsTrigger value="all">Everything</TabsTrigger>
                <TabsTrigger value="uncleared">Not ticked</TabsTrigger>
                <TabsTrigger value="cleared">Ticked</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
        </CardHeader>
        <CardContent>
          {lines.length === 0 ? (
            <p className="py-10 text-center text-muted-foreground">
              No transactions in the books for this account up to {formatIsoDate(summary.period_end)}.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <Checkbox checked={allVisibleTicked} aria-label="Tick all shown"
                        onCheckedChange={(v) => send(visible.filter((l) => cleared.has(l.line_id) !== !!v).map((l) => l.line_id), !!v)} />
                    </TableHead>
                    <TableHead className="w-28">Date</TableHead>
                    <TableHead className="w-28">Entry</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead className="text-right w-32">{lab.decrease}</TableHead>
                    <TableHead className="text-right w-32">{lab.increase}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((l) => {
                    const amt = toCents(l.amount);
                    const on = cleared.has(l.line_id);
                    return (
                      <TableRow key={l.line_id} className={cn("cursor-pointer", on && "bg-primary/5")}
                        onClick={() => send([l.line_id], !on)}>
                        <TableCell onClick={(e) => e.stopPropagation()}>
                          <Checkbox checked={on} aria-label={`Tick ${lineLabel(l)} ${formatMoney(Math.abs(amt))}`}
                            onCheckedChange={(v) => send([l.line_id], !!v)} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap">{formatIsoDate(l.entry_date)}</TableCell>
                        <TableCell className="font-mono text-xs">{l.entry_number ?? ""}</TableCell>
                        <TableCell>{lineLabel(l)}</TableCell>
                        <TableCell className="text-right tabular-nums">{amt < 0 ? formatMoney(-amt) : ""}</TableCell>
                        <TableCell className="text-right tabular-nums">{amt >= 0 ? formatMoney(amt) : ""}</TableCell>
                      </TableRow>
                    );
                  })}
                  {visible.length === 0 && (
                    <TableRow><TableCell colSpan={6} className="py-8 text-center text-muted-foreground">Nothing matches.</TableCell></TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <StatementDialog
        open={editOpen} onOpenChange={setEditOpen} mode="edit" saving={saving}
        accountName={summary.account_name} kind={kind}
        lastReconciled={lastReconciled}
        beginning={server.beginning}
        initial={{ periodEnd: summary.period_end.slice(0, 10), endingBalance: server.ending, periodStart: summary.period_start?.slice(0, 10) ?? null }}
        onSubmit={saveStatement}
      />

      <Dialog open={adjustOpen} onOpenChange={setAdjustOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>The difference isn't zero</DialogTitle>
            <DialogDescription>
              The statement and the cleared transactions are {formatMoney(Math.abs(totals.difference))} apart.
              Go back and look for a missing or mistyped transaction. If it can't be found, you can post an
              adjustment of {formatMoney(totals.difference, { parentheses: true })} dated {formatIsoDate(summary.period_end)} so
              the account reconciles. The reason is kept with the reconciliation and in the audit log.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="adj-reason">Reason for the adjustment</Label>
              <Textarea id="adj-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Bank fee not on the statement detail; difference under review" />
            </div>
            <div className="space-y-1.5">
              <Label>Post the adjustment to</Label>
              <AccountPicker accounts={accountsQuery.data ?? []} value={adjustAccount} onChange={setAdjustAccount}
                excludeId={summary.account_id} allowClear placeholder="Reconciliation Discrepancies (created if needed)"
                aria-label="Adjustment account" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdjustOpen(false)}>Go back</Button>
            <Button disabled={finishing || reason.trim() === ""} onClick={() => finish(true)}>
              {finishing ? "Posting…" : "Post adjustment and finish"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard this reconciliation?</AlertDialogTitle>
            <AlertDialogDescription>
              Your ticks for the statement ending {formatIsoDate(summary.period_end)} are removed. Nothing in the books changes.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={discard}>Discard</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function Figure({ label, value, strong, ok }: { label: string; value: Cents; strong?: boolean; ok?: boolean }) {
  return (
    <div className={cn("rounded-md border p-3", strong && (ok ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30" : "border-destructive/60"))}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("text-2xl font-bold tabular-nums", strong && !ok && "text-destructive", strong && ok && "text-emerald-700 dark:text-emerald-400")}
        data-testid={strong ? "difference" : undefined}>
        {formatMoney(value, { parentheses: true })}
      </div>
    </div>
  );
}

function Row({ label, value, sign }: { label: string; value: Cents; sign?: string }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-muted-foreground truncate">{sign ? `${sign} ` : ""}{label}</span>
      <span className="tabular-nums">{formatMoney(value, { parentheses: true })}</span>
    </div>
  );
}
