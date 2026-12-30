import { useState } from "react";
import { Check, ChevronRight, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useFiAction } from "@/hooks/useFinancialIntelligence";
import type { Insight } from "@/hooks/useAiInsights";
import { supabase } from "@/integrations/supabase/client";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** One AI insight: what it says, the figures behind it, and the staff's decision. */
export function InsightCard({ insight: i, canWork, titleOf, onOpen }: {
  insight: Insight; canWork: boolean; titleOf: (findingId: string) => string | undefined; onOpen: (findingId: string) => void;
}) {
  const action = useFiAction();
  const [text, setText] = useState(i.client_text ?? "");
  const draft = i.status === "draft";
  const decide = (decision: "approve" | "reject") => action.mutate({
    run: () => supabase.rpc("fi_decide_insight", { p_insight_id: i.id, p_decision: decision, ...(decision === "approve" ? { p_client_text: text } : {}) }),
    success: decision === "approve" ? "Insight approved" : "Insight rejected",
  });

  return (
    <Card data-testid="insight">
      <CardHeader className="pb-3">
        <p className="text-xs font-medium text-muted-foreground">{draft ? `AI draft, ${day(i.created_at)}` : `Approved ${day(i.decided_at!)}`}</p>
        <CardTitle className="text-lg leading-snug">{i.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        <p className="max-w-prose whitespace-pre-line leading-relaxed">{i.explanation}</p>
        <div><h4 className="font-semibold">What to do</h4><p className="mt-1 max-w-prose whitespace-pre-line leading-relaxed">{i.next_step}</p></div>
        {i.figures.length > 0 && (
          <div>
            <h4 className="font-semibold">Figures used, from the books</h4>
            <dl className="mt-1 divide-y">
              {i.figures.map((f, n) => (
                <div key={n} className="flex justify-between gap-4 py-1.5"><dt className="text-muted-foreground first-letter:uppercase">{f.label}</dt><dd className="shrink-0 font-medium tabular-nums">{f.value}</dd></div>
              ))}
            </dl>
          </div>
        )}
        <div>
          <h4 className="font-semibold">Based on</h4>
          <ul className="mt-1">
            {i.finding_ids.map((id) => (
              <li key={id}><button type="button" className="inline-flex items-center gap-1 py-1 text-left text-primary hover:underline" onClick={() => onOpen(id)}>{titleOf(id) ?? "Open the alert"}<ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden /></button></li>
            ))}
          </ul>
        </div>
        {(draft && canWork) || i.client_text ? (
          <div className="space-y-2">
            <Label htmlFor={`insight-${i.id}`} className="font-semibold">What to tell the client</Label>
            {draft && canWork
              ? <Textarea id={`insight-${i.id}`} rows={4} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} placeholder="Nothing suggested. You can write something here." />
              : <p id={`insight-${i.id}`} className="max-w-prose whitespace-pre-line leading-relaxed">{i.client_text}</p>}
            <p className="text-xs text-muted-foreground">{draft ? "The client can't see this. Approving saves the wording; it doesn't send anything." : "This has not been sent to the client."}</p>
          </div>
        ) : null}
        {canWork && (
          <div className="flex gap-2">
            {draft && <Button size="sm" disabled={action.isPending} onClick={() => decide("approve")}><Check className="mr-2 h-4 w-4" />Approve</Button>}
            <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => decide("reject")}><X className="mr-2 h-4 w-4" />{draft ? "Reject" : "Withdraw approval"}</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
