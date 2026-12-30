import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useBooks } from "@/contexts/BooksContext";
import { useFindings, useMonthly, useOverview } from "@/hooks/useFinancialIntelligence";
import { FiShell } from "@/components/financial-intelligence/FiShell";
import { InOutChart, TrendChart } from "@/components/financial-intelligence/charts";
import { FindingsList } from "@/components/financial-intelligence/FindingsList";
import { PeriodFilter, useFiPeriod } from "@/components/financial-intelligence/PeriodFilter";
import { useAlertSheet } from "@/components/financial-intelligence/useAlertSheet";
import { formatMoney, type Cents } from "@/lib/money";
import { groupMonths, type Grouping, type PeriodRow } from "@/lib/financialIntelligence";

const COLUMNS: [keyof PeriodRow, string][] = [
  ["cashIn", "Cash in"], ["cashOut", "Cash out"], ["operating", "Operating"], ["investing", "Investing"], ["financing", "Financing"],
];

const CashFlow = () => {
  const { books } = useBooks();
  const businessId = books?.business_id ?? null;
  const overview = useOverview(businessId);
  const period = useFiPeriod(overview.data);
  const [grouping, setGrouping] = useState<Grouping>("monthly");
  const monthly = useMonthly(businessId, period.range);
  const rows = useMemo(() => groupMonths(monthly.data ?? [], grouping), [monthly.data, grouping]);
  const findings = useFindings({ businessId, status: "open", category: "cash_flow" }, !!businessId);
  const alerts = useAlertSheet();
  const total = (k: keyof PeriodRow): Cents => rows.reduce((s, r) => s + (r[k] as Cents), 0);
  const empty = overview.data && !overview.data.window.books_through;

  return (
    <FiShell title="Cash flow intelligence" description="Where cash comes from, where it goes and how long it lasts." businessId={businessId} overview={overview.data}
      error={overview.error ?? monthly.error} filters={overview.data && <PeriodFilter period={period} grouping={grouping} setGrouping={setGrouping} />}>
      {!overview.data || (period.range && monthly.isLoading) ? <Skeleton className="h-96" />
        : empty ? <Card><CardContent className="p-6 text-sm text-muted-foreground">Nothing is posted in these books yet. Import and approve bank transactions to see cash flow.</CardContent></Card>
        : rows.length > 0 && (
          <>
            <div className="grid gap-4 lg:grid-cols-2">
              <Card><CardHeader><CardTitle className="text-base">Cash in and out</CardTitle></CardHeader>
                <CardContent><InOutChart rows={rows} inKey="cashIn" outKey="cashOut" inLabel="Cash in" outLabel="Cash out" /></CardContent></Card>
              <Card><CardHeader><CardTitle className="text-base">Cash at the end of each period</CardTitle></CardHeader>
                <CardContent><TrendChart rows={rows} field="cashEnd" label="Cash balance" /></CardContent></Card>
            </div>
            <Card>
              <CardHeader><CardTitle className="text-base">Cash flow alerts</CardTitle></CardHeader>
              <CardContent className="p-0"><FindingsList findings={findings.data} loading={findings.isLoading} onOpen={alerts.open} empty="No open cash flow alerts." /></CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Figures</CardTitle>
                <CardDescription>
                  Transfers between the business's own accounts, opening balances and voided entries are not counted as cash in or out. For the full statement, open the <Link className="text-primary hover:underline" to="/cash-flow">cash flow report</Link>.
                </CardDescription>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader><TableRow><TableHead>Period</TableHead>{COLUMNS.map(([, l]) => <TableHead key={l} className="text-right">{l}</TableHead>)}<TableHead className="text-right">Cash at end</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {rows.map((r) => (
                      <TableRow key={r.key}>
                        <TableCell className="whitespace-nowrap">{r.label}{r.partial && <span className="text-xs text-muted-foreground"> (part)</span>}</TableCell>
                        {COLUMNS.map(([k]) => <TableCell key={k} className="text-right tabular-nums">{formatMoney(r[k] as Cents)}</TableCell>)}
                        <TableCell className="text-right font-medium tabular-nums">{formatMoney(r.cashEnd)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                  <TableFooter><TableRow><TableCell>Total</TableCell>{COLUMNS.map(([k]) => <TableCell key={k} className="text-right tabular-nums">{formatMoney(total(k))}</TableCell>)}<TableCell /></TableRow></TableFooter>
                </Table>
              </CardContent>
            </Card>
          </>
        )}
      {alerts.sheet}
    </FiShell>
  );
};

export default CashFlow;
