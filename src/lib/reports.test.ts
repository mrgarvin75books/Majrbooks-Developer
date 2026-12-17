import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { buildBalanceSheet, buildCashFlow, buildProfitLoss, buildTrialBalance, checksOut, reportFileName, type BsRow, type PlRow, type TbRow } from "./reports";
import { buildGeneralLedger, sourcePath, type GlRow } from "./generalLedger";
import { reportTableRows, reportWorkbook, reportPdf } from "./reportExport";
import { csvCell } from "./csv";

const pl = (col: number, section: string, group: string, label: string, sort: number, id: string, name: string, amount: string): PlRow =>
  ({ col, section, report_group: group, group_label: label, group_sort: sort, account_id: id, account_number: null, account_name: name, amount });

// The March figures from scripts/db-sim/reports.test.mjs.
const march: PlRow[] = [
  pl(1, "income", "income.sales", "Sales Revenue", 10, "s", "Sales Revenue", "1000.00"),
  pl(1, "income", "income.service", "Service Revenue", 20, "v", "Service Revenue", "400.00"),
  pl(1, "expense", "expense.office", "Office Expenses", 150, "o", "Office Expenses", "200.00"),
  pl(1, "expense", "expense.office", "Office Expenses", 150, "w", "Software and Subscriptions", "35.10"),
  pl(1, "expense", "expense.depreciation", "Depreciation", 230, "d", "Depreciation", "50.00"),
  pl(1, "other_expense", "other_expense.interest", "Interest Expense", 310, "i", "Interest Expense", "12.35"),
  pl(1, "cogs", "cogs.materials", "Materials", 40, "m", "Materials", "100.00"),
];

describe("profit and loss", () => {
  it("works out gross profit, operating income and net income in cents", () => {
    const doc = buildProfitLoss(march, ["Mar 2026"]);
    expect(doc.totals.income).toEqual([140000]);
    expect(doc.totals.cogs).toEqual([10000]);
    expect(doc.totals.grossProfit).toEqual([130000]);
    expect(doc.totals.expenses).toEqual([28510]);
    expect(doc.totals.netOperatingIncome).toEqual([101490]);
    expect(doc.totals.netIncome).toEqual([100255]);
    const labels = doc.rows.map((r) => r.cells[0]);
    expect(labels).toEqual(expect.arrayContaining(["Income", "Cost of Goods Sold", "Gross Profit", "Operating Expenses",
      "Net Operating Income", "Other Expenses", "Net Income", "Total Office Expenses"]));
    // A report line with one account of the same name is one row; with several it gets a header and a total.
    expect(doc.rows.filter((r) => r.cells[0] === "Sales Revenue")).toHaveLength(1);
    expect(doc.rows.find((r) => r.cells[0] === "Total Office Expenses")!.cells[1]).toBe(23510);
  });
  it("lays comparison columns side by side", () => {
    const rows = [...march, pl(2, "income", "income.sales", "Sales Revenue", 10, "s", "Sales Revenue", "250.00")];
    const doc = buildProfitLoss(rows, ["Mar 2026", "Feb 2026"]);
    expect(doc.columns.map((c) => c.label)).toEqual(["", "Mar 2026", "Feb 2026"]);
    expect(doc.totals.netIncome).toEqual([100255, 25000]);
  });
  it("net income is income minus everything else for any amounts", () => {
    fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom("income", "cogs", "expense", "other_income", "other_expense"), fc.integer({ min: -10_000_000, max: 10_000_000 })), { maxLength: 30 }),
      (items) => {
        const rows = items.map(([s, c], i) => pl(1, s, `${s}.g${i % 3}`, `G${i % 3}`, i % 3, `a${i}`, `A${i}`, (c / 100).toFixed(2)));
        const doc = buildProfitLoss(rows, ["P"]);
        const expected = items.reduce((t, [s, c]) => t + (s === "income" || s === "other_income" ? c : -c), 0);
        expect(doc.totals.netIncome[0]).toBe(expected);
      }));
  });
});

const bs = (col: number, section: string, group: string, name: string, amount: string, kind: BsRow["kind"] = "account", id: string | null = name): BsRow =>
  ({ col, section, report_group: group, group_label: group, group_sort: 0, account_id: id, account_number: null, account_name: name, amount, kind });

