import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { getScopeOwnerId } from "@/lib/scopeOwner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertCircle, CheckCircle2, ChevronRight, ExternalLink, FileText, Lock, Search, TrendingUp, Unlock, Users } from "lucide-react";

// ── Monthly close model ──────────────────────────────────────────────────────

const CLOSE_STEPS = [
  { key: "bank_reconciled", label: "Reconcile all bank accounts", path: "/bank-reconciliation" },
  { key: "ap_reviewed", label: "Review accounts payable", path: "/expenses" },
  { key: "ar_reviewed", label: "Review accounts receivable", path: "/invoices" },
  { key: "journal_posted", label: "Post journal entries", path: "/journal-entries" },
  { key: "pl_run", label: "Run profit & loss report", path: "/profit-and-loss" },
  { key: "bs_reviewed", label: "Review balance sheet", path: "/balance-sheet" },
] as const;

type StepKey = (typeof CLOSE_STEPS)[number]["key"];
type Checklist = Partial<Record<StepKey, boolean>>;

interface BookClient {
  id: string;
  client_name: string;
  contact_name: string | null;
  status: string;
  created_at: string;
}

interface CloseRow {
  client_id: string;
  period_month: string; // YYYY-MM-01
  checklist: Checklist;
  reconciled_at: string | null;
  closed_at: string | null;
}

const QUICK_LINKS = [
  { label: "Bank Transactions", path: "/bank-transactions", desc: "Review and categorize transactions" },
  { label: "Bank Reconciliation", path: "/bank-reconciliation", desc: "Match transactions to statements" },
  { label: "Chart of Accounts", path: "/chart-of-accounts", desc: "Manage your account structure" },
  { label: "Journal Entries", path: "/journal-entries", desc: "Post manual entries" },
  { label: "General Ledger", path: "/general-ledger", desc: "Full transaction history" },
  { label: "Profit & Loss", path: "/profit-and-loss", desc: "Income and expense summary" },
  { label: "Balance Sheet", path: "/balance-sheet", desc: "Assets, liabilities & equity" },
];

const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
const monthLabel = (key: string) => {
  const [y, m] = key.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" });
};
const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const doneCount = (c: Checklist | undefined) => CLOSE_STEPS.filter((s) => c?.[s.key]).length;
const isMissingTable = (e: { code?: string; message?: string } | null) =>
  !!e && (e.code === "42P01" || e.code === "PGRST205" || /client_monthly_close/.test(e.message ?? ""));

// ── Component ────────────────────────────────────────────────────────────────

