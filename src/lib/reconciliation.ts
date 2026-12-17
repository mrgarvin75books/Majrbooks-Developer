/**
 * Bank reconciliation (step D) helpers: worksheet totals, labels and the
 * reconciliation report.
 *
 * The database decides whether a reconciliation ties (complete_reconciliation
 * recomputes the difference and refuses anything but 0.00). The totals here
 * use the same formula so the screen can update the moment a line is ticked;
 * they are replaced by the server's figures as soon as it answers.
 *
 * Amounts are in the account's own terms: for a bank account a deposit is
 * positive; for a credit card a charge is positive (it increases what is
 * owed) and a payment is negative.
 */
import { toCents, type Cents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";
import type { ReportDoc, ReportRow } from "@/lib/reports";

export type AccountKind = "bank" | "card";

export interface ReconAccount {
  account_id: string;
  account_name: string;
  account_number: string | null;
  account_class: string;
  is_active: boolean;
  register_balance: number | string;
  last_reconciled_date: string | null;
  last_statement_balance: number | string | null;
  reconciliations: number;
  open_reconciliation_id: string | null;
  open_period_end: string | null;
  uncleared_count: number;
}

export interface ReconSummary {
  id: string;
  business_id: string;
  account_id: string;
  account_name: string;
  account_class: string;
  period_start: string | null;
  period_end: string;
  status: "not_started" | "in_progress" | "reconciled";
  statement_beginning_balance: number | string;
  statement_ending_balance: number | string;
  cleared_increases: number | string;
  cleared_decreases: number | string;
  cleared_count: number;
  cleared_balance: number | string;
  difference: number | string;
  uncleared_increases: number | string;
  uncleared_decreases: number | string;
  uncleared_count: number;
  register_balance: number | string;
  adjustment_entry_id: string | null;
  adjustment_reason: string | null;
  completed_at: string | null;
  completed_by: string | null;
  completed_by_name: string | null;
  created_at: string;
  can_undo: boolean;
}

export interface ReconLine {
  line_id: string;
  entry_id: string;
  entry_number: string | null;
  entry_date: string;
  memo: string | null;
  reference: string | null;
  description: string | null;
  source_type: string | null;
  source_id: string | null;
  debit: number | string;
  credit: number | string;
  amount: number | string;
  cleared: boolean;
}

export const accountKind = (accountClass: string | null | undefined): AccountKind =>
  accountClass === "liability" ? "card" : "bank";

export interface KindLabels {
  increases: string;
  decreases: string;
  increase: string;
  decrease: string;
  balance: string;
}

export function kindLabels(kind: AccountKind): KindLabels {
  return kind === "card"
    ? { increases: "Charges and cash advances", decreases: "Payments and credits", increase: "Charge", decrease: "Payment", balance: "Balance owed" }
    : { increases: "Deposits and other credits", decreases: "Checks and payments", increase: "Deposit", decrease: "Payment", balance: "Balance" };
}

/** What a worksheet line shows as its description. */
export function lineLabel(l: Pick<ReconLine, "description" | "memo" | "reference">): string {
  const main = (l.description || l.memo || "").trim();
  const ref = (l.reference || "").trim();
  if (main && ref && !main.includes(ref)) return `${main} (${ref})`;
  return main || ref || "—";
}

export interface ReconTotals {
  beginning: Cents;
  ending: Cents;
  clearedIncreases: Cents;
  clearedDecreases: Cents;
  clearedCount: number;
  clearedBalance: Cents;
  difference: Cents;
  unclearedIncreases: Cents;
  unclearedDecreases: Cents;
  unclearedCount: number;
}

/**
 * Same formula as the database: difference = ending - (beginning + cleared).
 * `cleared` overrides each line's own flag (for ticks not yet confirmed).
 */
export function reconTotals(
  beginning: Cents,
  ending: Cents,
  lines: Pick<ReconLine, "line_id" | "amount" | "cleared">[],
  cleared?: ReadonlySet<string>,
): ReconTotals {
  const t = { clearedIncreases: 0, clearedDecreases: 0, clearedCount: 0, unclearedIncreases: 0, unclearedDecreases: 0, unclearedCount: 0 };
  for (const l of lines) {
    const amt = toCents(l.amount);
    const isCleared = cleared ? cleared.has(l.line_id) : l.cleared;
    if (isCleared) {
      t.clearedCount++;
      if (amt >= 0) t.clearedIncreases += amt; else t.clearedDecreases -= amt;
    } else {
      t.unclearedCount++;
      if (amt >= 0) t.unclearedIncreases += amt; else t.unclearedDecreases -= amt;
    }
  }
  const clearedBalance = beginning + t.clearedIncreases - t.clearedDecreases;
  return { beginning, ending, ...t, clearedBalance, difference: ending - clearedBalance };
}

/** Server figures in cents. */
export function summaryTotals(s: ReconSummary): ReconTotals {
  return {
    beginning: toCents(s.statement_beginning_balance),
    ending: toCents(s.statement_ending_balance),
    clearedIncreases: toCents(s.cleared_increases),
    clearedDecreases: toCents(s.cleared_decreases),
    clearedCount: s.cleared_count,
    clearedBalance: toCents(s.cleared_balance),
    difference: toCents(s.difference),
    unclearedIncreases: toCents(s.uncleared_increases),
    unclearedDecreases: toCents(s.uncleared_decreases),
    unclearedCount: s.uncleared_count,
  };
}

export type LineFilter = "all" | "uncleared" | "cleared";

export function filterLines<T extends Pick<ReconLine, "line_id" | "description" | "memo" | "reference" | "entry_number" | "amount" | "cleared">>(
  lines: T[], search: string, filter: LineFilter, cleared?: ReadonlySet<string>,
): T[] {
  const needle = search.trim().toLowerCase();
  const amountNeedle = needle.replace(/[$,\s]/g, "");
  return lines.filter((l) => {
    const isCleared = cleared ? cleared.has(l.line_id) : l.cleared;
    if (filter === "cleared" && !isCleared) return false;
    if (filter === "uncleared" && isCleared) return false;
    if (!needle) return true;
    const text = `${lineLabel(l)} ${l.entry_number ?? ""}`.toLowerCase();
    if (text.includes(needle)) return true;
    if (/^-?\d+(\.\d{0,2})?$/.test(amountNeedle)) {
      const abs = Math.abs(toCents(l.amount)) / 100;
      return abs.toFixed(2).startsWith(amountNeedle.replace(/^-/, ""));
    }
    return false;
  });
}

/** Statement dates and balances the user enters. */
export interface StatementInput { periodEnd: string; endingBalance: Cents | null; periodStart: string }
export function statementProblem(input: StatementInput, lastReconciled: string | null): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.periodEnd)) return "Enter the statement ending date.";
  if (input.endingBalance === null) return "Enter the statement ending balance in dollars and cents.";
  if (input.periodStart && input.periodStart > input.periodEnd) return "The start date is after the ending date.";
  if (lastReconciled && input.periodEnd <= lastReconciled.slice(0, 10)) {
    return `This account is reconciled through ${formatIsoDate(lastReconciled)}; the statement must end after that.`;
  }
  return null;
}

