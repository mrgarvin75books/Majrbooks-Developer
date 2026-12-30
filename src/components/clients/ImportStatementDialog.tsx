import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as XLSX from "xlsx";
import { AlertTriangle, CheckCircle2, FileSpreadsheet, FileText, Loader2, Upload } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";
import { formatMoney } from "@/lib/money";
import {
  detectColumns, findHeaderRow, findYearHint, parseLines, pickTransactionSheet,
  type Cell, type ColumnMapping, type SignConvention,
} from "@/lib/statementImport";
import { categorize } from "@/lib/categorizeRules";
import { sheetCategory } from "@/lib/sheetCategories";
import { extractPdfPages, parsePdfStatement, PdfReadError, type PdfPage } from "@/lib/pdfStatement";
import { accountFingerprint, guessPayee } from "@/lib/bankLines";
import { coversSeveralBanks, fileApprovalOf } from "@/lib/fileApproval";
import {
  approvalEvidence, approveImportedLines, fileApprovalInstalled, matchSavedLines, placeLines, reasonCounts, type ApproveResult, type SavedLine,
} from "@/lib/consolidatedImport";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clientId: string;
  clientName: string;
  onImported: () => void;
  /** Bank account (in the client's books) to put the lines in, if already known. */
  defaultBankAccountId?: string | null;
}

interface BankChoice { id: string; name: string }

