import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCheck, Download, History, Landmark, Loader2, MoreHorizontal, RotateCcw, Search, Sparkles, SplitSquareHorizontal, Upload, Wand2,
} from "lucide-react";
import Layout from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { supabase } from "@/integrations/supabase/client";
import { useBooks } from "@/contexts/BooksContext";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { BooksPicker, BooksUnavailable } from "@/components/books/BooksPicker";
import { ImportStatementDialog } from "@/components/clients/ImportStatementDialog";
import { AccountPicker, accountLabel, type PickerAccount } from "@/components/bank/AccountPicker";
import {
  emptyRule, HistoryDialog, MatchDialog, ReasonDialog, RulesDialog, SplitDialog, type RuleDraft,
} from "@/components/bank/BankLineDialogs";
import { BulkLinesDialog } from "@/components/bank/BulkLinesDialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { downloadCsv } from "@/lib/csv";
import { formatMoney, toCents } from "@/lib/money";
import {
  BANK_LINE_COLUMNS, confidenceLabel, isConsolidated, lineProgress, readyToApprove, SOURCE_LABELS, STATUS_LABELS, type BankLine, type SplitPart,
} from "@/lib/bankLines";
import type { BulkLine } from "@/lib/bulkApprove";
import { approveImportedLines, fileApprovalInstalled, reasonCounts } from "@/lib/consolidatedImport";

type Tab = "for_review" | "posted" | "consolidated" | "excluded" | "all";
const PAGE = 200;
const ANY = "__any__";

interface Filters {
  search: string;
  bank: string;
  direction: string;
  from: string;
  to: string;
  category: string | null;
}
const noFilters: Filters = { search: "", bank: ANY, direction: ANY, from: "", to: "", category: null };

/** Books whose suggestions were already filled in this session (once each is enough). */
const suggestedThisSession = new Set<string>();

