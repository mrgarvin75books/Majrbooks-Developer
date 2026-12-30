/**
 * Reads bank-statement spreadsheets (Excel / CSV) without AI.
 *
 * The sheet is read as rows of cells. We find the header row, guess which
 * columns hold the date, description and amount (single signed amount, or
 * separate debit / credit columns), and turn each data row into a line with
 * a positive amount in cents and a direction ("in" = money received,
 * "out" = money paid). All money is handled as integer cents.
 */
import { STATUS_KEYS, type ApprovalCells } from "./fileApproval";
import type { Cents } from "./money";

export type Cell = string | number | boolean | Date | null | undefined;

export interface ColumnMapping {
  date: number | null;
  description: number | null;
  /** A single signed amount column. */
  amount: number | null;
  /** Money out (withdrawals / debits). */
  debit: number | null;
  /** Money in (deposits / credits). */
  credit: number | null;
  /**
   * Optional bookkeeper columns from a workbook that is already categorised
   * (e.g. "Sch C Line", "Schedule C Treatment", "Part V Detail",
   * "Include on Sch C? (Y/N)"). When present, they set each line's category
   * instead of the built-in rules. See sheetCategories.ts.
   */
  category?: number | null;
  treatment?: number | null;
  detail?: number | null;
  include?: number | null;
  /**
   * Optional column saying which way the money moved ("Income"/"Expense",
   * "Credit"/"Debit", "In"/"Out"). Used only when the amount column has no
   * negative numbers, i.e. the sheet shows every amount as positive.
   */
  direction?: number | null;
  /**
   * Optional column naming the statement month or year ("Jan-2026",
   * "2026-01", "January 2026", 2026). Supplies the year when the date column
   * shows only month and day ("01/02"), as statement exports often do.
   */
  period?: number | null;
  /**
   * Optional status columns of a consolidated workbook. They decide whether a
   * line is already approved; see fileApproval.ts.
   */
  approval?: number | null;
  consolidation?: number | null;
  review?: number | null;
  /** A "Needs review?" column, where Yes means NOT reviewed. */
  needsReview?: number | null;
  transaction?: number | null;
  processing?: number | null;
  approvedBy?: number | null;
  approvedOn?: number | null;
  reference?: number | null;
  /** Ledger (chart of accounts) account assigned in the workbook. */
  account?: number | null;
  /** Which bank account the line belongs to, in a file that covers several. */
  bank?: number | null;
}

/** Reads a direction cell: Income/Credit/Deposit/In → "in"; Expense/Debit/Withdrawal/Out → "out". */
export function parseDirectionCell(value: Cell): "in" | "out" | null {
  const s = String(value ?? "").trim().toLowerCase();
  if (/^(income|credit|cr|deposit|in|money in|receipt|revenue|sale)s?\b/.test(s)) return "in";
  if (/^(expense|debit|dr|withdrawal|out|money out|payment|purchase|charge)s?\b/.test(s)) return "out";
  return null;
}

/** Raw category text read from the sheet's bookkeeper columns. */
export interface SheetCategoryCells {
  category?: string;
  treatment?: string;
  detail?: string;
  include?: string;
}

/** How a single amount column is signed. Most banks: negative = money out. */
export type SignConvention = "negative_is_out" | "positive_is_out";

export interface ParsedLine {
  /** 1-based row number in the sheet, for error messages. */
  row: number;
  date: string; // YYYY-MM-DD
  description: string;
  cents: Cents; // always > 0
  direction: "in" | "out";
  /** Category cells from the sheet, when the mapping names category columns. */
  sheet?: SheetCategoryCells;
  /** What the file says about approval, when it has any status column. */
  approval?: ApprovalCells;
  /** The file's bank account cell. */
  bank?: string;
}

export interface ParseResult {
  lines: ParsedLine[];
  errors: { row: number; reason: string }[];
  skipped: number;
  /** Rows with a date but a $0.00 amount (left out; also counted in `skipped`). */
  zeroAmount?: number;
}

const norm = (v: Cell) => String(v ?? "").trim().toLowerCase();

