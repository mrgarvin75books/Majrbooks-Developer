import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as XLSX from "xlsx";
import Layout from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { useBooks } from "@/contexts/BooksContext";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { BooksPicker, BooksUnavailable } from "@/components/books/BooksPicker";
import AddEditAccountDialog, { type ChartAccountRow } from "@/components/AddEditAccountDialog";
import { ACCOUNT_CLASSES, accountTypeForClass, classLabel, sortAccounts, type AccountClass, type ReportGroup } from "@/lib/books";
import { downloadCsv } from "@/lib/csv";
import { formatMoney, toCents } from "@/lib/money";
import { BookOpen, Download, FileText, Landmark, ListPlus, MoreVertical, Plus, Search, Trash2, Upload } from "lucide-react";

const COLUMNS = "id, name, account_number, account_class, account_type, detail_type, report_group, cash_flow_activity, tax_line, is_bank_account, is_system, is_active";

const ChartOfAccounts = () => {
  const navigate = useNavigate();
  const { firmId } = useAuth();
  const { books, canKeepBooks, loading: booksLoading } = useBooks();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const businessId = books?.business_id ?? null;

  const [search, setSearch] = useState("");
  const [classFilter, setClassFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("active");
  const [selected, setSelected] = useState<string[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<ChartAccountRow | null>(null);
  const [toDelete, setToDelete] = useState<ChartAccountRow | null>(null);
  const [busy, setBusy] = useState(false);

  const reportGroupsQuery = useQuery({
    queryKey: ["coa-report-groups"],
    staleTime: Infinity,
    queryFn: async () => {
      const { data, error } = await supabase.from("coa_report_groups").select("*").order("sort");
      if (error) throw error;
      return (data ?? []) as ReportGroup[];
    },
  });
  const reportGroups = useMemo(() => reportGroupsQuery.data ?? [], [reportGroupsQuery.data]);
  const groupLabel = (key: string | null) => reportGroups.find((g) => g.key === key)?.label ?? "";

  const accountsQuery = useQuery({
    queryKey: ["coa", businessId],
    enabled: !!businessId,
    queryFn: async () => {
      const today = new Date().toISOString().slice(0, 10);
      const [accounts, balances] = await Promise.all([
        supabase.from("chart_of_accounts").select(COLUMNS).eq("business_id", businessId!),
        supabase.rpc("account_balances", { p_business_id: businessId!, p_to: today }),
      ]);
      if (accounts.error) throw accounts.error;
      if (balances.error) throw balances.error;
      const byId = new Map((balances.data ?? []).map((b) => [b.account_id, toCents(b.balance)]));
      return sortAccounts((accounts.data ?? []) as ChartAccountRow[]).map((a) => ({ ...a, balance: byId.get(a.id) ?? 0 }));
    },
  });
  const accounts = useMemo(() => accountsQuery.data ?? [], [accountsQuery.data]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return accounts.filter((a) =>
      (classFilter === "all" || a.account_class === classFilter)
      && (statusFilter === "all" || (statusFilter === "active" ? a.is_active : !a.is_active))
      && (!term || a.name.toLowerCase().includes(term) || (a.account_number ?? "").includes(term)
          || groupLabel(a.report_group).toLowerCase().includes(term) || (a.detail_type ?? "").toLowerCase().includes(term)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, search, classFilter, statusFilter, reportGroups]);

  const refresh = () => {
    setSelected([]);
    return queryClient.invalidateQueries({ queryKey: ["coa", businessId] });
  };

  const fail = (title: string, err: unknown) =>
    toast({ title, description: ledgerErrorMessage(err), variant: "destructive" });

  const setActive = async (ids: string[], active: boolean) => {
    if (!businessId || ids.length === 0) return;
    setBusy(true);
    const { error } = await supabase.from("chart_of_accounts").update({ is_active: active }).in("id", ids).eq("business_id", businessId);
    setBusy(false);
    if (error) return fail(active ? "Couldn't activate" : "Couldn't make inactive", error);
    toast({ title: `${ids.length} account${ids.length === 1 ? "" : "s"} ${active ? "activated" : "made inactive"}` });
    await refresh();
  };

  const remove = async (account: ChartAccountRow) => {
    if (!businessId) return;
    const { error } = await supabase.from("chart_of_accounts").delete().eq("id", account.id).eq("business_id", businessId);
    if (error) return fail("Couldn't delete the account", error);
    toast({ title: "Account deleted", description: account.name });
    await refresh();
  };

  const addStandard = async () => {
    if (!businessId) return;
    setBusy(true);
    const { data, error } = await supabase.rpc("add_template_accounts", { p_business_id: businessId });
    setBusy(false);
    if (error) return fail("Couldn't add the standard accounts", error);
    toast({ title: data ? `${data} standard account${data === 1 ? "" : "s"} added` : "All standard accounts are already here" });
    await refresh();
  };

  const exportCsv = () => {
    const rows = filtered.map((a) => [
      a.account_number ?? "", a.name, classLabel(a.account_class), a.detail_type, groupLabel(a.report_group),
      a.tax_line ?? "", a.is_bank_account ? "Yes" : "", a.balance / 100, a.is_active ? "Active" : "Inactive",
    ]);
    downloadCsv(`chart-of-accounts-${(books?.name ?? "books").replace(/[^\w-]+/g, "-")}-${new Date().toISOString().slice(0, 10)}.csv`,
      [["Number", "Name", "Type", "Detail", "Report line", "Schedule C line", "Bank account", "Balance", "Status"], ...rows]);
  };

  // Import adds accounts (number, name, type, detail, report line, Schedule C
  // line). Balances are never imported: they come from posted entries.
  const importCsv = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !businessId || !firmId) return;
    try {
      const wb = XLSX.read(await file.text(), { type: "string" });
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: "" });
      const existing = new Set(accounts.map((a) => a.name.trim().toLowerCase()));
      const pick = (r: Record<string, unknown>, ...keys: string[]) => {
        const k = Object.keys(r).find((x) => keys.includes(x.trim().toLowerCase()));
        return k ? String(r[k] ?? "").trim() : "";
      };
      const inserts = [];
      let skipped = 0;
      for (const r of rows) {
        const name = pick(r, "name", "account", "account name").slice(0, 100);
        if (!name || existing.has(name.toLowerCase())) { skipped++; continue; }
        const typeText = pick(r, "type", "account type");
        const cls = ACCOUNT_CLASSES.find((c) => c.label.toLowerCase() === typeText.toLowerCase() || c.value === typeText.toLowerCase())?.value as AccountClass | undefined;
        const groupText = pick(r, "report line").toLowerCase();
        const group = reportGroups.find((g) => g.label.toLowerCase() === groupText && (!cls || g.account_class === cls));
        existing.add(name.toLowerCase());
        inserts.push({
          business_id: businessId,
          user_id: firmId,
          name,
          account_number: pick(r, "number", "account number").slice(0, 10) || null,
          account_class: cls ?? null,
          account_type: cls ? accountTypeForClass(cls) : typeText || "Expense",
          detail_type: pick(r, "detail", "detail type").slice(0, 60) || typeText || "Imported",
          report_group: group?.key ?? null,
          tax_line: pick(r, "schedule c line", "tax line").slice(0, 10) || null,
        });
      }
      if (inserts.length === 0) {
        toast({ title: "Nothing to import", description: skipped ? "Every account in the file already exists." : "No rows with an account name were found." });
        return;
      }
      const { error } = await supabase.from("chart_of_accounts").insert(inserts);
      if (error) throw error;
      toast({ title: `${inserts.length} account${inserts.length === 1 ? "" : "s"} imported`, description: skipped ? `${skipped} skipped (already exist or no name)` : undefined });
      await refresh();
    } catch (err) {
      fail("Import failed", err);
    }
  };

  const totals = ACCOUNT_CLASSES.map((c) => {
    const rows = accounts.filter((a) => a.account_class === c.value);
    return { ...c, count: rows.length, total: rows.reduce((s, a) => s + a.balance, 0) };
  });

  const allSelected = filtered.length > 0 && filtered.every((a) => selected.includes(a.id));

  return (
    <Layout>
      <div className="p-6 space-y-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <h1 className="text-3xl font-bold">Chart of Accounts</h1>
            <p className="text-muted-foreground mt-1">
              The categories every transaction posts to. Balances come from posted journal entries.
            </p>
          </div>
          <BooksPicker />
        </div>

        <BooksUnavailable />

        {businessId && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={exportCsv} disabled={filtered.length === 0}>
              <Download className="h-4 w-4 mr-2" />Export CSV
            </Button>
            {canKeepBooks && (
              <>
                <Button variant="outline" asChild>
                  <label className="cursor-pointer">
                    <Upload className="h-4 w-4 mr-2" />Import CSV
                    <input type="file" accept=".csv,text/csv" onChange={importCsv} className="hidden" />
                  </label>
                </Button>
                <Button variant="outline" onClick={addStandard} disabled={busy}>
                  <ListPlus className="h-4 w-4 mr-2" />Add standard accounts
                </Button>
                <Button variant="outline" onClick={() => navigate("/bank-accounts")}>
                  <Landmark className="h-4 w-4 mr-2" />Bank accounts
                </Button>
                <Button onClick={() => { setEditing(null); setDialogOpen(true); }}>
                  <Plus className="h-4 w-4 mr-2" />Add account
                </Button>
              </>
            )}
          </div>
        )}

        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
          {totals.map((t) => (
            <Card key={t.value}>
              <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">{t.plural}</CardTitle></CardHeader>
              <CardContent>
                {accountsQuery.isLoading || booksLoading ? <Skeleton className="h-7 w-24" /> : (
                  <>
                    <div className="text-xl font-bold tabular-nums">{formatMoney(t.total, { parentheses: true })}</div>
                    <p className="text-xs text-muted-foreground mt-1">{t.count} account{t.count === 1 ? "" : "s"}</p>
                  </>
                )}
              </CardContent>
            </Card>
          ))}
        </div>

        <Card>
          <CardContent className="pt-6">
            <div className="flex flex-col md:flex-row gap-4">
              <div className="flex-1 relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input placeholder="Search by name, number or report line" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-10" />
              </div>
              <Select value={classFilter} onValueChange={setClassFilter}>
                <SelectTrigger className="w-full md:w-[200px]" aria-label="Filter by type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All types</SelectItem>
                  {ACCOUNT_CLASSES.map((c) => <SelectItem key={c.value} value={c.value}>{c.plural}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger className="w-full md:w-[160px]" aria-label="Filter by status"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">Active</SelectItem>
                  <SelectItem value="inactive">Inactive</SelectItem>
                  <SelectItem value="all">All</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </CardContent>
        </Card>

        {canKeepBooks && selected.length > 0 && (
          <Card className="border-primary">
            <CardContent className="pt-6 flex items-center justify-between">
              <span className="text-sm font-medium">{selected.length} selected</span>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={busy} onClick={() => setActive(selected, true)}>Activate</Button>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => setActive(selected, false)}>Make inactive</Button>
              </div>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardContent className="pt-6">
            {booksLoading || accountsQuery.isLoading ? (
              <div className="space-y-2">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-9 w-full" />)}</div>
            ) : accountsQuery.error ? (
              <div className="text-center py-8 text-destructive">{ledgerErrorMessage(accountsQuery.error)}</div>
            ) : !businessId ? (
              <div className="text-center py-12 text-muted-foreground">
                <BookOpen className="h-8 w-8 mx-auto mb-2" />Choose whose books to open.
              </div>
            ) : filtered.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground">
                {accounts.length === 0 ? "These books have no accounts yet. Use “Add standard accounts” to start." : "No accounts match these filters."}
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    {canKeepBooks && (
                      <TableHead className="w-10">
                        <Checkbox checked={allSelected} aria-label="Select all"
                          onCheckedChange={() => setSelected(allSelected ? [] : filtered.map((a) => a.id))} />
                      </TableHead>
                    )}
                    <TableHead className="w-20">Number</TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Report line</TableHead>
                    <TableHead className="w-24">Sch. C</TableHead>
                    <TableHead className="text-right">Balance</TableHead>
                    <TableHead className="w-12" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((a) => (
                    <TableRow key={a.id} className={a.is_active ? "" : "opacity-60"}>
                      {canKeepBooks && (
                        <TableCell>
                          <Checkbox checked={selected.includes(a.id)} aria-label={`Select ${a.name}`}
                            onCheckedChange={() => setSelected((s) => s.includes(a.id) ? s.filter((x) => x !== a.id) : [...s, a.id])} />
                        </TableCell>
                      )}
                      <TableCell className="font-mono text-sm">{a.account_number ?? "—"}</TableCell>
                      <TableCell>
                        <div className="font-medium flex items-center gap-2 flex-wrap">
                          {a.name}
                          {a.is_bank_account && <Badge variant="outline" className="text-xs">Bank</Badge>}
                          {a.is_system && <Badge variant="secondary" className="text-xs">System</Badge>}
                          {!a.is_active && <Badge variant="secondary" className="text-xs">Inactive</Badge>}
                        </div>
                        {a.detail_type && <div className="text-xs text-muted-foreground">{a.detail_type}</div>}
                      </TableCell>
                      <TableCell>{classLabel(a.account_class)}</TableCell>
                      <TableCell className="text-muted-foreground">{groupLabel(a.report_group) || "—"}</TableCell>
                      <TableCell className="text-muted-foreground">{a.tax_line ?? ""}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatMoney(a.balance, { parentheses: true })}</TableCell>
                      <TableCell>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon" aria-label={`Actions for ${a.name}`}><MoreVertical className="h-4 w-4" /></Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onClick={() => navigate(`/accounts/${a.id}/register`)}>
                              <FileText className="h-4 w-4 mr-2" />View register
                            </DropdownMenuItem>
                            {canKeepBooks && (
                              <>
                                <DropdownMenuItem onClick={() => { setEditing(a); setDialogOpen(true); }}>Edit</DropdownMenuItem>
                                {!a.is_system && (
                                  <DropdownMenuItem onClick={() => setActive([a.id], !a.is_active)}>
                                    {a.is_active ? "Make inactive" : "Activate"}
                                  </DropdownMenuItem>
                                )}
                                {!a.is_system && (
                                  <DropdownMenuItem className="text-destructive" onClick={() => setToDelete(a)}>
                                    <Trash2 className="h-4 w-4 mr-2" />Delete
                                  </DropdownMenuItem>
                                )}
                              </>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>

      {businessId && (
        <AddEditAccountDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          account={editing}
          businessId={businessId}
          accounts={accounts}
          reportGroups={reportGroups}
          onSuccess={() => { setDialogOpen(false); setEditing(null); void refresh(); }}
        />
      )}

      <AlertDialog open={!!toDelete} onOpenChange={(o) => !o && setToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{toDelete?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Only accounts that have never been used can be deleted. An account with transactions stays in the
              books: make it inactive instead, so its history is kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => { if (toDelete) void remove(toDelete); setToDelete(null); }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Layout>
  );
};

export default ChartOfAccounts;
