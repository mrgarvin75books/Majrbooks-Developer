/**
 * Billing screens (step E2): recurring schedule labels, the AR aging summary
 * and the statement / aging layouts used on screen and in exports. Money is
 * integer cents throughout; the database computes every figure and these
 * helpers only arrange and add them up.
 */
import { formatMoney, sumCents, toCents, type Cents } from "@/lib/money";
import { AGING_BUCKETS, AGING_LABEL, formatInvoiceDate, type AgingBucket } from "@/lib/invoices";
import type { ReportDoc, ReportRow } from "@/lib/reports";

// ---------------------------------------------------------------------------
// Recurring schedules
// ---------------------------------------------------------------------------
export type Frequency = "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly" | "custom";
export type IntervalUnit = "day" | "week" | "month" | "year";

export const FREQUENCY_LABEL: Record<Frequency, string> = {
  weekly: "Weekly",
  biweekly: "Every 2 weeks",
  monthly: "Monthly",
  quarterly: "Quarterly",
  yearly: "Yearly",
  custom: "Custom",
};

export const UNIT_LABEL: Record<IntervalUnit, [string, string]> = {
  day: ["day", "days"],
  week: ["week", "weeks"],
  month: ["month", "months"],
  year: ["year", "years"],
};

export function describeFrequency(frequency: string, count?: number | null, unit?: string | null): string {
  if (frequency === "custom" && unit && unit in UNIT_LABEL) {
    const n = Math.max(1, count ?? 1);
    const [one, many] = UNIT_LABEL[unit as IntervalUnit];
    return n === 1 ? `Every ${one}` : `Every ${n} ${many}`;
  }
  return FREQUENCY_LABEL[frequency as Frequency] ?? frequency;
}

/** Same factors as recurring_monthly_factor() in the database. */
export function monthlyFactor(frequency: string, count?: number | null, unit?: string | null): number {
  const n = Math.max(1, count ?? 1);
  switch (frequency) {
    case "weekly": return 52 / 12;
    case "biweekly": return 26 / 12;
    case "monthly": return 1;
    case "quarterly": return 1 / 3;
    case "yearly": return 1 / 12;
    case "custom":
      switch (unit) {
        case "day": return 365 / 12 / n;
        case "week": return 52 / 12 / n;
        case "month": return 1 / n;
        case "year": return 1 / 12 / n;
      }
  }
  return 0;
}

export const monthlyEquivalentCents = (amount: Cents, frequency: string, count?: number | null, unit?: string | null): Cents =>
  Math.round(amount * monthlyFactor(frequency, count, unit));

export type ScheduleStatus = "active" | "paused" | "completed" | "cancelled";
export const SCHEDULE_STATUS_LABEL: Record<ScheduleStatus, string> = {
  active: "Active", paused: "Paused", completed: "Ended", cancelled: "Cancelled",
};
export const SCHEDULE_STATUS_CLASS: Record<ScheduleStatus, string> = {
  active: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  paused: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300",
  completed: "bg-muted text-muted-foreground",
  cancelled: "bg-muted text-muted-foreground",
};

// ---------------------------------------------------------------------------
// AR aging
// ---------------------------------------------------------------------------
export interface AgingRow {
  client_id: string | null;
  client_name: string;
  invoice_id: string;
  invoice_number: string;
  issue_date: string;
  due_date: string;
  amount: number | string;
  paid: number | string;
  balance: number | string;
  days_past_due: number;
  bucket: AgingBucket;
}

export interface AgingClient {
  key: string;
  clientId: string | null;
  clientName: string;
  buckets: Record<AgingBucket, Cents>;
  total: Cents;
  invoices: AgingRow[];
}

const emptyBuckets = (): Record<AgingBucket, Cents> => ({ current: 0, "1_30": 0, "31_60": 0, "61_90": 0, over_90: 0 });

/**
 * Groups open invoices by client (unlinked invoices by the name on the
 * invoice), largest balance first, with bucket and grand totals.
 */