const HEADER_PATTERNS = {
  date: /^(transaction |trans\.? |posting |posted |post |value |effective )?date$|^date |date$|^posted on$/,
  description: /desc|memo|payee|details|narrative|merchant|name|particulars|reference|transaction$/,
  /** Columns that are clearly the description; preferred over weaker matches like "Details" (Chase: DEBIT/CREDIT). */
  descriptionStrong: /desc|memo|payee|narrative|merchant|^name$|payee name|merchant name/,
  amount: /^amount|amount$|^amt$|^value$|transaction amount|net amount/,
  debit: /debit|withdraw|money out|paid out|payments?$|^out$|charges?$|spent/,
  credit: /credit|deposit|money in|paid in|receipts?$|^in$|received/,
};

const APPROVAL_HEADERS = {
  approval: /^(approval( status)?|approved\??|is approved)$/,
  consolidation: /^(consolidation( status)?|consolidated\??|is consolidated)$/,
  review: /^(review( status)?|reviewed\??|is reviewed)$/,
  needsReview: /^(needs?|to|for) (be )?review(ed)?\??$/,
  transaction: /^(transaction |txn |trans\.? )?status$/,
  processing: /^(processing|posting)( status)?$/,
  approvedBy: /^(approved by|approver|approver name|approved by name)$/,
  approvedOn: /^(approved|approval) (on|date)$|^date approved$/,
  reference: /^(reference|ref)( ?(no\.?|number|#|id))?$|^transaction id$|^(receipt|invoice|document)( ?(no\.?|number|#))?$/,
  account: /^(g\/?l|ledger|chart|coa|chart of accounts|general ledger|posting)( account)?( ?(name|number|no\.?|code|#))?$/,
  bank: /^(bank|bank account|source account|bank\/card|bank or card)( ?name)?$|^account( name)?$/,
};

/** Finds the header row: the first of the top 25 rows that names a date and an amount/description column. */
export function findHeaderRow(rows: Cell[][]): number {
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const cells = (rows[i] ?? []).map(norm);
    const hasDate = cells.some((c) => HEADER_PATTERNS.date.test(c));
    const hasMoney = cells.some((c) => HEADER_PATTERNS.amount.test(c) || HEADER_PATTERNS.debit.test(c) || HEADER_PATTERNS.credit.test(c));
    if (hasDate && hasMoney) return i;
  }
  return 0;
}

export function detectColumns(header: Cell[]): ColumnMapping {
  const cells = header.map(norm);
  const find = (re: RegExp, exclude: number[] = []) => {
    const i = cells.findIndex((c, idx) => c && !exclude.includes(idx) && re.test(c) && !/balance/.test(c));
    return i >= 0 ? i : null;
  };
  // "Approved date" is when it was approved, not the transaction's date.
  const approvedOn = find(APPROVAL_HEADERS.approvedOn);
  const date = find(HEADER_PATTERNS.date, [approvedOn ?? -1]);
  const debit = find(HEADER_PATTERNS.debit, [date ?? -1]);
  const credit = find(HEADER_PATTERNS.credit, [date ?? -1, debit ?? -1]);
  const amount = debit !== null && credit !== null ? null : find(HEADER_PATTERNS.amount, [date ?? -1]);
  const used = [date ?? -1, amount ?? -1, debit ?? -1, credit ?? -1];
  const description = find(HEADER_PATTERNS.descriptionStrong, used) ?? find(HEADER_PATTERNS.description, used);
  // Bookkeeper category columns. Only clearly Schedule C columns count: a
  // loose "Spending Category" (e.g. "Children & Family") isn't a tax category.
  const taken = [...used, description ?? -1];
  // A Schedule C line number column is the most precise; a category-name column
  // next to it is kept as the note ("Dues/subscriptions/entertainment").
  const lineCol = find(/^(sch(edule)?\.?\s*c\s*)?line( ?#| no\.?| number)?$/, taken);
  const nameCol = find(
    /^(sch(edule)?\.?\s*c|tax)\s*(category|line description)$|^schedule c category$|^category$|^category\s*\(\s*sch(edule)?\.?\s*c\s*\)$/,
    [...taken, lineCol ?? -1],
  );
  const category = lineCol ?? nameCol;
  const treatment = find(/^sch(edule)?\.?\s*c\s*treatment$|^treatment$/, [...taken, lineCol ?? -1, nameCol ?? -1]);
  const detail = find(/^part v detail|^other expense (type|detail)/, [...taken, lineCol ?? -1, nameCol ?? -1, treatment ?? -1])
    ?? (lineCol !== null ? nameCol : null);
  const include = find(/^include on sch(edule)?\.?\s*c/, [...taken, lineCol ?? -1, nameCol ?? -1, treatment ?? -1, detail ?? -1]);
  // "Type" / "Debit / Credit" / "Section": Income/Expense, Credit/Debit, In/Out.
  const directionCol = amount !== null
    ? find(/^(type|transaction type|txn type|debit\s*\/\s*credit|credit\s*\/\s*debit|dr\s*\/\s*cr|cr\s*\/\s*dr|direction|flow|cash flow|in\s*\/\s*out|section)$/,
      [...taken, category ?? -1, treatment ?? -1, detail ?? -1, include ?? -1])
    : null;
  const period = find(/^(month|period|year|statement( month| period| date)?|stmt( month| period)?|tax year)$/,
    [...taken, category ?? -1, treatment ?? -1, detail ?? -1, include ?? -1, directionCol ?? -1]);

  // Status columns: only the ones the file has are added to the mapping.
  const approvalCols: Partial<ColumnMapping> = approvedOn !== null ? { approvedOn } : {};
  const claimed = [...taken, category ?? -1, treatment ?? -1, detail ?? -1, include ?? -1, directionCol ?? -1, period ?? -1, approvedOn ?? -1];
  for (const key of ["approval", "consolidation", "review", "needsReview", "transaction", "processing", "approvedBy", "reference", "account", "bank"] as const) {
    const i = find(APPROVAL_HEADERS[key], claimed);
    if (i !== null) { approvalCols[key] = i; claimed.push(i); }
  }

  return {
    date, description, amount,
    debit: amount === null ? debit : null,
    credit: amount === null ? credit : null,
    category, treatment, detail, include,
    direction: directionCol,
    period,
    ...approvalCols,
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

function validDate(y: number, m: number, d: number): boolean {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(y, m, 0).getDate();
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * Reads a statement-period cell: "Jan-2026", "January 2026", "2026-01",
 * "01/2026", 2026, or a date. Returns the year, and the month when it names one.
 */
export function parsePeriodCell(value: Cell): { year: number; month?: number } | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return { year: value.getFullYear(), month: value.getMonth() + 1 };
  }
  if (typeof value === "number") {
    if (value >= 1990 && value <= 2100 && Number.isInteger(value)) return { year: value };
    const d = parseDateCell(value);
    return d ? { year: +d.slice(0, 4), month: +d.slice(5, 7) } : null;
  }
  const s = String(value).trim();
  const full = parseDateCell(s);
  if (full) return { year: +full.slice(0, 4), month: +full.slice(5, 7) };
  let m: RegExpMatchArray | null;
  const ok = (y: number) => y >= 1990 && y <= 2100;
  if ((m = s.match(/^([A-Za-z]{3,9})\.?[-\s/,']+(\d{2}|\d{4})$/))) {
    const mo = MONTHS[m[1].slice(0, 4).toLowerCase()] ?? MONTHS[m[1].slice(0, 3).toLowerCase()];
    const y = m[2].length === 2 ? 2000 + +m[2] : +m[2];
    return mo && ok(y) ? { year: y, month: mo } : null;
  }
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})$/)) && +m[2] >= 1 && +m[2] <= 12 && ok(+m[1])) return { year: +m[1], month: +m[2] };
  if ((m = s.match(/^(\d{1,2})[-/.](\d{4})$/)) && +m[1] >= 1 && +m[1] <= 12 && ok(+m[2])) return { year: +m[2], month: +m[1] };
  if ((m = s.match(/^(?:FY|TY)?\s*(\d{4})$/i)) && ok(+m[1])) return { year: +m[1] };
  return null;
}

/**
 * Parses a month-and-day date with no year ("01/02", "1-2", "Jan 2") using
 * the statement period for the year. A December line on a January statement
 * (or the reverse) is put in the neighbouring year.
 */
export function parseYearlessDate(value: Cell, period: { year: number; month?: number } | null): string | null {
  if (!period || typeof value !== "string") return null;
  const s = value.trim();
  let m: RegExpMatchArray | null;
  let mo: number | undefined;
  let d: number | undefined;
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})$/))) {
    [mo, d] = [+m[1], +m[2]];
    if (mo > 12 && d <= 12) [mo, d] = [d, mo];
  } else if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})$/))) {
    mo = MONTHS[m[1].slice(0, 4).toLowerCase()] ?? MONTHS[m[1].slice(0, 3).toLowerCase()];
    d = +m[2];
  } else if ((m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3,9})\.?$/))) {
    mo = MONTHS[m[2].slice(0, 4).toLowerCase()] ?? MONTHS[m[2].slice(0, 3).toLowerCase()];
    d = +m[1];
  }
  if (!mo || !d) return null;
  let y = period.year;
  if (period.month) {
    if (mo - period.month > 6) y -= 1;
    else if (period.month - mo > 6) y += 1;
  }
  return validDate(y, mo, d) ? iso(y, mo, d) : null;
}