/** Text safe to put inside a PostgREST or() filter. */
const searchTerm = (s: string) => s.replace(/[,()%*\\:"']/g, " ").trim().slice(0, 100);

/** The parts of a query the page's filters use; each returns the same query. */
interface Filterable<Q> {
  is(column: string, value: null): Q;
  eq(column: string, value: string): Q;
  gte(column: string, value: string): Q;
  lte(column: string, value: string): Q;
  or(filter: string): Q;
}

function withFilters<Q>(query: Q, filters: Filters): Q {
  let q = query as Q & Filterable<Q & Filterable<Q>>;
  if (filters.bank === "none") q = q.is("bank_account_id", null) as typeof q;
  else if (filters.bank !== ANY) q = q.eq("bank_account_id", filters.bank) as typeof q;
  if (filters.direction !== ANY) q = q.eq("direction", filters.direction) as typeof q;
  if (filters.from) q = q.gte("txn_date", filters.from) as typeof q;
  if (filters.to) q = q.lte("txn_date", filters.to) as typeof q;
  if (filters.category) q = q.or(`account_id.eq.${filters.category},suggested_account_id.eq.${filters.category}`) as typeof q;
  const term = searchTerm(filters.search);
  if (term) q = q.or(`description.ilike.%${term}%,payee.ilike.%${term}%`) as typeof q;
  return q;
}

const BookTransactions = () => {
  const { books, canKeepBooks } = useBooks();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const businessId = books?.kind === "client" ? books.business_id : null;
  const clientId = books?.kind === "client" ? books.client_id : null;

  const [tab, setTab] = useState<Tab>("for_review");
  const [filters, setFilters] = useState<Filters>(noFilters);
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkAccount, setBulkAccount] = useState<string | null>(null);
  const [bulkBank, setBulkBank] = useState<string | null>(null);
  const [bulkMode, setBulkMode] = useState<"approve" | "bank" | null>(null);
  const [bulkSelected, setBulkSelected] = useState<BulkLine[] | null>(null);
  const [confirmTransfer, setConfirmTransfer] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [finishBank, setFinishBank] = useState<string | null>(null);
  const [splitLine, setSplitLine] = useState<BankLine | null>(null);
  const [matchLine, setMatchLine] = useState<BankLine | null>(null);
  const [historyLine, setHistoryLine] = useState<BankLine | null>(null);
  const [recatLine, setRecatLine] = useState<BankLine | null>(null);
  const [unapproveLine, setUnapproveLine] = useState<BankLine | null>(null);
  const [excludeIds, setExcludeIds] = useState<string[] | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);

  const accountsQ = useQuery({
    queryKey: ["coa-picker", businessId],
    enabled: !!businessId,
    queryFn: async (): Promise<PickerAccount[]> => {
      const { data, error } = await supabase.from("chart_of_accounts")
        .select("id, name, account_number, account_class, is_bank_account, is_active").eq("business_id", businessId!);
      if (error) throw error;
      return data ?? [];
    },
  });
  const accounts = useMemo(() => accountsQ.data ?? [], [accountsQ.data]);
  const byId = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const bankAccounts = useMemo(() => accounts.filter((a) => a.is_bank_account), [accounts]);

  const summaryQ = useQuery({
    queryKey: ["bank-lines-summary", businessId],
    enabled: !!businessId,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("bank_lines_summary", { p_business_id: businessId! });
      if (error) throw error;
      return data as {
        count: number; money_in: number; money_out: number; by_status: Partial<Record<BankLine["status"], number>>;
        for_review_with_suggestion: number; for_review_without_bank_account: number;
        /** Missing until the consolidated-import update is installed. */
        consolidated?: number; file_approved_waiting?: number; file_approved_without_bank_account?: number;
      };
    },
  });

  // Lines imported before the client's books existed join them when the books
  // are first opened; fill their suggestions once (D1). Never posts anything.
  useEffect(() => {
    if (!businessId || suggestedThisSession.has(businessId)) return;
    suggestedThisSession.add(businessId);
    supabase.rpc("suggest_bank_lines", { p_business_id: businessId, p_line_ids: null }).then(({ data, error }) => {
      if (!error && data) {
        queryClient.invalidateQueries({ queryKey: ["bank-lines", businessId] });
        queryClient.invalidateQueries({ queryKey: ["bank-lines-summary", businessId] });
      }
    });
  }, [businessId, queryClient]);

  const linesQ = useQuery({
    queryKey: ["bank-lines", businessId, tab, filters, limit],
    enabled: !!businessId,
    queryFn: async () => {
      let q = supabase.from("client_statement_transactions")
        .select(BANK_LINE_COLUMNS + ((await fileApprovalInstalled(supabase)) ? ", file_approval" : ""), { count: "exact" }).eq("business_id", businessId!);
      if (tab === "for_review") q = q.eq("status", "for_review");
      else if (tab === "posted") q = q.in("status", ["approved", "matched"]);
      else if (tab === "consolidated") q = q.in("status", ["approved", "matched"]).eq("file_approval", "approved");
      else if (tab === "excluded") q = q.eq("status", "excluded");
      q = withFilters(q, filters);
      const { data, error, count } = await q.order("txn_date", { ascending: false }).order("created_at", { ascending: false }).range(0, limit - 1);
      if (error) throw error;
      return { rows: (data ?? []) as unknown as BankLine[], total: count ?? 0 };
    },
  });
  const rows = useMemo(() => linesQ.data?.rows ?? [], [linesQ.data]);

  const refresh = async () => {
    setSelected(new Set());
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["bank-lines", businessId] }),
      queryClient.invalidateQueries({ queryKey: ["bank-lines-summary", businessId] }),
      queryClient.invalidateQueries({ queryKey: ["coa", businessId] }),
      queryClient.invalidateQueries({ queryKey: ["bank-accounts", businessId] }),
      queryClient.invalidateQueries({ queryKey: ["firm-dashboard"] }),
      queryClient.invalidateQueries({ queryKey: ["client-stmt-lines", clientId] }),
    ]);
  };

  const fail = (title: string, error: unknown) => toast({ title, description: ledgerErrorMessage(error), variant: "destructive" });

  const patchLine = async (id: string, patch: Partial<Pick<BankLine, "suggested_account_id" | "bank_account_id" | "payee">> | { split: SplitPart[] | null }) => {
    const { error } = await supabase.from("client_statement_transactions").update(patch as never).eq("id", id);
    if (error) { fail("Couldn't save", error); return false; }
    await refresh();
    return true;
  };

  /** Every line under review that fits the filters, not only the ones on screen. */
  const loadForReview = async (): Promise<BulkLine[]> => {
    const columns = "id, txn_date, description, payee, amount, direction, bank_account_id, suggested_account_id, suggestion_source, suggestion_confidence, split"
      + ((await fileApprovalInstalled(supabase)) ? ", file_approval" : "");
    const all: BulkLine[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await withFilters(supabase.from("client_statement_transactions").select(columns)
        .eq("business_id", businessId!).eq("status", "for_review"), filters)
        .order("txn_date", { ascending: false }).order("id").range(from, from + 999);
      if (error) throw error;
      all.push(...((data ?? []) as unknown as BulkLine[]));
      if (!data || data.length < 1000) return all;
    }
  };

  const approve = async (ids: string[], accountId: string | null = null, bankAccountId: string | null = null) => {
    setBusy("approve");
    const { data, error } = await supabase.rpc("approve_bank_lines", { p_line_ids: ids, p_account_id: accountId, p_bank_account_id: bankAccountId });
    setBusy(null);
    if (error) { fail("Nothing was approved", error); return; }
    const r = data as { approved: number; skipped: { id: string; reason: string }[] };
    const reasons = [...new Set(r.skipped.map((s) => s.reason))].join("; ");
    toast({
      title: `${r.approved} line${r.approved === 1 ? "" : "s"} posted to the books`,
      description: r.skipped.length ? `${r.skipped.length} skipped: ${reasons}.` : undefined,
    });
    setBulkAccount(null);
    setBulkBank(null);
    await refresh();
  };

  /** Posts the waiting lines an imported file already approved (e.g. imported before the bank account was set up). */
  const finishApproved = async () => {
    setBusy("finish");
    try {
      const own: string[] = [], needBank: string[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase.from("client_statement_transactions")
          .select("id, bank_account_id, import_approval").eq("business_id", businessId!).eq("status", "for_review")
          .eq("file_approval", "approved").order("id").range(from, from + 999);
        if (error) throw error;
        // A line from a file covering several banks needs its own bank account chosen, not one for all.
        for (const l of data ?? []) {
          const named = (l.import_approval as { bank?: string } | null)?.bank;
          (l.bank_account_id || named || !finishBank ? own : needBank).push(l.id);
        }
        if (!data || data.length < 1000) break;
      }
      const a = await approveImportedLines(supabase, own);
      const b = await approveImportedLines(supabase, needBank, finishBank);
      const left = reasonCounts([...a.skipped, ...b.skipped]);
      const n = a.approved + b.approved;
      toast({
        title: `${n} line${n === 1 ? "" : "s"} posted to the books`,
        description: left.length ? `Left under review: ${left.map(([reason, c]) => `${c} ${reason}`).join("; ")}.` : undefined,
      });
    } catch (e) {
      fail("Posting stopped", e);
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  const include = async (ids: string[]) => {
    const { error } = await supabase.rpc("include_bank_lines", { p_line_ids: ids });
    if (error) { fail("Couldn't put the lines back", error); return; }
    await refresh();
  };

  const runSuggestions = async () => {
    setBusy("suggest");
    const { data, error } = await supabase.rpc("suggest_bank_lines", { p_business_id: businessId!, p_line_ids: null });
    setBusy(null);
    if (error) { fail("Couldn't refresh suggestions", error); return; }
    toast({ title: "Suggestions refreshed", description: `${data} line${data === 1 ? "" : "s"} got a new suggestion. Nothing was posted.` });
    await refresh();
  };

  const exportCsv = () => {
    downloadCsv(`${(books?.name ?? "transactions").replace(/[^\w.-]+/g, "_")}-transactions.csv`, [
      ["Date", "Description", "Payee", "Bank account", "Money in", "Money out", "Status", "Category", "Suggested category", "Suggestion source", "Notes"],
      ...rows.map((l) => [
        l.txn_date, l.description, l.payee ?? "", accountLabel(byId.get(l.bank_account_id ?? "")),
        l.direction === "in" ? Number(l.amount) : "", l.direction === "out" ? Number(l.amount) : "",
        STATUS_LABELS[l.status],
        l.split ? "Split" : accountLabel(byId.get(l.account_id ?? "")),
        accountLabel(byId.get(l.suggested_account_id ?? "")),
        l.suggestion_source ? SOURCE_LABELS[l.suggestion_source] : "", l.notes,
      ]),
    ]);
  };

  const selectedRows = rows.filter((l) => selected.has(l.id));
  const selReview = selectedRows.filter((l) => l.status === "for_review");
  const selNoBank = selReview.filter((l) => !l.bank_account_id).length;
  const selReady = selReview.filter((l) => readyToApprove({ ...l, bank_account_id: l.bank_account_id ?? bulkBank }));
  const approveAllAs = () => approve(selReview.map((l) => l.id), bulkAccount, bulkBank);
  const selExcluded = selectedRows.filter((l) => l.status === "excluded");
  const allSelected = rows.length > 0 && rows.every((l) => selected.has(l.id));
  const s = summaryQ.data;

  if (books && books.kind !== "client") {
    return (
      <Layout>
        <div className="p-6 space-y-6">
          <Header />
          <Alert><AlertDescription>
            Bank lines are imported and reviewed per bookkeeping client. Choose a client's books above. The firm's own bank feed stays on the
            existing <Link className="underline" to="/bank-transactions">Bank Transactions</Link> page for now.
          </AlertDescription></Alert>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="p-6 space-y-6">
        <Header />
        <BooksUnavailable />

        {businessId && (
          <>
            <div className="grid gap-4 md:grid-cols-4">
              <SummaryCard title="For review" loading={summaryQ.isLoading} value={String(s?.by_status?.for_review ?? 0)}
                note={s ? `${s.for_review_with_suggestion} with a suggested category` : undefined} />
              <SummaryCard title="In the books" loading={summaryQ.isLoading}
                value={String((s?.by_status?.approved ?? 0) + (s?.by_status?.matched ?? 0))}
                note={[s?.consolidated ? `${s.consolidated} consolidated` : "", s?.by_status?.matched ? `${s.by_status.matched} matched to existing entries` : ""].filter(Boolean).join(" · ") || undefined} />
              <SummaryCard title="Money in" loading={summaryQ.isLoading} value={formatMoney(toCents(s?.money_in ?? 0))} note="excluding excluded lines" />
              <SummaryCard title="Money out" loading={summaryQ.isLoading} value={formatMoney(toCents(s?.money_out ?? 0))} note="excluding excluded lines" />
            </div>

            {(s?.for_review_without_bank_account ?? 0) > 0 && (
              <Alert><AlertDescription>
                {s!.for_review_without_bank_account} line{s!.for_review_without_bank_account === 1 ? " has" : "s have"} no bank account yet.
                {bankAccounts.length === 0
                  ? <> Add the client's bank account on the <Link className="underline" to="/bank-accounts">Bank accounts</Link> page first.</>
                  : <> Use “Set bank account” to choose one for many at once.</>}
              </AlertDescription></Alert>
            )}

            {(s?.file_approved_waiting ?? 0) > 0 && (
              <Alert><AlertDescription className="flex flex-wrap items-center gap-2">
                <span>
                  {s!.file_approved_waiting} line{s!.file_approved_waiting === 1 ? " was" : "s were"} approved in an imported file but {s!.file_approved_waiting === 1 ? "isn't" : "aren't"} posted yet.
                  {!canKeepBooks && " An accountant can finish them."}
                </span>
                {canKeepBooks && (s!.file_approved_without_bank_account ?? 0) > 0 && (
                  <Select value={finishBank ?? undefined} onValueChange={setFinishBank}>
                    <SelectTrigger className="h-8 w-56" aria-label="Bank account for approved lines without one"><SelectValue placeholder="Bank account if missing" /></SelectTrigger>
                    <SelectContent>{bankAccounts.filter((a) => a.is_active).map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}</SelectContent>
                  </Select>
                )}
                {canKeepBooks && (
                  <Button size="sm" onClick={finishApproved} disabled={busy === "finish"}>
                    {busy === "finish" ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <CheckCheck className="mr-1 h-4 w-4" />} Check and post them
                  </Button>
                )}
              </AlertDescription></Alert>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setImportOpen(true)} disabled={!clientId}><Upload className="mr-2 h-4 w-4" /> Import statement</Button>
              {canKeepBooks && (
                <Button onClick={() => { setBulkSelected(null); setBulkMode("approve"); }} disabled={!s?.by_status?.for_review}><CheckCheck className="mr-2 h-4 w-4" /> Approve by category</Button>
              )}
              {bankAccounts.length > 0 && (
                <Button variant="outline" onClick={() => { setBulkSelected(null); setBulkMode("bank"); }} disabled={!s?.by_status?.for_review}>
                  <Landmark className="mr-2 h-4 w-4" /> Set bank account
                </Button>
              )}
              <Button variant="outline" onClick={runSuggestions} disabled={busy === "suggest"}>
                {busy === "suggest" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />} Refresh suggestions
              </Button>
              <Button variant="outline" onClick={() => { setRuleDraft(null); setRulesOpen(true); }}><Wand2 className="mr-2 h-4 w-4" /> Rules</Button>
              <Button variant="outline" onClick={exportCsv} disabled={!rows.length}><Download className="mr-2 h-4 w-4" /> Export CSV</Button>
              {!canKeepBooks && <Badge variant="secondary">You can prepare categories; an accountant approves</Badge>}
            </div>

            <Card>
              <CardContent className="pt-6 space-y-4">
                <Tabs value={tab} onValueChange={(v) => { setTab(v as Tab); setSelected(new Set()); setLimit(PAGE); }}>
                  <TabsList>
                    <TabsTrigger value="for_review">For review {s?.by_status?.for_review ? `(${s.by_status.for_review})` : ""}</TabsTrigger>
                    <TabsTrigger value="posted">In the books</TabsTrigger>
                    {s?.consolidated !== undefined && <TabsTrigger value="consolidated">Consolidated {s.consolidated ? `(${s.consolidated})` : ""}</TabsTrigger>}
                    <TabsTrigger value="excluded">Excluded</TabsTrigger>
                    <TabsTrigger value="all">All</TabsTrigger>
                  </TabsList>
                </Tabs>

                <div className="grid gap-2 md:grid-cols-[1fr_180px_130px_150px_150px_200px]">
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                    <Input className="pl-9" placeholder="Search description or payee" aria-label="Search transactions" value={filters.search}
                      onChange={(e) => { setFilters({ ...filters, search: e.target.value }); setLimit(PAGE); }} />
                  </div>
                  <Select value={filters.bank} onValueChange={(v) => setFilters({ ...filters, bank: v })}>
                    <SelectTrigger aria-label="Bank account filter"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY}>All bank accounts</SelectItem>
                      {bankAccounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}
                      <SelectItem value="none">No bank account</SelectItem>
                    </SelectContent>
                  </Select>
                  <Select value={filters.direction} onValueChange={(v) => setFilters({ ...filters, direction: v })}>
                    <SelectTrigger aria-label="Money in or out"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY}>In and out</SelectItem><SelectItem value="in">Money in</SelectItem><SelectItem value="out">Money out</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input type="date" aria-label="From date" value={filters.from} onChange={(e) => setFilters({ ...filters, from: e.target.value })} />
                  <Input type="date" aria-label="To date" value={filters.to} onChange={(e) => setFilters({ ...filters, to: e.target.value })} />
                  <AccountPicker accounts={accounts} value={filters.category} onChange={(id) => setFilters({ ...filters, category: id })}
                    placeholder="Any category" allowClear aria-label="Category filter" />
                </div>

                {selected.size > 0 && (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 p-2 text-sm">
                    <span className="font-medium">{selected.size} selected</span>
                    {selReview.length > 0 && bankAccounts.length > 0 && (
                      <Button size="sm" variant="outline" onClick={() => { setBulkSelected(selReview); setBulkMode("bank"); }}>
                        <Landmark className="mr-1 h-4 w-4" /> Set bank account…
                      </Button>
                    )}
                    {canKeepBooks && selReview.length > 0 && (
                      <>
                        {selNoBank > 0 && (
                          <Select value={bulkBank ?? ""} onValueChange={setBulkBank}>
                            <SelectTrigger className="h-9 w-60" aria-label="Bank account for selected lines without one"><SelectValue placeholder={`Bank account for ${selNoBank}`} /></SelectTrigger>
                            <SelectContent>{bankAccounts.filter((a) => a.is_active).map((a) => <SelectItem key={a.id} value={a.id}>Bank: {a.name}</SelectItem>)}</SelectContent>
                          </Select>
                        )}
                        <Button size="sm" disabled={!selReady.length || busy === "approve"} onClick={() => approve(selReady.map((l) => l.id), null, bulkBank)}>
                          {busy === "approve" ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <CheckCheck className="mr-1 h-4 w-4" />}
                          Approve {selReady.length} with their categories
                        </Button>
                        <div className="w-56"><AccountPicker accounts={accounts} value={bulkAccount} onChange={setBulkAccount} placeholder="…or change all to category" aria-label="Change all to category" /></div>
                        <Button size="sm" variant="outline" disabled={!bulkAccount || (selNoBank > 0 && !bulkBank) || busy === "approve"}
                          onClick={() => (byId.get(bulkAccount!)?.is_bank_account ? setConfirmTransfer(true) : approveAllAs())}>Approve {selReview.length} in this category</Button>
                        <Button size="sm" variant="outline" onClick={() => setExcludeIds(selReview.map((l) => l.id))}>Exclude</Button>
                      </>
                    )}
                    {canKeepBooks && selExcluded.length > 0 && (
                      <Button size="sm" variant="outline" onClick={() => include(selExcluded.map((l) => l.id))}>Put {selExcluded.length} back under review</Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
                  </div>
                )}

                {linesQ.error ? (
                  <Alert variant="destructive"><AlertDescription>
                    {/bank_account_id|status/.test(ledgerErrorMessage(linesQ.error))
                      ? "The database update for transaction review (step B) isn't installed yet."
                      : ledgerErrorMessage(linesQ.error)}
                  </AlertDescription></Alert>
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-8">
                            <Checkbox aria-label="Select all" checked={allSelected}
                              onCheckedChange={(v) => setSelected(v ? new Set(rows.map((l) => l.id)) : new Set())} />
                          </TableHead>
                          <TableHead>Date</TableHead>
                          <TableHead>Description</TableHead>
                          <TableHead>Bank account</TableHead>
                          <TableHead className="text-right">Out</TableHead>
                          <TableHead className="text-right">In</TableHead>
                          <TableHead className="min-w-[240px]">Category</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {linesQ.isLoading ? Array.from({ length: 6 }).map((_, i) => (
                          <TableRow key={i}><TableCell colSpan={9}><Skeleton className="h-6 w-full" /></TableCell></TableRow>
                        )) : rows.length === 0 ? (
                          <TableRow><TableCell colSpan={9} className="text-center text-muted-foreground py-10">
                            {tab === "for_review" ? "Nothing to review. Import a statement to get started." : "No transactions match."}
                          </TableCell></TableRow>
                        ) : rows.map((l) => (
                          <LineRow key={l.id} line={l} accounts={accounts} byId={byId} bankAccounts={bankAccounts} canKeepBooks={canKeepBooks}
                            selected={selected.has(l.id)} busy={busy === l.id}
                            onSelect={(v) => setSelected((cur) => { const n = new Set(cur); if (v) n.add(l.id); else n.delete(l.id); return n; })}
                            onCategory={(id) => patchLine(l.id, { suggested_account_id: id })}
                            onBank={(id) => patchLine(l.id, { bank_account_id: id })}
                            onApprove={async () => { setBusy(l.id); await approve([l.id]); setBusy(null); }}
                            onSplit={() => setSplitLine(l)} onMatch={() => setMatchLine(l)} onHistory={() => setHistoryLine(l)}
                            onExclude={() => setExcludeIds([l.id])} onInclude={() => include([l.id])}
                            onRecategorize={() => setRecatLine(l)} onUnapprove={() => setUnapproveLine(l)}
                            onRule={() => {
                              const text = (l.payee || l.description).slice(0, 40);
                              setRuleDraft(emptyRule({
                                name: text, match_field: l.payee ? "payee" : "description", match_text: text, direction: l.direction,
                                account_id: l.account_id ?? l.suggested_account_id,
                              }));
                              setRulesOpen(true);
                            }}
                          />
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
                {linesQ.data && linesQ.data.total > rows.length && (
                  <div className="flex items-center justify-center gap-3 text-sm text-muted-foreground">
                    Showing {rows.length} of {linesQ.data.total}
                    <Button size="sm" variant="outline" onClick={() => setLimit((n) => n + PAGE)}>Show more</Button>
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>

      {clientId && (
        <ImportStatementDialog open={importOpen} onOpenChange={setImportOpen} clientId={clientId} clientName={books?.name ?? ""}
          onImported={refresh} defaultBankAccountId={filters.bank !== ANY && filters.bank !== "none" ? filters.bank : null} />
      )}
      <SplitDialog line={splitLine} accounts={accounts} onOpenChange={(o) => !o && setSplitLine(null)} onSave={async (line, split) => {
        if (line.status === "approved") {
          const { error } = await supabase.rpc("recategorize_bank_line", {
            p_line_id: line.id, p_account_id: null, p_reason: "Split into several categories", p_split: split as never,
          });
          if (error) { fail("Couldn't split", error); throw error; }
          await refresh();
        } else if (!(await patchLine(line.id, { split }))) {
          throw new Error("not saved");
        }
      }} />
      <BulkLinesDialog mode={bulkMode} onOpenChange={(o) => !o && setBulkMode(null)} booksName={books?.name ?? ""} accounts={accounts} loadLines={loadForReview} preselected={bulkSelected}
        filtered={!bulkSelected && JSON.stringify(filters) !== JSON.stringify(noFilters)} onChanged={refresh} />
      <AlertDialog open={confirmTransfer} onOpenChange={setConfirmTransfer}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Post {selReview.length} as transfers?</AlertDialogTitle>
            <AlertDialogDescription>
              {accountLabel(byId.get(bulkAccount ?? ""))} is a bank account, not an income or expense category. These lines would be posted as money
              moved to or from it, and their own categories would not be used.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={approveAllAs}>Post as transfers</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <MatchDialog line={matchLine} onOpenChange={(o) => !o && setMatchLine(null)} onMatched={refresh} />
      <HistoryDialog line={historyLine} accounts={accounts} onOpenChange={(o) => !o && setHistoryLine(null)} />
      <ReasonDialog open={!!recatLine} onOpenChange={(o) => !o && setRecatLine(null)} title="Change category"
        description="The current entry is voided and a new one posted, so the change is visible in the ledger and the audit log."
        confirmLabel="Change category" accounts={accounts} excludeAccountId={recatLine?.bank_account_id}
        onConfirm={async (reason, account) => {
          const { error } = await supabase.rpc("recategorize_bank_line", { p_line_id: recatLine!.id, p_account_id: account, p_reason: reason });
          if (error) { fail("Category not changed", error); throw error; }
          toast({ title: "Category changed" });
          await refresh();
        }} />
      <ReasonDialog open={!!unapproveLine} onOpenChange={(o) => !o && setUnapproveLine(null)}
        title={unapproveLine?.status === "matched" ? "Unmatch" : "Unapprove"}
        description={unapproveLine?.status === "matched"
          ? "The line goes back under review. The entry it was matched to stays in the books."
          : "Its entry is voided (kept in the ledger, marked voided) and the line goes back under review."}
        confirmLabel={unapproveLine?.status === "matched" ? "Unmatch" : "Unapprove"}
        onConfirm={async (reason) => {
          const { error } = await supabase.rpc("unapprove_bank_line", { p_line_id: unapproveLine!.id, p_reason: reason });
          if (error) { fail("Not changed", error); throw error; }
          await refresh();
        }} />
      <ReasonDialog open={!!excludeIds} onOpenChange={(o) => !o && setExcludeIds(null)} reasonOptional
        title={`Exclude ${excludeIds?.length ?? 0} line${excludeIds?.length === 1 ? "" : "s"}`}
        description="Excluded lines are kept but never posted, e.g. duplicates or personal spending not kept in these books."
        confirmLabel="Exclude"
        onConfirm={async (reason) => {
          const { error } = await supabase.rpc("exclude_bank_lines", { p_line_ids: excludeIds!, p_reason: reason || null });
          if (error) { fail("Not excluded", error); throw error; }
          await refresh();
        }} />
      {businessId && (
        <RulesDialog open={rulesOpen} onOpenChange={setRulesOpen} businessId={businessId} accounts={accounts}
          canEdit={canKeepBooks} draft={ruleDraft} onChanged={refresh} />
      )}
    </Layout>
  );
};

function Header() {
  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
      <div>
        <h1 className="text-3xl font-bold">Transactions</h1>
        <p className="text-muted-foreground mt-1">
          Review a client's bank lines and post them to their books. Suggestions are never posted until someone approves them, here or in an imported consolidated file.
        </p>
      </div>
      <BooksPicker />
    </div>
  );
}

function SummaryCard({ title, value, note, loading }: { title: string; value: string; note?: string; loading: boolean }) {
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">{title}</CardTitle></CardHeader>
      <CardContent>
        {loading ? <Skeleton className="h-7 w-20" /> : <div className="text-2xl font-bold tabular-nums">{value}</div>}
        {note && !loading && <p className="text-xs text-muted-foreground mt-1">{note}</p>}
      </CardContent>
    </Card>
  );
}

interface RowProps {
  line: BankLine;
  accounts: PickerAccount[];
  byId: Map<string, PickerAccount>;
  bankAccounts: PickerAccount[];
  canKeepBooks: boolean;
  selected: boolean;
  busy: boolean;
  onSelect: (v: boolean) => void;
  onCategory: (id: string | null) => void;
  onBank: (id: string) => void;
  onApprove: () => void;
  onSplit: () => void;
  onMatch: () => void;
  onHistory: () => void;
  onExclude: () => void;
  onInclude: () => void;
  onRecategorize: () => void;
  onUnapprove: () => void;
  onRule: () => void;
}

function LineRow(p: RowProps) {
  const { line: l, byId } = p;
  const review = l.status === "for_review";
  const money = formatMoney(toCents(l.amount));
  const conf = confidenceLabel(l.suggestion_source, l.suggestion_confidence);
  const notReady = !l.bank_account_id ? "Choose the bank account first" : !(l.split || l.suggested_account_id) ? "Choose a category first" : null;

  return (
    <TableRow data-state={p.selected ? "selected" : undefined}>
      <TableCell><Checkbox aria-label={`Select ${l.description}`} checked={p.selected} onCheckedChange={(v) => p.onSelect(!!v)} /></TableCell>
      <TableCell className="whitespace-nowrap tabular-nums">{l.txn_date}</TableCell>
      <TableCell className="max-w-[280px]">
        <div className="font-medium truncate" title={l.description}>{l.payee || l.description}</div>
        {l.payee && <div className="text-xs text-muted-foreground truncate" title={l.description}>{l.description}</div>}
        {l.status === "excluded" && l.exclude_reason && <div className="text-xs text-muted-foreground">Excluded: {l.exclude_reason}</div>}
      </TableCell>
      <TableCell className="min-w-[150px]">
        {review && !l.bank_account_id ? (
          <Select onValueChange={p.onBank}>
            <SelectTrigger className="h-8" aria-label={`Bank account for ${l.description}`}><SelectValue placeholder="Choose…" /></SelectTrigger>
            <SelectContent>{p.bankAccounts.filter((a) => a.is_active).map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}</SelectContent>
          </Select>
        ) : <span className="text-sm">{byId.get(l.bank_account_id ?? "")?.name ?? "—"}</span>}
      </TableCell>
      <TableCell className="text-right tabular-nums">{l.direction === "out" ? money : ""}</TableCell>
      <TableCell className="text-right tabular-nums text-green-700">{l.direction === "in" ? money : ""}</TableCell>
      <TableCell>
        {l.split ? (
          <Button variant="link" className="h-auto p-0" onClick={p.onSplit}><SplitSquareHorizontal className="mr-1 h-4 w-4" />Split ({l.split.length} parts)</Button>
        ) : review ? (
          <div className="space-y-1">
            <AccountPicker accounts={p.accounts} value={l.suggested_account_id} onChange={p.onCategory} excludeId={l.bank_account_id}
              className="h-8" aria-label={`Category for ${l.description}`} />
            {l.suggestion_source && (
              <div className="flex gap-1 text-xs text-muted-foreground">
                <span>{SOURCE_LABELS[l.suggestion_source]}</span>{conf && <Badge variant="outline" className="h-4 px-1 text-[10px]">{conf}</Badge>}
              </div>
            )}
            {!l.suggestion_source && l.category && l.category !== "Needs review" && (
              <div className="text-xs text-muted-foreground">Imported as “{l.category}”</div>
            )}
          </div>
        ) : l.status === "matched" ? <span className="text-sm text-muted-foreground">Matched to an existing entry</span>
          : <span className="text-sm">{accountLabel(byId.get(l.account_id ?? "")) || "—"}</span>}
      </TableCell>
      <TableCell>
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="flex flex-wrap gap-1" tabIndex={0}>
              <Badge className="whitespace-nowrap" variant={l.status === "approved" || l.status === "matched" ? "default" : l.status === "excluded" ? "outline" : "secondary"}>
                {STATUS_LABELS[l.status]}
              </Badge>
              {isConsolidated(l) && <Badge variant="outline" className="border-green-600 text-green-700">Consolidated</Badge>}
              {review && l.file_approval === "approved" && <Badge variant="outline">Approved in file</Badge>}
              {review && l.file_approval === "pending" && <Badge variant="outline" className="border-yellow-500 text-yellow-700">Not approved in file</Badge>}
            </div>
          </TooltipTrigger>
          <TooltipContent>
            <dl className="grid grid-cols-[auto_auto] gap-x-3 text-xs">
              {lineProgress(l).map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd>{v}</dd></div>)}
            </dl>
          </TooltipContent>
        </Tooltip>
      </TableCell>
      <TableCell className="text-right whitespace-nowrap">
        {review && p.canKeepBooks && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span><Button size="sm" disabled={!!notReady || p.busy} onClick={p.onApprove}>
                {p.busy && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}Approve
              </Button></span>
            </TooltipTrigger>
            {notReady && <TooltipContent>{notReady}</TooltipContent>}
          </Tooltip>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={`More actions for ${l.description}`}><MoreHorizontal className="h-4 w-4" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {review && <DropdownMenuItem onClick={p.onSplit}><SplitSquareHorizontal className="mr-2 h-4 w-4" />Split…</DropdownMenuItem>}
            {review && p.canKeepBooks && <DropdownMenuItem onClick={p.onMatch} disabled={!l.bank_account_id}>Match to an entry…</DropdownMenuItem>}
            {review && p.canKeepBooks && <DropdownMenuItem onClick={p.onExclude}>Exclude…</DropdownMenuItem>}
            {l.status === "approved" && p.canKeepBooks && <DropdownMenuItem onClick={p.onRecategorize}>Change category…</DropdownMenuItem>}
            {l.status === "approved" && p.canKeepBooks && <DropdownMenuItem onClick={p.onSplit}>Split…</DropdownMenuItem>}
            {(l.status === "approved" || l.status === "matched") && p.canKeepBooks && (
              <DropdownMenuItem onClick={p.onUnapprove}><RotateCcw className="mr-2 h-4 w-4" />{l.status === "matched" ? "Unmatch…" : "Unapprove…"}</DropdownMenuItem>
            )}
            {l.status === "excluded" && p.canKeepBooks && <DropdownMenuItem onClick={p.onInclude}>Put back under review</DropdownMenuItem>}
            {p.canKeepBooks && <DropdownMenuItem onClick={p.onRule}><Wand2 className="mr-2 h-4 w-4" />Create rule from this…</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={p.onHistory}><History className="mr-2 h-4 w-4" />History</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
    </TableRow>
  );
}

export default BookTransactions;