/** Next statement's suggested end: the last day of the month after the last reconciliation. */
export function suggestedStatementEnd(lastReconciled: string | null, today: string): string {
  const base = lastReconciled ? lastReconciled.slice(0, 10) : null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const endOfMonth = (y: number, m: number) => {   // m is 1-12
    const d = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return `${y}-${pad(m)}-${pad(d)}`;
  };
  if (base) {
    const [y, m] = base.split("-").map(Number);
    const next = m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 };
    const candidate = endOfMonth(next.y, next.m);
    // The last reconciliation ended mid-month: suggest the end of that month.
    const sameMonth = endOfMonth(y, m);
    return base < sameMonth ? sameMonth : candidate;
  }
  // First reconciliation: the end of last month.
  const [y, m] = today.split("-").map(Number);
  return m === 1 ? endOfMonth(y - 1, 12) : endOfMonth(y, m - 1);
}

const periodText = (s: Pick<ReconSummary, "period_start" | "period_end">) =>
  s.period_start ? `${formatIsoDate(s.period_start)} – ${formatIsoDate(s.period_end)}` : `Statement ending ${formatIsoDate(s.period_end)}`;

export function reconPeriodText(s: Pick<ReconSummary, "period_start" | "period_end">): string {
  return periodText(s);
}

/**
 * The reconciliation report: summary, cleared and uncleared items. Uses the
 * server's summary (never local ticks) so an exported report always matches
 * what was saved.
 */