/** Parses a date cell into YYYY-MM-DD (US month-first when ambiguous). */
export function parseDateCell(value: Cell): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    // SheetJS makes dates at local midnight, or UTC midnight for some files, or
    // local date + time when the cell has a time. Use whichever calendar day
    // the cell actually names; never shift a date-with-time to another day.
    const v = value;
    const localMidnight = v.getHours() === 0 && v.getMinutes() === 0 && v.getSeconds() === 0;
    const utcMidnight = v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0;
    const [y, m, day] = !localMidnight && utcMidnight
      ? [v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate()]
      : [v.getFullYear(), v.getMonth() + 1, v.getDate()];
    return validDate(y, m, day) ? iso(y, m, day) : null;
  }
  if (typeof value === "number") {
    // Excel serial date (days since 1899-12-30)
    if (value < 20000 || value > 80000) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000);
    return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  const s = String(value).trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) {
    const [y, mo, d] = [+m[1], +m[2], +m[3]];
    return validDate(y, mo, d) ? iso(y, mo, d) : null;
  }
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:[\sT]+\d{1,2}:\d{2}.*)?$/))) {
    const [a, b] = [+m[1], +m[2]];
    let y = +m[3];
    if (y < 100) y += 2000;
    // Month first (US), unless the first number can't be a month.
    const [mo, d] = a > 12 && b <= 12 ? [b, a] : [a, b];
    return validDate(y, mo, d) ? iso(y, mo, d) : null;
  }
  if ((m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3,9})\.?[-\s,]+(\d{2,4})$/))) {
    const mo = MONTHS[m[2].slice(0, 4).toLowerCase()] ?? MONTHS[m[2].slice(0, 3).toLowerCase()];
    let y = +m[3];
    if (y < 100) y += 2000;
    return mo && validDate(y, mo, +m[1]) ? iso(y, mo, +m[1]) : null;
  }
  if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/))) {
    const mo = MONTHS[m[1].slice(0, 4).toLowerCase()] ?? MONTHS[m[1].slice(0, 3).toLowerCase()];
    return mo && validDate(+m[3], mo, +m[2]) ? iso(+m[3], mo, +m[2]) : null;
  }
  return null;
}

