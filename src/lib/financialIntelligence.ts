import { toCents, type Cents } from "@/lib/money";
import { toIso, parseIso } from "@/lib/dateRanges";

/**
 * Financial Intelligence: types, wording and small calculations shared by its
 * pages. The findings themselves are made by the database
 * (20261230100000_financial_intelligence.sql); nothing here decides one.
 */

export type Severity = "low" | "moderate" | "high" | "critical";
export type FindingStatus = "new" | "under_review" | "action_required" | "waiting_client" | "resolved" | "dismissed";
export type FindingCategory = "cash_flow" | "profitability" | "expenses" | "receivables" | "payables" | "risk" | "books_quality";
export type AreaStatus = "healthy" | "attention" | "warning" | "critical" | "not_enough_data";
export type FiRole = "manage" | "work" | "view";

export const SEVERITIES: Severity[] = ["critical", "high", "moderate", "low"];
export const SEVERITY_LABEL: Record<Severity, string> = { low: "Low", moderate: "Moderate", high: "High", critical: "Critical" };

export const STATUSES: FindingStatus[] = ["new", "under_review", "action_required", "waiting_client", "resolved", "dismissed"];
export const STATUS_LABEL: Record<FindingStatus, string> = {
  new: "New", under_review: "Under review", action_required: "Action required",
  waiting_client: "Waiting for client", resolved: "Resolved", dismissed: "Dismissed",
};
export const isClosed = (s: string) => s === "resolved" || s === "dismissed";

export const CATEGORIES: FindingCategory[] = ["cash_flow", "profitability", "expenses", "receivables", "payables", "risk", "books_quality"];
export const CATEGORY_LABEL: Record<FindingCategory, string> = {
  cash_flow: "Cash flow", profitability: "Revenue and profit", expenses: "Expenses", receivables: "Receivables", payables: "Payables", risk: "Fraud and risk", books_quality: "Books quality",
};
export const AREA_LABEL: Record<AreaStatus, string> = {
  healthy: "Healthy", attention: "Needs attention", warning: "Warning", critical: "Critical", not_enough_data: "Not enough data",
};

export interface Finding {
  id: string;
  business_id: string;
  client_id: string | null;
  check_key: string;
  period: string | null;
  category: FindingCategory;
  severity: Severity;
  title: string;
  what_detected: string;
  why_it_matters: string;
  possible_impact: string;
  staff_action: string;
  status: FindingStatus;
  assigned_to: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  closed_reason: string | null;
  closed_at: string | null;
  first_detected_at: string;
  last_detected_at: string;
  cleared_at: string | null;
  /** Figures behind the alert; loaded only when one alert is opened. */
  facts?: Record<string, unknown>;
}

/** Why an alert has its risk level, when the check explains it. */
export function riskReasons(facts: Finding["facts"]): string[] {
  const r = facts?.reasons;
  return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
}
/** Checks of other areas that show a change in spending. */
export const SPENDING_CHECKS = ["outflow_spike", "expense_increase", "category_spike", "payee_increase"];

export interface MonthRow {
  month: string;
  revenue: number | string; expenses: number | string; net_profit: number | string;
  cash_in: number | string; cash_out: number | string;
  operating_cash: number | string; investing_cash: number | string; financing_cash: number | string;
  cash_end: number | string;
}

export interface Overview {
  role: FiRole;
  run: {
    at: string;
    status: "ok" | "limited" | "no_data";
    completeness: { books_through?: string; eval_month?: string; months: number; pending_lines: number; pending_amount: number };
    metrics: Partial<Record<
      "cash" | "receivable" | "payable" | "current_assets" | "current_liabilities" | "debt" | "revenue" | "expenses" | "net_profit"
      | "revenue_3m" | "net_profit_3m" | "cash_out_avg" | "operating_cash_3m" | "cash_days", number | null>>;
  } | null;
  last_failed_at: string | null;
  books_changed: boolean;
  window: { books_through: string | null; eval_month: string | null; first_month: string | null; months: number };
  cash_accounts: { account_id: string; name: string; balance: number }[];
  /** Tracked invoices and bills; null = none entered. Missing before the database update that adds them. */
  arap?: { invoice: { open: number; overdue: number } | null; bill: { open: number; overdue: number } | null };
  /** Ledger balances. */
  receivable: number | null;
  payable: number | null;
  areas: { key: FindingCategory; status: AreaStatus; open: number }[];
  counts: { open: number; new: number; critical: number; high: number; drafts: number };
}

// ---------------------------------------------------------------------------
// Periods: whole months only
// ---------------------------------------------------------------------------
export type Grouping = "monthly" | "quarterly" | "annual";
export const GROUPING_LABEL: Record<Grouping, string> = { monthly: "Monthly", quarterly: "Quarterly", annual: "Annual" };