export function summarizeAging(rows: AgingRow[]): { clients: AgingClient[]; totals: Record<AgingBucket, Cents>; total: Cents } {
  const map = new Map<string, AgingClient>();
  for (const r of rows) {
    const key = r.client_id ?? `name:${r.client_name.trim().toLowerCase()}`;
    let c = map.get(key);
    if (!c) {
      c = { key, clientId: r.client_id, clientName: r.client_name, buckets: emptyBuckets(), total: 0, invoices: [] };
      map.set(key, c);
    }
    const cents = toCents(r.balance);
    c.buckets[r.bucket] += cents;
    c.total += cents;
    c.invoices.push(r);
  }
  const clients = [...map.values()].sort((a, b) => b.total - a.total || a.clientName.localeCompare(b.clientName));
  const totals = emptyBuckets();
  for (const c of clients) for (const b of AGING_BUCKETS) totals[b] += c.buckets[b];
  return { clients, totals, total: sumCents(clients.map((c) => c.total)) };
}

export function agingDoc(summary: ReturnType<typeof summarizeAging>, detail: boolean, notes: string[] = []): ReportDoc {
  const columns = [
    { label: "Client", type: "text" as const },
    ...AGING_BUCKETS.map((b) => ({ label: AGING_LABEL[b], type: "money" as const })),
    { label: "Total", type: "money" as const },
  ];
  const rows: ReportRow[] = [];
  for (const c of summary.clients) {
    rows.push({ kind: detail ? "group" : "account", depth: 0, cells: [c.clientName, ...AGING_BUCKETS.map((b) => c.buckets[b]), c.total] });
    if (detail) {
      for (const inv of c.invoices) {
        rows.push({
          kind: "account", depth: 1,
          cells: [`${inv.invoice_number} · due ${formatInvoiceDate(inv.due_date)}`, ...AGING_BUCKETS.map((b) => (b === inv.bucket ? toCents(inv.balance) : null)), toCents(inv.balance)],
        });
      }
    }
  }
  rows.push({ kind: "grand", depth: 0, cells: ["Total", ...AGING_BUCKETS.map((b) => summary.totals[b]), summary.total] });
  return { title: detail ? "Accounts receivable aging detail" : "Accounts receivable aging summary", columns, rows, check: null, notes };
}

// ---------------------------------------------------------------------------
// Client statement
// ---------------------------------------------------------------------------
export interface StatementRow {
  line_no: number;
  line_date: string;
  kind: "opening" | "invoice" | "payment" | "refund";
  reference: string | null;
  description: string;
  charge: number | string | null;
  credit: number | string | null;
  balance: number | string;
  invoice_id: string | null;
}

export function statementTotals(rows: StatementRow[]) {
  const opening = rows.length ? toCents(rows[0].balance) : 0;
  const charges = sumCents(rows.slice(1).map((r) => toCents(r.charge ?? 0)));
  const credits = sumCents(rows.slice(1).map((r) => toCents(r.credit ?? 0)));
  const closing = rows.length ? toCents(rows[rows.length - 1].balance) : 0;
  return { opening, charges, credits, closing };
}

export function statementDoc(rows: StatementRow[], aging: Record<AgingBucket, Cents> | null): ReportDoc {
  const t = statementTotals(rows);
  const columns = [
    { label: "Date", type: "text" as const },
    { label: "Reference", type: "text" as const },
    { label: "Description", type: "text" as const },
    { label: "Charges", type: "money" as const },
    { label: "Payments", type: "money" as const },
    { label: "Balance", type: "money" as const },
  ];
  const body: ReportRow[] = rows.map((r) => ({
    kind: r.kind === "opening" ? "group" : "account",
    depth: 0,
    cells: [
      formatInvoiceDate(r.line_date),
      r.reference ?? "",
      r.description,
      r.charge === null ? null : toCents(r.charge) || null,
      r.credit === null ? null : toCents(r.credit) || null,
      toCents(r.balance),
    ],
  }));
  body.push({ kind: "grand", depth: 0, cells: ["Amount due", "", "", t.charges, t.credits, t.closing] });
  const notes = aging
    ? [`Aging of the amount due: ${AGING_BUCKETS.map((b) => `${AGING_LABEL[b]} ${formatMoney(aging[b])}`).join(" · ")}`]
    : [];
  return { title: "Statement of account", columns, rows: body, check: null, notes };
}
