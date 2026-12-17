import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CreditCard, History, Landmark } from "lucide-react";
import Layout from "@/components/Layout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BooksPicker, BooksUnavailable } from "@/components/books/BooksPicker";
import { useBooks } from "@/contexts/BooksContext";
import { useReportContext } from "@/components/reports/useReport";
import { ReconcileWorkspace } from "@/components/reconcile/ReconcileWorkspace";
import { ReconcileReport } from "@/components/reconcile/ReconcileReport";
import { StatementDialog, type StatementValues } from "@/components/reconcile/StatementDialog";
import {
  isMissingReconciliation, reconKeys, useReconAccounts, useReconHistory, useReconLines, useReconSummary,
} from "@/components/reconcile/useReconciliation";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { centsToDecimalString, formatMoney, toCents } from "@/lib/money";
import { formatIsoDate, todayIso } from "@/lib/reportPeriods";
import { accountKind, suggestedStatementEnd, type ReconAccount } from "@/lib/reconciliation";

/**
 * Bank reconciliation for the books chosen in the picker (a client's or the
 * firm's own). URL: ?account=<id> shows an account's history, ?rec=<id> opens
 * a reconciliation (the worksheet while in progress, the report once done).
 */
const Reconcile = () => {
  const { books, canKeepBooks, loading: booksLoading } = useBooks();
  const businessId = books?.business_id ?? null;
  const [params, setParams] = useSearchParams();
  const recId = params.get("rec");
  const accountParam = params.get("account");
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const accounts = useReconAccounts(businessId);
  const summary = useReconSummary(recId);
  const lines = useReconLines(recId);
  const ctx = useReportContext(businessId);
  const accountId = summary.data?.account_id ?? accountParam;
  const account = accounts.data?.find((a) => a.account_id === accountId) ?? null;
  const history = useReconHistory(recId ? null : accountParam);

  const go = (next: Record<string, string | null>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(next)) if (v) p.set(k, v);
    setParams(p);
  };
  const invalidateAll = async (id?: string | null) => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: reconKeys.accounts(businessId) }),
      queryClient.invalidateQueries({ queryKey: ["recon-history"] }),
      id ? queryClient.invalidateQueries({ queryKey: reconKeys.summary(id) }) : null,
      id ? queryClient.invalidateQueries({ queryKey: reconKeys.lines(id) }) : null,
    ]);
  };

  // Start a reconciliation
  const [startFor, setStartFor] = useState<ReconAccount | null>(null);
  const [starting, setStarting] = useState(false);
  const start = async (v: StatementValues) => {
    if (!businessId || !startFor) return;
    setStarting(true);
    const { data, error } = await supabase.rpc("start_reconciliation", {
      p_business_id: businessId, p_account_id: startFor.account_id, p_period_end: v.periodEnd,
      p_statement_ending_balance: Number(centsToDecimalString(v.endingBalance)), p_period_start: v.periodStart,
    });
    setStarting(false);
    if (error) { toast({ title: "Couldn't start", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
    setStartFor(null);
    await invalidateAll();
    go({ rec: data as string });
  };

  const missing = [accounts.error, summary.error, lines.error].some((e) => e && isMissingReconciliation(e));
  const loadError = accounts.error ?? summary.error ?? lines.error;

  const title = summary.data ? `Reconcile ${summary.data.account_name}` : account && accountParam ? `${account.account_name}: reconciliations` : "Reconcile";

  return (
    <Layout>
      <div className="p-6 space-y-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            {(recId || accountParam) && (
              <Button variant="ghost" size="sm" className="-ml-3 mb-1" onClick={() => go(recId && accountId ? { account: accountId } : {})}>
                <ArrowLeft className="h-4 w-4 mr-1" />{recId ? "Back to history" : "All accounts"}
              </Button>
            )}
            <h1 className="text-3xl font-bold">{title}</h1>
            <p className="text-muted-foreground mt-1">
              Match the books to the bank or card statement. A reconciliation is finished only when the difference is $0.00.
            </p>
          </div>
          <BooksPicker />
        </div>
        <BooksUnavailable />

        {missing ? (
          <Alert variant="destructive"><AlertDescription>
            Reconciliation needs the database update 20261220100000_bank_reconciliation.sql. Ask your administrator to install it.
          </AlertDescription></Alert>
        ) : loadError ? (
          <Alert variant="destructive"><AlertDescription>{ledgerErrorMessage(loadError)}</AlertDescription></Alert>
        ) : recId ? (
          summary.isLoading || lines.isLoading || !summary.data || !lines.data ? <Loading /> :
          summary.data.business_id !== businessId ? (
            <Alert><AlertDescription>This reconciliation belongs to other books. Choose those books in the picker to open it.</AlertDescription></Alert>
          ) : summary.data.status !== "reconciled" && canKeepBooks ? (
            <ReconcileWorkspace
              key={summary.data.id}
              summary={summary.data} lines={lines.data} lastReconciled={account?.last_reconciled_date ?? null}
              onDone={async () => { await invalidateAll(recId); }}
              onDiscarded={async () => { await invalidateAll(); go({ account: summary.data!.account_id }); }}
            />
          ) : (
            <ReconcileReport summary={summary.data} lines={lines.data} ctx={ctx.data ?? null}
              onUndone={async () => { await invalidateAll(recId); }} />
          )
        ) : accountParam ? (
          <HistoryCard account={account} rows={history.data} loading={history.isLoading || accounts.isLoading}
            canKeepBooks={canKeepBooks} onOpen={(id) => go({ rec: id })} onStart={() => account && setStartFor(account)} />
        ) : (
          <AccountsCard accounts={accounts.data} loading={booksLoading || accounts.isLoading} hasBooks={!!businessId}
            canKeepBooks={canKeepBooks} onStart={setStartFor}
            onOpen={(id) => go({ rec: id })} onHistory={(id) => go({ account: id })} />
        )}
      </div>

      {startFor && (
        <StatementDialog
          open={!!startFor} onOpenChange={(o) => !o && setStartFor(null)} mode="start" saving={starting}
          accountName={startFor.account_name} kind={accountKind(startFor.account_class)}
          lastReconciled={startFor.last_reconciled_date}
          beginning={toCents(startFor.last_statement_balance ?? 0)}
          initial={{
            periodEnd: suggestedStatementEnd(startFor.last_reconciled_date, todayIso()),
            endingBalance: null,
            periodStart: null,
          }}
          onSubmit={start}
        />
      )}
    </Layout>
  );
};

