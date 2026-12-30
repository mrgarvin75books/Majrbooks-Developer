import { useState } from "react";
import { AlertCircle, Loader2, Sparkles } from "lucide-react";
import { FiShell } from "@/components/financial-intelligence/FiShell";
import { InsightCard } from "@/components/financial-intelligence/InsightCard";
import { useAlertSheet } from "@/components/financial-intelligence/useAlertSheet";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useBooks } from "@/contexts/BooksContext";
import { type AiStatus, useAiStatus, useInsights, useWriteInsights } from "@/hooks/useAiInsights";
import { useFiAction, useFindings, useOverview } from "@/hooks/useFinancialIntelligence";
import { supabase } from "@/integrations/supabase/client";

/** The firm's switch and monthly limit, for owners and admins. */
function FirmSwitch({ businessId, status }: { businessId: string; status: AiStatus }) {
  const action = useFiAction();
  const [limit, setLimit] = useState(String(status.limit));
  const n = Number(limit), valid = Number.isInteger(n) && n >= 1 && n <= status.max_limit;
  const save = (enabled: boolean) => action.mutate({
    run: () => supabase.rpc("fi_ai_save", { p_business_id: businessId, p_enabled: enabled, p_monthly_limit: valid ? n : status.limit }),
    success: enabled === status.enabled ? "Saved" : enabled ? "AI insights are on for your firm" : "AI insights are off for your firm",
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{status.enabled ? "AI settings for your firm" : "Turn on AI insights for your firm"}</CardTitle>
        <CardDescription className="max-w-prose">
          When someone clicks Write insights, the kinds of open alerts, their risk levels, months and figures are sent to Anthropic, the company behind the Claude AI.
          Names, bank descriptions, account numbers and contact details are not sent. Anthropic says it normally deletes what it receives within 30 days. Nothing is sent at any other time.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="ai-limit" className="text-xs">Runs a month, all clients together</Label>
          <Input id="ai-limit" inputMode="numeric" className="w-56" value={limit} aria-invalid={!valid} onChange={(e) => setLimit(e.target.value)} />
        </div>
        {status.enabled ? (
          <>
            <Button variant="outline" disabled={!valid || n === status.limit || action.isPending} onClick={() => save(true)}>Save limit</Button>
            <Button variant="outline" disabled={action.isPending} onClick={() => save(false)}>Turn off</Button>
          </>
        ) : <Button disabled={!valid || action.isPending} onClick={() => save(true)}>Turn on</Button>}
        {!valid && <p className="w-full text-xs text-destructive">Enter a whole number from 1 to {status.max_limit}.</p>}
      </CardContent>
    </Card>
  );
}

/** AI explanations of one client's open alerts, as drafts for staff to approve. */
const Insights = () => {
  const { books } = useBooks();
  const businessId = books?.business_id ?? null;
  const overview = useOverview(businessId);
  const o = overview.data;
  const status = useAiStatus(businessId);
  const s = status.data;
  const insights = useInsights(businessId);
  const findings = useFindings({ businessId }, !!businessId);
  const write = useWriteInsights(businessId);
  const alerts = useAlertSheet();
  const canWork = !!s && s.role !== "view";
  const busy = write.isPending || !!s?.running;
  const drafts = (insights.data ?? []).filter((i) => i.status === "draft"), approved = (insights.data ?? []).filter((i) => i.status === "approved");
  const outdated = !!o?.run && drafts.length > 0 && o.run.at > drafts[0].created_at;
  const card = (i: (typeof drafts)[number]) => <InsightCard key={i.id} insight={i} canWork={canWork} onOpen={alerts.open} titleOf={(id) => findings.data?.find((f) => f.id === id)?.title} />;

  return (
    <FiShell title="AI insights" description="An explanation of what the open alerts mean together. Every figure comes from the books, and your team decides what is used."
      businessId={businessId} overview={o} error={overview.error ?? status.error ?? insights.error}>
      {!o || !s || insights.isLoading ? <Skeleton className="h-96" /> : !s.available ? (
        <Card><CardContent className="p-6 text-sm">AI insights are not available yet.</CardContent></Card>
      ) : (
        <>
          {s.enabled ? canWork && (
            <Card>
              <CardContent className="flex flex-wrap items-center justify-between gap-4 p-5">
                <p className="max-w-prose text-sm text-muted-foreground" aria-live="polite">
                  {busy ? "Writing insights. This usually takes under a minute." : !o.run ? "Run the analysis first." : o.counts.open === 0 ? "There are no open alerts to explain."
                    : drafts.length ? "Writing again replaces the drafts below. Approved insights stay." : "The AI reads the open alerts of this client and writes drafts for you to check."}
                  {" "}Your firm has used {s.used} of {s.limit} runs this month.
                </p>
                <Button disabled={busy || !o.run || o.counts.open === 0 || s.used >= s.limit} onClick={() => write.mutate()}>
                  {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}{drafts.length ? "Write again" : "Write insights"}
                </Button>
              </CardContent>
            </Card>
          ) : s.role !== "manage" && <Card><CardContent className="p-6 text-sm">AI insights are off for your firm. An owner or admin can turn them on here.</CardContent></Card>}
          {write.isError && <Alert variant="destructive"><AlertCircle className="h-4 w-4" /><AlertDescription>{(write.error as Error).message}</AlertDescription></Alert>}
          {outdated && <Alert><AlertCircle className="h-4 w-4" /><AlertDescription>The books were analyzed again after these drafts were written. Check the alerts before approving one.</AlertDescription></Alert>}
          {drafts.length > 0 && <section className="space-y-4"><h2 className="text-lg font-semibold">Drafts to review</h2><div className="grid items-start gap-4 lg:grid-cols-2">{drafts.map(card)}</div></section>}
          {approved.length > 0 && <section className="space-y-4"><h2 className="text-lg font-semibold">Approved</h2><div className="grid items-start gap-4 lg:grid-cols-2">{approved.map(card)}</div></section>}
          {s.role === "manage" && <FirmSwitch key={`${s.enabled}-${s.limit}`} businessId={businessId!} status={s} />}
        </>
      )}
      {alerts.sheet}
    </FiShell>
  );
};

export default Insights;