describe("balance sheet", () => {
  const rows: BsRow[] = [
    bs(1, "asset", "asset.cash", "Chase Checking", "2800.00"),
    bs(1, "asset", "asset.fixed", "Equipment", "500.00"),
    bs(1, "asset", "asset.accumulated_depreciation", "Accumulated Depreciation", "-50.00"),
    bs(1, "liability", "liability.loan", "Loans Payable", "2000.00"),
    bs(1, "equity", "equity.opening_balance", "Opening Balance Equity", "1000.00"),
    bs(1, "equity", "equity.draws", "Owner Draws", "-300.00"),
    bs(1, "equity", "equity.current_year_earnings", "Current year earnings", "550.00", "computed", null),
    bs(1, "check", "check.out_of_balance", "Assets - (Liabilities + Equity)", "0.00", "check", null),
  ];
  it("totals and checks assets = liabilities + equity", () => {
    const doc = buildBalanceSheet(rows, ["Mar 31, 2026"]);
    expect(doc.totals.assets).toEqual([325000]);
    expect(doc.totals.liabilitiesAndEquity).toEqual([325000]);
    expect(doc.totals.outOfBalance).toEqual([0]);
    expect(checksOut(doc)).toBe(true);
    expect(doc.rows.some((r) => r.cells[0] === "Current year earnings")).toBe(true);
  });
  it("reports an imbalance instead of hiding it", () => {
    const broken = rows.map((r) => (r.account_name === "Loans Payable" ? { ...r, amount: "1999.99" } : r));
    const doc = buildBalanceSheet(broken, ["Mar 31, 2026"]);
    expect(doc.totals.outOfBalance).toEqual([1]);
    expect(checksOut(doc)).toBe(false);
  });
  it("lists accounts without a type separately with a note", () => {
    const doc = buildBalanceSheet([...rows, bs(1, "unclassified", "x", "Mystery", "10.00")], ["Mar 31, 2026"]);
    expect(doc.rows.some((r) => r.cells[0] === "Accounts without a type (not in any total)")).toBe(true);
    expect(doc.notes).toHaveLength(1);
    expect(doc.totals.assets).toEqual([325000]);
  });
});

describe("cash flow", () => {
  const cf = (key: string, section: string, amount: string, sort = 0) => ({ col: 1, section, line_key: key, line_label: key, line_sort: sort, amount });
  it("beginning + net change = ending, and the difference against the ledger", () => {
    const doc = buildCashFlow([
      cf("operating.customers", "operating", "1000.00", 10), cf("operating.vendors", "operating", "-200.00", 20),
      cf("investing.equipment_purchases", "investing", "-500.00", 110), cf("financing.loan_proceeds", "financing", "2000.00", 210),
      cf("financing.owner_distributions", "financing", "-300.00", 240),
      cf("summary.beginning", "summary", "900.00", 900), cf("summary.ledger_ending", "summary", "2900.00", 930),
    ], ["Mar 2026"]);
    expect(doc.netChange).toEqual([200000]);
    expect(doc.rows.find((r) => r.key === "ending")!.cells[1]).toBe(290000);
    expect(doc.check!.values).toEqual([0]);
    const off = buildCashFlow([cf("operating.customers", "operating", "10.00"), cf("summary.beginning", "summary", "0"), cf("summary.ledger_ending", "summary", "11.00")], ["P"]);
    expect(off.check!.values).toEqual([100]);
  });
});

describe("trial balance", () => {
  const tb = (name: string, debit: string, credit: string, col = 1): TbRow =>
    ({ col, account_id: name, account_number: null, account_name: name, account_class: null, report_group: null, debit, credit, kind: "account" });
  it("totals debits and credits per as-of column", () => {
    const doc = buildTrialBalance([tb("Cash", "100.10", "0"), tb("Sales", "0", "100.10"), tb("Cash", "5.00", "0", 2), tb("Sales", "0", "4.00", 2)], ["A", "B"]);
    expect(doc.columns.map((c) => c.label)).toEqual(["Account", "A Debit", "A Credit", "B Debit", "B Credit"]);
    expect(doc.rows.at(-1)!.cells).toEqual(["Total", 10010, 10010, 500, 400]);
    expect(doc.check!.values).toEqual([0, 0, 100, 100]);
  });
});

