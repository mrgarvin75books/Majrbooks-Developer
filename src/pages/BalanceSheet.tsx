import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
import { asOfColumns, fiscalYearStart, todayIso } from "@/lib/reportPeriods";
import { buildBalanceSheet, type BsRow } from "@/lib/reports";
import {
  CheckBanner, EmptyBooks, ExportMenu, ReportControls, ReportError, ReportHeading, ReportPage, ReportSkeleton, ReportTable, SummaryTile,
} from "@/components/reports/ReportShell";
import { glLink, periodText, useBasisNotes, useReportSetup, useStableMeta } from "@/components/reports/useReport";
import { useRecordReportView } from "@/hooks/useQuickstart";

/**
 * Balance Sheet from the ledger (report_balance_sheet). Retained earnings and
 * current year earnings are calculated; any imbalance is shown as a
 * validation error, never hidden.
 */
const BalanceSheet = () => {
  const today = todayIso();
  const { businessId, ctx, filters, setFilters, setPreset, valid, basis } = useReportSetup({ preset: "custom", from: today, to: today });
  const columns = useMemo(() => (valid ? asOfColumns(filters.to, filters.comparison) : []), [valid, filters.to, filters.comparison]);

  const report = useQuery({
    queryKey: ["report", "bs", businessId, columns, basis],
    enabled: !!businessId && columns.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("report_balance_sheet", {
        p_business_id: businessId as string, p_as_of: columns.map((c) => c.to), p_basis: basis,
      });
      if (error) throw error;
      return (data ?? []) as BsRow[];
    },
  });
  const notes = useBasisNotes(businessId, basis, null, filters.to, valid);
  const doc = useMemo(() => {
    if (!report.data) return null;
    const d = buildBalanceSheet(report.data, columns.map((c) => c.label));
    return { ...d, notes: [...d.notes, ...(notes ?? [])] };
  }, [report.data, columns, notes]);
  const meta = useStableMeta(ctx, periodText("asOf", filters.to, filters.to), basis, report.data);
  useRecordReportView("balance_sheet", businessId, !!report.data);
  const fyStart = valid ? fiscalYearStart(filters.to, ctx?.fiscal_year_start_month ?? 1) : filters.to;

  return (
    <ReportPage
      title="Balance Sheet"
      description="Assets, liabilities and equity from posted journal entries, as of a date."
      controls={<ReportControls mode="asOf" filters={filters} setFilters={setFilters} setPreset={setPreset}
        defaultBasis={ctx?.accounting_method ?? "accrual"}
        comparisons={["none", "previous_period", "previous_year", "monthly", "quarterly"]} />}
      actions={<ExportMenu doc={doc} meta={meta} />}
    >
      {!businessId ? <EmptyBooks /> : !valid ? <p className="text-sm text-destructive">Choose a valid date.</p>
        : report.error ? <ReportError error={report.error} />
        : !doc || !meta ? <ReportSkeleton /> : (
          <>
            <CheckBanner doc={doc} okText="Assets equal liabilities plus equity." />
            <div className="grid gap-4 md:grid-cols-3">
              <SummaryTile title="Total assets" value={doc.totals.assets[0]} />
              <SummaryTile title="Total liabilities" value={doc.totals.liabilities[0]} />
              <SummaryTile title="Total equity" value={doc.totals.equity[0]} />
            </div>
            <Card>
              <CardContent className="pt-6">
                <ReportHeading doc={doc} meta={meta} />
                <ReportTable doc={doc} accountLink={(id) => glLink(id, fyStart, filters.to, basis)} />
                {doc.notes.map((n) => <p key={n} className="text-xs text-muted-foreground mt-3">{n}</p>)}
              </CardContent>
            </Card>
          </>
        )}
    </ReportPage>
  );
};

export default BalanceSheet;
