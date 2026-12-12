import * as XLSX from "xlsx";

/**
 * Turns an uploaded CSV / Excel file into bank transactions.
 *
 * Handles the shapes we see in practice:
 *  - Workbooks with several tabs (summary, P&L, detail) — picks the tab that
 *    actually holds a transaction list.
 *  - Header rows that are not on row 1 (titles above the table).
 *  - A "Type" column (Income/Expense, Deposit/Withdrawal, Credit/Debit),
 *    separate Debit/Credit (or Withdrawal/Deposit) columns, or signed amounts.
 *  - Dates as Excel serials, ISO strings, M/D/YYYY, or M/D with no year
 *    (year taken from the file name or sheet titles, e.g. "2024").
 */

export interface ParsedTransaction {
  date: string; // yyyy-MM-dd
  description: string;
  amount: number; // always positive
  type: "income" | "expense";
  category: string | null;
}

export interface ParseResult {
  transactions: ParsedTransaction[];
  sheetName: string;
  skippedRows: number;
  assumedYear: number | null;
}

const norm = (v: unknown) =>
  String(v ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

type ColKey = "date" | "description" | "amount" | "type" | "category" | "debit" | "credit";

const HEADER_MATCHERS: Record<ColKey, (h: string) => boolean> = {
  date: (h) => /^(transaction |posting |post |posted |trans )?date$/.test(h) || h === "date posted",
  description: (h) =>
    /^(description|memo|payee|name|details|transaction description|narrative|merchant)/.test(h) ||
    h.startsWith("description"),
  amount: (h) => /^(amount|transaction amount|amt|value|total)$/.test(h) || h.startsWith("amount"),
  type: (h) => /^(type|transaction type|trans type|dr cr|debit credit|cr dr)$/.test(h),
  category: (h) => /^(category|account|gl account|class)$/.test(h),
  debit: (h) => /^(debit|debits|withdrawal|withdrawals|money out|paid out|payment|payments)( amount)?$/.test(h),
  credit: (h) => /^(credit|credits|deposit|deposits|money in|paid in)( amount)?$/.test(h),
};

function detectColumns(row: unknown[]): Partial<Record<ColKey, number>> {
  const cols: Partial<Record<ColKey, number>> = {};
  row.forEach((cell, i) => {
    const h = norm(cell);
    if (!h) return;
    for (const key of Object.keys(HEADER_MATCHERS) as ColKey[]) {
      if (cols[key] === undefined && HEADER_MATCHERS[key](h)) {
        cols[key] = i;
        break;
      }
    }
  });
  return cols;
}

function isUsableHeader(cols: Partial<Record<ColKey, number>>) {
  return (
    cols.date !== undefined &&
    (cols.amount !== undefined || cols.debit !== undefined || cols.credit !== undefined)
  );
}

function findYearHint(fileName: string, rows: unknown[][][]): number | null {
  const pick = (s: string) => {
    const m = s.match(/\b(19[89]\d|20\d\d)\b/);
    return m ? parseInt(m[1], 10) : null;
  };
  const fromName = pick(fileName);
  if (fromName) return fromName;
  for (const sheet of rows) {
    for (const row of sheet.slice(0, 6)) {
      for (const cell of row) {
        const y = pick(String(cell ?? ""));
        if (y) return y;
      }
    }
  }
  return null;
}

const pad = (n: number) => String(n).padStart(2, "0");

function toIso(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function parseDate(v: unknown, yearHint: number | null): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date && !isNaN(v.getTime())) {
    return toIso(v.getFullYear(), v.getMonth() + 1, v.getDate());
  }
  if (typeof v === "number") {
    const p = XLSX.SSF.parse_date_code(v);
    return p ? toIso(p.y, p.m, p.d) : null;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return toIso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  if (m) return toIso(+m[3], +m[1], +m[2]);
  m = s.match(/^(\d{1,2})[/\-.](\d{1,2})$/);
  if (m) return toIso(yearHint ?? new Date().getFullYear(), +m[1], +m[2]);
  const t = Date.parse(s);
  if (!isNaN(t)) {
    const d = new Date(t);
    return toIso(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  return null;
}

function parseAmount(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return isFinite(v) ? v : null;
  let s = String(v).trim();
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  if (/\bdr\b/i.test(s)) neg = true;
  s = s.replace(/[^0-9.-]/g, "");
  if (!s || s === "-" || s === ".") return null;
  const n = parseFloat(s);
  if (!isFinite(n)) return null;
  return neg ? -Math.abs(n) : n;
}

function typeFromText(v: unknown): "income" | "expense" | null {
  const t = norm(v);
  if (!t) return null;
  if (/^(income|deposit|credit|cr|revenue|sale|sales|receipt|in|inflow)/.test(t)) return "income";
  if (/^(expense|withdrawal|debit|dr|payment|purchase|fee|check|out|outflow|charge)/.test(t)) return "expense";
  return null;
}

export async function parseTransactionFile(file: File): Promise<ParseResult> {
  const buf = await file.arrayBuffer();
  const isCsv = /\.(csv|txt)$/i.test(file.name);
  const wb = isCsv
    ? XLSX.read(new TextDecoder().decode(buf), { type: "string", raw: true })
    : XLSX.read(buf, { type: "array" });

  const sheets = wb.SheetNames.map((name) => ({
    name,
    rows: XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], {
      header: 1,
      raw: true,
      defval: null,
      blankrows: false,
    }),
  }));

  const yearHint = findYearHint(file.name, sheets.map((s) => s.rows));

  // Find the best sheet: one with a usable header and the most data rows.
  let best: { name: string; rows: unknown[][]; headerIdx: number; cols: Partial<Record<ColKey, number>> } | null = null;
  for (const s of sheets) {
    for (let i = 0; i < Math.min(s.rows.length, 30); i++) {
      const cols = detectColumns(s.rows[i] || []);
      if (!isUsableHeader(cols)) continue;
      const dataRows = s.rows.length - i - 1;
      if (!best || dataRows > best.rows.length - best.headerIdx - 1) {
        best = { name: s.name, rows: s.rows, headerIdx: i, cols };
      }
      break;
    }
  }

  if (!best) {
    throw new Error(
      "Couldn't find a transaction list in this file. It needs a header row with at least a Date column and an Amount (or Debit/Credit) column."
    );
  }

  const { cols } = best;
  const out: ParsedTransaction[] = [];
  let skipped = 0;

  for (const row of best.rows.slice(best.headerIdx + 1)) {
    if (!row || row.every((c) => c === null || c === "")) continue;
    const date = parseDate(row[cols.date!], yearHint);

    let signed: number | null = null;
    if (cols.amount !== undefined) signed = parseAmount(row[cols.amount]);
    if (signed === null || signed === 0) {
      const debit = cols.debit !== undefined ? parseAmount(row[cols.debit]) : null;
      const credit = cols.credit !== undefined ? parseAmount(row[cols.credit]) : null;
      if (credit) signed = Math.abs(credit);
      else if (debit) signed = -Math.abs(debit);
    }

    if (!date || signed === null || signed === 0) {
      skipped++;
      continue;
    }

    const explicitType = cols.type !== undefined ? typeFromText(row[cols.type]) : null;
    const type: "income" | "expense" = explicitType ?? (signed < 0 ? "expense" : "income");

    const description =
      (cols.description !== undefined ? String(row[cols.description] ?? "").trim() : "") ||
      (type === "income" ? "Deposit" : "Withdrawal");

    const category = cols.category !== undefined ? String(row[cols.category] ?? "").trim() || null : null;

    out.push({
      date,
      description: description.slice(0, 500),
      amount: Math.round(Math.abs(signed) * 100) / 100,
      type,
      category,
    });
  }

  if (out.length === 0) {
    throw new Error(`Found the "${best.name}" sheet but none of its rows had a valid date and amount.`);
  }

  return { transactions: out, sheetName: best.name, skippedRows: skipped, assumedYear: yearHint };
}

export const isSpreadsheetFile = (name: string) => /\.(csv|txt|xls|xlsx)$/i.test(name);