const BookkeepingTab = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const checklistRef = useRef<HTMLDivElement>(null);

  const now = new Date();
  const currentMonth = monthKey(now);
  const previousMonth = monthKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const monthOptions = useMemo(
    () => Array.from({ length: 12 }, (_, i) => monthKey(new Date(now.getFullYear(), now.getMonth() - i, 1))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentMonth],
  );

  const [loading, setLoading] = useState(true);
  const [tableMissing, setTableMissing] = useState(false);
  const [clients, setClients] = useState<BookClient[]>([]);
  const [closeRows, setCloseRows] = useState<CloseRow[]>([]);
  const [needsReview, setNeedsReview] = useState<Record<string, number>>({});
  const [configured, setConfigured] = useState<Set<string>>(new Set());
  const [period, setPeriod] = useState(currentMonth);
  const [selectedClientId, setSelectedClientId] = useState<string>("");
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      const ownerId = await getScopeOwnerId(user.id);
      const [clientsRes, closeRes, reviewRes, importsRes, banksRes] = await Promise.all([
        supabase.from("clients").select("id, client_name, contact_name, status, created_at")
          .eq("user_id", ownerId).neq("status", "archived").order("client_name"),
        supabase.from("client_monthly_close").select("client_id, period_month, checklist, reconciled_at, closed_at")
          .eq("user_id", ownerId),
        supabase.from("client_statement_transactions").select("client_id")
          .eq("user_id", ownerId).eq("type", "needs_review"),
        supabase.from("client_statement_imports").select("client_id").eq("user_id", ownerId),
        supabase.from("client_bank_accounts").select("client_id").eq("user_id", ownerId),
      ]);
      if (clientsRes.error) throw clientsRes.error;

      const list = (clientsRes.data || []) as BookClient[];
      setClients(list);
      setSelectedClientId((prev) => (prev && list.some((c) => c.id === prev) ? prev : list[0]?.id ?? ""));

      setTableMissing(isMissingTable(closeRes.error));
      const rows = (closeRes.data || []) as unknown as CloseRow[];
      setCloseRows(rows);

      const counts: Record<string, number> = {};
      (reviewRes.data || []).forEach((r) => { counts[r.client_id] = (counts[r.client_id] || 0) + 1; });
      setNeedsReview(counts);

      const conf = new Set<string>();
      (importsRes.data || []).forEach((r) => conf.add(r.client_id));
      (banksRes.data || []).forEach((r) => conf.add(r.client_id));
      rows.forEach((r) => conf.add(r.client_id));
      setConfigured(conf);
    } catch (err) {
      console.error("Error loading bookkeeping status:", err);
      toast.error("Could not load bookkeeping status");
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => { load(); }, [load]);

  // ── Derived data ───────────────────────────────────────────────────────────
  const rowFor = useCallback(
    (clientId: string, month: string) => closeRows.find((r) => r.client_id === clientId && r.period_month === month),
    [closeRows],
  );

  const lastReconciled = useMemo(() => {
    const out: Record<string, string> = {};
    closeRows.forEach((r) => {
      if (r.reconciled_at && (!out[r.client_id] || r.reconciled_at > out[r.client_id])) out[r.client_id] = r.reconciled_at;
    });
    return out;
  }, [closeRows]);

  const activeCount = clients.filter((c) => c.status === "active").length;
  const reconciledThisPeriod = clients.filter((c) => rowFor(c.id, period)?.reconciled_at).length;
  const clientsNeedingReview = clients.filter((c) => (needsReview[c.id] || 0) > 0);
  const totalNeedsReview = clientsNeedingReview.reduce((s, c) => s + needsReview[c.id], 0);
  // Behind schedule: a client with books set up before last month started whose last month isn't closed yet.
  const behind = clients.filter(
    (c) => configured.has(c.id) && monthKey(new Date(c.created_at)) <= previousMonth && !rowFor(c.id, previousMonth)?.closed_at,
  );

  const visibleClients = search.trim()
    ? clients.filter((c) => `${c.client_name} ${c.contact_name ?? ""}`.toLowerCase().includes(search.trim().toLowerCase()))
    : clients;

  const selectedClient = clients.find((c) => c.id === selectedClientId);
  const selectedRow = selectedClient ? rowFor(selectedClient.id, period) : undefined;
  const selectedDone = doneCount(selectedRow?.checklist);
  const allDone = selectedDone === CLOSE_STEPS.length;

  // ── Writes ─────────────────────────────────────────────────────────────────
  const saveRow = async (clientId: string, patch: Partial<Omit<CloseRow, "client_id" | "period_month">>) => {
    if (tableMissing) {
      toast.error("Monthly close tracking isn't set up yet. Apply the client_monthly_close database migration first.");
      return;
    }
    const existing = rowFor(clientId, period);
    const next: CloseRow = {
      client_id: clientId,
      period_month: period,
      checklist: existing?.checklist ?? {},
      reconciled_at: existing?.reconciled_at ?? null,
      closed_at: existing?.closed_at ?? null,
      ...patch,
    };
    setSaving(true);
    // Optimistic update
    setCloseRows((prev) => [...prev.filter((r) => !(r.client_id === clientId && r.period_month === period)), next]);
    setConfigured((prev) => new Set(prev).add(clientId));
    const { error } = await supabase.from("client_monthly_close").upsert(
      { client_id: clientId, period_month: period, checklist: next.checklist, reconciled_at: next.reconciled_at, closed_at: next.closed_at },
      { onConflict: "client_id,period_month" },
    );
    setSaving(false);
    if (error) {
      console.error("Error saving monthly close:", error);
      if (isMissingTable(error)) setTableMissing(true);
      toast.error("Could not save. Please try again.");
      load();
    }
  };

  const toggleStep = (key: StepKey, checked: boolean) => {
    if (!selectedClient) return;
    const checklist = { ...(selectedRow?.checklist ?? {}), [key]: checked };
    const patch: Partial<CloseRow> = { checklist };
    if (key === "bank_reconciled") patch.reconciled_at = checked ? selectedRow?.reconciled_at ?? new Date().toISOString() : null;
    if (!checked && selectedRow?.closed_at) patch.closed_at = null; // unchecking a step reopens the month
    saveRow(selectedClient.id, patch);
  };

  const closeMonth = async () => {
    if (!selectedClient) return;
    await saveRow(selectedClient.id, { closed_at: new Date().toISOString() });
    toast.success(`${monthLabel(period)} closed for ${selectedClient.client_name}`);
  };

  const reopenMonth = () => selectedClient && saveRow(selectedClient.id, { closed_at: null });

  const openChecklistFor = (clientId: string) => {
    setSelectedClientId(clientId);
    checklistRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // ── Badges ─────────────────────────────────────────────────────────────────
  const booksStatusBadge = (c: BookClient) => {
    if (!configured.has(c.id))
      return <Badge variant="secondary" className="bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200 text-xs">Not configured</Badge>;
    if ((needsReview[c.id] || 0) > 0)
      return <Badge variant="secondary" className="bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200 text-xs">Needs review</Badge>;
    if (behind.some((b) => b.id === c.id))
      return <Badge variant="secondary" className="bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200 text-xs">Behind</Badge>;
    return <Badge variant="secondary" className="bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200 text-xs">Up to date</Badge>;
  };

  const closeBadge = (c: BookClient) => {
    const row = rowFor(c.id, period);
    if (row?.closed_at)
      return <Badge variant="secondary" className="bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200 text-xs">Closed {shortDate(row.closed_at)}</Badge>;
    const n = doneCount(row?.checklist);
    if (n > 0)
      return <Badge variant="secondary" className="bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200 text-xs">In progress {n}/{CLOSE_STEPS.length}</Badge>;
    return <Badge variant="secondary" className="bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300 text-xs">Not started</Badge>;
  };

  const periodName = period === currentMonth ? "This Month" : monthLabel(period);

  return (
    <div className="space-y-6">
      {tableMissing && (
        <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/40 p-3 text-sm text-amber-900 dark:text-amber-200">
          <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
          <span>Monthly close tracking isn't set up in the database yet. Apply the <code>client_monthly_close</code> migration to save reconciliations and checklists.</span>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Active Books" value={activeCount} sub={`${configured.size} with books set up`} subClass="text-green-500"
          icon={<TrendingUp className="h-5 w-5 text-green-600" />} iconBg="bg-green-100 dark:bg-green-900/30" />
        <StatCard label={`Reconciled ${periodName}`} value={reconciledThisPeriod} sub={`of ${clients.length} clients`} subClass="text-muted-foreground"
          icon={<FileText className="h-5 w-5 text-blue-600" />} iconBg="bg-blue-100 dark:bg-blue-900/30" />
        <StatCard label="Pending Review" value={clientsNeedingReview.length}
          sub={totalNeedsReview ? `${totalNeedsReview} transaction${totalNeedsReview === 1 ? "" : "s"} need review` : "Nothing to review"}
          subClass={totalNeedsReview ? "text-amber-500" : "text-green-500"}
          icon={<AlertCircle className="h-5 w-5 text-amber-600" />} iconBg="bg-amber-100 dark:bg-amber-900/30" />
        <StatCard label="Behind Schedule" value={behind.length}
          sub={behind.length ? `${monthLabel(previousMonth)} not closed` : "All up to date"}
          subClass={behind.length ? "text-red-500" : "text-green-500"}
          icon={<Users className="h-5 w-5 text-orange-600" />} iconBg="bg-orange-100 dark:bg-orange-900/30" />
      </div>

      {/* Client Books Status */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">Client Books Status</CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 border border-border rounded-lg px-3 py-1.5 bg-background">
                <Search className="h-4 w-4 text-muted-foreground" />
                <input
                  type="text"
                  placeholder="Find a client..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="bg-transparent border-0 outline-none text-sm w-40 text-foreground placeholder:text-muted-foreground"
                />
              </div>
              <Select value={period} onValueChange={setPeriod}>
                <SelectTrigger className="h-9 w-[170px]"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {monthOptions.map((m) => <SelectItem key={m} value={m}>{monthLabel(m)}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button variant="outline" size="sm" onClick={() => navigate("/bank-reconciliation")}>Reconciliation</Button>
              <Button variant="outline" size="sm" onClick={() => navigate("/journal-entries")}>Journal Entries</Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-border">
                  <th className="text-left p-3 text-sm font-medium text-muted-foreground">Client</th>
                  <th className="text-left p-3 text-sm font-medium text-muted-foreground">Books Status</th>
                  <th className="text-left p-3 text-sm font-medium text-muted-foreground">Last Reconciled</th>
                  <th className="text-left p-3 text-sm font-medium text-muted-foreground">Outstanding Items</th>
                  <th className="text-left p-3 text-sm font-medium text-muted-foreground">Monthly Close</th>
                  <th className="text-left p-3 text-sm font-medium text-muted-foreground">Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={6} className="p-12 text-center">
                    <div className="flex justify-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" /></div>
                  </td></tr>
                ) : visibleClients.length === 0 ? (
                  <tr><td colSpan={6} className="p-12 text-center text-muted-foreground">
                    {search ? "No clients match your search." : "No clients yet. Add a client to track bookkeeping status."}
                  </td></tr>
                ) : visibleClients.map((client) => {
                  const outstanding = needsReview[client.id] || 0;
                  return (
                    <tr key={client.id} className={`border-b border-border hover:bg-accent/50 ${client.id === selectedClientId ? "bg-accent/30" : ""}`}>
                      <td className="p-3">
                        <div className="font-medium text-sm">{client.client_name}</div>
                        {client.contact_name && <div className="text-xs text-muted-foreground">{client.contact_name}</div>}
                      </td>
                      <td className="p-3">{booksStatusBadge(client)}</td>
                      <td className="p-3">
                        <span className={`text-sm ${lastReconciled[client.id] ? "" : "text-muted-foreground"}`}>
                          {lastReconciled[client.id] ? shortDate(lastReconciled[client.id]) : "Never"}
                        </span>
                      </td>
                      <td className="p-3">
                        {outstanding > 0 ? (
                          <button className="text-sm text-amber-600 hover:underline" onClick={() => navigate(`/client/${client.id}`)}>
                            {outstanding} to review
                          </button>
                        ) : <span className="text-sm text-muted-foreground">—</span>}
                      </td>
                      <td className="p-3">{closeBadge(client)}</td>
                      <td className="p-3">
                        <div className="flex gap-1">
                          <Button variant="ghost" size="sm" onClick={() => openChecklistFor(client.id)}>Checklist</Button>
                          <Button variant="ghost" size="sm" onClick={() => navigate(`/client/${client.id}`)}>Open books</Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {/* Bottom Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4" ref={checklistRef}>
        <Card>
          <CardHeader className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-base">Monthly Close Checklist</CardTitle>
              <span className="text-xs text-muted-foreground">{monthLabel(period)}</span>
            </div>
            {clients.length > 0 && (
              <Select value={selectedClientId} onValueChange={setSelectedClientId}>
                <SelectTrigger className="h-9"><SelectValue placeholder="Choose a client" /></SelectTrigger>
                <SelectContent>
                  {clients.map((c) => <SelectItem key={c.id} value={c.id}>{c.client_name}</SelectItem>)}
                </SelectContent>
              </Select>
            )}
          </CardHeader>
          <CardContent>
            {!selectedClient ? (
              <p className="text-sm text-muted-foreground">Add a client to start a monthly close.</p>
            ) : (
              <>
                <div className="mb-4 space-y-1">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>{selectedDone} of {CLOSE_STEPS.length} steps done</span>
                    {selectedRow?.closed_at && <span className="text-green-600">Closed {shortDate(selectedRow.closed_at)}</span>}
                  </div>
                  <Progress value={(selectedDone / CLOSE_STEPS.length) * 100} className="h-1.5" />
                </div>
                <div className="space-y-1">
                  {CLOSE_STEPS.map((step) => {
                    const checked = !!selectedRow?.checklist?.[step.key];
                    const id = `close-step-${step.key}`;
                    return (
                      <div key={step.key} className="flex items-center justify-between gap-3 rounded-md px-1 py-1.5 hover:bg-accent/50">
                        <label htmlFor={id} className="flex items-center gap-3 text-sm cursor-pointer flex-1">
                          <Checkbox id={id} checked={checked} disabled={saving || loading}
                            onCheckedChange={(v) => toggleStep(step.key, v === true)} />
                          <span className={checked ? "line-through text-muted-foreground" : ""}>{step.label}</span>
                          {step.key === "bank_reconciled" && selectedRow?.reconciled_at && (
                            <span className="text-xs text-muted-foreground">({shortDate(selectedRow.reconciled_at)})</span>
                          )}
                        </label>
                        <button type="button" title={`Open ${step.label.toLowerCase()}`} onClick={() => navigate(step.path)}
                          className="text-muted-foreground hover:text-foreground">
                          <ExternalLink className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Button variant="outline" onClick={() => navigate("/bank-reconciliation")}>Start Reconciliation</Button>
                  {selectedRow?.closed_at ? (
                    <Button variant="outline" onClick={reopenMonth} disabled={saving}>
                      <Unlock className="h-4 w-4 mr-2" />Reopen month
                    </Button>
                  ) : (
                    <Button onClick={closeMonth} disabled={!allDone || saving}
                      title={allDone ? undefined : "Complete every step to close the month"}>
                      {allDone ? <Lock className="h-4 w-4 mr-2" /> : <CheckCircle2 className="h-4 w-4 mr-2" />}
                      Close {monthLabel(period).split(" ")[0]}
                    </Button>
                  )}
                </div>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">Quick Links</CardTitle></CardHeader>
          <CardContent className="space-y-1">
            {QUICK_LINKS.map((link) => (
              <button key={link.path} onClick={() => navigate(link.path)}
                className="w-full flex items-center justify-between px-3 py-2 rounded-md hover:bg-accent text-left transition-colors">
                <div>
                  <div className="text-sm font-medium">{link.label}</div>
                  <div className="text-xs text-muted-foreground">{link.desc}</div>
                </div>
                <ChevronRight className="h-4 w-4 text-muted-foreground" />
              </button>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

const StatCard = ({ label, value, sub, subClass, icon, iconBg }: {
  label: string; value: number; sub: string; subClass: string; icon: React.ReactNode; iconBg: string;
}) => (
  <Card>
    <CardContent className="pt-6">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm text-muted-foreground">{label}</p>
          <p className="text-2xl font-bold mt-1">{value}</p>
          <p className={`text-xs mt-1 ${subClass}`}>{sub}</p>
        </div>
        <div className={`h-10 w-10 rounded-full flex items-center justify-center ${iconBg}`}>{icon}</div>
      </div>
    </CardContent>
  </Card>
);

export default BookkeepingTab;
