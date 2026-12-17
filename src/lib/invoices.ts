/**
 * Invoice statuses and totals, matching the database (step E,
 * 20261221100000_billing.sql).
 *
 * Stored statuses are draft, sent, partially_paid, paid and void. "Overdue"
 * is never stored: an invoice is overdue when it has a balance and its due
 * date has passed (invoice_display_status() in the database does the same).
 * Older rows may still say pending / overdue / cancelled until the step E
 * installer has run; they are read as sent / sent / void.
 *
 * Totals are computed by save_invoice() on the server; invoiceTotals() is
 * the same arithmetic for the editor's live preview, in whole cents.
 */
import type { Cents } from "./money";

export type InvoiceStatus = "draft" | "sent" | "partially_paid" | "paid" | "overdue" | "void";

export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = {
  draft: "Draft",
  sent: "Sent",
  partially_paid: "Partially paid",
  paid: "Paid",
  overdue: "Overdue",
  void: "Void",
};

export const INVOICE_STATUS_CLASS: Record<InvoiceStatus, string> = {
  draft: "bg-muted text-muted-foreground",
  sent: "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200",
  partially_paid: "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200",
  paid: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
  overdue: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
  void: "bg-muted text-muted-foreground line-through",
};

/** Stored statuses that are in the books with money possibly owed. */
export const OPEN_STATUSES = ["sent", "partially_paid"] as const;
/** Stored statuses that are in the books (posted to Accounts Receivable). */
export const POSTED_STATUSES = ["sent", "partially_paid", "paid"] as const;

export interface InvoiceStatusInput {
  status: string | null;
  due_date: string | null;
  amount: number | string | null;
  amount_paid?: number | string | null;
}

/** Today in the user's time zone, as YYYY-MM-DD. */
export function todayISO(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Balance still owed, in cents. */
export function invoiceBalanceCents(inv: Pick<InvoiceStatusInput, "amount" | "amount_paid">): Cents {
  return Math.round(Number(inv.amount ?? 0) * 100) - Math.round(Number(inv.amount_paid ?? 0) * 100);
}

/** What to show for an invoice as of a date (default today). */
export function invoiceDisplayStatus(inv: InvoiceStatusInput, asOf: string = todayISO()): InvoiceStatus {
  const s = inv.status ?? "draft";
  if (s === "draft") return "draft";
  if (s === "void" || s === "cancelled") return "void";
  const amount = Math.round(Number(inv.amount ?? 0) * 100);
  const paid = Math.round(Number(inv.amount_paid ?? 0) * 100);
  if (amount > 0 && amount - paid <= 0) return "paid";
  if (s === "paid" && paid === 0) return "paid"; // marked paid before payments were recorded
  if (inv.due_date && inv.due_date < asOf) return "overdue";
  if (paid > 0) return "partially_paid";
  return "sent";
}

/** Whole days between two YYYY-MM-DD dates (b - a). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

/** Formats a YYYY-MM-DD date without shifting it through UTC. */
export function formatInvoiceDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// ---------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------

/** A decimal string or number as an integer scaled by 10^places, or null. */
function scaled(value: string | number | null | undefined, places: number): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  const str = typeof value === "number" ? value.toFixed(places + 2) : value.trim();
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(str);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) return null;
  const frac = (m[3] ?? "").padEnd(places + 1, "0");
  const keep = frac.slice(0, places);
  const next = Number(frac[places] ?? "0");
  let v = BigInt((m[2] || "0") + keep);
  if (next >= 5) v += 1n;
  return m[1] === "-" ? -v : v;
}

/** a / b rounded half away from zero (what Postgres round() does). */
function divRound(a: bigint, b: bigint): bigint {
  const neg = (a < 0n) !== (b < 0n);
  const aa = a < 0n ? -a : a;
  const bb = b < 0n ? -b : b;
  const q = (aa * 2n + bb) / (bb * 2n);
  return neg ? -q : q;
}

export interface InvoiceLineInput {
  quantity: string | number;
  rate: string | number;
}

/** round(quantity x rate, 2) in cents; quantity and rate up to 4 decimals. */
export function lineAmountCents(line: InvoiceLineInput): Cents {
  const q = scaled(line.quantity, 4) ?? 0n;
  const r = scaled(line.rate, 4) ?? 0n;
  return Number(divRound(q * r, 1_000_000n));
}

export interface InvoiceTotals {
  subtotal: Cents;
  discount: Cents;
  tax: Cents;
  total: Cents;
}

/**
 * subtotal = sum of lines; tax = round((subtotal - discount) x rate / 100, 2);
 * total = subtotal - discount + tax. Same as save_invoice().
 */
export function invoiceTotals(lines: InvoiceLineInput[], discount: string | number | null, taxRatePercent: string | number | null): InvoiceTotals {
  const subtotal = lines.reduce((s, l) => s + lineAmountCents(l), 0);
  const disc = Number(scaled(discount, 2) ?? 0n);
  const rate = scaled(taxRatePercent, 4) ?? 0n;   // percent x 10^4
  const taxable = BigInt(subtotal - disc);
  const tax = rate > 0n ? Number(divRound(taxable * rate, 1_000_000n)) : 0;
  return { subtotal, discount: disc, tax, total: subtotal - disc + tax };
}

// ---------------------------------------------------------------------------
// Aging
// ---------------------------------------------------------------------------
export type AgingBucket = "current" | "1_30" | "31_60" | "61_90" | "over_90";
export const AGING_BUCKETS: AgingBucket[] = ["current", "1_30", "31_60", "61_90", "over_90"];
export const AGING_LABEL: Record<AgingBucket, string> = {
  current: "Current",
  "1_30": "1–30 days",
  "31_60": "31–60 days",
  "61_90": "61–90 days",
  over_90: "Over 90 days",
};

/** Same buckets as ar_aging(): by days past the due date. */
export function agingBucket(dueDate: string, asOf: string): AgingBucket {
  const late = daysBetween(dueDate, asOf);
  if (late <= 0) return "current";
  if (late <= 30) return "1_30";
  if (late <= 60) return "31_60";
  if (late <= 90) return "61_90";
  return "over_90";
}
