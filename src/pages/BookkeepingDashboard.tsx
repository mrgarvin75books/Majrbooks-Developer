import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  AlertCircle, ArrowDownRight, ArrowUpRight, BarChart3, ChevronRight, FileText, ListChecks,
  Receipt, Search, Users, Wallet,
} from "lucide-react";
import Layout from "@/components/Layout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AssignStaffSelect } from "@/components/firm/AssignStaffSelect";
import { FirmBanner } from "@/components/firm/FirmBanner";
import { isMissingFunctionError, useFirm, useFirmDashboard, type FirmDashboardData } from "@/hooks/useFirm";
import { isConsolidated, needsReview, STATUS_LABELS } from "@/lib/bankLines";
import { formatMoney, formatMoneyCompact, toCents } from "@/lib/money";
import { cn } from "@/lib/utils";

const money = (dollars: number | string | null | undefined) => formatMoney(toCents(dollars ?? 0));
const moneyShort = (dollars: number | string | null | undefined) => formatMoneyCompact(toCents(dollars ?? 0));

const TYPE_LABEL: Record<string, string> = {
  income: "Income", expense: "Expense", transfer: "Transfer", personal: "Personal", needs_review: "Needs review",
};
const TYPE_CLASS: Record<string, string> = {
  income: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200",
  expense: "bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200",
  transfer: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200",
  personal: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200",
  needs_review: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200",
};

const REPORT_LINKS = [
  { label: "Schedule C", path: "/schedule-c", desc: "Per-client Schedule C from categorized bank lines" },
  { label: "Profit & Loss", path: "/profit-and-loss", desc: "Income and expense summary" },
  { label: "Balance Sheet", path: "/balance-sheet", desc: "Assets, liabilities and equity" },
  { label: "General Ledger", path: "/general-ledger", desc: "Full transaction history" },
  { label: "Revenue by Client", path: "/revenue-by-client", desc: "Invoiced revenue per client" },
  { label: "All reports", path: "/standard-reports", desc: "Every standard report" },
];

/**
 * The shared firm dashboard. The main account and every authorised staff
 * member see the same live figures for the firm, computed in the database
 * (firm_dashboard) from the firm's own client records. Nothing here is
 * sample data: an empty firm shows empty states.
 */
