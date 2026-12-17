/**
 * Report periods: presets (month, quarter, year, custom), fiscal years, and
 * the extra columns a comparison adds. Dates are ISO "yyyy-mm-dd" strings and
 * all arithmetic is on calendar dates (no time zones involved).
 */

export type PeriodPreset =
  | "this_month" | "last_month"
  | "this_quarter" | "last_quarter"
  | "this_year" | "last_year" | "year_to_date"
  | "custom";

export type Comparison = "none" | "previous_period" | "previous_year" | "monthly" | "quarterly";

export interface Period {
  from: string;
  to: string;
  label: string;
}

export const PRESET_LABELS: Record<PeriodPreset, string> = {
  this_month: "This month",
  last_month: "Last month",
  this_quarter: "This quarter",
  last_quarter: "Last quarter",
  this_year: "This fiscal year",
  last_year: "Last fiscal year",
  year_to_date: "Fiscal year to date",
  custom: "Custom",
};

export const COMPARISON_LABELS: Record<Comparison, string> = {
  none: "No comparison",
  previous_period: "Previous period",
  previous_year: "Same period last year",
  monthly: "Month by month",
  quarterly: "Quarter by quarter",
};

/** Most columns a report can have (the database refuses more). */
export const MAX_COLUMNS = 36;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

interface Ymd { y: number; m: number; d: number }