/** The client's books and their bank accounts, or null when step B isn't installed / no books yet. */
async function loadBankChoices(clientId: string): Promise<{ businessId: string; accounts: BankChoice[] } | null> {
  const { data: biz, error } = await supabase.from("businesses").select("id").eq("client_id", clientId).maybeSingle();
  if (error || !biz) return null;
  const probe = await supabase.from("client_statement_transactions").select("bank_account_id").limit(1);
  if (probe.error) return null; // the bank-line update isn't installed yet
  const { data: accounts } = await supabase.from("chart_of_accounts").select("id, name, account_number")
    .eq("business_id", biz.id).eq("is_bank_account", true).eq("is_active", true).order("account_number");
  return { businessId: biz.id, accounts: (accounts ?? []).map((a) => ({ id: a.id, name: a.name })) };
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 20_000;
const NONE = "__none__";

type Summary = {
  added: number; duplicates: number; updated: number; errors: number;
  /** Lines the file approves: posted now, already in the books, or left under review with the reason. */
  approvedInFile: number; posted: number; alreadyPosted: number; left: ApproveResult["skipped"]; otherBank: number;
  note: string | null;
};

/**
 * Imports a client's bank statement from Excel, CSV or PDF — no AI. For
 * spreadsheets, columns are detected automatically and can be corrected; PDFs
 * are read from their text (see pdfStatement.ts). Lines are categorised by
 * rules; lines already imported are skipped. Lines a consolidated workbook marks
 * as approved are then posted by the database (approve_imported_lines), which
 * leaves anything doubtful under review.
 */
export function ImportStatementDialog({ open, onOpenChange, clientId, clientName, onImported, defaultBankAccountId = null }: Props) {
  const queryClient = useQueryClient();
  /** Whether the database can keep and act on the file's approvals. */
  const [approvals, setApprovals] = useState(false);
  const [canPost, setCanPost] = useState(false);
  const [books, setBooks] = useState<{ businessId: string; accounts: BankChoice[] } | null>(null);
  const [bankAccountId, setBankAccountId] = useState<string | null>(defaultBankAccountId);
  useEffect(() => {
    if (!open) return;
    let live = true;
    loadBankChoices(clientId).then(async (b) => {
      const [ready, keeper] = await Promise.all([
        fileApprovalInstalled(supabase),
        b ? supabase.rpc("can_keep_books", { p_business_id: b.businessId }).then((r) => r.data === true) : false,
      ]);
      if (!live) return;
      setApprovals(ready);
      setCanPost(keeper);
      setBooks(b);
      setBankAccountId((cur) => cur ?? defaultBankAccountId ?? (b?.accounts.length === 1 ? b.accounts[0].id : null));
    });
    return () => { live = false; };
  }, [open, clientId, defaultBankAccountId]);
  const [fileName, setFileName] = useState("");
  const [workbook, setWorkbook] = useState<XLSX.WorkBook | null>(null);
  const [pdfPages, setPdfPages] = useState<PdfPage[] | null>(null);
  const [reading, setReading] = useState(false);
  const [sheet, setSheet] = useState("");
  /** Sheet chosen automatically because it holds the transactions (shown to the user). */
  const [autoSheet, setAutoSheet] = useState<string | null>(null);
  const [rows, setRows] = useState<Cell[][]>([]);
  /** Year for "1/3"-style dates, from the file name or sheet titles. */
  const [yearHint, setYearHint] = useState<number | null>(null);
  const [headerRow, setHeaderRow] = useState(0);
  const [mapping, setMapping] = useState<ColumnMapping>({ date: null, description: null, amount: null, debit: null, credit: null });
  const [sign, setSign] = useState<SignConvention>("negative_is_out");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<Summary | null>(null);

  const reset = () => {
    setFileName(""); setWorkbook(null); setPdfPages(null); setReading(false); setSheet(""); setAutoSheet(null); setRows([]); setYearHint(null); setHeaderRow(0);
    setMapping({ date: null, description: null, amount: null, debit: null, credit: null });
    setSign("negative_is_out"); setError(null); setDone(null); setSaving(false);
  };

  const loadSheet = (wb: XLSX.WorkBook, name: string) => {
    const data = XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[name], { header: 1, raw: true, defval: null, blankrows: false });
    if (data.length > MAX_ROWS) {
      setError(`This sheet has ${data.length.toLocaleString()} rows. Split it into files of up to ${MAX_ROWS.toLocaleString()} rows.`);
      return;
    }
    const h = findHeaderRow(data);
    setSheet(name);
    setRows(data);
    setHeaderRow(h);
    setMapping(detectColumns(data[h] ?? []));
  };

  const onFile = async (file: File | undefined) => {
    reset();
    if (!file) return;
    if (!/\.(xlsx|xls|csv|pdf)$/i.test(file.name)) { setError("Choose a PDF, Excel (.xlsx, .xls) or CSV file."); return; }
    if (file.size > MAX_FILE_BYTES) { setError("That file is larger than 10 MB. Split it into smaller periods."); return; }
    if (/\.pdf$/i.test(file.name)) {
      setReading(true);
      try {
        const pages = await extractPdfPages(await file.arrayBuffer());
        setFileName(file.name);
        setPdfPages(pages);
      } catch (e) {
        setError(e instanceof PdfReadError ? e.message : "This PDF couldn't be read. Try downloading the statement from the bank again, or use CSV / Excel.");
      } finally {
        setReading(false);
      }
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array", cellDates: true, raw: false });
      if (!wb.SheetNames.length) { setError("This file has no sheets."); return; }
      setFileName(file.name);
      setWorkbook(wb);
      // Open the sheet with the transaction list, not a summary tab that happens to come first.
      const sheets = wb.SheetNames.map((name) => ({
        name,
        rows: XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[name], { header: 1, raw: true, defval: null, blankrows: false }).slice(0, MAX_ROWS + 1),
      }));
      const year = findYearHint(file.name, sheets);
      setYearHint(year);
      const best = pickTransactionSheet(sheets, year);
      setAutoSheet(best && wb.SheetNames.length > 1 ? best.name : null);
      loadSheet(wb, best?.name ?? wb.SheetNames[0]);
    } catch {
      setError("This file couldn't be read. If it's from your bank, try downloading it again as CSV or Excel.");
    }
  };

  const pdfResult = useMemo(() => (pdfPages ? parsePdfStatement(pdfPages, sign) : null), [pdfPages, sign]);
  const parsed = useMemo(
    () => pdfResult ?? (rows.length ? parseLines(rows, headerRow, mapping, sign, yearHint) : null),
    [pdfResult, rows, headerRow, mapping, sign, yearHint],
  );
  const prepared = useMemo(() => {
    if (!parsed) return [];
    const placed = placeLines(parsed.lines, books?.accounts ?? [], books ? bankAccountId : null);
    return parsed.lines.map((l, i) => {
      // The workbook's own Schedule C category wins; the built-in rules fill the gaps.
      const fromSheet = sheetCategory(l.sheet);
      return { ...l, ...(fromSheet ?? categorize(l.description, l.direction)), fromSheet: !!fromSheet, sheetCat: fromSheet, inFile: fileApprovalOf(l.approval),
        /** Approved, but the file doesn't say what it was for, so it can't be posted. */
        noCategory: !fromSheet && !l.sheet?.category && !l.approval?.account, ...placed[i] };
    });
  }, [parsed, books, bankAccountId]);

  const header = rows[headerRow] ?? [];
  const colOptions = header.map((h, i) => ({ value: String(i), label: `${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) : ""}: ${String(h ?? "").slice(0, 30) || "(blank)"}` }));
  const singleAmount = mapping.amount !== null;
  const mappingOk = !!pdfResult || mapping.date !== null && (mapping.amount !== null || mapping.debit !== null || mapping.credit !== null);
  const period = prepared.length ? { start: prepared.reduce((a, l) => (l.date < a ? l.date : a), prepared[0].date), end: prepared.reduce((a, l) => (l.date > a ? l.date : a), prepared[0].date) } : null;
  const totals = prepared.reduce((t, l) => (l.direction === "in" ? { ...t, in: t.in + l.cents } : { ...t, out: t.out + l.cents }), { in: 0, out: 0 });
  const approvedCount = approvals ? prepared.filter((l) => l.inFile === "approved").length : 0;
  const pendingInFile = prepared.filter((l) => l.inFile === "pending").length;
  const approvedNoBank = approvals ? prepared.filter((l) => l.inFile === "approved" && !l.bankAccountId).length : 0;
  const severalBanks = coversSeveralBanks(prepared.map((l) => l.bank));
  const approvedNoCategory = approvals ? prepared.filter((l) => l.inFile === "approved" && l.noCategory).length : 0;
  const willPost = approvals && canPost ? prepared.filter((l) => l.inFile === "approved" && l.bankAccountId && !l.noCategory).length : 0;
  const review = prepared.filter((l) => (l.type === "needs_review" && !(approvals && l.inFile === "approved" && !l.noCategory)) || l.inFile === "pending").length;
  const fromSheetCount = prepared.filter((l) => l.fromSheet).length;

  const setCol = (key: keyof ColumnMapping) => (v: string) => setMapping((m) => ({ ...m, [key]: v === NONE ? null : Number(v) }));

  const importNow = async () => {
    if (!prepared.length) return;
    setSaving(true);
    setError(null);
    try {
      const { data: batch, error: batchErr } = await supabase
        .from("client_statement_imports")
        .insert({ client_id: clientId, file_name: fileName.slice(0, 255), sheet_name: pdfResult ? "PDF" : sheet, row_count: prepared.length, period_start: period?.start ?? null, period_end: period?.end ?? null })
        .select("id")
        .single();
      if (batchErr) throw batchErr;

      // Find which lines are already saved for this client, then insert the rest.
      // Load the saved lines for the statement's dates page by page rather than
      // sending every fingerprint in the request: hundreds of long fingerprints
      // make the URL too long and the server answers "Bad Request".
      // A line counts as already imported when the same line (same fingerprint)
      // is saved with no bank account yet or in the same bank account.
      const withBank = !!books;
      const saved: SavedLine[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error: e } = await supabase.from("client_statement_transactions")
          .select(withBank || approvals ? "id, fingerprint, bank_account_id, status" : "id, fingerprint")
          .eq("client_id", clientId)
          .gte("txn_date", period!.start).lte("txn_date", period!.end)
          .order("id").range(from, from + 999);
        if (e) throw e;
        saved.push(...((data ?? []) as unknown as SavedLine[]));
        if (!data || data.length < 1000) break;
      }
      const matches = matchSavedLines(prepared, saved);
      const file = { importId: batch.id, fileName, severalBanks };
      const evidenceOf = (l: (typeof prepared)[number]) => (approvals ? approvalEvidence(l, l.sheetCat, file) : null);
      const fresh = prepared.filter((_, i) => !matches[i]);
      for (let i = 0; i < fresh.length; i += 500) {
        const { error: e } = await supabase.from("client_statement_transactions").upsert(
          fresh.slice(i, i + 500).map((l) => ({
            client_id: clientId,
            import_id: batch.id,
            txn_date: l.date,
            description: l.description,
            amount: l.cents / 100,
            direction: l.direction,
            type: l.type,
            category: l.category,
            notes: l.notes,
            fingerprint: accountFingerprint(l.bankAccountId, l.fingerprint),
            ...(withBank ? { bank_account_id: l.bankAccountId, payee: guessPayee(l.description) } : {}),
            ...(approvals ? { import_approval: evidenceOf(l) } : {}),
          })),
          { onConflict: "client_id,fingerprint", ignoreDuplicates: true },
        );
        if (e) throw e;
      }
      await supabase.from("client_statement_imports")
        .update({ imported_count: fresh.length, duplicate_count: prepared.length - fresh.length })
        .eq("id", batch.id);

      // Lines saved earlier (e.g. from the uncategorised tab of the same workbook)
      // take the workbook's categories when this sheet has them. Lines already in
      // the books, or excluded, keep what they have.
      const recat = new Map<string, { patch: { type: string; category: string; notes: string }; ids: string[] }>();
      prepared.forEach((l, i) => {
        const m = matches[i];
        if (!l.fromSheet || !m || (m.line.status ?? "for_review") !== "for_review") return;
        const patch = { type: l.type, category: l.category, notes: l.notes };
        const k = JSON.stringify(patch);
        if (!recat.has(k)) recat.set(k, { patch, ids: [] });
        recat.get(k)!.ids.push(m.line.id);
      });
      let updated = 0;
      for (const { patch, ids } of recat.values()) {
        for (let i = 0; i < ids.length; i += 100) {
          const { error: e } = await supabase.from("client_statement_transactions").update(patch)
            .eq("client_id", clientId).in("id", ids.slice(i, i + 100));
          if (e) throw e;
          updated += ids.slice(i, i + 100).length;
        }
      }

      // What this file says about lines saved earlier.
      const inFile = prepared.map((l, i) => ({ l, m: matches[i] }));
      const known = inFile.filter(({ l, m }) => m && !m.otherBank && m.line.status === "for_review" && evidenceOf(l));
      for (let i = 0; i < known.length; i += 500) {
        const { error: e } = await supabase.rpc("save_import_approvals", {
          p_import_id: batch.id,
          p_lines: known.slice(i, i + 500).map(({ l, m }) => ({ id: m!.line.id, evidence: evidenceOf(l) })),
        });
        if (e) throw e;
      }

      // Post what the file approves. Everything is saved by now, so if this stops
      // half way the rest simply waits under review and can be finished later.
      const approved = approvals ? inFile.filter(({ l }) => l.inFile === "approved") : [];
      const alreadyPosted = approved.filter(({ m }) => m && ["approved", "matched"].includes(m.line.status ?? "")).length;
      let result: ApproveResult = { approved: 0, skipped: [] };
      let note: string | null = null;
      if (approved.length > alreadyPosted) {
        if (!books) note = "This client's books aren't open yet. Open them, add the bank account, and finish these on the books' Transactions page.";
        else if (!canPost) note = "You can import but not post to these books. An accountant can finish these on the books' Transactions page.";
        else {
          try {
            const newIds: string[] = [];
            for (let from = 0; ; from += 1000) {
              const { data, error: e } = await supabase.from("client_statement_transactions").select("id")
                .eq("import_id", batch.id).eq("file_approval", "approved").order("id").range(from, from + 999);
              if (e) throw e;
              newIds.push(...(data ?? []).map((d) => d.id));
              if (!data || data.length < 1000) break;
            }
            result = await approveImportedLines(supabase, newIds);
            // Lines saved earlier without a bank account take the one this file puts them in.
            const byBank = new Map<string | null, string[]>();
            for (const { l, m } of approved) {
              if (!m || m.otherBank || m.line.status !== "for_review") continue;
              byBank.set(l.bankAccountId, [...(byBank.get(l.bankAccountId) ?? []), m.line.id]);
            }
            for (const [bank, ids] of byBank) {
              const r = await approveImportedLines(supabase, ids, bank);
              result = { approved: result.approved + r.approved, skipped: [...result.skipped, ...r.skipped] };
            }
          } catch (e) {
            note = `The lines were imported, but posting the approved ones stopped: ${ledgerErrorMessage(e)} You can finish on the books' Transactions page.`;
          }
        }
      }

      // Fill category suggestions in the client's books (never posts anything).
      if (books) await supabase.rpc("suggest_bank_lines", { p_business_id: books.businessId, p_line_ids: null });

      setDone({ added: fresh.length, duplicates: prepared.length - fresh.length, updated, errors: parsed?.errors.length ?? 0,
        approvedInFile: approved.length, posted: result.approved, alreadyPosted, left: result.skipped,
        otherBank: matches.filter((m) => m?.otherBank).length, note });
      queryClient.invalidateQueries({ queryKey: ["firm-dashboard"] });
      onImported();
    } catch (e) {
      const msg = (e as { message?: string })?.message ?? "Import failed";
      setError(/relation .* does not exist|could not find the table/i.test(msg)
        ? "The database isn't ready for statement imports yet (the update for this feature hasn't been installed)."
        : msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); onOpenChange(o); }}>
      <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import bank statement for {clientName}</DialogTitle>
          <DialogDescription>
            Upload the statement as a PDF, Excel or CSV file downloaded from the bank's website. Lines already imported are skipped automatically.
          </DialogDescription>
        </DialogHeader>

        {done ? (
          <div className="space-y-4 py-4">
            <div className="flex items-center gap-2 text-lg font-medium"><CheckCircle2 className="h-6 w-6 text-green-600" /> Import complete</div>
            <ul className="text-sm space-y-1">
              <li><strong>{done.added}</strong> new transaction{done.added === 1 ? "" : "s"} added</li>
              {done.duplicates > 0 && (
                <li>
                  <strong>{done.duplicates}</strong> already imported before, not added again
                  {done.updated > 0 && <> ({done.updated} of them updated to the workbook's categories)</>}
                </li>
              )}
              {done.posted > 0 && (
                <li><strong>{done.posted}</strong> approved in the file: now <strong>Consolidated</strong>, <strong>Approved</strong> and posted to the books</li>
              )}
              {done.alreadyPosted > 0 && <li><strong>{done.alreadyPosted}</strong> approved in the file were already in the books and stay approved</li>}
              {done.note && done.approvedInFile > done.posted + done.alreadyPosted && <li className="text-yellow-700">{done.note}</li>}
              {reasonCounts(done.left).map(([reason, n]) => (
                <li key={reason} className="text-yellow-700"><strong>{n}</strong> approved in the file but left under review: {reason}</li>
              ))}
              {done.otherBank > 0 && (
                <li className="text-yellow-700"><strong>{done.otherBank}</strong> already imported under a different bank account than this file says; not added again or posted</li>
              )}
              {done.errors > 0 && <li className="text-destructive"><strong>{done.errors}</strong> row{done.errors === 1 ? "" : "s"} couldn't be read and were left out</li>}
            </ul>
            <div className="flex gap-2">
              <Button onClick={() => { reset(); onOpenChange(false); }}>Done</Button>
              <Button variant="outline" onClick={reset}>Import another file</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            {books && (
              <div className="space-y-1 max-w-sm">
                <Label>Bank account in the books</Label>
                {books.accounts.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    This client's books have no bank accounts yet. Add one on the Bank accounts page so these lines can be posted; you can still import now and choose the account later.
                  </p>
                ) : (
                  <Select value={bankAccountId ?? NONE} onValueChange={(v) => setBankAccountId(v === NONE ? null : v)}>
                    <SelectTrigger aria-label="Bank account"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {books.accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}
                      <SelectItem value={NONE}>Choose later</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </div>
            )}
            <label className="flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed p-6 cursor-pointer hover:bg-muted/40">
              <Upload className="h-8 w-8 text-muted-foreground" />
              <span className="text-sm font-medium">{reading ? "Reading PDF…" : fileName || "Click to choose a PDF, Excel or CSV file"}</span>
              <span className="text-xs text-muted-foreground">.pdf, .xlsx, .xls or .csv · up to 10 MB</span>
              <input type="file" accept=".pdf,.xlsx,.xls,.csv" disabled={reading}className="hidden" onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ""; }} />
            </label>

            {error && <Alert variant="destructive"><AlertTriangle className="h-4 w-4" /><AlertDescription>{error}</AlertDescription></Alert>}

            {pdfResult && (
              <div className="space-y-3">
                {pdfResult.lines.length === 0 ? (
                  <Alert variant="destructive">
                    <AlertTriangle className="h-4 w-4" />
                    <AlertDescription>
                      No transactions were found in this PDF. Its layout may not be one we can read. Download the statement as CSV or Excel from the bank's website and import that instead.
                    </AlertDescription>
                  </Alert>
                ) : (
                  <Alert>
                    <FileText className="h-4 w-4" />
                    <AlertDescription>
                      Read from the PDF's text. Compare the totals below with the statement before importing.
                      {pdfResult.statementTotals.in !== null && (
                        <> Statement deposits: <strong>{formatMoney(pdfResult.statementTotals.in)}</strong>{pdfResult.statementTotals.in === totals.in ? " ✓ matches" : ` (found ${formatMoney(totals.in)})`}.</>
                      )}
                      {pdfResult.statementTotals.out !== null && (
                        <> Statement withdrawals: <strong>{formatMoney(pdfResult.statementTotals.out)}</strong>{pdfResult.statementTotals.out === totals.out ? " ✓ matches" : ` (found ${formatMoney(totals.out)})`}.</>
                      )}
                    </AlertDescription>
                  </Alert>
                )}
                {pdfResult.yearGuessed && pdfResult.lines.length > 0 && (
                  <Alert variant="destructive">
                    <AlertTriangle className="h-4 w-4" />
                    <AlertDescription>The statement doesn't show a year, so {new Date().getFullYear()} was assumed. Check the dates below.</AlertDescription>
                  </Alert>
                )}
                {pdfResult.signBased > 0 && (
                  <div className="space-y-1 max-w-sm">
                    <Label>Money going out is shown as</Label>
                    <Select value={sign} onValueChange={(v) => setSign(v as SignConvention)}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="negative_is_out">Negative numbers (most bank statements)</SelectItem>
                        <SelectItem value="positive_is_out">Positive numbers (most credit card statements)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            )}

            {((workbook && rows.length > 0) || (pdfResult && pdfResult.lines.length > 0)) && (
              <>
                {workbook && <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {workbook.SheetNames.length > 1 && (
                    <div className="space-y-1">
                      <Label>Sheet</Label>
                      <Select value={sheet} onValueChange={(v) => loadSheet(workbook, v)}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>{workbook.SheetNames.map((n) => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
                      </Select>
                    </div>
                  )}
                  <div className="space-y-1">
                    <Label>Header row</Label>
                    <Select value={String(headerRow)} onValueChange={(v) => { const h = Number(v); setHeaderRow(h); setMapping(detectColumns(rows[h] ?? [])); }}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {rows.slice(0, 25).map((r, i) => (
                          <SelectItem key={i} value={String(i)}>Row {i + 1}: {r.filter((c) => c !== null && c !== "").slice(0, 3).map(String).join(" · ").slice(0, 40) || "(empty)"}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {(["date", "description"] as const).map((k) => (
                    <div key={k} className="space-y-1">
                      <Label className="capitalize">{k} column</Label>
                      <Select value={mapping[k] === null ? NONE : String(mapping[k])} onValueChange={setCol(k)}>
                        <SelectTrigger><SelectValue placeholder="Choose column" /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>(none)</SelectItem>
                          {colOptions.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                  <div className="space-y-1">
                    <Label>Amounts are in</Label>
                    <Select value={singleAmount ? "single" : "split"} onValueChange={(v) => setMapping((m) => v === "single"
                      ? { ...m, amount: m.amount ?? m.debit ?? m.credit, debit: null, credit: null }
                      : { ...m, debit: m.debit ?? m.amount, credit: m.credit, amount: null })}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="single">One amount column</SelectItem>
                        <SelectItem value="split">Separate money in / money out columns</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {singleAmount ? (
                    <>
                      <div className="space-y-1">
                        <Label>Amount column</Label>
                        <Select value={mapping.amount === null ? NONE : String(mapping.amount)} onValueChange={setCol("amount")}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>{colOptions.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1">
                        <Label>Money going out is shown as</Label>
                        <Select value={sign} onValueChange={(v) => setSign(v as SignConvention)}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="negative_is_out">Negative numbers (most banks)</SelectItem>
                            <SelectItem value="positive_is_out">Positive numbers</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </>
                  ) : (
                    (["debit", "credit"] as const).map((k) => (
                      <div key={k} className="space-y-1">
                        <Label>{k === "debit" ? "Money out column" : "Money in column"}</Label>
                        <Select value={mapping[k] === null ? NONE : String(mapping[k])} onValueChange={setCol(k)}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NONE}>(none)</SelectItem>
                            {colOptions.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      </div>
                    ))
                  )}
                  {([
                    ["category", "Schedule C line / category column (optional)", "(none: use built-in rules)"],
                    ["treatment", "Treatment column (optional)", "(none: use built-in rules)"],
                    ...(singleAmount ? [["direction", "In / out column (optional)", "(none: use the amount's sign)"] as const] : []),
                    ["period", "Month / year column (optional)", "(none: dates include the year)"],
                    ["approval", "Approval status column (optional)", "(none: lines go to review)"],
                    ["consolidation", "Consolidation status column (optional)", "(none)"],
                    ["account", "Ledger account column (optional)", "(none: use the category)"],
                    ["bank", "Bank account column (optional)", "(none: use the bank account above)"],
                  ] as const).map(([k, label, noneLabel]) => (
                    <div key={k} className="space-y-1">
                      <Label>{label}</Label>
                      <Select value={mapping[k] == null ? NONE : String(mapping[k])} onValueChange={setCol(k)}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>{noneLabel}</SelectItem>
                          {colOptions.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                </div>}

                {workbook && autoSheet && sheet === autoSheet && sheet !== workbook.SheetNames[0] && (
                  <p className="text-sm text-muted-foreground">
                    Opened the "{autoSheet}" sheet because it holds the transaction list. Other sheets can be chosen above.
                  </p>
                )}
                {workbook && yearHint && mapping.date !== null
                  && rows.slice(headerRow + 1, headerRow + 50).some((r) => typeof r?.[mapping.date!] === "string" && /^\s*\d{1,2}[-/.]\d{1,2}\s*$/.test(String(r[mapping.date!])))
                  && (mapping.period == null || prepared.length > 0) && (
                  <Alert>
                    <AlertTriangle className="h-4 w-4" />
                    <AlertDescription>
                      Some dates don't show a year (like "1/3"), so they were read as <strong>{yearHint}</strong>, taken from the file name or sheet title. Check the dates below.
                    </AlertDescription>
                  </Alert>
                )}
                {workbook && mappingOk && prepared.length === 0 && (
                  <Alert>
                    <AlertDescription>
                      No transactions found on this sheet. Choose the sheet that lists one transaction per row (with a date and an amount), not a summary or P&amp;L.
                    </AlertDescription>
                  </Alert>
                )}

                {!mappingOk ? (
                  <Alert><AlertDescription>Choose the date column and the amount column(s) to see the preview.</AlertDescription></Alert>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-2 text-sm">
                      <Badge variant="secondary"><FileSpreadsheet className="h-3 w-3 mr-1" />{prepared.length} transactions</Badge>
                      {period && <Badge variant="outline">{period.start} to {period.end}</Badge>}
                      <Badge variant="outline">In {formatMoney(totals.in)}</Badge>
                      <Badge variant="outline">Out {formatMoney(totals.out)}</Badge>
                      {fromSheetCount > 0 && <Badge variant="outline" className="border-green-600 text-green-700">{fromSheetCount} categorised from the sheet</Badge>}
                      {review > 0 && <Badge variant="outline" className="border-yellow-500 text-yellow-700">{review} to review after import</Badge>}
                    </div>

                    {(approvedCount > 0 || pendingInFile > 0) && (
                      <Alert>
                        <CheckCircle2 className="h-4 w-4" />
                        <AlertDescription className="space-y-1">
                          <p>
                            The file marks <strong>{approvedCount}</strong> transaction{approvedCount === 1 ? "" : "s"} as approved
                            {pendingInFile > 0 && <> and <strong>{pendingInFile}</strong> as not approved, which will stay under Needs review</>}.
                            {willPost > 0 && <> Importing posts the approved ones to this client's books; any the books can't accept stay under review with the reason.</>}
                          </p>
                          {approvedCount > 0 && !books && <p>This client's books aren't open yet, so approved transactions are imported but can't be posted until they are.</p>}
                          {approvedCount > 0 && books && !canPost && <p>You can't post to these books, so an accountant will need to finish the approved ones.</p>}
                          {approvedNoCategory > 0 && (
                            <p><strong>{approvedNoCategory}</strong> approved transaction{approvedNoCategory === 1 ? " has" : "s have"} no category in the file and will stay under review until someone chooses one.</p>
                          )}
                          {books && canPost && approvedNoBank > 0 && (
                            <p>
                              <strong>{approvedNoBank}</strong> approved transaction{approvedNoBank === 1 ? " has" : "s have"} no bank account, so can't be posted.{" "}
                              {severalBanks ? "The file covers several bank accounts and some aren't in the books under the same name." : "Choose the bank account above."}
                            </p>
                          )}
                        </AlertDescription>
                      </Alert>
                    )}
                    {!approvals && prepared.some((l) => l.inFile === "approved") && (
                      <Alert><AlertDescription>This file has approvals, but the database update that uses them isn't installed yet. All lines will go to review.</AlertDescription></Alert>
                    )}

                    {parsed && (parsed.zeroAmount ?? 0) > 0 && (
                      <p className="text-xs text-muted-foreground">
                        {parsed.zeroAmount} line{parsed.zeroAmount === 1 ? "" : "s"} with a $0.00 amount left out (nothing to record).
                      </p>
                    )}
                    {parsed && parsed.errors.length > 0 && (
                      <Alert variant="destructive">
                        <AlertTriangle className="h-4 w-4" />
                        <AlertDescription>
                          {parsed.errors.length} row{parsed.errors.length === 1 ? "" : "s"} can't be read and will be left out:{" "}
                          {parsed.errors.slice(0, 5).map((e) => (e.row > 0 ? `row ${e.row} (${e.reason})` : e.reason)).join("; ")}{parsed.errors.length > 5 ? "…" : ""}
                        </AlertDescription>
                      </Alert>
                    )}

                    <div className="rounded-md border overflow-x-auto max-h-[320px]">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Date</TableHead>
                            <TableHead>Description</TableHead>
                            <TableHead className="text-right">In</TableHead>
                            <TableHead className="text-right">Out</TableHead>
                            <TableHead>Suggested category</TableHead>
                            {(approvedCount > 0 || pendingInFile > 0) && <TableHead>In the file</TableHead>}
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {prepared.slice(0, 50).map((l) => (
                            <TableRow key={`${l.bankAccountId}:${l.fingerprint}`}>
                              <TableCell className="whitespace-nowrap">{l.date}</TableCell>
                              <TableCell className="max-w-[280px] truncate">{l.description}</TableCell>
                              <TableCell className="text-right font-mono">{l.direction === "in" ? formatMoney(l.cents) : ""}</TableCell>
                              <TableCell className="text-right font-mono">{l.direction === "out" ? formatMoney(l.cents) : ""}</TableCell>
                              <TableCell className={l.type === "needs_review" ? "text-yellow-700" : undefined}>{l.category}</TableCell>
                              {(approvedCount > 0 || pendingInFile > 0) && (
                                <TableCell className={l.inFile === "approved" ? "text-green-700" : "text-yellow-700"}>
                                  {l.inFile === "approved" ? "Approved" : l.inFile === "pending" ? "Not approved" : ""}
                                </TableCell>
                              )}
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                    {prepared.length > 50 && <p className="text-xs text-muted-foreground">Showing the first 50 of {prepared.length}.</p>}
                    <p className="text-xs text-muted-foreground">
                      Check a few lines: money in should be deposits and money out should be payments. If they're the wrong way round{pdfResult && pdfResult.signBased === 0 ? ", the PDF layout may not be one we can read; use CSV or Excel instead" : ', change "Money going out is shown as"'}.
                    </p>

                    <div className="flex justify-end gap-2">
                      <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
                      <Button onClick={importNow} disabled={saving || prepared.length === 0}>
                        {saving ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" /> Importing…</> : `Import ${prepared.length} transactions${willPost > 0 ? ` and post ${willPost} approved` : ""}`}
                      </Button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