const BookkeepingDashboard = () => {
  const navigate = useNavigate();
  const { firm, isStaff } = useFirm();
  const [year, setYear] = useState<number | null>(null);
  const [scope, setScope] = useState<"all" | "mine">("all");
  const [search, setSearch] = useState("");

  const { data, isLoading, error } = useFirmDashboard(year, scope === "mine");
  const activeYear = data?.tax_year ?? year;

  const yearOptions = useMemo(() => {
    const set = new Set<number>(data?.available_years ?? []);
    set.add(new Date().getFullYear());
    if (activeYear) set.add(activeYear);
    return [...set].sort((a, b) => b - a);
  }, [data?.available_years, activeYear]);

  const clients = useMemo(() => {
    const term = search.trim().toLowerCase();
    const rows = data?.clients ?? [];
    if (!term) return rows;
    return rows.filter((c) =>
      [c.client_name, c.client_number, c.business_name, c.email, c.assigned_staff_name]
        .some((v) => v?.toLowerCase().includes(term)));
  }, [data?.clients, search]);

  return (
    <Layout>
      <div className="space-y-6">
        <FirmBanner showDashboardLink={false} />

        {/* Header */}
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">Firm dashboard</h1>
            <p className="mt-1 text-muted-foreground">
              {firm?.name ?? "Your firm"} · shared books for every client, the same for the main account and staff
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Tabs value={scope} onValueChange={(v) => setScope(v as "all" | "mine")}>
              <TabsList>
                <TabsTrigger value="all">All clients</TabsTrigger>
                <TabsTrigger value="mine">
                  My clients{data ? ` (${data.totals.assigned_to_me})` : ""}
                </TabsTrigger>
              </TabsList>
            </Tabs>
            <Select value={activeYear ? String(activeYear) : undefined} onValueChange={(v) => setYear(Number(v))}>
              <SelectTrigger className="w-[150px]" aria-label="Tax year">
                <SelectValue placeholder="Tax year" />
              </SelectTrigger>
              <SelectContent>
                {yearOptions.map((y) => (
                  <SelectItem key={y} value={String(y)}>Tax year {y}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {error ? (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              {isMissingFunctionError(error)
                ? "The firm dashboard needs a database update (migration 20261212100000_firm_workspace.sql) that hasn't been installed yet."
                : /NO_ACCESS/.test((error as Error).message)
                  ? "Your firm hasn't given you access to client records. Ask the main account to update your permissions."
                  : `Couldn't load the firm dashboard: ${(error as Error).message}`}
            </AlertDescription>
          </Alert>
        ) : isLoading || !data ? (
          <DashboardSkeleton />
        ) : (
          <>
            {!data.can_view_bookkeeping && (
              <Alert>
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>
                  Your access covers client records but not bookkeeping figures, so totals are hidden.
                  Ask the main account to enable Bookkeeping for you on the User Permissions page.
                </AlertDescription>
              </Alert>
            )}

            <KpiRow data={data} />

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
              <ReviewQueue data={data} />
              <ExpenseBreakdown data={data} />
            </div>

            <RecentTransactions data={data} />

            {/* Client records */}
            <Card>
              <CardHeader className="gap-3 sm:flex-row sm:items-center sm:justify-between sm:space-y-0">
                <div>
                  <CardTitle className="text-base">Client records</CardTitle>
                  <CardDescription>
                    {data.totals.clients} client{data.totals.clients === 1 ? "" : "s"}
                    {scope === "all" && data.totals.unassigned > 0 ? ` · ${data.totals.unassigned} unassigned` : ""}
                    {` · figures for ${data.tax_year}`}
                  </CardDescription>
                </div>
                <div className="flex items-center gap-2 rounded-md border px-3">
                  <Search className="h-4 w-4 text-muted-foreground" />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Find a client, ID or staff member"
                    className="h-9 w-64 border-0 px-0 shadow-none focus-visible:ring-0"
                  />
                </div>
              </CardHeader>
              <CardContent>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b text-left text-muted-foreground">
                        <th className="p-3 font-medium">Client</th>
                        <th className="p-3 font-medium">Client ID</th>
                        <th className="p-3 font-medium">Assigned staff</th>
                        <th className="p-3 font-medium">Client type</th>
                        <th className="p-3 font-medium">Tax status</th>
                        <th className="p-3 text-right font-medium">Transactions</th>
                        <th className="p-3 text-right font-medium">To review</th>
                        <th className="p-3 text-right font-medium">Net profit</th>
                        <th className="p-3 font-medium">Last statement</th>
                        <th className="p-3" />
                      </tr>
                    </thead>
                    <tbody>
                      {clients.length === 0 ? (
                        <tr>
                          <td colSpan={10} className="p-10 text-center text-muted-foreground">
                            {search
                              ? "No clients match your search."
                              : scope === "mine"
                                ? "No clients are assigned to you yet."
                                : "No clients yet. Clients added by anyone in the firm appear here."}
                          </td>
                        </tr>
                      ) : clients.map((c) => (
                        <tr key={c.id} className="border-b last:border-0 hover:bg-accent/40">
                          <td className="p-3">
                            <Link to={`/client/${c.id}`} className="font-medium hover:underline">{c.client_name}</Link>
                            {c.business_name && <div className="text-xs text-muted-foreground">{c.business_name}</div>}
                            {c.status !== "active" && <Badge variant="outline" className="mt-1 text-xs capitalize">{c.status}</Badge>}
                          </td>
                          <td className="whitespace-nowrap p-3 text-muted-foreground">{c.client_number || "—"}</td>
                          <td className="p-3">
                            <AssignStaffSelect clientId={c.id} assignedStaffId={c.assigned_staff_id} assignedStaffName={c.assigned_staff_name} />
                          </td>
                          <td className="p-3">{c.client_type || <span className="text-muted-foreground">—</span>}</td>
                          <td className="p-3">
                            {c.tax_prep_status
                              ? <Badge variant="secondary" className="whitespace-nowrap capitalize">{c.tax_prep_status.replace(/_/g, " ")}</Badge>
                              : <span className="text-muted-foreground">—</span>}
                          </td>
                          <td className="p-3 text-right tabular-nums">{c.transactions}</td>
                          <td className="p-3 text-right tabular-nums">
                            {c.needs_review > 0
                              ? <span className="font-medium text-amber-600">{c.needs_review}</span>
                              : <span className="text-muted-foreground">0</span>}
                          </td>
                          <td className={cn("p-3 text-right tabular-nums", c.net_profit < 0 && "text-rose-600")}>
                            {c.transactions > 0 ? money(c.net_profit) : <span className="text-muted-foreground">—</span>}
                          </td>
                          <td className="whitespace-nowrap p-3 text-muted-foreground">
                            {c.last_import_at ? new Date(c.last_import_at).toLocaleDateString() : "None yet"}
                          </td>
                          <td className="p-3 text-right">
                            <Button variant="ghost" size="sm" onClick={() => navigate(`/client/${c.id}`)}>
                              Open <ChevronRight className="ml-1 h-4 w-4" />
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Financial reports</CardTitle>
                  <CardDescription>Built from the firm's live records</CardDescription>
                </CardHeader>
                <CardContent className="space-y-1">
                  {REPORT_LINKS.map((r) => (
                    <button
                      key={r.path}
                      onClick={() => navigate(r.path)}
                      className="flex w-full items-center justify-between rounded-md px-3 py-2 text-left transition-colors hover:bg-accent"
                    >
                      <div>
                        <div className="text-sm font-medium">{r.label}</div>
                        <div className="text-xs text-muted-foreground">{r.desc}</div>
                      </div>
                      <ChevronRight className="h-4 w-4 text-muted-foreground" />
                    </button>
                  ))}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Bookkeeping overview · {data.tax_year}</CardTitle>
                  <CardDescription>What's been categorised across {scope === "mine" ? "your" : "all"} clients</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  <OverviewRow label="Clients with bank lines this year" value={`${data.totals.clients_with_activity} of ${data.totals.clients}`} />
                  <OverviewRow label="Lines categorised as income or expense"
                    value={String(data.totals.categorised ?? Math.max(0, data.totals.transactions - data.totals.needs_review - data.totals.transfers - data.totals.personal))} />
                  <OverviewRow label="Transfers between accounts" value={String(data.totals.transfers)} />
                  <OverviewRow label="Personal / owner draws" value={String(data.totals.personal)} />
                  {data.totals.consolidated !== undefined && (
                    <OverviewRow label="Consolidated and approved" value={String(data.totals.consolidated)} />
                  )}
                  <OverviewRow label="Still needs review" value={String(data.totals.needs_review)} highlight={data.totals.needs_review > 0} />
                  {data.own_books.transactions > 0 && (
                    <div className="mt-2 rounded-md border bg-muted/40 p-3">
                      <div className="font-medium">Firm's own books ({data.tax_year})</div>
                      <div className="mt-1 text-muted-foreground">
                        {data.own_books.transactions} transactions · income {money(data.own_books.income)} ·
                        expenses {money(data.own_books.expenses)} · net {money(data.own_books.net_profit)}
                      </div>
                      <Link to="/transactions" className="mt-1 inline-block text-primary hover:underline">Open firm transactions</Link>
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>

            {!isStaff && data.totals.clients > 0 && data.totals.unassigned === data.totals.clients && (
              <p className="text-sm text-muted-foreground">
                Tip: assign clients to staff in the table above so each person can filter to "My clients".
                Add staff on the <Link to="/user-permissions" className="text-primary hover:underline">User Permissions</Link> page.
              </p>
            )}
          </>
        )}
      </div>
    </Layout>
  );
};

function KpiRow({ data }: { data: FirmDashboardData }) {
  const t = data.totals;
  const tiles = [
    { label: "Total clients", value: String(t.clients), sub: `${t.active_clients} active`, icon: Users, tone: "text-blue-600 bg-blue-100 dark:bg-blue-900/30" },
    { label: "Total transactions", value: t.transactions.toLocaleString(), sub: `Bank lines in ${data.tax_year}`, icon: ListChecks, tone: "text-slate-600 bg-slate-100 dark:bg-slate-800" },
    { label: "Total income", value: moneyShort(t.income), full: money(t.income), sub: "Net of returns", icon: ArrowUpRight, tone: "text-emerald-600 bg-emerald-100 dark:bg-emerald-900/30" },
    { label: "Total expenses", value: moneyShort(t.expenses), full: money(t.expenses), sub: "Net of refunds, incl. COGS", icon: ArrowDownRight, tone: "text-rose-600 bg-rose-100 dark:bg-rose-900/30" },
    { label: "Net profit", value: moneyShort(t.net_profit), full: money(t.net_profit), sub: "Income − expenses", icon: Wallet, tone: t.net_profit < 0 ? "text-rose-600 bg-rose-100 dark:bg-rose-900/30" : "text-emerald-600 bg-emerald-100 dark:bg-emerald-900/30" },
  ];
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-5">
      {tiles.map((tile) => (
        <Card key={tile.label}>
          <CardContent className="pt-6">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm text-muted-foreground">{tile.label}</p>
                <p className="mt-1 truncate text-2xl font-bold tabular-nums" title={"full" in tile ? tile.full : tile.value}>{tile.value}</p>
                <p className="mt-1 text-xs text-muted-foreground">{tile.sub}</p>
              </div>
              <div className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-full", tile.tone)}>
                <tile.icon className="h-5 w-5" />
              </div>
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function ReviewQueue({ data }: { data: FirmDashboardData }) {
  return (
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <AlertCircle className="h-4 w-4 text-amber-500" /> Transactions needing review
        </CardTitle>
        <CardDescription>
          {data.totals.needs_review === 0
            ? "Nothing waiting for review."
            : `${data.totals.needs_review} line${data.totals.needs_review === 1 ? "" : "s"} across ${data.review_queue.length} client${data.review_queue.length === 1 ? "" : "s"}`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-1">
        {data.review_queue.slice(0, 8).map((r) => (
          <Link
            key={r.client_id}
            to={`/client/${r.client_id}`}
            className="flex items-center justify-between rounded-md px-3 py-2 text-sm hover:bg-accent"
          >
            <div className="min-w-0">
              <div className="truncate font-medium">{r.client_name}</div>
              <div className="text-xs text-muted-foreground">{r.assigned_staff_name ?? "Unassigned"}</div>
            </div>
            <Badge variant="secondary" className={TYPE_CLASS.needs_review}>{r.needs_review}</Badge>
          </Link>
        ))}
        {data.review_queue.length > 8 && (
          <p className="px-3 pt-1 text-xs text-muted-foreground">and {data.review_queue.length - 8} more in the client table below</p>
        )}
      </CardContent>
    </Card>
  );
}

function ExpenseBreakdown({ data }: { data: FirmDashboardData }) {
  const rows = [...data.expense_breakdown];
  if (Number(data.other_expenses) !== 0) rows.push({ category: "All other categories", amount: data.other_expenses });
  const max = Math.max(...rows.map((r) => Math.abs(Number(r.amount))), 1);
  return (
    <Card className="lg:col-span-3">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <BarChart3 className="h-4 w-4 text-muted-foreground" /> Expense breakdown
        </CardTitle>
        <CardDescription>By category, {data.tax_year}</CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">No categorised expenses for this year yet.</p>
        ) : (
          <div className="space-y-3">
            {rows.map((r) => (
              <div key={r.category}>
                <div className="flex items-center justify-between text-sm">
                  <span className="truncate pr-2">{r.category}</span>
                  <span className="tabular-nums text-muted-foreground">{money(r.amount)}</span>
                </div>
                <div className="mt-1 h-2 rounded-full bg-muted">
                  <div className="h-2 rounded-full bg-rose-500/80" style={{ width: `${(Math.abs(Number(r.amount)) / max) * 100}%` }} />
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function RecentTransactions({ data }: { data: FirmDashboardData }) {
  const hasStatus = data.recent.some((r) => r.status !== undefined);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Receipt className="h-4 w-4 text-muted-foreground" /> Recent transactions
        </CardTitle>
        <CardDescription>Latest bank-statement lines across the firm's clients</CardDescription>
      </CardHeader>
      <CardContent>
        {data.recent.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-8 text-center text-sm text-muted-foreground">
            <FileText className="h-6 w-6" />
            No bank lines for {data.tax_year}. Import a client's bank statement from their client page.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="p-2 font-medium">Date</th>
                  <th className="p-2 font-medium">Client</th>
                  <th className="p-2 font-medium">Description</th>
                  <th className="p-2 font-medium">Category</th>
                  <th className="p-2 font-medium">Type</th>
                  {hasStatus && <th className="p-2 font-medium">Status</th>}
                  <th className="p-2 text-right font-medium">Amount</th>
                </tr>
              </thead>
              <tbody>
                {data.recent.map((r) => (
                  <tr key={r.id} className="border-b last:border-0">
                    <td className="whitespace-nowrap p-2 text-muted-foreground">{new Date(`${r.date}T00:00:00`).toLocaleDateString()}</td>
                    <td className="p-2"><Link to={`/client/${r.client_id}`} className="hover:underline">{r.client_name}</Link></td>
                    <td className="max-w-[280px] truncate p-2" title={r.description}>{r.description}</td>
                    <td className="p-2">{r.category}</td>
                    <td className="p-2"><Badge variant="secondary" className={TYPE_CLASS[r.type]}>{TYPE_LABEL[r.type] ?? r.type}</Badge></td>
                    {hasStatus && (
                      <td className="p-2">
                        <div className="flex flex-wrap gap-1">
                          <Badge variant={r.status === "approved" || r.status === "matched" ? "default" : "outline"} className="whitespace-nowrap">
                            {needsReview(r) ? "Needs review" : r.status === "for_review" ? "Not posted" : STATUS_LABELS[r.status!]}
                          </Badge>
                          {isConsolidated(r) && <Badge variant="outline" className="border-green-600 text-green-700">Consolidated</Badge>}
                        </div>
                      </td>
                    )}
                    <td className={cn("whitespace-nowrap p-2 text-right tabular-nums", r.direction === "in" ? "text-emerald-600" : "")}>
                      {r.direction === "in" ? "+" : "−"}{money(r.amount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function OverviewRow({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className="flex items-center justify-between border-b pb-2 last:border-0 last:pb-0">
      <span className="text-muted-foreground">{label}</span>
      <span className={cn("font-medium tabular-nums", highlight && "text-amber-600")}>{value}</span>
    </div>
  );
}

function DashboardSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-5">
        {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-[108px]" />)}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
        <Skeleton className="h-64 lg:col-span-2" />
        <Skeleton className="h-64 lg:col-span-3" />
      </div>
      <Skeleton className="h-72" />
    </div>
  );
}

export default BookkeepingDashboard;
