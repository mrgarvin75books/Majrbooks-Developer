import { Link } from "react-router-dom";
import { FiShell } from "@/components/financial-intelligence/FiShell";
import { FindingsList } from "@/components/financial-intelligence/FindingsList";
import { Tile } from "@/components/financial-intelligence/Tile";
import { useAlertSheet } from "@/components/financial-intelligence/useAlertSheet";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useBooks } from "@/contexts/BooksContext";
import { useFindings, useOverview } from "@/hooks/useFinancialIntelligence";
import { SEVERITIES, SEVERITY_LABEL, SPENDING_CHECKS } from "@/lib/financialIntelligence";

const CHECKS: [string, string][] = [
  ["Possible duplicates", "The same payee and amount again within a few days, unless it was refunded or that is normal for the payee."],
  ["Unusual payments", "Far above what this payee is usually paid."],
  ["Large withdrawals and deposits", "Much larger than any in the year before."],
  ["New payees", "A large payment to someone with no payments in the past year."],
  ["Paid more often", "Many more payments to one payee than usual."],
  ["Cash and round amounts", "Cash taken out, and different round amounts to one payee, which often have no receipt."],
  ["Overdrafts and returned payments", "Signs that the account ran short or a payment didn't clear."],
  ["Possibly personal", "Purchases of a kind that is often personal but is recorded as business spending."],
];

/** Transactions of one client worth a second look. */
const Risk = () => {
  const { books } = useBooks();
  const businessId = books?.business_id ?? null;
  const overview = useOverview(businessId);
  const o = overview.data;
  const alerts = useAlertSheet();
  const risk = useFindings({ businessId, status: "open", category: "risk" }, !!businessId);
  const open = useFindings({ businessId, status: "open" }, !!businessId);
  const rows = [...(risk.data ?? [])].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.first_detected_at.localeCompare(a.first_detected_at));
  const spending = (open.data ?? []).filter((f) => SPENDING_CHECKS.includes(f.check_key));
  const area = o?.areas.find((a) => a.key === "risk");
  const missing = o && !area;
  // "Nothing found" is only said once the checks have really run.
  const empty = !o?.run ? "Run the analysis to look for transactions worth checking."
    : area?.status === "not_enough_data" ? "There isn't enough bank history to compare with yet. The checks that don't need it found nothing."
    : "The checks found nothing to look into.";

  return (
    <FiShell title="Fraud and risk monitoring" description="Bank transactions worth a second look, reviewed or not. These are possible risks, not conclusions: check the facts before raising one with anyone."
      businessId={businessId} overview={o} error={overview.error ?? risk.error}>
      {!o ? <Skeleton className="h-96" /> : missing ? (
        <Card><CardContent className="p-6 text-sm">Risk monitoring needs a database update that isn't installed yet. Ask your administrator to run <span className="font-medium">2027-01-02_risk_monitoring.sql</span> from supabase/install.</CardContent></Card>
      ) : books?.kind === "firm" ? (
        <Card><CardContent className="p-6 text-sm">These checks read the bank transactions of client books. Choose a client at the top of the page.</CardContent></Card>
      ) : (
        <>
          <Card className="overflow-hidden">
            <div className="grid grid-cols-2 gap-px bg-border lg:grid-cols-4">
              {SEVERITIES.map((s) => <Tile key={s} label={`${SEVERITY_LABEL[s]} risk`} value={risk.data && o.run ? String(rows.filter((f) => f.severity === s).length) : null} />)}
            </div>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Transactions to check</CardTitle><CardDescription>Open one to see the transactions, why it was flagged and what to do.</CardDescription></CardHeader>
            <FindingsList findings={rows} loading={risk.isLoading} onOpen={alerts.open} empty={empty} />
          </Card>
          {spending.length > 0 && (
            <Card>
              <CardHeader><CardTitle className="text-base">Changes in spending</CardTitle><CardDescription>From the expense and cash flow checks.</CardDescription></CardHeader>
              <FindingsList findings={spending} loading={open.isLoading} onOpen={alerts.open} empty="" />
            </Card>
          )}
          <Card>
            <CardHeader><CardTitle className="text-base">What is checked</CardTitle>
              <CardDescription>The level combines the amount, how unusual it is and how recent it is. Owners and admins can change the limits in Alert settings. Closed alerts are on the <Link className="text-primary hover:underline" to="/financial-intelligence/alerts?category=risk&status=all">Alerts page</Link>.</CardDescription></CardHeader>
            <CardContent><dl className="grid gap-x-8 gap-y-4 text-sm sm:grid-cols-2">{CHECKS.map(([t, d]) => <div key={t}><dt className="font-medium">{t}</dt><dd className="mt-0.5 text-muted-foreground">{d}</dd></div>)}</dl></CardContent>
          </Card>
        </>
      )}
      {alerts.sheet}
    </FiShell>
  );
};

export default Risk;