/**
 * Parses a money cell into signed cents. Accepts 1234.5, "$1,234.50",
 * "(12.00)", "-12", "12.00-", "12.00 CR", "12.00 DR". Returns null if empty
 * or not money.
 */
export function parseAmountCell(value: Cell): Cents | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? Math.round(value * 100) : null;
  let s = String(value).trim().toUpperCase();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (/\s*CR$/.test(s)) { s = s.replace(/\s*CR$/, ""); }
  if (/\s*DR$/.test(s)) { negative = true; s = s.replace(/\s*DR$/, ""); }
  if (s.endsWith("-")) { negative = true; s = s.slice(0, -1); }
  s = s.replace(/[$£€\s,]/g, "").replace(/^USD/, "");
  if (s.startsWith("-")) { negative = !negative; s = s.slice(1); }
  if (s.startsWith("+")) s = s.slice(1);
  if (!/^\d+(\.\d{1,2})?$|^\.\d{1,2}$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const cents = Number(whole || "0") * 100 + Number(frac.padEnd(2, "0") || "0");
  return negative ? -cents : cents;
}

/**
 * The year a workbook is about, for dates written without one ("1/3"): taken
 * from the file name ("Everyday_Moving_2024_P&L.xlsx"), else from the title
 * rows at the top of its sheets ("Tax Year 2024"). Null when none names a year.
 */