export const firstOfMonth = (iso: string) => `${iso.slice(0, 7)}-01`;
export function endOfMonth(iso: string): string {
  const { y, m } = parseIso(iso);
  return toIso(y, m, new Date(y, m + 1, 0).getDate());
}
export function addMonths(iso: string, n: number): string {
  const { y, m } = parseIso(iso);
  const d = new Date(y, m + n, 1);
  return toIso(d.getFullYear(), d.getMonth(), 1);
}
/** The last `count` months ending with the month `last` falls in. */
export function lastMonths(last: string, count: number) {
  return { from: addMonths(last, 1 - count), to: endOfMonth(last) };
}
/** Leaves out months before the books begin: they are unknown, not zero. */
export function withinBooks(range: { from: string; to: string }, firstMonth: string | null) {
  if (!firstMonth || firstMonth <= range.from) return range;
  return firstMonth > range.to ? null : { from: firstOfMonth(firstMonth), to: range.to };
}
export function monthLabel(iso: string, long = false): string {
  const { y, m } = parseIso(iso);
  return new Date(y, m, 1).toLocaleDateString("en-US", { month: long ? "long" : "short", year: "numeric" });
}

export interface PeriodRow {
  key: string; label: string;
  revenue: Cents; expenses: Cents; netProfit: Cents; cashIn: Cents; cashOut: Cents;
  operating: Cents; investing: Cents; financing: Cents;
  /** Balance at the end of the last month in the group. */
  cashEnd: Cents;
  /** Fewer months than a full quarter or year. */
  partial: boolean;
}

export function groupMonths(rows: MonthRow[], grouping: Grouping): PeriodRow[] {
  const out = new Map<string, PeriodRow & { n: number }>();
  for (const r of rows) {
    const { y, m } = parseIso(r.month);
    const q = Math.floor(m / 3) + 1;
    const [key, label] = grouping === "monthly" ? [r.month, monthLabel(r.month)]
      : grouping === "quarterly" ? [`${y}-Q${q}`, `Q${q} ${y}`] : [`${y}`, `${y}`];
    const g = out.get(key) ?? {
      key, label, revenue: 0, expenses: 0, netProfit: 0, cashIn: 0, cashOut: 0, operating: 0, investing: 0, financing: 0, cashEnd: 0, partial: false, n: 0,
    };
    g.revenue += toCents(r.revenue); g.expenses += toCents(r.expenses); g.netProfit += toCents(r.net_profit);
    g.cashIn += toCents(r.cash_in); g.cashOut += toCents(r.cash_out);
    g.operating += toCents(r.operating_cash); g.investing += toCents(r.investing_cash); g.financing += toCents(r.financing_cash);
    g.cashEnd = toCents(r.cash_end);
    g.n += 1;
    out.set(key, g);
  }
  const full = grouping === "monthly" ? 1 : grouping === "quarterly" ? 3 : 12;
  return [...out.values()].map(({ n, ...g }) => ({ ...g, partial: n < full }));
}

export interface ExpenseRow { month: string; account_id: string; account_name: string; section: string; amount: number | string }
export interface CategoryTotal { id: string; name: string; total: Cents; share: number; perMonth: Cents; previous: Cents | null }

/** Spending per category, largest first, with the same months before it when given. */
export function categoryTotals(rows: ExpenseRow[], months: number, previous?: ExpenseRow[]): CategoryTotal[] {
  const sum = (list: ExpenseRow[]) => {
    const t = new Map<string, { name: string; total: Cents }>();
    for (const r of list) {
      const e = t.get(r.account_id) ?? { name: r.account_name, total: 0 };
      e.total += toCents(r.amount);
      t.set(r.account_id, e);
    }
    return t;
  };
  const now = sum(rows);
  const before = previous ? sum(previous) : null;
  const grand = [...now.values()].reduce((s, e) => s + e.total, 0);
  return [...now.entries()]
    .map(([id, e]) => ({
      id, name: e.name, total: e.total, share: grand > 0 ? e.total / grand : 0,
      perMonth: Math.round(e.total / Math.max(1, months)), previous: before ? before.get(id)?.total ?? 0 : null,
    }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Financial health measures
// ---------------------------------------------------------------------------
export interface HealthMeasure { key: string; label: string; value: string | null; help: string; missing: string }

const pct = (n: number) => `${(Math.round(n * 1000) / 10).toFixed(1)}%`;

/** Standard measures from the last analysis. null = not enough recorded to work it out. */
export function healthMeasures(run: Overview["run"]): HealthMeasure[] {
  const m = run?.metrics ?? {};
  const has = (v: number | null | undefined): v is number => v !== null && v !== undefined;
  const margin = has(m.revenue_3m) && m.revenue_3m > 0 && has(m.net_profit_3m) ? m.net_profit_3m / m.revenue_3m : null;
  const current = has(m.current_liabilities) && m.current_liabilities > 0 && has(m.current_assets) ? m.current_assets / m.current_liabilities : null;
  const need3 = "Needs three complete months in the books.";
  return [
    { key: "cash_days", label: "Days of cash", value: has(m.cash_days) ? `${m.cash_days} days` : null,
      help: "How long cash on hand would last at the average spending of the last three complete months, if nothing came in.",
      missing: has(m.cash) && m.cash <= 0 ? "Cash is zero or below, so there are no days to count." : need3 },
    { key: "margin", label: "Net profit margin", value: margin === null ? null : pct(margin),
      help: "Profit kept from each dollar of revenue over the last three complete months.",
      missing: has(m.revenue_3m) ? "No revenue in the last three complete months." : need3 },
    { key: "current", label: "Current ratio", value: current === null ? null : current.toFixed(2),
      help: "Cash and other short-term assets divided by short-term debts. Below 1.00 means short-term debts are larger.",
      missing: run && run.status !== "no_data" ? "No short-term debts are recorded in these books." : "Nothing is recorded in these books yet." },
  ];
}
