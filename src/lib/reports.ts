/**
 * Financial statements from the database report functions (step C).
 *
 * The database returns account-level amounts per column; these builders lay
 * them out as statements and work out every subtotal (gross profit, net
 * income, total assets, ...) in integer cents. The resulting ReportDoc is what
 * the screen shows and what the PDF / Excel / CSV exporters write.
 */
import { toCents, type Cents } from "@/lib/money";

export type Basis = "cash" | "accrual";

export type RowKind = "section" | "group" | "account" | "subtotal" | "total" | "grand" | "note";

export interface ColumnDef {
  label: string;
  type: "text" | "money";
}

export interface ReportRow {
  kind: RowKind;
  /** Indent level of the first cell. */
  depth: number;
  /** First cell is the row label; the rest follow the columns. */
  cells: (string | Cents | null)[];
  accountId?: string | null;
  key?: string;
}

export interface ReportDoc {
  title: string;
  columns: ColumnDef[];
  rows: ReportRow[];
  /**
   * Per money column: an amount that must be zero for the statement to be
   * right (balance sheet out of balance, cash flow difference, trial balance
   * debits minus credits). Empty when the report has no such check.
   */
  check: { label: string; values: Cents[] } | null;
  notes: string[];
}

export interface ReportMeta {
  firmName: string;
  clientName: string | null;
  booksName: string;
  period: string;
  basis: Basis;
  generatedAt: Date;
  /** Replaces the basis line (reports where cash/accrual doesn't apply). */
  basisText?: string;
}