export function findYearHint(fileName: string, sheets: { rows: Cell[][] }[]): number | null {
  const pick = (v: unknown) => {
    const m = String(v ?? "").match(/(?:^|[^0-9])((?:19[9]\d|20\d\d))(?![0-9])/);
    return m ? +m[1] : null;
  };
  const fromName = pick(fileName);
  if (fromName) return fromName;
  for (const { rows } of sheets) {
    for (const row of rows.slice(0, 6)) {
      for (const cell of row ?? []) {
        if (typeof cell !== "string") continue;
        const y = pick(cell);
        if (y) return y;
      }
    }
  }
  return null;
}

/**
 * The status, approver, reference and account cells of one row, or undefined
 * when the file has no status column. A blank status cell is kept as "": the
 * column exists, so blank means "not done".
 */
function approvalCells(r: Cell[], map: ColumnMapping): ApprovalCells | undefined {
  const text = (i: number | null | undefined) => {
    if (i === null || i === undefined) return undefined;
    const v = r[i];
    return (v instanceof Date ? parseDateCell(v) ?? "" : String(v ?? "")).replace(/\s+/g, " ").trim().slice(0, 200);
  };
  const out: ApprovalCells = {};
  for (const k of STATUS_KEYS) {
    const v = text(map[k]);
    if (v !== undefined) out[k] = v;
  }
  // "Needs review?" asks the opposite question. No (or blank) agrees with a finished
  // review; anything else means it isn't finished, whatever the review column says.
  const needs = text(map.needsReview);
  if (needs !== undefined && !/^(no|n|false|)$/i.test(needs)) out.review = "Needs review";
  else if (needs && out.review === undefined) out.review = "Completed";
  if (!Object.keys(out).length) return undefined;
  const by = text(map.approvedBy), on = text(map.approvedOn), reference = text(map.reference), account = text(map.account);
  if (by) out.approved_by = by;
  if (on) out.approved_on = on;
  if (reference) out.reference = reference;
  if (account) out.account = account;
  return out;
}

