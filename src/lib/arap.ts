import { toCents, centsToDecimalString, type Cents } from "@/lib/money";
import { parseIso } from "@/lib/dateRanges";
import { formatIsoDate } from "@/lib/reportPeriods";
import { parseAmountCell, parseDateCell, type Cell } from "@/lib/statementImport";

/** Customer invoices and vendor bills: types, aging and reading an exported list. */

export type ArapKind = "invoice" | "bill";
export const ARAP_WORDS = {
  invoice: { doc: "invoice", docs: "invoices", party: "customer", parties: "customers", path: "/financial-intelligence/receivables", paid: "received" },
  bill: { doc: "bill", docs: "bills", party: "vendor", parties: "vendors", path: "/financial-intelligence/payables", paid: "paid" },
} as const;

export interface ArapDoc {
  id: string; source: "books" | "firm"; party: string; number: string | null; doc_date: string | null; due_date: string | null;
  amount: number; open: number; paid_on: string | null; void: boolean; maybe_paid: boolean;
}
export interface ArapParty { party: string; open: number; overdue: number; open_count: number; paid_count: number; days_late: number | null }
export interface ArapList { can_edit: boolean; firm: boolean; updated_at: string | null; ledger_balance: number | null; documents: ArapDoc[]; parties: ArapParty[] }
export interface ArapPayment { id: string; kind: "payment" | "credit" | "earlier"; paid_on: string; amount: number; note: string | null; bank_line: string | null }
export interface ArapMatch { bank_line_id: string; line_date: string; label: string; amount: number; available: number; same_amount: boolean; same_name: boolean }
export interface ArapDetail extends Omit<ArapDoc, "paid_on" | "maybe_paid" | "source"> {
  business_id: string; kind: ArapKind; memo: string | null; void_reason: string | null; can_edit: boolean; payments: ArapPayment[]; matches: ArapMatch[];
}

const dayNumber = (iso: string) => { const { y, m, d } = parseIso(iso); return Date.UTC(y, m, d) / 86400000; };
/** Days past the due date; negative when it isn't due yet. */
export const daysLate = (due: string, today: string) => dayNumber(today) - dayNumber(due);
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

export function docStatus(d: Pick<ArapDoc, "due_date" | "open" | "paid_on" | "void">, today: string): { text: string; tone: "late" | "soon" | "plain" } {
  if (d.void) return { text: "Void", tone: "plain" };
  if (toCents(d.open) <= 0) return { text: d.paid_on ? `Paid ${formatIsoDate(d.paid_on)}` : "Closed", tone: "plain" };
  if (!d.due_date) return { text: "No due date", tone: "plain" };
  const n = daysLate(d.due_date, today);
  if (n > 0) return { text: `${days(n)} late`, tone: "late" };
  if (n === 0) return { text: "Due today", tone: "soon" };
  return { text: `Due in ${days(-n)}`, tone: -n <= 14 ? "soon" : "plain" };
}

export interface AgingBucket { key: string; label: string; count: number; total: Cents }
export function aging(docs: ArapDoc[], today: string): AgingBucket[] {
  const b: AgingBucket[] = [["current", "Not due yet"], ["1", "1 to 30 days late"], ["31", "31 to 60 days late"], ["61", "61 to 90 days late"], ["91", "Over 90 days late"], ["none", "No due date"]]
    .map(([key, label]) => ({ key, label, count: 0, total: 0 }));
  for (const d of docs) {
    const open = toCents(d.open);
    if (d.void || open <= 0) continue;
    const n = d.due_date ? daysLate(d.due_date, today) : null;
    const i = n === null ? 5 : n <= 0 ? 0 : n <= 30 ? 1 : n <= 60 ? 2 : n <= 90 ? 3 : 4;
    b[i].count += 1; b[i].total += open;
  }
  return b[5].count ? b : b.slice(0, 5);
}

// ---------------------------------------------------------------------------
// Reading an open-invoices or unpaid-bills list
// ---------------------------------------------------------------------------
export type ArapField = "party" | "number" | "doc_date" | "due_date" | "amount" | "open" | "type";
export type ArapColumns = Partial<Record<ArapField, number>>;
export interface ArapRow { row: number; party: string; number: string; doc_date: string; due_date: string | null; amount: string; open?: string }