export function buildReconciliationReport(s: ReconSummary, lines: ReconLine[]): ReportDoc {
  const kind = accountKind(s.account_class);
  const lab = kindLabels(kind);
  const t = summaryTotals(s);
  const money = (label: string, value: Cents, kindRow: ReportRow["kind"] = "account", depth = 1): ReportRow =>
    ({ kind: kindRow, depth, cells: [label, null, null, value] });
  const section = (label: string): ReportRow => ({ kind: "section", depth: 0, cells: [label, null, null, null] });
  const lineRow = (l: ReconLine): ReportRow => ({
    kind: "account", depth: 2,
    cells: [lineLabel(l), formatIsoDate(l.entry_date), l.entry_number ?? "", Math.abs(toCents(l.amount))],
  });
  const sorted = [...lines].sort((a, b) => a.entry_date.localeCompare(b.entry_date) || (a.entry_number ?? "").localeCompare(b.entry_number ?? ""));
  const group = (cleared: boolean, increase: boolean) =>
    sorted.filter((l) => l.cleared === cleared && (toCents(l.amount) >= 0) === increase);

  const rows: ReportRow[] = [
    section("Summary"),
    money("Statement beginning balance", t.beginning),
    money(`${lab.increases} cleared (${group(true, true).length})`, t.clearedIncreases),
    money(`${lab.decreases} cleared (${group(true, false).length})`, -t.clearedDecreases),
    money("Cleared balance", t.clearedBalance, "subtotal"),
    money("Statement ending balance", t.ending),
    money("Difference", t.difference, "total"),
    money(`Uncleared ${lab.increases.toLowerCase()} (${group(false, true).length})`, t.unclearedIncreases),
    money(`Uncleared ${lab.decreases.toLowerCase()} (${group(false, false).length})`, -t.unclearedDecreases),
    money(`Register ${lab.balance.toLowerCase()} as of ${formatIsoDate(s.period_end)}`, toCents(s.register_balance), "grand"),
  ];
  for (const [title, cleared, increase] of [
    [`Cleared ${lab.increases.toLowerCase()}`, true, true],
    [`Cleared ${lab.decreases.toLowerCase()}`, true, false],
    [`Uncleared ${lab.increases.toLowerCase()} as of ${formatIsoDate(s.period_end)}`, false, true],
    [`Uncleared ${lab.decreases.toLowerCase()} as of ${formatIsoDate(s.period_end)}`, false, false],
  ] as const) {
    const items = group(cleared, increase);
    if (items.length === 0) continue;
    rows.push(section(title));
    rows.push(...items.map(lineRow));
    rows.push(money(`Total ${title.charAt(0).toLowerCase()}${title.slice(1)}`, items.reduce((sum, l) => sum + Math.abs(toCents(l.amount)), 0), "subtotal", 1));
  }

  const notes: string[] = [];
  if (s.status === "reconciled") {
    notes.push(`Reconciled${s.completed_by_name ? ` by ${s.completed_by_name}` : ""}${s.completed_at ? ` on ${formatIsoDate(s.completed_at)}` : ""}.`);
  } else {
    notes.push("Draft: this reconciliation is not completed.");
  }
  if (s.adjustment_entry_id) {
    notes.push(`Includes a reconciliation adjustment posted on the statement date. Reason: ${s.adjustment_reason ?? "—"}.`);
  }
  notes.push(kind === "card"
    ? "Amounts are what is owed on the card: charges increase it, payments reduce it."
    : "Amounts are money in the account: deposits increase it, checks and payments reduce it.");

  return {
    title: `Reconciliation: ${s.account_name}`,
    columns: [
      { label: "Item", type: "text" },
      { label: "Date", type: "text" },
      { label: "Entry", type: "text" },
      { label: "Amount", type: "money" },
    ],
    rows,
    check: { label: "Difference", values: [0, 0, t.difference] },
    notes,
  };
}
