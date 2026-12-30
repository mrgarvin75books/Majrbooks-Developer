import { useMemo } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useBooks } from "@/contexts/BooksContext";
import { useExpenses, useFindings, useOverview, usePayees } from "@/hooks/useFinancialIntelligence";
import { FiShell } from "@/components/financial-intelligence/FiShell";
import { FindingsList } from "@/components/financial-intelligence/FindingsList";
import { PeriodFilter, useFiPeriod } from "@/components/financial-intelligence/PeriodFilter";
import { useAlertSheet } from "@/components/financial-intelligence/useAlertSheet";
import { formatMoney, toCents } from "@/lib/money";
import { addMonths, categoryTotals, endOfMonth } from "@/lib/financialIntelligence";
import { formatIsoDate } from "@/lib/reportPeriods";

const change = (now: number, before: number | null) => {
  if (before === null) return "—";
  if (before <= 0) return now > 0 ? "New" : "—";
  const p = Math.round((100 * (now - before)) / before);
  return `${p > 0 ? "+" : ""}${p}%`;
};

const Expenses = () => {
  const { books } = useBooks();
  const businessId = books?.business_id ?? null;
  const overview = useOverview(businessId);
  const o = overview.data;
  const period = useFiPeriod(o, "6");
  // The same number of months just before, only when the books go back that far.
  const before = useMemo(() => {
    if (!period.range || !o?.window.first_month) return null;
    const from = addMonths(period.range.from, -period.months);
    return from >= o.window.first_month ? { from, to: endOfMonth(addMonths(period.range.from, -1)) } : null;
  }, [period.range, period.months, o?.window.first_month]);
  const now = useExpenses(businessId, period.range);
  const prev = useExpenses(businessId, before);
  const payees = usePayees(businessId, period.range);
  const findings = useFindings({ businessId, status: "open", category: "expenses" }, !!businessId);
  const alerts = useAlertSheet();
  const cats = useMemo(() => categoryTotals(now.data ?? [], period.months, before ? prev.data : undefined), [now.data, prev.data, before, period.months]);
  const max = Math.max(1, ...cats.map((c) => c.total));
  const total = cats.reduce((s, c) => s + c.total, 0);
  const prevTotal = before && prev.data ? prev.data.reduce((s, r) => s + toCents(r.amount), 0) : null;

  return (
    <FiShell title="Expense analysis" description="What the business spends money on, what changed and who gets paid." businessId={businessId} overview={o}
      error={overview.error ?? now.error ?? prev.error} filters={o && <PeriodFilter period={period} />}>
      {!o || (period.range && now.isLoading) ? <Skeleton className="h-96" /> : (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">By category</CardTitle>
              <CardDescription>{period.range && `${formatIsoDate(period.range.from)} to ${formatIsoDate(period.range.to)}.`} {before ? `Change compares with the ${period.months} months before.` : "The books don't go back far enough to compare with the months before."}</CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              {cats.length === 0 ? <p className="py-6 text-sm text-muted-foreground">No expenses are posted for these months.</p> : (
                <Table>
                  <TableHeader><TableRow><TableHead className="min-w-[160px]">Category</TableHead><TableHead className="hidden w-[30%] md:table-cell"><span className="sr-only">Compared with the largest</span></TableHead>
                    <TableHead className="text-right">Total</TableHead><TableHead className="text-right">Share</TableHead><TableHead className="text-right">A month</TableHead><TableHead className="text-right">Change</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {cats.map((c) => (
                      <TableRow key={c.id}>
                        <TableCell>{c.name}</TableCell>
                        <TableCell className="hidden md:table-cell"><div aria-hidden className="h-3 rounded-r" style={{ width: `${Math.max(0, (100 * c.total) / max)}%`, backgroundColor: "hsl(var(--chart-money-out))" }} /></TableCell>
                        <TableCell className="text-right tabular-nums">{formatMoney(c.total)}</TableCell>
                        <TableCell className="text-right tabular-nums">{Math.round(c.share * 100)}%</TableCell>
                        <TableCell className="text-right tabular-nums">{formatMoney(c.perMonth)}</TableCell>
                        <TableCell className="text-right tabular-nums">{change(c.total, c.previous)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                  <TableFooter><TableRow><TableCell>Total</TableCell><TableCell className="hidden md:table-cell" /><TableCell className="text-right tabular-nums">{formatMoney(total)}</TableCell><TableCell />
                    <TableCell className="text-right tabular-nums">{formatMoney(Math.round(total / Math.max(1, period.months)))}</TableCell><TableCell className="text-right tabular-nums">{change(total, prevTotal)}</TableCell></TableRow></TableFooter>
                </Table>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Expense alerts</CardTitle></CardHeader>
            <CardContent className="p-0"><FindingsList findings={findings.data} loading={findings.isLoading} onOpen={alerts.open} empty="No open expense alerts." /></CardContent>
          </Card>
          {books?.kind === "client" && (
            <Card>
              <CardHeader><CardTitle className="text-base">Who gets paid</CardTitle><CardDescription>The 15 largest, from approved bank transactions.</CardDescription></CardHeader>
              <CardContent className="overflow-x-auto">
                {payees.isError ? <p className="text-sm text-destructive">This list couldn't be loaded.</p> : !payees.data?.length ? <p className="py-2 text-sm text-muted-foreground">{payees.isLoading ? "Loading…" : "No approved bank payments for these months."}</p> : (
                  <Table>
                    <TableHeader><TableRow><TableHead>Paid to</TableHead><TableHead className="text-right">Payments</TableHead><TableHead className="text-right">Months</TableHead><TableHead>Last paid</TableHead><TableHead className="text-right">Total</TableHead></TableRow></TableHeader>
                    <TableBody>{payees.data.map((p) => (
                      <TableRow key={p.payee}><TableCell>{p.payee}</TableCell><TableCell className="text-right tabular-nums">{p.payments}</TableCell><TableCell className="text-right tabular-nums">{p.months}</TableCell>
                        <TableCell className="whitespace-nowrap">{formatIsoDate(p.last_date)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(toCents(p.total))}</TableCell></TableRow>
                    ))}</TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          )}
        </>
      )}
      {alerts.sheet}
    </FiShell>
  );
};

export default Expenses;