export function parseIso(iso: string): Ymd {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error(`Not an ISO date: ${iso}`);
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

export function iso(y: number, m: number, d: number): string {
  // Normalise month overflow (m may be 0 or 13 after arithmetic).
  const yy = y + Math.floor((m - 1) / 12);
  const mm = ((((m - 1) % 12) + 12) % 12) + 1;
  return `${String(yy).padStart(4, "0")}-${String(mm).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function isValidIso(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const { y, m, d } = parseIso(value);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

const toUtc = (s: string) => { const { y, m, d } = parseIso(s); return Date.UTC(y, m - 1, d); };
const fromUtc = (t: number) => { const dt = new Date(t); return iso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()); };

export function addDays(s: string, days: number): string {
  return fromUtc(toUtc(s) + days * 86_400_000);
}

/** Shifts by whole months, clamping the day (31 Mar - 1 month = 28/29 Feb). */
export function addMonths(s: string, months: number): string {
  const { y, m, d } = parseIso(s);
  const target = iso(y, m + months, 1);
  const t = parseIso(target);
  return iso(t.y, t.m, Math.min(d, daysInMonth(t.y, t.m)));
}

export const monthStart = (s: string) => { const { y, m } = parseIso(s); return iso(y, m, 1); };
export const monthEnd = (s: string) => { const { y, m } = parseIso(s); return iso(y, m, daysInMonth(y, m)); };

/** First day of the fiscal year containing the date. */
export function fiscalYearStart(s: string, startMonth = 1): string {
  const { y, m } = parseIso(s);
  return iso(m < startMonth ? y - 1 : y, startMonth, 1);
}

export function fiscalYearEnd(s: string, startMonth = 1): string {
  return addDays(addMonths(fiscalYearStart(s, startMonth), 12), -1);
}

/** First day of the (fiscal) quarter containing the date. */
export function quarterStart(s: string, startMonth = 1): string {
  const fy = fiscalYearStart(s, startMonth);
  const { y, m } = parseIso(s);
  const f = parseIso(fy);
  const monthsIn = (y - f.y) * 12 + (m - f.m);
  return addMonths(fy, Math.floor(monthsIn / 3) * 3);
}

export function todayIso(now: Date = new Date()): string {
  return iso(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/** Whether the range is exactly whole calendar months. */
function wholeMonths(from: string, to: string): number | null {
  if (parseIso(from).d !== 1 || monthEnd(to) !== to) return null;
  const a = parseIso(from), b = parseIso(to);
  return (b.y - a.y) * 12 + (b.m - a.m) + 1;
}

/** "Mar 1, 2026". Accepts a date or a timestamp string; anything else is shown as given. */
export function formatIsoDate(s: string): string {
  const head = String(s ?? "").slice(0, 10);
  if (!isValidIso(head)) return String(s ?? "");
  const { y, m, d } = parseIso(head);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

/** "Mar 2026", "Q1 2026", "Jan 1 - Mar 15, 2026", ... */
export function periodLabel(from: string, to: string): string {
  const n = wholeMonths(from, to);
  const a = parseIso(from), b = parseIso(to);
  if (n === 1) return `${MONTHS[a.m - 1]} ${a.y}`;
  if (n === 12 && a.m === 1) return String(a.y);
  if (n !== null) return a.y === b.y ? `${MONTHS[a.m - 1]} - ${MONTHS[b.m - 1]} ${b.y}` : `${MONTHS[a.m - 1]} ${a.y} - ${MONTHS[b.m - 1]} ${b.y}`;
  return a.y === b.y ? `${MONTHS[a.m - 1]} ${a.d} - ${MONTHS[b.m - 1]} ${b.d}, ${b.y}` : `${formatIsoDate(from)} - ${formatIsoDate(to)}`;
}

export function presetRange(preset: Exclude<PeriodPreset, "custom">, today: string, fyStartMonth = 1): { from: string; to: string } {
  switch (preset) {
    case "this_month": return { from: monthStart(today), to: monthEnd(today) };
    case "last_month": { const s = addMonths(monthStart(today), -1); return { from: s, to: monthEnd(s) }; }
    case "this_quarter": { const s = quarterStart(today, fyStartMonth); return { from: s, to: addDays(addMonths(s, 3), -1) }; }
    case "last_quarter": { const s = addMonths(quarterStart(today, fyStartMonth), -3); return { from: s, to: addDays(addMonths(s, 3), -1) }; }
    case "this_year": return { from: fiscalYearStart(today, fyStartMonth), to: fiscalYearEnd(today, fyStartMonth) };
    case "last_year": { const s = addMonths(fiscalYearStart(today, fyStartMonth), -12); return { from: s, to: addDays(addMonths(s, 12), -1) }; }
    case "year_to_date": return { from: fiscalYearStart(today, fyStartMonth), to: today };
  }
}

/** The period just before, of the same length (whole months stay whole months). */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const n = wholeMonths(from, to);
  if (n !== null) {
    const start = addMonths(from, -n);
    return { from: start, to: addDays(from, -1) };
  }
  const days = Math.round((toUtc(to) - toUtc(from)) / 86_400_000) + 1;
  return { from: addDays(from, -days), to: addDays(from, -1) };
}

export function previousYear(from: string, to: string): { from: string; to: string } {
  const n = wholeMonths(from, to);
  const start = addMonths(from, -12);
  return { from: start, to: n !== null ? monthEnd(addMonths(to, -12)) : addMonths(to, -12) };
}

/**
 * Columns for a period report (P&L, cash flow). The chosen period comes
 * first, then the comparison; month/quarter splits run oldest to newest and
 * end with a total column for the whole period.
 */
export function periodColumns(from: string, to: string, comparison: Comparison): { columns: Period[]; total: boolean } {
  const main = { from, to, label: periodLabel(from, to) };
  if (comparison === "previous_period" || comparison === "previous_year") {
    const p = comparison === "previous_period" ? previousPeriod(from, to) : previousYear(from, to);
    return { columns: [main, { ...p, label: periodLabel(p.from, p.to) }], total: false };
  }
  if (comparison === "monthly" || comparison === "quarterly") {
    const step = comparison === "monthly" ? 1 : 3;
    const cols: Period[] = [];
    let start = from;
    while (start <= to && cols.length < MAX_COLUMNS - 1) {
      const naturalEnd = addDays(addMonths(comparison === "monthly" ? monthStart(start) : start, step), -1);
      const end = naturalEnd < to ? naturalEnd : to;
      cols.push({ from: start, to: end, label: periodLabel(start, end) });
      start = addDays(end, 1);
    }
    if (cols.length <= 1) return { columns: [main], total: false };
    return { columns: [...cols, { ...main, label: "Total" }], total: true };
  }
  return { columns: [main], total: false };
}

/** As-of columns for a balance report (Balance Sheet, Trial Balance). */
export function asOfColumns(asOf: string, comparison: Comparison): Period[] {
  const main = { from: asOf, to: asOf, label: formatIsoDate(asOf) };
  const atEnd = monthEnd(asOf) === asOf;
  const shift = (months: number) => (atEnd ? monthEnd(addMonths(asOf, months)) : addMonths(asOf, months));
  if (comparison === "previous_period") {
    const p = shift(-1);
    return [main, { from: p, to: p, label: formatIsoDate(p) }];
  }
  if (comparison === "previous_year") {
    const p = shift(-12);
    return [main, { from: p, to: p, label: formatIsoDate(p) }];
  }
  if (comparison === "monthly" || comparison === "quarterly") {
    // Oldest to newest, ending at the chosen date: 12 month-ends or 4 quarter-ends.
    const offsets = comparison === "monthly" ? [11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0] : [9, 6, 3, 0];
    return offsets.map((back) => {
      const d = back === 0 ? asOf : shift(-back);
      return { from: d, to: d, label: formatIsoDate(d) };
    });
  }
  return [main];
}
