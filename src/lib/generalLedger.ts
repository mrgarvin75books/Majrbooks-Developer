/**
 * General ledger rows (report_general_ledger) as an exportable report, and
 * where each journal line came from.
 */
import { toCents, type Cents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";
import { accountName, type ReportDoc, type ReportRow } from "@/lib/reports";

export interface GlRow {
  account_id: string;
  account_number: string | null;
  account_name: string;
  account_class: string | null;
  row_kind: "opening" | "line" | string;
  entry_id: string | null;
  entry_number: string | null;
  entry_date: string;
  memo: string | null;
  description: string | null;
  reference: string | null;
  source_type: string | null;
  source_id: string | null;
  debit: number | string | null;
  credit: number | string | null;
  balance: number | string;
  converted: boolean;
}

const SOURCE_LABELS: Record<string, string> = {
  bank_line: "Bank transaction",
  invoice: "Invoice",
  payment: "Invoice payment",
  manual: "Journal entry",
  opening_balance: "Opening balance",
  reconciliation: "Reconciliation adjustment",
};

export function sourceLabel(sourceType: string | null): string {
  if (!sourceType) return "Journal entry";
  return SOURCE_LABELS[sourceType] ?? sourceType.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/** The screen that holds the original transaction, if there is one. */
export function sourcePath(sourceType: string | null): string | null {
  switch (sourceType) {
    case "bank_line": return "/books/transactions";
    case "invoice":
    case "payment": return "/invoices";
    case "opening_balance": return "/bank-accounts";
    case "reconciliation": return "/books/reconcile";
    case "manual":
    case null: return "/journal-entries";
    default: return null;
  }
}

/**
 * The ledger as a flat table: per account an opening row, its lines and a
 * total row (period debits, credits and ending balance).
 */
export function buildGeneralLedger(rows: GlRow[]): ReportDoc {
  const out: ReportRow[] = [];
  let current: string | null = null;
  let debit: Cents = 0, credit: Cents = 0;
  let last: GlRow | null = null;
  let allDebit: Cents = 0, allCredit: Cents = 0;
  const close = () => {
    if (!last) return;
    out.push({ kind: "total", depth: 0, cells: [`Total ${accountName(last)}`, "", "", "", "", "", debit, credit, toCents(last.balance)], accountId: last.account_id });
  };
  for (const r of rows) {
    if (r.account_id !== current) {
      close();
      current = r.account_id; debit = 0; credit = 0;
      out.push({ kind: "section", depth: 0, cells: [accountName(r), "", "", "", "", "", null, null, null], accountId: r.account_id });
    }
    if (r.row_kind === "opening") {
      out.push({ kind: "account", depth: 1, cells: ["Opening balance", formatIsoDate(r.entry_date), "", "", "", "", null, null, toCents(r.balance)] });
    } else {
      const d = toCents(r.debit), c = toCents(r.credit);
      debit += d; credit += c; allDebit += d; allCredit += c;
      out.push({
        kind: "account", depth: 1,
        cells: [accountName(r), formatIsoDate(r.entry_date), r.entry_number ?? "", r.description || r.memo || "",
          r.memo && r.description && r.memo !== r.description ? r.memo : "", sourceLabel(r.source_type),
          d || null, c || null, toCents(r.balance)],
        accountId: r.account_id,
      });
    }
    last = r;
  }
  close();
  out.push({ kind: "grand", depth: 0, cells: ["Total", "", "", "", "", "", allDebit, allCredit, null] });
  return {
    title: "General Ledger",
    columns: [
      { label: "Account", type: "text" }, { label: "Date", type: "text" }, { label: "Entry", type: "text" },
      { label: "Description", type: "text" }, { label: "Memo", type: "text" }, { label: "Source", type: "text" },
      { label: "Debit", type: "money" }, { label: "Credit", type: "money" }, { label: "Balance", type: "money" },
    ],
    rows: out,
    check: null,
    notes: [],
  };
}