// ---------------------------------------------------------------------------
// Rows returned by the database functions
// ---------------------------------------------------------------------------
export interface PlRow {
  col: number;
  section: string;
  report_group: string;
  group_label: string;
  group_sort: number;
  account_id: string;
  account_number: string | null;
  account_name: string;
  amount: number | string;
}
export interface BsRow extends Omit<PlRow, "account_id"> {
  account_id: string | null;
  kind: "account" | "computed" | "check";
}
export interface CfRow {
  col: number;
  section: string;
  line_key: string;
  line_label: string;
  line_sort: number;
  amount: number | string;
}
export interface TbRow {
  col: number;
  account_id: string | null;
  account_number: string | null;
  account_name: string;
  account_class: string | null;
  report_group: string | null;
  debit: number | string;
  credit: number | string;
  kind: "account" | "computed";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const money = (labels: string[]): ColumnDef[] => labels.map((label) => ({ label, type: "money" as const }));
const zeros = (n: number): Cents[] => Array.from({ length: n }, () => 0);
const add = (a: Cents[], b: Cents[]): Cents[] => a.map((v, i) => v + (b[i] ?? 0));
const sub = (a: Cents[], b: Cents[]): Cents[] => a.map((v, i) => v - (b[i] ?? 0));

export const accountName = (r: { account_number?: string | null; account_name: string }) =>
  r.account_number ? `${r.account_number} ${r.account_name}` : r.account_name;

interface AccountAmounts {
  id: string | null;
  label: string;
  plainName: string;
  values: Cents[];
}
interface GroupAmounts {
  key: string;
  label: string;
  sort: number;
  accounts: AccountAmounts[];
}

/** Groups account rows by report line, keeping one amount per column. */
function groupRows<T extends { col: number; report_group: string; group_label: string; group_sort: number;
  account_id: string | null; account_number: string | null; account_name: string; amount: number | string }>(
  rows: T[], ncols: number,
): GroupAmounts[] {
  const groups = new Map<string, GroupAmounts>();
  for (const r of rows) {
    let g = groups.get(r.report_group);
    if (!g) {
      g = { key: r.report_group, label: r.group_label, sort: r.group_sort, accounts: [] };
      groups.set(r.report_group, g);
    }
    const id = r.account_id ?? `computed:${r.account_name}`;
    let a = g.accounts.find((x) => (x.id ?? `computed:${x.plainName}`) === id);
    if (!a) {
      a = { id: r.account_id, label: accountName(r), plainName: r.account_name, values: zeros(ncols) };
      g.accounts.push(a);
    }
    if (r.col >= 1 && r.col <= ncols) a.values[r.col - 1] = toCents(r.amount);
  }
  return [...groups.values()].sort((a, b) => a.sort - b.sort || a.label.localeCompare(b.label));
}

/** Section rows: each report line with its accounts, then the section total. */
function sectionRows(title: string, groups: GroupAmounts[], ncols: number, totalLabel: string | null): { rows: ReportRow[]; total: Cents[] } {
  const rows: ReportRow[] = [{ kind: "section", depth: 0, cells: [title, ...Array(ncols).fill(null)] }];
  let total = zeros(ncols);
  for (const g of groups) {
    const gTotal = g.accounts.reduce((s, a) => add(s, a.values), zeros(ncols));
    total = add(total, gTotal);
    const single = g.accounts.length === 1 ? g.accounts[0] : null;
    if (single && (single.plainName === g.label || single.id === null)) {
      rows.push({ kind: "account", depth: 1, cells: [single.id === null ? single.plainName : g.label, ...single.values], accountId: single.id, key: g.key });
      continue;
    }
    rows.push({ kind: "group", depth: 1, cells: [g.label, ...Array(ncols).fill(null)], key: g.key });
    for (const a of g.accounts) rows.push({ kind: "account", depth: 2, cells: [a.label, ...a.values], accountId: a.id });
    rows.push({ kind: "subtotal", depth: 1, cells: [`Total ${g.label}`, ...gTotal], key: g.key });
  }
  if (totalLabel) rows.push({ kind: "total", depth: 0, cells: [totalLabel, ...total] });
  return { rows, total };
}

// ---------------------------------------------------------------------------
// Profit and Loss
// ---------------------------------------------------------------------------
export interface PlTotals {
  income: Cents[];
  cogs: Cents[];
  grossProfit: Cents[];
  expenses: Cents[];
  netOperatingIncome: Cents[];
  otherIncome: Cents[];
  otherExpenses: Cents[];
  netIncome: Cents[];
}

export function buildProfitLoss(rows: PlRow[], columnLabels: string[]): ReportDoc & { totals: PlTotals } {
  const n = columnLabels.length;
  const bySection = (s: string) => groupRows(rows.filter((r) => r.section === s), n);
  const out: ReportRow[] = [];

  const income = sectionRows("Income", bySection("income"), n, "Total Income");
  const cogs = sectionRows("Cost of Goods Sold", bySection("cogs"), n, "Total Cost of Goods Sold");
  const grossProfit = sub(income.total, cogs.total);
  const expenses = sectionRows("Operating Expenses", bySection("expense"), n, "Total Operating Expenses");
  const netOperatingIncome = sub(grossProfit, expenses.total);
  const other = sectionRows("Other Income", bySection("other_income"), n, "Total Other Income");
  const otherExp = sectionRows("Other Expenses", bySection("other_expense"), n, "Total Other Expenses");
  const netOther = sub(other.total, otherExp.total);
  const netIncome = add(netOperatingIncome, netOther);

  out.push(...income.rows);
  if (cogs.rows.length > 2) out.push(...cogs.rows);  // more than the heading and total
  out.push({ kind: "grand", depth: 0, cells: ["Gross Profit", ...grossProfit], key: "gross_profit" });
  out.push(...expenses.rows);
  out.push({ kind: "grand", depth: 0, cells: ["Net Operating Income", ...netOperatingIncome], key: "net_operating_income" });
  if (other.rows.length > 2 || otherExp.rows.length > 2) {
    if (other.rows.length > 2) out.push(...other.rows);
    if (otherExp.rows.length > 2) out.push(...otherExp.rows);
    out.push({ kind: "total", depth: 0, cells: ["Net Other Income", ...netOther], key: "net_other_income" });
  }
  out.push({ kind: "grand", depth: 0, cells: ["Net Income", ...netIncome], key: "net_income" });

  return {
    title: "Profit and Loss",
    columns: [{ label: "", type: "text" }, ...money(columnLabels)],
    rows: out,
    check: null,
    notes: [],
    totals: {
      income: income.total, cogs: cogs.total, grossProfit, expenses: expenses.total, netOperatingIncome,
      otherIncome: other.total, otherExpenses: otherExp.total, netIncome,
    },
  };
}

// ---------------------------------------------------------------------------
// Balance Sheet
// ---------------------------------------------------------------------------
export interface BsTotals {
  assets: Cents[];
  liabilities: Cents[];
  equity: Cents[];
  liabilitiesAndEquity: Cents[];
  outOfBalance: Cents[];
}

export function buildBalanceSheet(rows: BsRow[], columnLabels: string[]): ReportDoc & { totals: BsTotals } {
  const n = columnLabels.length;
  const accountRows = rows.filter((r) => r.kind !== "check");
  const bySection = (s: string) => groupRows(accountRows.filter((r) => r.section === s), n);

  const assets = sectionRows("Assets", bySection("asset"), n, null);
  const liabilities = sectionRows("Liabilities", bySection("liability"), n, "Total Liabilities");
  const equity = sectionRows("Equity", bySection("equity"), n, "Total Equity");
  const le = add(liabilities.total, equity.total);
  // The database's own check, and ours from the rows; they must agree.
  const dbCheck = zeros(n);
  for (const r of rows.filter((x) => x.kind === "check")) if (r.col >= 1 && r.col <= n) dbCheck[r.col - 1] = toCents(r.amount);
  const ours = sub(assets.total, le);
  const outOfBalance = ours.map((v, i) => (v !== 0 ? v : dbCheck[i]));

  const out: ReportRow[] = [...assets.rows, { kind: "grand", depth: 0, cells: ["TOTAL ASSETS", ...assets.total], key: "total_assets" }];
  out.push(...liabilities.rows, ...equity.rows);
  out.push({ kind: "grand", depth: 0, cells: ["TOTAL LIABILITIES AND EQUITY", ...le], key: "total_le" });

  const unclassified = bySection("unclassified");
  const notes: string[] = [];
  if (unclassified.length) {
    const u = sectionRows("Accounts without a type (not in any total)", unclassified, n, "Total without a type");
    out.push(...u.rows);
    notes.push("Some accounts have no account type, so they are not in Assets, Liabilities or Equity. Give them a type in the chart of accounts.");
  }
  return {
    title: "Balance Sheet",
    columns: [{ label: "", type: "text" }, ...money(columnLabels)],
    rows: out,
    check: { label: "Out of balance (Assets - Liabilities - Equity)", values: outOfBalance },
    notes,
    totals: { assets: assets.total, liabilities: liabilities.total, equity: equity.total, liabilitiesAndEquity: le, outOfBalance },
  };
}

// ---------------------------------------------------------------------------
// Cash Flow
// ---------------------------------------------------------------------------
const CF_SECTIONS: { key: string; title: string; total: string }[] = [
  { key: "operating", title: "Operating Activities", total: "Net cash from operating activities" },
  { key: "investing", title: "Investing Activities", total: "Net cash from investing activities" },
  { key: "financing", title: "Financing Activities", total: "Net cash from financing activities" },
];

export function buildCashFlow(rows: CfRow[], columnLabels: string[]): ReportDoc & { netChange: Cents[] } {
  const n = columnLabels.length;
  const lines = new Map<string, { label: string; sort: number; section: string; values: Cents[] }>();
  for (const r of rows) {
    let l = lines.get(r.line_key);
    if (!l) { l = { label: r.line_label, sort: r.line_sort, section: r.section, values: zeros(n) }; lines.set(r.line_key, l); }
    if (r.col >= 1 && r.col <= n) l.values[r.col - 1] = toCents(r.amount);
  }
  const ordered = [...lines.entries()].sort((a, b) => a[1].sort - b[1].sort);
  const value = (key: string) => lines.get(key)?.values ?? zeros(n);
  const out: ReportRow[] = [];
  let netChange = zeros(n);
  for (const s of CF_SECTIONS) {
    out.push({ kind: "section", depth: 0, cells: [s.title, ...Array(n).fill(null)] });
    let total = zeros(n);
    for (const [key, l] of ordered.filter(([, l]) => l.section === s.key)) {
      out.push({ kind: "account", depth: 1, cells: [l.label, ...l.values], key });
      total = add(total, l.values);
    }
    out.push({ kind: "total", depth: 0, cells: [s.total, ...total], key: `${s.key}_total` });
    netChange = add(netChange, total);
  }
  const beginning = value("summary.beginning");
  const ending = add(beginning, netChange);
  out.push({ kind: "grand", depth: 0, cells: ["Net change in cash", ...netChange], key: "net_change" });
  out.push({ kind: "account", depth: 0, cells: ["Beginning cash balance", ...beginning], key: "beginning" });
  out.push({ kind: "grand", depth: 0, cells: ["Ending cash balance", ...ending], key: "ending" });
  // Ending per the ledger minus ending per the statement; 0 when it reconciles.
  const difference = sub(value("summary.ledger_ending"), ending);
  return {
    title: "Statement of Cash Flows",
    columns: [{ label: "", type: "text" }, ...money(columnLabels)],
    rows: out,
    check: { label: "Difference from the cash balance in the ledger", values: difference },
    notes: [],
    netChange,
  };
}

// ---------------------------------------------------------------------------
// Trial Balance
// ---------------------------------------------------------------------------
export function buildTrialBalance(rows: TbRow[], columnLabels: string[]): ReportDoc {
  const n = columnLabels.length;
  const accounts = new Map<string, { label: string; id: string | null; sortKey: string; values: Cents[] }>();
  for (const r of rows) {
    const id = r.account_id ?? `computed:${r.account_name}`;
    let a = accounts.get(id);
    if (!a) {
      a = { label: accountName(r), id: r.account_id, sortKey: `${r.account_number ?? "~"} ${r.account_name}`, values: zeros(n * 2) };
      accounts.set(id, a);
    }
    if (r.col >= 1 && r.col <= n) {
      a.values[(r.col - 1) * 2] = toCents(r.debit);
      a.values[(r.col - 1) * 2 + 1] = toCents(r.credit);
    }
  }
  const list = [...accounts.values()].sort((a, b) => a.sortKey.localeCompare(b.sortKey, undefined, { numeric: true }));
  const totals = list.reduce((s, a) => add(s, a.values), zeros(n * 2));
  const out: ReportRow[] = list.map((a) => ({ kind: "account" as const, depth: 0, cells: [a.label, ...a.values], accountId: a.id }));
  out.push({ kind: "grand", depth: 0, cells: ["Total", ...totals], key: "total" });
  const columns: ColumnDef[] = [{ label: "Account", type: "text" }];
  for (const l of columnLabels) {
    const prefix = n > 1 ? `${l} ` : "";
    columns.push({ label: `${prefix}Debit`, type: "money" }, { label: `${prefix}Credit`, type: "money" });
  }
  const diffs = columnLabels.map((_, i) => totals[i * 2] - totals[i * 2 + 1]);
  return {
    title: "Trial Balance",
    columns,
    rows: out,
    // One check value per money column (debit and credit columns share theirs).
    check: { label: "Debits - credits", values: diffs.flatMap((d) => [d, d]) },
    notes: [],
  };
}

/** Whether every check value is zero (true when the report has none). */
export function checksOut(doc: Pick<ReportDoc, "check">): boolean {
  return !doc.check || doc.check.values.every((v) => v === 0);
}

/** The basis line of a report header. */
export function metaBasisText(meta: Pick<ReportMeta, "basis" | "basisText">): string {
  return meta.basisText ?? basisLabel(meta.basis);
}

export function basisLabel(basis: Basis): string {
  return basis === "cash" ? "Cash basis" : "Accrual basis";
}

/** A file name such as "Profit-and-Loss_Alpha-Plumbing_2026-01-01_2026-03-31". */
export function reportFileName(title: string, booksName: string, period: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return [clean(title), clean(booksName), clean(period)].filter(Boolean).join("_");
}
