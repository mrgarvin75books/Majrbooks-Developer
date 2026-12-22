import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
import { periodColumns } from "@/lib/reportPeriods";
import { buildCashFlow, type CfRow } from "@/lib/reports";
import {
  CheckBanner, EmptyBooks, ExportMenu, ReportControls, ReportError, ReportHeading, ReportPage, ReportSkeleton, ReportTable, SummaryTile,
} from "@/components/reports/ReportShell";
import { periodText, useReportSetup, useStableMeta } from "@/components/reports/useReport";
import { useRecordReportView } from "@/hooks/useQuickstart";

/**
 * Statement of Cash Flows (direct method) from movements on cash accounts
 * (report_cash_flow). Beginning + net change = ending is checked against the
 * cash balance in the ledger.
 */
const CashFlow = () => {
  const { businessId, ctx, filters, setFilters, setPreset, valid, basis } = useReportSetup({ preset: "year_to_date" });
  const { columns } = useMemo(
    () => (valid ? periodColumns(filters.from, filters.to, filters.comparison) : { columns: [] }),
    [valid, filters.from, filters.to, filters.comparison],
  );

  const report = useQuery({
    queryKey: ["report", "cf", businessId, columns, basis],
    enabled: !!businessId && columns.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("report_cash_flow", {
        p_business_id: businessId as string, p_from: columns.map((c) => c.from), p_to: columns.map((c) => c.to), p_basis: basis,
      });
      if (error) throw error;
      return (data ?? []) as CfRow[];
    },
  });
  const doc = useMemo(() => {
    if (!report.data) return null;
    const d = buildCashFlow(report.data, columns.map((c) => c.label));
    return { ...d, notes: ["Cash means the accounts marked as cash in the chart of accounts (bank and cash accounts). Each movement is classified by the other side of its journal entry; transfers between cash accounts are not cash flows."] };
  }, [report.data, columns]);
  const meta = useStableMeta(ctx, periodText("period", filters.from, filters.to), basis, report.data);
  useRecordReportView("cash_flow", businessId, !!report.data);
  const line = (key: string) => doc?.rows.find((r) => r.key === key)?.cells[1] as number | undefined ?? 0;

  return (
    <ReportPage
      title="Cash Flow"
      description="Where cash came from and where it went, from posted movements on bank and cash accounts."
      controls={<ReportControls mode="period" filters={filters} setFilters={setFilters} setPreset={setPreset}
        defaultBasis={ctx?.accounting_method ?? "accrual"} showBasis={false} />}
      actions={<ExportMenu doc={doc} meta={meta} />}
    >
      {!businessId ? <EmptyBooks /> : !valid ? <p className="text-sm text-destructive">Choose a start date on or before the end date.</p>
        : report.error ? <ReportError error={report.error} />
        : !doc || !meta ? <ReportSkeleton /> : (
          <>
            <CheckBanner doc={doc} okText="The statement reconciles to the change in cash in the ledger." />
            <div className="grid gap-4 md:grid-cols-3">
              <SummaryTile title="Beginning cash" value={line("beginning")} />
              <SummaryTile title="Net change in cash" value={line("net_change")} strong />
              <SummaryTile title="Ending cash" value={line("ending")} />
            </div>
            <Card>
              <CardContent className="pt-6">
                <ReportHeading doc={doc} meta={meta} />
                <ReportTable doc={doc} />
                {doc.notes.map((n) => <p key={n} className="text-xs text-muted-foreground mt-3">{n}</p>)}
              </CardContent>
            </Card>
          </>
        )}
    </ReportPage>
  );
};

export default CashFlow;
