import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
import { asOfColumns, fiscalYearStart, todayIso } from "@/lib/reportPeriods";
import { buildTrialBalance, type TbRow } from "@/lib/reports";
import {
  CheckBanner, EmptyBooks, ExportMenu, ReportControls, ReportError, ReportHeading, ReportPage, ReportSkeleton, ReportTable,
} from "@/components/reports/ReportShell";
import { glLink, periodText, useBasisNotes, useReportSetup, useStableMeta } from "@/components/reports/useReport";

/** Trial Balance from the ledger (report_trial_balance): every account's debit or credit balance. */
const TrialBalance = () => {
  const today = todayIso();
  const { businessId, ctx, filters, setFilters, setPreset, valid, basis } = useReportSetup({ preset: "custom", from: today, to: today });
  const columns = useMemo(() => (valid ? asOfColumns(filters.to, filters.comparison) : []), [valid, filters.to, filters.comparison]);

  const report = useQuery({
    queryKey: ["report", "tb", businessId, columns, basis],
    enabled: !!businessId && columns.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("report_trial_balance", {
        p_business_id: businessId as string, p_as_of: columns.map((c) => c.to), p_basis: basis,
      });
      if (error) throw error;
      return (data ?? []) as TbRow[];
    },
  });
  const notes = useBasisNotes(businessId, basis, null, filters.to, valid);
  const doc = useMemo(() => {
    if (!report.data) return null;
    const d = buildTrialBalance(report.data, columns.map((c) => c.label));
    return {
      ...d,
      notes: ["Income and expense accounts show the fiscal year to date; earlier years' net income is shown on its own line beside retained earnings.", ...(notes ?? [])],
    };
  }, [report.data, columns, notes]);
  const meta = useStableMeta(ctx, periodText("asOf", filters.to, filters.to), basis, report.data);
  const fyStart = valid ? fiscalYearStart(filters.to, ctx?.fiscal_year_start_month ?? 1) : filters.to;

  return (
    <ReportPage
      title="Trial Balance"
      description="The debit or credit balance of every account, as of a date. Debits must equal credits."
      controls={<ReportControls mode="asOf" filters={filters} setFilters={setFilters} setPreset={setPreset}
        defaultBasis={ctx?.accounting_method ?? "accrual"} comparisons={["none", "previous_period", "previous_year"]} />}
      actions={<ExportMenu doc={doc} meta={meta} />}
    >
      {!businessId ? <EmptyBooks /> : !valid ? <p className="text-sm text-destructive">Choose a valid date.</p>
        : report.error ? <ReportError error={report.error} />
        : !doc || !meta ? <ReportSkeleton /> : (
          <>
            <CheckBanner doc={doc} okText="Total debits equal total credits." />
            <Card>
              <CardContent className="pt-6">
                <ReportHeading doc={doc} meta={meta} />
                {report.data!.length === 0 && <p className="text-center text-sm text-muted-foreground pb-4">Nothing has been posted to these books yet.</p>}
                <ReportTable doc={doc} accountLink={(id) => glLink(id, fyStart, filters.to, basis)} />
                {doc.notes.map((n) => <p key={n} className="text-xs text-muted-foreground mt-3">{n}</p>)}
              </CardContent>
            </Card>
          </>
        )}
    </ReportPage>
  );
};

export default TrialBalance;
