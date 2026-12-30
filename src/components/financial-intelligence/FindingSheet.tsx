import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Check, X } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import JournalEntryDetailDialog from "@/components/JournalEntryDetailDialog";
import { supabase } from "@/integrations/supabase/client";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { useAssignees, useFiAction, useFinding } from "@/hooks/useFinancialIntelligence";
import { formatMoney, toCents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";
import { CATEGORY_LABEL, SEVERITY_LABEL, STATUSES, STATUS_LABEL, isClosed, riskReasons, type FindingStatus, type FiRole, type Severity } from "@/lib/financialIntelligence";
import { SeverityBadge } from "./badges";

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const UNASSIGNED = "none";

function Answer({ q, children }: { q: string; children: ReactNode }) {
  return <div><dt className="text-sm font-semibold">{q}</dt><dd className="mt-1 text-sm leading-relaxed">{children}</dd></div>;
}

/** One alert: the five answers, the records behind it, the client wording and its history. */
export function FindingSheet({ id, onClose, role, clientName }: {
  id: string | null; onClose: () => void; role: (businessId: string) => FiRole | undefined; clientName: (businessId: string) => string | undefined;
}) {
  const q = useFinding(id);
  const f = q.data?.finding ?? null;
  const canWork = !!f && ["manage", "work"].includes(role(f.business_id) ?? "");
  const people = useAssignees(f?.business_id ?? null);
  const nameOf = (uid: string | null) => (uid ? people.data?.find((p) => p.user_id === uid)?.name ?? "A former team member" : "The analysis");
  const action = useFiAction();
  const [note, setNote] = useState("");
  const [closing, setClosing] = useState<"resolved" | "dismissed" | null>(null);
  const [reason, setReason] = useState("");
  const [body, setBody] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [entry, setEntry] = useState<string | null>(null);

  useEffect(() => {
    setNote(""); setClosing(null); setReason(""); setBody(null); setRejecting(false); setRejectReason(""); setEntry(null);
  }, [id]);

  const setStatus = (status: FindingStatus, p_note?: string) => action.mutate(
    { run: () => supabase.rpc("fi_set_status", { p_finding_id: f!.id, p_status: status, p_note }), success: `Status: ${STATUS_LABEL[status]}` },
    { onSuccess: () => { setClosing(null); setReason(""); } });

  const latest = q.data?.recommendations[0];
  const draft = latest?.status === "draft" ? latest : null;
  const decide = (decision: "approve" | "reject") => action.mutate({
    run: () => supabase.rpc("fi_decide_recommendation", {
      p_recommendation_id: latest!.id, p_decision: decision,
      p_body: decision === "approve" ? body ?? latest!.body : undefined, p_reason: decision === "reject" ? rejectReason : undefined,
    }),
    success: decision === "approve" ? "Recommendation approved" : "Recommendation rejected",
  }, { onSuccess: () => { setBody(null); setRejecting(false); setRejectReason(""); } });

  const describe = (e: { kind: string; from_value: string | null; to_value: string | null }): string => {
    switch (e.kind) {
      case "detected": return "Detected";
      case "detected_again": return "Detected again";
      case "reopened": return "Reopened by the analysis";
      case "cleared": return "Not found in the latest analysis";
      case "risk_changed": return `Risk changed from ${SEVERITY_LABEL[e.from_value as Severity]} to ${SEVERITY_LABEL[e.to_value as Severity]}`;
      case "reviewed": return "Marked as reviewed";
      case "status": return `Status changed from ${STATUS_LABEL[e.from_value as FindingStatus]} to ${STATUS_LABEL[e.to_value as FindingStatus]}`;
      case "assigned": return e.to_value ? `Assigned to ${nameOf(e.to_value)}` : "Unassigned";
      case "recommendation": return `Client recommendation ${e.to_value}`;
      default: return "Note";
    }
  };

  return (
    <>
      <Sheet open={!!id} onOpenChange={(o) => !o && onClose()}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
          {q.isError ? <p className="pt-8 text-sm text-destructive">{ledgerErrorMessage(q.error)}</p>
            : q.isLoading ? <div className="space-y-4 pt-8"><SheetTitle className="sr-only">Loading alert</SheetTitle><Skeleton className="h-8 w-2/3" /><Skeleton className="h-64" /></div>
            : !f ? <div className="pt-8"><SheetTitle>Alert not found</SheetTitle><SheetDescription>It may have been removed, or you may not have access to these books.</SheetDescription></div>
            : (
              <div className="space-y-6">
                <SheetHeader className="space-y-2 pr-6 text-left">
                  <div className="flex flex-wrap items-center gap-2"><SeverityBadge value={f.severity} /><span className="text-sm text-muted-foreground">{CATEGORY_LABEL[f.category]}</span></div>
                  <SheetTitle className="text-xl">{f.title}</SheetTitle>
                  <SheetDescription>{clientName(f.business_id)} · Detected {when(f.first_detected_at)}{f.cleared_at ? " · No longer detected" : ""}</SheetDescription>
                </SheetHeader>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label className="text-xs">Status</Label>
                    <Select value={f.status} disabled={!canWork || action.isPending}
                      onValueChange={(v) => (isClosed(v) ? setClosing(v as "resolved" | "dismissed") : setStatus(v as FindingStatus))}>
                      <SelectTrigger aria-label="Status"><SelectValue /></SelectTrigger>
                      <SelectContent>{STATUSES.map((s) => <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>)}</SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Assigned to</Label>
                    <Select value={f.assigned_to ?? UNASSIGNED} disabled={!canWork || action.isPending}
                      onValueChange={(v) => action.mutate({ run: () => supabase.rpc("fi_assign", { p_finding_id: f.id, p_user_id: v === UNASSIGNED ? null : v }), success: "Assignment saved" })}>
                      <SelectTrigger aria-label="Assigned to"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={UNASSIGNED}>Nobody</SelectItem>
                        {f.assigned_to && !people.data?.some((p) => p.user_id === f.assigned_to) && <SelectItem value={f.assigned_to}>{nameOf(f.assigned_to)}</SelectItem>}
                        {people.data?.map((p) => <SelectItem key={p.user_id} value={p.user_id}>{p.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {closing && (
                  <div className="space-y-2 rounded-lg border p-4">
                    <Label htmlFor="fi-reason">{closing === "resolved" ? "How was this resolved?" : "Why is this dismissed?"}</Label>
                    <Textarea id="fi-reason" value={reason} maxLength={2000} onChange={(e) => setReason(e.target.value)} autoFocus />
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="outline" onClick={() => setClosing(null)}>Cancel</Button>
                      <Button size="sm" disabled={!reason.trim() || action.isPending} onClick={() => setStatus(closing, reason)}>{closing === "resolved" ? "Mark as resolved" : "Dismiss alert"}</Button>
                    </div>
                  </div>
                )}
                {isClosed(f.status) && f.closed_reason && <p className="rounded-lg bg-muted p-3 text-sm"><span className="font-semibold">{STATUS_LABEL[f.status]}:</span> {f.closed_reason}</p>}
                {canWork && !f.reviewed_at && !isClosed(f.status) && (
                  <Button size="sm" variant="outline" disabled={action.isPending}
                    onClick={() => action.mutate({ run: () => supabase.rpc("fi_mark_reviewed", { p_finding_id: f.id }), success: "Marked as reviewed" })}>
                    <Check className="mr-2 h-4 w-4" />Mark as reviewed
                  </Button>
                )}
                {f.reviewed_at && <p className="text-xs text-muted-foreground">Reviewed by {nameOf(f.reviewed_by)} on {when(f.reviewed_at)}</p>}

                <dl className="space-y-4">
                  <Answer q="What was detected">{f.what_detected}</Answer>
                  <Answer q="Why it matters">{f.why_it_matters}</Answer>
                  <Answer q="Possible financial impact">{f.possible_impact}</Answer>
                  <Answer q="What to do">{f.staff_action}</Answer>
                  {riskReasons(f.facts).length > 0 && (
                    <Answer q={`Why the risk level is ${SEVERITY_LABEL[f.severity].toLowerCase()}`}>
                      <ul className="list-disc space-y-1 pl-5">{riskReasons(f.facts).map((r) => <li key={r}>{r}</li>)}</ul>
                    </Answer>
                  )}
                </dl>

                {q.data!.evidence.length > 0 && (
                  <section>
                    <h3 className="text-sm font-semibold">Supporting records</h3>
                    <Table className="mt-2">
                      <TableBody>
                        {q.data!.evidence.map((e) => (
                          <TableRow key={e.id}>
                            <TableCell className="py-2">
                              {e.kind === "entry" && e.entry_id
                                ? <button type="button" className="text-left underline-offset-2 hover:underline" onClick={() => setEntry(e.entry_id)}>{e.label}</button>
                                : e.kind === "account" && e.account_id ? <Link className="underline-offset-2 hover:underline" to={`/accounts/${e.account_id}/register`}>{e.label}</Link>
                                : e.kind === "document" && e.document_id ? <Link className="underline-offset-2 hover:underline" to={f.client_id
                                    ? `/financial-intelligence/${f.category === "payables" ? "payables" : "receivables"}?doc=${e.document_id}` : f.category === "payables" ? "/expenses" : `/invoice/${e.document_id}`}>{e.label}</Link>
                                : e.label}
                            </TableCell>
                            <TableCell className="whitespace-nowrap py-2 text-muted-foreground">{e.item_date ? formatIsoDate(e.item_date) : ""}</TableCell>
                            <TableCell className="py-2 text-right tabular-nums">{e.amount === null ? "" : formatMoney(toCents(e.amount))}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </section>
                )}

                <section className="space-y-2">
                  <h3 className="text-sm font-semibold">What to tell the client</h3>
                  {!latest ? <p className="text-sm text-muted-foreground">Nothing suggested. This is an internal matter.</p> : (
                    <div className="space-y-3 rounded-lg border p-4" style={{ borderColor: "hsl(var(--silver))" }}>
                      {draft && canWork
                        ? <Textarea aria-label="Client recommendation" rows={5} maxLength={4000} value={body ?? draft.body} onChange={(e) => setBody(e.target.value)} />
                        : <p className="whitespace-pre-line text-sm leading-relaxed">{latest.body}</p>}
                      <p className="text-xs text-muted-foreground">
                        {latest.status === "draft" ? "Draft. The client can't see this. Approving saves the final wording; it doesn't send anything."
                          : `${latest.status === "approved" ? "Approved" : "Rejected"} by ${nameOf(latest.decided_by)} on ${when(latest.decided_at!)}${latest.decision_reason ? `: ${latest.decision_reason}` : ""}. ${latest.status === "approved" ? "It has not been sent to the client." : ""}`}
                      </p>
                      {canWork && draft && !rejecting && (
                        <div className="flex gap-2">
                          <Button size="sm" disabled={action.isPending || !(body ?? draft.body).trim() || f.status === "dismissed"} onClick={() => decide("approve")}><Check className="mr-2 h-4 w-4" />Approve wording</Button>
                          <Button size="sm" variant="outline" onClick={() => setRejecting(true)}><X className="mr-2 h-4 w-4" />Reject</Button>
                        </div>
                      )}
                      {canWork && rejecting && (
                        <div className="space-y-2">
                          <Label htmlFor="fi-reject">Why is this rejected?</Label>
                          <Textarea id="fi-reject" rows={2} maxLength={2000} value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
                          <div className="flex gap-2">
                            <Button size="sm" disabled={!rejectReason.trim() || action.isPending} onClick={() => decide("reject")}>Reject recommendation</Button>
                            <Button size="sm" variant="outline" onClick={() => setRejecting(false)}>Cancel</Button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </section>

                <section className="space-y-3">
                  <h3 className="text-sm font-semibold">Internal notes and history</h3>
                  {canWork && (
                    <div className="space-y-2">
                      <Textarea aria-label="Add an internal note" placeholder="Add a note for your team" rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
                      <Button size="sm" variant="outline" disabled={!note.trim() || action.isPending}
                        onClick={() => action.mutate({ run: () => supabase.rpc("fi_add_note", { p_finding_id: f.id, p_note: note }), success: "Note added" }, { onSuccess: () => setNote("") })}>Add note</Button>
                    </div>
                  )}
                  <ol className="space-y-3 border-l pl-4">
                    {q.data!.events.map((e) => (
                      <li key={e.id} className="text-sm">
                        <p>{describe(e)}</p>
                        {e.note && <p className="mt-0.5 whitespace-pre-line rounded bg-muted px-2 py-1">{e.note}</p>}
                        <p className="text-xs text-muted-foreground">{nameOf(e.actor)} · {when(e.created_at)}</p>
                      </li>
                    ))}
                  </ol>
                </section>
              </div>
            )}
        </SheetContent>
      </Sheet>
      <JournalEntryDetailDialog entryId={entry} open={!!entry} onOpenChange={(o) => !o && setEntry(null)} />
    </>
  );
}