export function parseLines(
  rows: Cell[][],
  headerRow: number,
  map: ColumnMapping,
  sign: SignConvention = "negative_is_out",
  /** Year for month-and-day dates when no Month/Year column gives one (see findYearHint). */
  yearHint: number | null = null,
): ParseResult {
  const lines: ParsedLine[] = [];
  const errors: ParseResult["errors"] = [];
  let skipped = 0;
  let zeroAmount = 0;

  // A direction column decides in/out only when every amount is positive; when
  // the sheet signs its amounts, the sign wins (a refund on an "Expense" line
  // is still money in).
  const amountCol = map.amount;
  const useDirectionCol = amountCol !== null && map.direction != null
    && !rows.slice(headerRow + 1).some((r) => (parseAmountCell((r ?? [])[amountCol]) ?? 0) < 0);

  for (let i = headerRow + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const rowNo = i + 1;
    const rawDate = map.date !== null ? r[map.date] : null;
    const desc = map.description !== null ? String(r[map.description] ?? "").replace(/\s+/g, " ").trim() : "";

    let cents: number | null = null;
    let direction: "in" | "out" | null = null;
    let zero = false; // a $0.00 line: nothing to import
    if (map.amount !== null) {
      const v = parseAmountCell(r[map.amount]);
      if (v === 0) zero = true;
      if (v !== null && v !== 0) {
        const out = sign === "negative_is_out" ? v < 0 : v > 0;
        cents = Math.abs(v);
        direction = (useDirectionCol ? parseDirectionCell(r[map.direction!]) : null) ?? (out ? "out" : "in");
      }
    } else {
      const out = map.debit !== null ? parseAmountCell(r[map.debit]) : null;
      const inn = map.credit !== null ? parseAmountCell(r[map.credit]) : null;
      if (out && Math.abs(out) > 0 && !(inn && Math.abs(inn) > 0)) { cents = Math.abs(out); direction = "out"; }
      else if (inn && Math.abs(inn) > 0 && !(out && Math.abs(out) > 0)) { cents = Math.abs(inn); direction = "in"; }
      else if (inn && out) { errors.push({ row: rowNo, reason: "has both a debit and a credit" }); continue; }
      else if (out === 0 || inn === 0) zero = true;
    }

    const emptyRow = r.every((c) => c === null || c === undefined || String(c).trim() === "");
    if (emptyRow) { skipped++; continue; }
    // Opening/closing balance and total rows have no usable date or amount.
    if (/^(opening|closing|beginning|ending)?\s*balance|^total|^(transaction )?count\b|^reconcil|^difference\b/i.test(desc) &&(cents === null || rawDate === null || rawDate === "")) {
      skipped++;
      continue;
    }

    const periodCell = map.period != null ? parsePeriodCell(r[map.period]) : null;
    const date = parseDateCell(rawDate)
      ?? parseYearlessDate(rawDate, periodCell ?? (yearHint ? { year: yearHint } : null));
    // Rows with neither an amount nor a description carry nothing to import.
    if ((!date || !desc) && cents === null) { skipped++; continue; }
    if (!date) {
      const yearless = typeof rawDate === "string" && /^\d{1,2}[-/.]\d{1,2}$/.test(rawDate.trim());
      errors.push({ row: rowNo, reason: yearless
        ? `date "${rawDate}" has no year (add a year to the date, or a "Month" column such as "Jan-2026")`
        : `date "${String(rawDate ?? "")}" not recognised` });
      continue;
    }
    if ((cents === null || direction === null) && zero) { skipped++; zeroAmount++; continue; }
    if (cents === null || direction === null) { errors.push({ row: rowNo, reason: "no amount" }); continue; }

    const line: ParsedLine = { row: rowNo, date, description: desc.slice(0, 500) || "(no description)", cents, direction };
    const cell = (i: number | null | undefined) => (i === null || i === undefined ? undefined : String(r[i] ?? "").trim() || undefined);
    const sheet: SheetCategoryCells = { category: cell(map.category), treatment: cell(map.treatment), detail: cell(map.detail), include: cell(map.include) };
    if (Object.values(sheet).some((v) => v !== undefined)) line.sheet = sheet;
    const approval = approvalCells(r, map);
    if (approval) line.approval = approval;
    const bank = cell(map.bank);
    if (bank) line.bank = bank.slice(0, 200);
    lines.push(line);
  }
  return { lines, errors, skipped, zeroAmount };
}

/**
 * Workbooks often hold summaries (P&L, totals by month) next to the actual
 * transaction list. Picks the sheet that reads as the most transactions with
 * the automatic header / column detection; on a tie, the one that already
 * carries Schedule C categories or approvals, then fewer unreadable rows, then the
 * earlier sheet. Returns null when no sheet yields
 * any transaction.
 */
export function pickTransactionSheet(
  sheets: { name: string; rows: Cell[][] }[],
  yearHint: number | null = null,
): { name: string; count: number } | null {
  let best: { name: string; count: number; categorised: number; errors: number } | null = null;
  for (const { name, rows } of sheets) {
    if (!rows.length) continue;
    const h = findHeaderRow(rows);
    const { lines, errors } = parseLines(rows, h, detectColumns(rows[h] ?? []), "negative_is_out", yearHint);
    if (!lines.length) continue;
    const categorised = lines.filter((l) => l.sheet || l.approval?.approval !== undefined).length;
    const better = !best
      || lines.length > best.count
      || (lines.length === best.count && categorised > best.categorised)
      || (lines.length === best.count && categorised === best.categorised && errors.length < best.errors);
    if (better) best = { name, count: lines.length, categorised, errors: errors.length };
  }
  return best && { name: best.name, count: best.count };
}

const normDesc = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Stable keys so re-importing the same statement skips lines already saved.
 * Identical lines inside one file (two $4.50 coffees the same day) get an
 * occurrence number so both are kept.
 */
export function fingerprints(lines: ParsedLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const base = `${l.date}|${l.direction}|${l.cents}|${normDesc(l.description)}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return `${base}|${n}`;
  });
}