const norm = (c: Cell) => String(c ?? "").toLowerCase().replace(/[^a-z0-9#]+/g, " ").trim();
const PATTERNS: [ArapField, RegExp][] = [
  ["due_date", /^(due|due date|date due|payment due( date)?)$/],
  ["doc_date", /^((invoice|bill|txn|transaction|issue|document|doc) )?date$/],
  ["open", /^(open|open balance|open amount|outstanding|outstanding balance|amount due|balance due|balance|remaining|remaining balance|unpaid|unpaid balance|amount open)$/],
  ["amount", /^((invoice|bill|original|total|billed) )?(amount|total)$/],
  ["party", /^((customer|client|vendor|supplier|payee|company|bill to)( (full |company |display )?name)?|name)$/],
  ["number", /^((invoice|bill|ref|reference|document|doc|txn|transaction) )?(no|num|number|#|id)$|^(invoice|bill|ref|reference)$/],
  ["type", /^((transaction|txn|document) )?type$/],
];

export function detectArapColumns(header: Cell[]): ArapColumns {
  const cols: ArapColumns = {};
  header.forEach((c, i) => {
    const hit = PATTERNS.find(([f, re]) => cols[f] === undefined && re.test(norm(c)));
    if (hit) cols[hit[0]] = i;
  });
  return cols;
}

/** The row with the column names: titles and dates often come first. -1 when there is none. */
export function findArapHeader(rows: Cell[][]): number {
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const c = detectArapColumns(rows[i] ?? []);
    if ((c.doc_date !== undefined || c.due_date !== undefined) && (c.amount !== undefined || c.open !== undefined)) return i;
  }
  return -1;
}

/**
 * Turns the sheet's rows into documents. Without a name column, names come from
 * the headings some reports put above each group. Totals and blank rows are
 * dropped; anything else left out is listed with the reason.
 */
export function readArapRows(rows: Cell[][], headerRow: number, cols: ArapColumns, kind: ArapKind): { rows: ArapRow[]; skipped: { row: number; reason: string }[] } {
  const out: ArapRow[] = [];
  const skipped: { row: number; reason: string }[] = [];
  let group = "";
  const text = (r: Cell[], f: ArapField) => (cols[f] === undefined || r[cols[f]!] === null || r[cols[f]!] === undefined ? "" : String(r[cols[f]!]).trim());
  for (let i = headerRow + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const filled = r.filter((c) => c !== null && c !== undefined && String(c).trim() !== "");
    const first = String(filled[0] ?? "").trim();
    if (!filled.length || /^(grand )?total\b/i.test(first)) continue;
    const amountCell = cols.amount !== undefined ? r[cols.amount] : null;
    const openCell = cols.open !== undefined ? r[cols.open] : null;
    const doc = cols.doc_date !== undefined ? parseDateCell(r[cols.doc_date]) : null;
    const due = cols.due_date !== undefined ? parseDateCell(r[cols.due_date]) : null;
    const open = parseAmountCell(openCell);
    const amount = parseAmountCell(amountCell) ?? open;
    if (filled.length === 1 || (!text(r, "doc_date") && !text(r, "due_date"))) {
      if (cols.party === undefined && !/^(phone|email)\b/i.test(first)) group = first;
      continue;
    }
    const n = i + 1;
    const skip = (reason: string) => skipped.push({ row: n, reason });
    const type = text(r, "type").toLowerCase();
    if (type && !(kind === "invoice" ? /^(sales )?invoice$/ : /^(vendor )?bill$/).test(type)) { skip(`is a ${type}, not ${kind === "invoice" ? "an invoice" : "a bill"}`); continue; }
    if (!doc) { skip("the date is missing or could not be read"); continue; }
    if (text(r, "due_date") && !due) { skip("the due date could not be read"); continue; }
    if (amount === null) { skip("the amount is missing or could not be read"); continue; }
    if (openCell !== null && openCell !== undefined && String(openCell).trim() !== "" && open === null) { skip("the open balance could not be read"); continue; }
    if (amount <= 0) { skip("is a credit or has no amount"); continue; }
    const party = cols.party !== undefined ? text(r, "party") : group;
    if (!party) { skip("the name is missing"); continue; }
    out.push({ row: n, party, number: text(r, "number"), doc_date: doc, due_date: due, amount: centsToDecimalString(amount), ...(open !== null ? { open: centsToDecimalString(open) } : {}) });
  }
  return { rows: out, skipped };
}