describe("general ledger", () => {
  const gl = (account: string, kind: string, debit: string | null, credit: string | null, balance: string, extra: Partial<GlRow> = {}): GlRow => ({
    account_id: account, account_number: null, account_name: account, account_class: "asset", row_kind: kind, entry_id: kind === "line" ? "e" : null,
    entry_number: kind === "line" ? "JE-1" : null, entry_date: "2026-03-01", memo: "m", description: "d", reference: null,
    source_type: "bank_line", source_id: null, debit, credit, balance, converted: false, ...extra,
  });
  it("adds an account total with the ending balance, and a grand total", () => {
    const doc = buildGeneralLedger([gl("Cash", "opening", null, null, "900.00"), gl("Cash", "line", "1000.00", "0", "1900.00"), gl("Cash", "line", "0", "200.00", "1700.00"),
      gl("Sales", "line", "0", "1000.00", "1000.00")]);
    const totals = doc.rows.filter((r) => r.kind === "total");
    expect(totals[0].cells.slice(6)).toEqual([100000, 20000, 170000]);
    expect(doc.rows.at(-1)!.cells.slice(6, 8)).toEqual([100000, 120000]);
  });
  it("knows where each source lives", () => {
    expect(sourcePath("bank_line")).toBe("/books/transactions");
    expect(sourcePath("invoice")).toBe("/invoices");
    expect(sourcePath(null)).toBe("/journal-entries");
    expect(sourcePath("something_new")).toBeNull();
  });
});

describe("exports", () => {
  const meta = { firmName: "Firm A Bookkeeping", clientName: "Alpha Plumbing LLC", booksName: "Alpha", period: "Mar 1, 2026 to Mar 31, 2026",
    basis: "cash" as const, generatedAt: new Date("2026-04-02T10:00:00") };
  const doc = buildProfitLoss([...march, pl(1, "expense", "expense.other", "Other Expenses", 290, "x", "=HYPERLINK(\"http://x\")", "1.00")], ["Mar 2026"]);
  it("CSV/Excel rows start with the header block and carry dollar amounts", () => {
    const rows = reportTableRows(doc, meta);
    expect(rows.slice(0, 5).map((r) => r[0])).toEqual(["Firm A Bookkeeping", "Client: Alpha Plumbing LLC", "Profit and Loss", meta.period, "Cash basis"]);
    expect(String(rows[5][0])).toMatch(/^Generated /);
    const net = rows.find((r) => r[0] === "Net Income")!;
    expect(net[1]).toBe(1001.55);
  });
  it("a formula-looking account name can't run in the CSV", () => {
    const rows = reportTableRows(doc, meta);
    const cell = rows.find((r) => String(r[0]).includes("HYPERLINK"))![0];
    expect(String(cell).trimStart().startsWith("'=HYPERLINK")).toBe(true);
    expect(csvCell(cell as string)).toContain("'=HYPERLINK");
  });
  it("Excel cells are numbers with an accounting format, text stays text", () => {
    const wb = reportWorkbook(doc, meta);
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const cells = Object.entries(sheet).filter(([k]) => !k.startsWith("!"));
    const net = cells.find(([, v]) => (v as { v: unknown }).v === 1001.55)!;
    expect((net[1] as { t: string; z: string }).t).toBe("n");
    expect((net[1] as { z: string }).z).toBe("#,##0.00;(#,##0.00)");
    expect(cells.every(([, v]) => !(v as { f?: string }).f)).toBe(true);
  });
  it("the PDF has every page numbered 'Page X of Y'", () => {
    const big = buildProfitLoss(Array.from({ length: 150 }, (_, i) => pl(1, "expense", `expense.g${i}`, `Line ${i}`, i, `a${i}`, `Account ${i}`, "1.00")), ["Mar 2026"]);
    const pdf = reportPdf(big, meta);
    const pages = pdf.getNumberOfPages();
    expect(pages).toBeGreaterThan(1);
    const raw = pdf.output();
    expect(raw).toContain(`Page 1 of ${pages}`);
    expect(raw).toContain(`Page ${pages} of ${pages}`);
    expect(raw).not.toContain("total_pages_count_string");
  });
  it("file names are safe", () => {
    expect(reportFileName("Profit and Loss", "Alpha Plumbing, LLC", "Mar 1, 2026 to Mar 31, 2026")).toBe("Profit-and-Loss_Alpha-Plumbing-LLC_Mar-1-2026-to-Mar-31-2026");
  });
});
