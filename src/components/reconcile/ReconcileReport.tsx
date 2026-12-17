import { useMemo, useState } from "react";
import { Undo2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CheckBanner, ExportMenu, ReportHeading, ReportTable } from "@/components/reports/ReportShell";
import type { ReportContext } from "@/components/reports/useReport";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { formatIsoDate } from "@/lib/reportPeriods";
import { buildReconciliationReport, reconPeriodText, type ReconLine, type ReconSummary } from "@/lib/reconciliation";
import type { ReportMeta } from "@/lib/reports";

/** A reconciliation as a report (completed ones, or a draft for read-only users), with export and undo. */
export function ReconcileReport({ summary, lines, ctx, onUndone }: {
  summary: ReconSummary;
  lines: ReconLine[];
  ctx: ReportContext | null;
  onUndone: () => void;
}) {
  const { toast } = useToast();
  const doc = useMemo(() => buildReconciliationReport(summary, lines), [summary, lines]);
  const meta = useMemo<ReportMeta | null>(() => ctx && ({
    firmName: ctx.firm_name, clientName: ctx.client_name, booksName: ctx.books_name,
    period: reconPeriodText(summary), basis: "accrual", basisText: "Bank reconciliation", generatedAt: new Date(),
  }), [ctx, summary]);

  const [undoOpen, setUndoOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const undo = async () => {
    setSaving(true);
    const { error } = await supabase.rpc("undo_reconciliation", { p_reconciliation_id: summary.id, p_reason: reason.trim() });
    setSaving(false);
    if (error) { toast({ title: "Couldn't undo", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
    setUndoOpen(false);
    setReason("");
    toast({ title: "Reconciliation reopened", description: "Its ticks are kept; any adjustment it posted was voided." });
    onUndone();
  };

  return (
    <Card>
      <CardContent className="pt-6 space-y-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-2">
            {summary.status === "reconciled"
              ? <Badge className="bg-emerald-600 hover:bg-emerald-600">Reconciled</Badge>
              : <Badge variant="secondary">In progress</Badge>}
            {summary.completed_at && (
              <span className="text-sm text-muted-foreground">
                {formatIsoDate(summary.completed_at)}{summary.completed_by_name ? ` by ${summary.completed_by_name}` : ""}
              </span>
            )}
          </div>
          <div className="flex gap-2">
            {summary.can_undo && (
              <Button variant="outline" size="sm" onClick={() => setUndoOpen(true)}><Undo2 className="h-4 w-4 mr-2" />Undo</Button>
            )}
            <ExportMenu doc={doc} meta={meta} />
          </div>
        </div>
        {meta && <ReportHeading doc={doc} meta={meta} />}
        <CheckBanner doc={doc} okText="The difference is $0.00: the cleared transactions match the statement." />
        <ReportTable doc={doc} />
        {doc.notes.map((n) => <p key={n} className="text-xs text-muted-foreground">{n}</p>)}
      </CardContent>

      <Dialog open={undoOpen} onOpenChange={setUndoOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Undo this reconciliation?</DialogTitle>
            <DialogDescription>
              The reconciliation for the statement ending {formatIsoDate(summary.period_end)} goes back to in progress and its
              transactions can be changed again.{summary.adjustment_entry_id ? " The adjustment it posted will be voided." : ""}{" "}
              This is recorded in the audit log with your reason.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="undo-reason">Reason</Label>
            <Textarea id="undo-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setUndoOpen(false)}>Cancel</Button>
            <Button variant="destructive" disabled={saving || reason.trim() === ""} onClick={undo}>
              {saving ? "Undoing…" : "Undo reconciliation"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
