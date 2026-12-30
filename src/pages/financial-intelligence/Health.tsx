import { useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useBooks } from "@/contexts/BooksContext";
import { useFindings, useMonthly, useOverview } from "@/hooks/useFinancialIntelligence";
import { FiShell } from "@/components/financial-intelligence/FiShell";
import { AreaBadge } from "@/components/financial-intelligence/badges";
import { TrendChart } from "@/components/financial-intelligence/charts";
import { FindingsList } from "@/components/financial-intelligence/FindingsList";
import { PeriodFilter, useFiPeriod } from "@/components/financial-intelligence/PeriodFilter";
import { useAlertSheet } from "@/components/financial-intelligence/useAlertSheet";
import { formatMoney } from "@/lib/money";
import { CATEGORIES, CATEGORY_LABEL, groupMonths, healthMeasures, type Grouping } from "@/lib/financialIntelligence";

const Health = () => {
  const { books } = useBooks();
  const businessId = books?.business_id ?? null;
  const overview = useOverview(businessId);
  const o = overview.data;
  const period = useFiPeriod(o);
  const [grouping, setGrouping] = useState<Grouping>("monthly");
  const monthly = useMonthly(businessId, period.range);
  const rows = useMemo(() => groupMonths(monthly.data ?? [], grouping), [monthly.data, grouping]);
  const findings = useFindings({ businessId, status: "open" }, !!businessId);
  const alerts = useAlertSheet();

  return (
    <FiShell title="Financial health" description="Each area judged on its own, with the reasons. There is no single score." businessId={businessId} overview={o}
      error={overview.error ?? monthly.error} filters={o && <PeriodFilter period={period} grouping={grouping} setGrouping={setGrouping} />}>
      {!o || (period.range && monthly.isLoading) ? <Skeleton className="h-96" /> : (
        <>
          <Card>
            <CardHeader><CardTitle className="text-base">Key measures</CardTitle><CardDescription>From the last analysis. A measure stays empty when the books don't have enough to work it out.</CardDescription></CardHeader>
            <CardContent>
              <dl className="grid gap-6 md:grid-cols-3">
                {healthMeasures(o.run).map((m) => (
                  <div key={m.key}><dt className="text-sm font-medium">{m.label}</dt>
                    <dd><span className="mt-1 block text-2xl font-semibold">{m.value ?? "—"}</span><span className="mt-1 block text-sm text-muted-foreground">{m.value ? m.help : o.run ? m.missing : "Run the analysis first."}</span></dd></div>
                ))}
              </dl>
            </CardContent>
          </Card>
          {o.window.books_through && rows.length > 0 && (
            <Card>
              <CardHeader><CardTitle className="text-base">Net profit</CardTitle></CardHeader>
              <CardContent className="grid gap-6 lg:grid-cols-2">
                <TrendChart rows={rows} field="netProfit" label="Net profit" />
                <div className="max-h-64 overflow-auto">
                  <Table>
                    <TableHeader><TableRow><TableHead>Period</TableHead><TableHead className="text-right">Revenue</TableHead><TableHead className="text-right">Expenses</TableHead><TableHead className="text-right">Net profit</TableHead></TableRow></TableHeader>
                    <TableBody>{rows.map((r) => (
                      <TableRow key={r.key}><TableCell className="whitespace-nowrap">{r.label}{r.partial && <span className="text-xs text-muted-foreground"> (part)</span>}</TableCell>
                        <TableCell className="text-right tabular-nums">{formatMoney(r.revenue)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(r.expenses)}</TableCell><TableCell className="text-right font-medium tabular-nums">{formatMoney(r.netProfit)}</TableCell></TableRow>
                    ))}</TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          )}
          {CATEGORIES.map((c) => {
            const area = o.areas.find((a) => a.key === c);
            const status = o.run ? area?.status ?? "not_enough_data" : "not_enough_data";
            return (
              <Card key={c}>
                <CardHeader className="flex-row items-center justify-between space-y-0"><CardTitle className="text-base">{CATEGORY_LABEL[c]}</CardTitle><AreaBadge value={status} /></CardHeader>
                <CardContent className="p-0">
                  <FindingsList findings={findings.data?.filter((f) => f.category === c)} loading={findings.isLoading} onOpen={alerts.open}
                    empty={status === "not_enough_data" ? "Not enough history to judge this area yet." : "The checks for this area found nothing open."} />
                </CardContent>
              </Card>
            );
          })}
        </>
      )}
      {alerts.sheet}
    </FiShell>
  );
};

export default Health;
