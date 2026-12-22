import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Loader2, Search } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AccountPicker, type PickerAccount } from "@/components/bank/AccountPicker";
import { supabase } from "@/integrations/supabase/client";
import { formatMoney, toCents, type Cents } from "@/lib/money";
import { formatIsoDate, isValidIso } from "@/lib/reportPeriods";
import { accountName, type Basis } from "@/lib/reports";
import { buildGeneralLedger, sourceLabel, sourcePath, type GlRow } from "@/lib/generalLedger";
import {
  EmptyBooks, ExportMenu, ReportControls, ReportError, ReportHeading, ReportPage, ReportSkeleton,
} from "@/components/reports/ReportShell";
import { periodText, useReportSetup, useStableMeta } from "@/components/reports/useReport";
import { useRecordReportView } from "@/hooks/useQuickstart";

const PAGE = 500;

/**
 * General Ledger from the ledger (report_general_ledger): every posted line
 * per account with a running balance, filterable by account, period and
 * text; each line opens its journal entry and the transaction it came from.
 */
const GeneralLedger = () => {
  const [params] = useSearchParams();
  const fromParam = params.get("from"), toParam = params.get("to"), basisParam = params.get("basis");
  const initial = fromParam && toParam && isValidIso(fromParam) && isValidIso(toParam)
    ? { preset: "custom" as const, from: fromParam, to: toParam }
    : { preset: "this_month" as const };
  const { businessId, ctx, filters, setFilters, setPreset, valid, basis } = useReportSetup({
    ...initial, basis: basisParam === "cash" || basisParam === "accrual" ? (basisParam as Basis) : null,
  });
  const [accountId, setAccountId] = useState<string | null>(params.get("account"));
  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [entryId, setEntryId] = useState<string | null>(null);

  useEffect(() => { const t = setTimeout(() => setSearch(searchText.trim()), 300); return () => clearTimeout(t); }, [searchText]);
  useEffect(() => setLimit(PAGE), [businessId, accountId, search, filters.from, filters.to, basis]);

  const accounts = useQuery({
    queryKey: ["gl-accounts", businessId],
    enabled: !!businessId,
    queryFn: async () => {
      const { data, error } = await supabase.from("chart_of_accounts")
        .select("id, name, account_number, account_class, is_bank_account, is_active")
        .eq("business_id", businessId as string)
        .order("account_number", { ascending: true, nullsFirst: false });
      if (error) throw error;
      return (data ?? []) as unknown as PickerAccount[];
    },
  });

  const report = useQuery({
    queryKey: ["report", "gl", businessId, filters.from, filters.to, basis, accountId, search],
    enabled: !!businessId && valid,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("report_general_ledger", {
        p_business_id: businessId as string, p_from: filters.from, p_to: filters.to, p_basis: basis,
        p_account_ids: accountId ? [accountId] : null, p_search: search || null,
      });
      if (error) throw error;
      return (data ?? []) as GlRow[];
    },
  });

  const doc = useMemo(() => (report.data ? buildGeneralLedger(report.data) : null), [report.data]);
  const meta = useStableMeta(ctx, periodText("period", filters.from, filters.to), basis, report.data);
  useRecordReportView("general_ledger", businessId, !!report.data);
  const lineCount = report.data?.filter((r) => r.row_kind === "line").length ?? 0;

  // Screen rows: account header, lines, account total, capped at `limit` lines.
  const screen = useMemo(() => {
    const out: { type: "head" | "line" | "total"; row: GlRow; totals?: { debit: Cents; credit: Cents } }[] = [];
    if (!report.data) return out;
    let shown = 0;
    let current: string | null = null;
    let sums = { debit: 0, credit: 0 };
    let last: GlRow | null = null;
    const close = () => { if (last && current) out.push({ type: "total", row: last, totals: sums }); };
    for (const r of report.data) {
      if (r.account_id !== current) {
        close();
        if (shown >= limit) { current = null; last = null; break; }
        current = r.account_id; sums = { debit: 0, credit: 0 };
        out.push({ type: "head", row: r });
      }
      if (r.row_kind === "line") {
        if (shown >= limit) continue;
        shown++;
        sums = { debit: sums.debit + toCents(r.debit), credit: sums.credit + toCents(r.credit) };
        out.push({ type: "line", row: r });
      }
      last = r;
    }
    close();
    return out;
  }, [report.data, limit]);

  return (
    <ReportPage
      title="General Ledger"
      description="Every posted journal line, by account, with a running balance."
      controls={
        <div className="flex flex-col gap-3">
          <ReportControls mode="period" filters={filters} setFilters={setFilters} setPreset={setPreset}
            defaultBasis={ctx?.accounting_method ?? "accrual"} comparisons={["none"]} />
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Account</Label>
              <div className="flex items-center gap-2">
                <div className="w-[300px]">
                  <AccountPicker accounts={accounts.data ?? []} value={accountId} onChange={setAccountId} placeholder="All accounts" allowClear aria-label="Filter by account" />
                </div>
                {accountId && <Button variant="ghost" size="sm" onClick={() => setAccountId(null)}>All accounts</Button>}
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="gl-search" className="text-xs">Search entries</Label>
              <div className="relative">
                <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input id="gl-search" className="pl-8 w-[260px]" placeholder="Memo, description, entry #, reference"
                  value={searchText} onChange={(e) => setSearchText(e.target.value)} />
              </div>
            </div>
          </div>
        </div>
      }
      actions={<ExportMenu doc={doc} meta={meta} />}
    >
      {!businessId ? <EmptyBooks /> : !valid ? <p className="text-sm text-destructive">Choose a start date on or before the end date.</p>
        : report.error ? <ReportError error={report.error} />
        : !doc || !meta ? <ReportSkeleton /> : (
          <Card>
            <CardContent className="pt-6">
              <ReportHeading doc={doc} meta={meta} />
              {report.data!.length === 0 ? (
                <p className="text-center text-sm text-muted-foreground py-8">
                  {search ? "No journal lines match your search in this period." : "Nothing was posted in this period."}
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-[110px]">Date</TableHead>
                        <TableHead className="w-[110px]">Entry</TableHead>
                        <TableHead>Description</TableHead>
                        <TableHead>Source</TableHead>
                        <TableHead className="text-right">Debit</TableHead>
                        <TableHead className="text-right">Credit</TableHead>
                        <TableHead className="text-right">Balance</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {screen.map((s, i) => {
                        const r = s.row;
                        if (s.type === "head") {
                          return (
                            <TableRow key={`h${i}`} className="bg-muted/40 font-semibold">
                              <TableCell colSpan={6}>{accountName(r)}</TableCell>
                              <TableCell className="text-right tabular-nums">
                                {r.row_kind === "opening" ? <span title="Opening balance">{formatMoney(toCents(r.balance), { parentheses: true })}</span> : ""}
                              </TableCell>
                            </TableRow>
                          );
                        }
                        if (s.type === "total") {
                          return (
                            <TableRow key={`t${i}`} className="font-medium border-t">
                              <TableCell colSpan={4} className="pl-6">Total {accountName(r)}</TableCell>
                              <TableCell className="text-right tabular-nums">{formatMoney(s.totals!.debit)}</TableCell>
                              <TableCell className="text-right tabular-nums">{formatMoney(s.totals!.credit)}</TableCell>
                              <TableCell className="text-right tabular-nums">{formatMoney(toCents(r.balance), { parentheses: true })}</TableCell>
                            </TableRow>
                          );
                        }
                        const path = sourcePath(r.source_type);
                        return (
                          <TableRow key={`l${i}`} className="cursor-pointer hover:bg-muted/30" onClick={() => r.entry_id && setEntryId(r.entry_id)}>
                            <TableCell className="whitespace-nowrap">{formatIsoDate(r.entry_date)}</TableCell>
                            <TableCell className="whitespace-nowrap">
                              <button type="button" className="text-primary hover:underline" onClick={(e) => { e.stopPropagation(); if (r.entry_id) setEntryId(r.entry_id); }}>
                                {r.entry_number}
                              </button>
                            </TableCell>
                            <TableCell>
                              <div>{r.description || r.memo}</div>
                              {r.description && r.memo && r.description !== r.memo && <div className="text-xs text-muted-foreground">{r.memo}</div>}
                              {r.converted && <Badge variant="outline" className="mt-1 text-[10px]">Cash basis: from invoice</Badge>}
                            </TableCell>
                            <TableCell className="whitespace-nowrap">
                              {path ? (
                                <Link to={path} className="inline-flex items-center gap-1 text-primary hover:underline" onClick={(e) => e.stopPropagation()}>
                                  {sourceLabel(r.source_type)}<ExternalLink className="h-3 w-3" />
                                </Link>
                              ) : sourceLabel(r.source_type)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">{toCents(r.debit) ? formatMoney(toCents(r.debit)) : ""}</TableCell>
                            <TableCell className="text-right tabular-nums">{toCents(r.credit) ? formatMoney(toCents(r.credit)) : ""}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatMoney(toCents(r.balance), { parentheses: true })}</TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
              {lineCount > limit && (
                <div className="flex items-center justify-between pt-4 text-sm text-muted-foreground">
                  <span>Showing {limit.toLocaleString()} of {lineCount.toLocaleString()} lines. Exports include every line.</span>
                  <Button variant="outline" size="sm" onClick={() => setLimit((l) => l + PAGE)}>Show more</Button>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      <EntryDialog entryId={entryId} onClose={() => setEntryId(null)} />
    </ReportPage>
  );
};

interface EntryDetail {
  id: string;
  entry_number: string;
  entry_date: string;
  description: string | null;
  reference: string | null;
  status: string;
  source_type: string | null;
  void_reason: string | null;
  reverses_entry_id: string | null;
  lines: { line_no: number | null; debit: number; credit: number; description: string | null; account: { name: string; account_number: string | null } | null }[];
}

/** A journal entry with all of its lines (read through row-level security). */
function EntryDialog({ entryId, onClose }: { entryId: string | null; onClose: () => void }) {
  const q = useQuery({
    queryKey: ["journal-entry-detail", entryId],
    enabled: !!entryId,
    queryFn: async () => {
      const { data, error } = await supabase.from("journal_entries")
        .select("id, entry_number, entry_date, description, reference, status, source_type, void_reason, reverses_entry_id, lines:journal_entry_lines(line_no, debit, credit, description, account:chart_of_accounts(name, account_number))")
        .eq("id", entryId as string).maybeSingle();
      if (error) throw error;
      return data as unknown as EntryDetail | null;
    },
  });
  const e = q.data;
  const lines = [...(e?.lines ?? [])].sort((a, b) => (a.line_no ?? 0) - (b.line_no ?? 0));
  const path = sourcePath(e?.source_type ?? null);
  return (
    <Dialog open={!!entryId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Journal entry {e?.entry_number ?? ""}</DialogTitle>
          <DialogDescription>
            {e ? `${formatIsoDate(e.entry_date)} · ${sourceLabel(e.source_type)}${e.reference ? ` · Ref ${e.reference}` : ""}` : "Loading…"}
          </DialogDescription>
        </DialogHeader>
        {q.isLoading ? <Loader2 className="h-5 w-5 animate-spin" /> : !e ? <p className="text-sm text-muted-foreground">This entry couldn't be loaded.</p> : (
          <div className="space-y-3">
            {e.description && <p className="text-sm">{e.description}</p>}
            <div className="flex gap-2">
              <Badge variant={e.status === "posted" ? "default" : "secondary"}>{e.status === "voided" ? "Voided" : e.status === "posted" ? "Posted" : e.status}</Badge>
              {e.reverses_entry_id && <Badge variant="outline">Void / reversal entry</Badge>}
              {e.void_reason && <span className="text-xs text-muted-foreground">Reason: {e.void_reason}</span>}
            </div>
            <Table>
              <TableHeader><TableRow><TableHead>Account</TableHead><TableHead>Description</TableHead><TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead></TableRow></TableHeader>
              <TableBody>
                {lines.map((l, i) => (
                  <TableRow key={i}>
                    <TableCell>{l.account ? accountName({ account_number: l.account.account_number, account_name: l.account.name }) : ""}</TableCell>
                    <TableCell>{l.description}</TableCell>
                    <TableCell className="text-right tabular-nums">{toCents(l.debit) ? formatMoney(toCents(l.debit)) : ""}</TableCell>
                    <TableCell className="text-right tabular-nums">{toCents(l.credit) ? formatMoney(toCents(l.credit)) : ""}</TableCell>
                  </TableRow>
                ))}
                <TableRow className="font-semibold border-t">
                  <TableCell colSpan={2}>Total</TableCell>
                  <TableCell className="text-right tabular-nums">{formatMoney(lines.reduce((s, l) => s + toCents(l.debit), 0))}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatMoney(lines.reduce((s, l) => s + toCents(l.credit), 0))}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
            {path && (
              <Button asChild variant="outline" size="sm">
                <Link to={path}><ExternalLink className="h-4 w-4 mr-2" />Open the original transaction</Link>
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default GeneralLedger;