function Loading() {
  return <Card><CardContent className="pt-6 space-y-3">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-8 w-full" />)}</CardContent></Card>;
}

function AccountsCard({ accounts, loading, hasBooks, canKeepBooks, onStart, onOpen, onHistory }: {
  accounts: ReconAccount[] | undefined; loading: boolean; hasBooks: boolean; canKeepBooks: boolean;
  onStart: (a: ReconAccount) => void; onOpen: (id: string) => void; onHistory: (id: string) => void;
}) {
  if (!hasBooks && !loading) {
    return <Card><CardContent className="py-12 text-center text-muted-foreground">Choose the books to reconcile.</CardContent></Card>;
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Accounts</CardTitle>
        <CardDescription>Bank, cash and credit card accounts in these books.</CardDescription>
      </CardHeader>
      <CardContent>
        {loading || !accounts ? <div className="space-y-2">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-9 w-full" />)}</div>
        : accounts.length === 0 ? (
          <div className="py-10 text-center text-muted-foreground">
            No bank or credit card accounts in these books yet. <Link className="underline" to="/bank-accounts">Add one</Link>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Account</TableHead>
                  <TableHead>Reconciled through</TableHead>
                  <TableHead className="text-right">Statement balance</TableHead>
                  <TableHead className="text-right">Balance in books</TableHead>
                  <TableHead className="text-right">Not yet cleared</TableHead>
                  <TableHead className="text-right w-64" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {accounts.map((a) => (
                  <TableRow key={a.account_id} className={a.is_active ? "" : "opacity-60"}>
                    <TableCell className="font-medium">
                      <span className="flex items-center gap-2">
                        {accountKind(a.account_class) === "card" ? <CreditCard className="h-4 w-4 text-muted-foreground" /> : <Landmark className="h-4 w-4 text-muted-foreground" />}
                        {a.account_number ? `${a.account_number} · ` : ""}{a.account_name}
                        {a.open_reconciliation_id && <Badge variant="secondary">In progress</Badge>}
                      </span>
                    </TableCell>
                    <TableCell>{a.last_reconciled_date ? formatIsoDate(a.last_reconciled_date) : <span className="text-muted-foreground">Never</span>}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {a.last_statement_balance === null ? "—" : formatMoney(toCents(a.last_statement_balance), { parentheses: true })}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatMoney(toCents(a.register_balance), { parentheses: true })}</TableCell>
                    <TableCell className="text-right tabular-nums">{a.uncleared_count}</TableCell>
                    <TableCell className="text-right space-x-2 whitespace-nowrap">
                      <Button variant="ghost" size="sm" onClick={() => onHistory(a.account_id)}>
                        <History className="h-4 w-4 mr-1" />History
                      </Button>
                      {a.open_reconciliation_id ? (
                        <Button size="sm" onClick={() => onOpen(a.open_reconciliation_id!)}>{canKeepBooks ? "Continue" : "View"}</Button>
                      ) : canKeepBooks && a.is_active ? (
                        <Button size="sm" onClick={() => onStart(a)}>Reconcile</Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function HistoryCard({ account, rows, loading, canKeepBooks, onOpen, onStart }: {
  account: ReconAccount | null;
  rows: { id: string; period_start: string | null; period_end: string; statement_beginning_balance: number; statement_ending_balance: number; status: string; adjustment_entry_id: string | null; completed_at: string | null }[] | undefined;
  loading: boolean; canKeepBooks: boolean; onOpen: (id: string) => void; onStart: () => void;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <div>
          <CardTitle className="text-base">History</CardTitle>
          <CardDescription>Every reconciliation of this account, newest first.</CardDescription>
        </div>
        {account && canKeepBooks && !account.open_reconciliation_id && account.is_active && (
          <Button size="sm" onClick={onStart}>Reconcile</Button>
        )}
      </CardHeader>
      <CardContent>
        {loading || !rows ? <Skeleton className="h-24 w-full" />
        : rows.length === 0 ? <p className="py-8 text-center text-muted-foreground">This account hasn't been reconciled yet.</p>
        : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Statement period</TableHead>
                <TableHead className="text-right">Beginning</TableHead>
                <TableHead className="text-right">Ending</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Completed</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>{r.period_start ? `${formatIsoDate(r.period_start)} – ` : "Through "}{formatIsoDate(r.period_end)}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.status === "reconciled" ? formatMoney(toCents(r.statement_beginning_balance), { parentheses: true }) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatMoney(toCents(r.statement_ending_balance), { parentheses: true })}</TableCell>
                  <TableCell>
                    {r.status === "reconciled" ? <Badge className="bg-emerald-600 hover:bg-emerald-600">Reconciled</Badge> : <Badge variant="secondary">In progress</Badge>}
                    {r.adjustment_entry_id && <Badge variant="outline" className="ml-1">Adjusted</Badge>}
                  </TableCell>
                  <TableCell>{r.completed_at ? formatIsoDate(r.completed_at) : "—"}</TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="outline" onClick={() => onOpen(r.id)}>
                      {r.status === "reconciled" ? "View report" : canKeepBooks ? "Continue" : "View"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

export default Reconcile;
