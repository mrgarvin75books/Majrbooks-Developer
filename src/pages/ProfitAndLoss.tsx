import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
import { periodColumns } from "@/lib/reportPeriods";
import { buildProfitLoss, type PlRow } from "@/lib/reports";
import {
  EmptyBooks, ExportMenu, ReportControls, ReportError, ReportHeading, ReportPage, ReportSkeleton, ReportTable, SummaryTile,
} from "@/components/reports/ReportShell";
import { glLink, periodText, useBasisNotes, useReportSetup, useStableMeta } from "@/components/reports/useReport";
import { useRecordReportView } from "@/hooks/useQuickstart";

/** Profit and Loss from the ledger (report_profit_loss), with comparisons and cash/accrual basis. */
const ProfitAndLoss = () => {
  const { businessId, ctx, filters, setFilters, setPreset, valid, basis } = useReportSetup({ preset: "year_to_date" });
  const { columns } = useMemo(
    () => (valid ? periodColumns(filters.from, filters.to, filters.comparison) : { columns: [] }),
    [valid, filters.from, filters.to, filters.comparison],
  );

  const report = useQuery({
    queryKey: ["report", "pl", businessId, columns, basis],
    enabled: !!businessId && columns.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("report_profit_loss", {
        p_business_id: businessId as string, p_from: columns.map((c) => c.from), p_to: columns.map((c) => c.to), p_basis: basis,
      });
      if (error) throw error;
      return (data ?? []) as PlRow[];
    },
  });
  const notes = useBasisNotes(businessId, basis, filters.from, filters.to, valid);

  const doc = useMemo(() => {
    if (!report.data) return null;
    const d = buildProfitLoss(report.data, columns.map((c) => c.label));
    return { ...d, notes: notes ?? [] };
  }, [report.data, columns, notes]);
  const meta = useStableMeta(ctx, periodText("period", filters.from, filters.to), basis, report.data);
  useRecordReportView("profit_and_loss", businessId, !!report.data);

  return (
    <ReportPage
      title="Profit and Loss"
      description="Income and expenses from posted journal entries in the chosen books."
      controls={<ReportControls mode="period" filters={filters} setFilters={setFilters} setPreset={setPreset} defaultBasis={ctx?.accounting_method ?? "accrual"} />}
      actions={<ExportMenu doc={doc} meta={meta} />}
    >
      {!businessId ? <EmptyBooks /> : !valid ? <p className="text-sm text-destructive">Choose a start date on or before the end date.</p>
        : report.error ? <ReportError error={report.error} />
        : !doc || !meta ? <ReportSkeleton /> : (
          <>
            <div className="grid gap-4 md:grid-cols-4">
              <SummaryTile title="Income" value={doc.totals.income[0] + doc.totals.otherIncome[0]} />
              <SummaryTile title="Cost of goods sold" value={doc.totals.cogs[0]} />
              <SummaryTile title="Expenses" value={doc.totals.expenses[0] + doc.totals.otherExpenses[0]} />
              <SummaryTile title="Net income" value={doc.totals.netIncome[0]} strong />
            </div>
            <Card>
              <CardContent className="pt-6">
                <ReportHeading doc={doc} meta={meta} />
                {report.data!.length === 0 && (
                  <p className="text-center text-sm text-muted-foreground pb-4">No income or expenses were posted in this period.</p>
                )}
                <ReportTable doc={doc} accountLink={(id) => glLink(id, filters.from, filters.to, basis)} />
                {doc.notes.map((n) => <p key={n} className="text-xs text-muted-foreground mt-3">{n}</p>)}
              </CardContent>
            </Card>
          </>
        )}
    </ReportPage>
  );
};

export default ProfitAndLoss;
