/**
 * Books (sets of accounts) and chart-of-accounts helpers shared by the
 * accounting screens. The rules themselves live in the database
 * (20261217100000_client_books.sql); these only describe them for the UI.
 */

export type AccountClass = "asset" | "liability" | "equity" | "income" | "cogs" | "expense";
export type BooksRole = "owner" | "admin" | "accountant" | "staff" | "client";

export interface BooksEntry {
  business_id: string | null;
  client_id: string | null;
  name: string;
  kind: "firm" | "client";
  role: BooksRole;
  client_number: string | null;
  client_status: string | null;
  accounting_method: "accrual" | "cash" | null;
  lock_date: string | null;
}

export interface ReportGroup {
  key: string;
  statement: "pl" | "bs";
  section: string;
  account_class: AccountClass;
  label: string;
  sort: number;
}

export const ACCOUNT_CLASSES: { value: AccountClass; label: string; plural: string; normal: "debit" | "credit" }[] = [
  { value: "asset", label: "Asset", plural: "Assets", normal: "debit" },
  { value: "liability", label: "Liability", plural: "Liabilities", normal: "credit" },
  { value: "equity", label: "Equity", plural: "Equity", normal: "credit" },
  { value: "income", label: "Income", plural: "Income", normal: "credit" },
  { value: "cogs", label: "Cost of goods sold", plural: "Cost of goods sold", normal: "debit" },
  { value: "expense", label: "Expense", plural: "Expenses", normal: "debit" },
];

export const CASH_FLOW_ACTIVITIES = [
  { value: "cash", label: "Cash (bank and cash accounts)" },
  { value: "operating", label: "Operating" },
  { value: "investing", label: "Investing" },
  { value: "financing", label: "Financing" },
] as const;

/** The free-text account_type existing screens show, derived from the class. */
export function accountTypeForClass(cls: AccountClass): string {
  return cls === "cogs" ? "Cost of Goods Sold" : ACCOUNT_CLASSES.find((c) => c.value === cls)!.label;
}

export function classLabel(cls: string | null | undefined): string {
  return ACCOUNT_CLASSES.find((c) => c.value === cls)?.label ?? "Unclassified";
}

export const canKeepBooksRole = (role: string | null | undefined) =>
  role === "owner" || role === "admin" || role === "accountant";

/** Key used to remember the chosen books: the business id, or the client for books not created yet. */
export function booksKey(entry: Pick<BooksEntry, "business_id" | "client_id" | "kind">): string {
  return entry.kind === "client" && entry.client_id ? `client:${entry.client_id}` : `business:${entry.business_id}`;
}

/** Sorts accounts the way a chart of accounts reads: by class, then number, then name. */
export function sortAccounts<T extends { account_class: string | null; account_number: string | null; name: string }>(rows: T[]): T[] {
  const order = (c: string | null) => {
    const i = ACCOUNT_CLASSES.findIndex((x) => x.value === c);
    return i === -1 ? ACCOUNT_CLASSES.length : i;
  };
  return [...rows].sort((a, b) =>
    order(a.account_class) - order(b.account_class)
    || (a.account_number ?? "\uffff").localeCompare(b.account_number ?? "\uffff", undefined, { numeric: true })
    || a.name.localeCompare(b.name));
}

/** Suggests the next free account number in the class's usual range (1000s assets … 6000s expenses). */
export function suggestAccountNumber(cls: AccountClass, taken: Iterable<string | null>): string | null {
  const ranges: Record<AccountClass, [number, number]> = {
    asset: [1000, 1999], liability: [2000, 2999], equity: [3000, 3999],
    income: [4000, 4999], cogs: [5000, 5999], expense: [6000, 7999],
  };
  const used = new Set([...taken].filter(Boolean) as string[]);
  const [lo, hi] = ranges[cls];
  for (let n = lo; n <= hi; n += 10) if (!used.has(String(n))) return String(n);
  for (let n = lo; n <= hi; n++) if (!used.has(String(n))) return String(n);
  return null;
}
