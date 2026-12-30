import { useEffect, useMemo, useState } from "react";
import * as XLSX from "xlsx";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { formatMoney, toCents } from "@/lib/money";
import type { Cell } from "@/lib/statementImport";
import { ARAP_WORDS, detectArapColumns, findArapHeader, readArapRows, type ArapColumns, type ArapField, type ArapKind } from "@/lib/arap";

const MAX_BYTES = 10 * 1024 * 1024, MAX_ROWS = 3000, NONE = "none";
interface Summary { added: number; added_open: number; updated: number; unchanged: number; skipped: { row: number; party?: string; number?: string | null; reason: string }[]; not_in_file: number }

/** Imports an open-invoices or unpaid-bills list (Excel or CSV): choose, check, import. */
export function ArapImportDialog({ open, onClose, businessId, booksName, kind }: { open: boolean; onClose: () => void; businessId: string; booksName: string; kind: ArapKind }) {
  const w = ARAP_WORDS[kind];
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [sheet, setSheet] = useState<{ name: string; rows: Cell[][]; header: number } | null>(null);
  const [cols, setCols] = useState<ArapColumns>({});
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setSheet(null); setCols({}); setSummary(null); setError(null); } }, [open]);
  const parsed = useMemo(() => (sheet ? readArapRows(sheet.rows, sheet.header, cols, kind) : null), [sheet, cols, kind]);

  const read = async (file: File | undefined) => {
    setSheet(null); setSummary(null); setError(null);
    if (!file) return;
    if (file.size > MAX_BYTES) return setError("Choose a file under 10 MB.");
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: true, raw: false });
      for (const name of wb.SheetNames) {
        const rows = XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[name], { header: 1, raw: true, defval: null, blankrows: true });
        const header = findArapHeader(rows);
        if (header >= 0) { setSheet({ name: file.name, rows, header }); setCols(detectArapColumns(rows[header])); return; }
      }
      setError("No column headings were found. The file needs at least a date column and an amount or open balance column.");
    } catch { setError("This file couldn't be read. Save it as Excel (.xlsx) or CSV and try again."); }
  };

  const send = async (dry: boolean) => {
    if (!parsed) return;
    setBusy(true); setError(null);
    const { data, error: e } = await supabase.rpc("arap_import", { p_business_id: businessId, p_kind: kind, p_rows: JSON.parse(JSON.stringify(parsed.rows)), p_dry_run: dry });
    setBusy(false);
    if (e) return setError(ledgerErrorMessage(e));
    const s = data as unknown as Summary;
    if (dry) return setSummary(s);
    await queryClient.invalidateQueries({ queryKey: ["fi"] });
    toast({ title: "Import finished", description: `${s.added} added, ${s.updated} updated.` });
    onClose();
  };

  const header = sheet ? sheet.rows[sheet.header] : [];
  const fields: [ArapField, string][] = [["party", kind === "invoice" ? "Customer" : "Vendor"], ["number", "Number"], ["doc_date", "Date"], ["due_date", "Due date"], ["amount", "Amount"], ["open", "Open balance"]];
  const ready = !!parsed && parsed.rows.length > 0 && parsed.rows.length <= MAX_ROWS && cols.doc_date !== undefined && (cols.amount !== undefined || cols.open !== undefined);
  const skipped = summary && parsed ? [...parsed.skipped, ...summary.skipped].sort((a, b) => a.row - b.row) : [];

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import {w.docs}</DialogTitle>
          <DialogDescription>For {booksName}. Use an {kind === "invoice" ? "open invoices or receivables aging detail" : "unpaid bills or payables aging detail"} report, in Excel or CSV. Nothing is posted to the books.</DialogDescription>
        </DialogHeader>
        <div className="space-y-1"><Label htmlFor="arap-file">File</Label><Input id="arap-file" type="file" accept=".xlsx,.xls,.csv" disabled={busy} onChange={(e) => void read(e.target.files?.[0])} /></div>
        {sheet && !summary && (
          <div className="space-y-3">
            <p className="text-sm font-medium">Which column is which?</p>
            <div className="grid gap-3 sm:grid-cols-2">
              {fields.map(([f, label]) => (
                <div key={f} className="space-y-1"><Label className="text-xs">{label}</Label>
                  <Select value={cols[f] === undefined ? NONE : String(cols[f])} onValueChange={(v) => setCols((c) => ({ ...c, [f]: v === NONE ? undefined : Number(v) }))}>
                    <SelectTrigger aria-label={label}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>{f === "party" ? "Headings above each group" : "Not in the file"}</SelectItem>
                      {Array.from(header, (h, i) => <SelectItem key={i} value={String(i)}>{String(h ?? "").trim() || `Column ${i + 1}`}</SelectItem>)}
                    </SelectContent>
                  </Select></div>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">
              {parsed!.rows.length > MAX_ROWS ? "This file has more than 3,000 rows. Split it and import the parts one by one." : `${parsed!.rows.length} ${parsed!.rows.length === 1 ? w.doc : w.docs} found.`}
              {cols.open === undefined && " Without an open balance column, everything counts as unpaid."}
              {cols.due_date === undefined && " Without due dates, nothing can be overdue."}
            </p>
          </div>
        )}
        {summary && (
          <div className="space-y-3 text-sm" data-testid="arap-summary">
            <p className="font-medium">Here is what will happen:</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>{summary.added} new, with {formatMoney(toCents(summary.added_open))} open</li>
              {summary.updated > 0 && <li>{summary.updated} already here, with less open in the file: the difference is marked as settled</li>}
              {summary.unchanged > 0 && <li>{summary.unchanged} already here, no change</li>}
              {skipped.length > 0 && <li>{skipped.length} row{skipped.length === 1 ? "" : "s"} skipped</li>}
              {summary.not_in_file > 0 && <li>{summary.not_in_file} open {summary.not_in_file === 1 ? w.doc : w.docs} here {summary.not_in_file === 1 ? "is" : "are"} not in the file. {summary.not_in_file === 1 ? "It stays" : "They stay"} open; check whether {summary.not_in_file === 1 ? "it was" : "they were"} paid.</li>}
            </ul>
            {skipped.length > 0 && (
              <div className="max-h-40 overflow-y-auto rounded-lg border p-3"><ul className="space-y-1 text-xs">{skipped.slice(0, 200).map((s, i) => <li key={i}>Row {s.row}: {s.reason}</li>)}</ul></div>
            )}
          </div>
        )}
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <DialogFooter>
          {summary ? <Button variant="outline" disabled={busy} onClick={() => setSummary(null)}>Back</Button> : <Button variant="outline" onClick={onClose}>Cancel</Button>}
          {summary
            ? <Button disabled={busy || summary.added + summary.updated === 0} onClick={() => void send(false)}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Import</Button>
            : <Button disabled={busy || !ready} onClick={() => void send(true)}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Check file</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
