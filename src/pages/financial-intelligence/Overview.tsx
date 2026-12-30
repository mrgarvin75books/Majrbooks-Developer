import { useMemo } from "react";
import { Link } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useBooks } from "@/contexts/BooksContext";
import { useFindings, useMonthly, useOverview } from "@/hooks/useFinancialIntelligence";
import { FiShell } from "@/components/financial-intelligence/FiShell";
import { AreaBadge, SeverityBadge } from "@/components/financial-intelligence/badges";
import { InOutChart, TrendChart } from "@/components/financial-intelligence/charts";
import { FindingsList } from "@/components/financial-intelligence/FindingsList";
import { Tile } from "@/components/financial-intelligence/Tile";
import { PeriodFilter, useFiPeriod } from "@/components/financial-intelligence/PeriodFilter";
import { useAlertSheet } from "@/components/financial-intelligence/useAlertSheet";
import { formatMoney, toCents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";
import { CATEGORY_LABEL, SEVERITIES, groupMonths, monthLabel } from "@/lib/financialIntelligence";

/** Tracked invoices or bills when there are any, otherwise the ledger balance. */
function owed(tracked: { open: number; overdue: number } | null | undefined, ledger: number | null, note: string) {
  if (tracked) return { value: formatMoney(toCents(tracked.open)), note: toCents(tracked.overdue) > 0 ? `${formatMoney(toCents(tracked.overdue))} past due` : "Nothing past due" };
  return ledger === null ? { value: null, note: "None entered yet" } : { value: formatMoney(toCents(ledger)), note: `${note}, per the ledger` };
}

const Overview = () => {
  const { books, selectClient, list, select } = useBooks();
  const businessId = books?.business_id ?? null;
  const overview = useOverview(businessId);
  const o = overview.data;
  const period = useFiPeriod(o);
  const monthly = useMonthly(businessId, period.range);
  const rows = useMemo(() => groupMonths(monthly.data ?? [], "monthly"), [monthly.data]);
  const last = rows[rows.length - 1];
  const findings = useFindings({ businessId, status: "open" }, !!businessId);
  const top = useMemo(() => [...(findings.data ?? [])].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)).slice(0, 5), [findings.data]);
  const alerts = useAlertSheet();
  const cash = o ? o.cash_accounts.reduce((s, a) => s + toCents(a.balance), 0) : 0;
  const lastName = last ? monthLabel(last.key, true) : "";
  const pending = o?.run?.completeness.pending_lines ?? 0;

  return (
    <FiShell title="Overview" description="What the books show, what needs attention and what to do next." businessId={businessId}
      overview={o} error={overview.error ?? monthly.error} filters={o && <PeriodFilter period={period} />}>
      {!o || (period.range && monthly.isLoading) ? <div className="space-y-4"><Skeleton className="h-28" /><Skeleton className="h-72" /></div> : (
        <>
          <Card className="overflow-hidden">
            <CardContent className="grid grid-cols-2 gap-px bg-border p-0 md:grid-cols-3 xl:grid-cols-6">
              <Tile label="Cash balance" value={o.cash_accounts.length ? formatMoney(cash) : null} note={o.cash_accounts.length ? `${o.cash_accounts.length} account${o.cash_accounts.length === 1 ? "" : "s"}, today, per the books` : "No bank accounts in these books"} />
              <Tile label="Revenue" value={last ? formatMoney(last.revenue) : null} note={lastName} />
              <Tile label="Expenses" value={last ? formatMoney(last.expenses) : null} note={lastName} />
              <Tile label="Net profit" value={last ? formatMoney(last.netProfit) : null} note={lastName} />
              <Tile label="Receivable" {...owed(o.arap?.invoice, o.receivable, "Owed by customers")} />
              <Tile label="Payable" {...owed(o.arap?.bill, o.payable, "Owed to vendors")} />
            </CardContent>
          </Card>

          <div className="grid gap-4 lg:grid-cols-3">
            <Card>
              <CardHeader><CardTitle className="text-base">Status by area</CardTitle></CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {o.areas.map((a) => (
                    <li key={a.key} className="flex items-center justify-between gap-2 py-2.5 text-sm"><span>{CATEGORY_LABEL[a.key]}</span><AreaBadge value={o.run ? a.status : "not_enough_data"} /></li>
                  ))}
                </ul>
                {(o.run?.status === "limited" || o.run?.status === "no_data") && (
                  <p className="mt-3 text-xs text-muted-foreground">
                    {o.run.status === "no_data" ? "Nothing is posted in these books yet." : `There ${o.window.months === 1 ? "is 1 complete month" : `are ${o.window.months} complete months`} in the books. Trends need 6, and comparisons with a usual month need 7.`}
                  </p>
                )}
                {pending > 0 && <p className="mt-3 text-xs text-muted-foreground">{pending} bank transaction{pending === 1 ? " is" : "s are"} waiting for review and not in these figures.</p>}
              </CardContent>
            </Card>
            <Card className="lg:col-span-2">
              <CardHeader className="flex-row items-baseline justify-between space-y-0">
                <div>
                  <CardTitle className="text-base">Open alerts</CardTitle>
                  <CardDescription className="mt-1">{o.counts.open} open, {o.counts.new} new · {o.counts.drafts} client recommendation{o.counts.drafts === 1 ? "" : "s"} to approve</CardDescription>
                </div>
                <Link to="/financial-intelligence/alerts" className="shrink-0 text-sm font-medium text-primary hover:underline">See all</Link>
              </CardHeader>
              <CardContent className="p-0">
                <FindingsList findings={top} loading={findings.isLoading} onOpen={alerts.open} empty={o.run ? "No open alerts." : "Run the analysis to look for issues."} />
              </CardContent>
            </Card>
          </div>

          {o.window.eval_month && rows.length > 0 && (
            <div className="grid gap-4 lg:grid-cols-2">
              <Card><CardHeader><CardTitle className="text-base">Revenue and expenses</CardTitle></CardHeader>
                <CardContent><InOutChart rows={rows} inKey="revenue" outKey="expenses" inLabel="Revenue" outLabel="Expenses" /></CardContent></Card>
              <Card><CardHeader><CardTitle className="text-base">Cash at the end of each month</CardTitle></CardHeader>
                <CardContent><TrendChart rows={rows} field="cashEnd" label="Cash balance" /></CardContent></Card>
              <p className="text-sm text-muted-foreground lg:col-span-2">The figures behind these charts: <Link className="text-primary hover:underline" to="/financial-intelligence/health">revenue and expenses</Link>, <Link className="text-primary hover:underline" to="/financial-intelligence/cash-flow">cash</Link>.</p>
            </div>
          )}
        </>
      )}

      {(alerts.portfolio.data?.length ?? 0) > 1 && (
        <Card>
          <CardHeader><CardTitle className="text-base">All your books</CardTitle><CardDescription>Most urgent first. Choose one to see its overview.</CardDescription></CardHeader>
          <CardContent className="overflow-x-auto">
            <Table>
              <TableHeader><TableRow>
                <TableHead>Name</TableHead><TableHead>Highest risk</TableHead><TableHead className="text-right">Open alerts</TableHead>
                <TableHead className="text-right">Cash</TableHead><TableHead>Books through</TableHead><TableHead>Last analysis</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {alerts.portfolio.data!.map((p) => (
                  <TableRow key={p.business_id} data-state={p.business_id === businessId ? "selected" : undefined}>
                    <TableCell className="font-medium">
                      <button type="button" className="text-left hover:underline" onClick={() => {
                        const firm = list.find((e) => e.business_id === p.business_id);
                        void (p.client_id ? selectClient(p.client_id) : firm ? select(firm) : undefined);
                        window.scrollTo({ top: 0, behavior: "smooth" });
                      }}>{p.name}</button>
                    </TableCell>
                    <TableCell>{p.worst ? <SeverityBadge value={p.worst} /> : <span className="text-sm text-muted-foreground">{!p.last_run_at ? "Not analyzed" : p.run_status === "failed" ? "Analysis failed" : p.run_status === "no_data" ? "Not enough data" : "None"}</span>}</TableCell>
                    <TableCell className="text-right tabular-nums">{p.open_count}</TableCell>
                    <TableCell className="text-right tabular-nums">{p.metrics?.cash === undefined || p.metrics.cash === null ? "—" : formatMoney(toCents(p.metrics.cash))}</TableCell>
                    <TableCell className="whitespace-nowrap">{p.completeness?.books_through ? formatIsoDate(p.completeness.books_through) : "—"}</TableCell>
                    <TableCell className="whitespace-nowrap">{p.last_run_at ? new Date(p.last_run_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
      {alerts.sheet}
    </FiShell>
  );
};

export default Overview;
