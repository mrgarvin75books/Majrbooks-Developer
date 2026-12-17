import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  accountKind, buildReconciliationReport, filterLines, kindLabels, lineLabel, reconTotals,
  statementProblem, suggestedStatementEnd, summaryTotals, type ReconLine, type ReconSummary,
} from "./reconciliation";
import { checksOut } from "./reports";
import { reportTableRows } from "./reportExport";

const line = (id: string, amount: number, cleared = false, extra: Partial<ReconLine> = {}): ReconLine => ({
  line_id: id, entry_id: `e-${id}`, entry_number: `JE-${id}`, entry_date: "2026-03-05", memo: null, reference: null,
  description: `Line ${id}`, source_type: "manual", source_id: null,
  debit: amount > 0 ? amount : 0, credit: amount < 0 ? -amount : 0, amount, cleared, ...extra,
});

// The March checking example from the database tests.
const march = [
  line("open", 1000, true, { source_type: "opening_balance", entry_date: "2026-01-01" }),
  line("office", -200, true), line("sales", 1000, true), line("draw", -300, true), line("transfer", -100, true),
  line("truck", -500, false, { description: "Truck purchase", reference: "101" }), line("loan", 2000, false, { entry_date: "2026-03-31" }),
];

const summary = (over: Partial<ReconSummary> = {}): ReconSummary => ({
  id: "r1", business_id: "b1", account_id: "a1", account_name: "Chase Checking", account_class: "asset",
  period_start: "2026-03-01", period_end: "2026-03-31", status: "reconciled",
  statement_beginning_balance: "0.00", statement_ending_balance: "1400.00",
  cleared_increases: "2000.00", cleared_decreases: "600.00", cleared_count: 5, cleared_balance: "1400.00", difference: "0.00",
  uncleared_increases: "2000.00", uncleared_decreases: "500.00", uncleared_count: 2, register_balance: "2900.00",
  adjustment_entry_id: null, adjustment_reason: null, completed_at: "2026-04-02T10:00:00Z", completed_by: "u1",
  completed_by_name: "Cal Accountant", created_at: "2026-04-01T10:00:00Z", can_undo: true, ...over,
});

describe("reconTotals", () => {
  it("matches the database figures for March", () => {
    const t = reconTotals(0, 140000, march);
    expect(t).toMatchObject({
      clearedIncreases: 200000, clearedDecreases: 60000, clearedCount: 5, clearedBalance: 140000, difference: 0,
      unclearedIncreases: 200000, unclearedDecreases: 50000, unclearedCount: 2,
    });
    expect(t).toEqual(summaryTotals(summary()));
  });

  it("uses pending ticks when given", () => {
    const ticks = new Set(["open", "office", "sales", "transfer"]);  // draw missing
    expect(reconTotals(0, 140000, march, ticks).difference).toBe(-30000);
  });

  it("starts from the beginning balance", () => {
    const t = reconTotals(140000, 288500, [line("loan", 2000), line("truck", -500), line("fee", -15)], new Set(["loan", "truck", "fee"]));
    expect(t.clearedBalance).toBe(288500);
    expect(t.difference).toBe(0);
  });

  it("cleared + uncleared always adds up to beginning + every line, and the difference is exact in cents", () => {
    fc.assert(fc.property(
      fc.integer({ min: -10_000_000, max: 10_000_000 }),
      fc.array(fc.tuple(fc.integer({ min: -500_000, max: 500_000 }).filter((c) => c !== 0), fc.boolean()), { maxLength: 60 }),
      (begin, items) => {
        const ls = items.map(([c, cl], i) => line(String(i), c / 100, cl));
        const all = items.reduce((s, [c]) => s + c, 0);
        const cleared = items.filter(([, cl]) => cl).reduce((s, [c]) => s + c, 0);
        const t = reconTotals(begin, begin + cleared, ls);
        return t.difference === 0
          && t.clearedBalance + t.unclearedIncreases - t.unclearedDecreases === begin + all
          && t.clearedCount + t.unclearedCount === items.length;
      }));
  });
});

describe("labels and search", () => {
  it("names columns by account kind", () => {
    expect(accountKind("liability")).toBe("card");
    expect(accountKind("asset")).toBe("bank");
    expect(kindLabels("card").increases).toMatch(/Charges/);
    expect(kindLabels("bank").decreases).toMatch(/Checks/);
  });

  it("adds the reference to the description once", () => {
    expect(lineLabel({ description: "Truck purchase", memo: null, reference: "101" })).toBe("Truck purchase (101)");
    expect(lineLabel({ description: "Cheque 101", memo: null, reference: "101" })).toBe("Cheque 101");
    expect(lineLabel({ description: null, memo: null, reference: null })).toBe("—");
  });

  it("filters by text, amount and cleared state", () => {
    expect(filterLines(march, "truck", "all").map((l) => l.line_id)).toEqual(["truck"]);
    expect(filterLines(march, "$2,000", "all").map((l) => l.line_id)).toEqual(["loan"]);
    expect(filterLines(march, "500", "all").map((l) => l.line_id)).toEqual(["truck"]);
    expect(filterLines(march, "", "uncleared").map((l) => l.line_id)).toEqual(["truck", "loan"]);
    expect(filterLines(march, "", "cleared", new Set(["loan"])).map((l) => l.line_id)).toEqual(["loan"]);
  });
});

describe("statement input", () => {
  it("checks the statement before it is sent", () => {
    expect(statementProblem({ periodEnd: "", endingBalance: 100, periodStart: "" }, null)).toMatch(/ending date/);
    expect(statementProblem({ periodEnd: "2026-03-31", endingBalance: null, periodStart: "" }, null)).toMatch(/balance/);
    expect(statementProblem({ periodEnd: "2026-03-31", endingBalance: 0, periodStart: "2026-04-01" }, null)).toMatch(/after/);
    expect(statementProblem({ periodEnd: "2026-03-31", endingBalance: 0, periodStart: "" }, "2026-03-31")).toMatch(/reconciled through Mar 31, 2026/);
    expect(statementProblem({ periodEnd: "2026-04-30", endingBalance: 0, periodStart: "" }, "2026-03-31")).toBeNull();
  });

  it("suggests the next month end", () => {
    expect(suggestedStatementEnd("2026-03-31", "2026-12-17")).toBe("2026-04-30");
    expect(suggestedStatementEnd("2026-12-31", "2027-02-01")).toBe("2027-01-31");
    expect(suggestedStatementEnd("2026-03-15", "2026-12-17")).toBe("2026-03-31");
    expect(suggestedStatementEnd(null, "2026-12-17")).toBe("2026-11-30");
    expect(suggestedStatementEnd(null, "2027-01-10")).toBe("2026-12-31");
    expect(suggestedStatementEnd("2028-01-31", "2028-05-01")).toBe("2028-02-29");
  });
});

describe("reconciliation report", () => {
  const doc = buildReconciliationReport(summary(), march);

  it("ties to zero and lists cleared and outstanding items", () => {
    expect(checksOut(doc)).toBe(true);
    const labels = doc.rows.map((r) => r.cells[0]);
    expect(labels).toContain("Cleared balance");
    expect(labels).toContain("Truck purchase (101)");
    const sections = doc.rows.filter((r) => r.kind === "section").map((r) => r.cells[0]);
    expect(sections).toEqual([
      "Summary", "Cleared deposits and other credits", "Cleared checks and payments",
      "Uncleared deposits and other credits as of Mar 31, 2026", "Uncleared checks and payments as of Mar 31, 2026",
    ]);
    const total = doc.rows.find((r) => r.cells[0] === "Total cleared deposits and other credits");
    expect(total?.cells[3]).toBe(200000);
    expect(doc.rows.find((r) => r.kind === "grand")?.cells[3]).toBe(290000);
    expect(doc.notes[0]).toBe("Reconciled by Cal Accountant on Apr 2, 2026.");
  });

  it("flags a draft that doesn't tie", () => {
    const d = buildReconciliationReport(summary({ status: "in_progress", difference: "-300.00" }), march);
    expect(checksOut(d)).toBe(false);
    expect(d.notes[0]).toMatch(/Draft/);
  });

  it("exports without a cash/accrual line and keeps formula-like text inert", () => {
    const d = buildReconciliationReport(summary(), [line("x", -5, true, { description: "=HYPERLINK(\"http://x\")" })]);
    const rows = reportTableRows(d, {
      firmName: "Firm A", clientName: "Alpha Plumbing", booksName: "Alpha Plumbing", period: "Mar 1 – Mar 31, 2026",
      basis: "accrual", basisText: "Bank reconciliation", generatedAt: new Date("2026-04-02T10:00:00Z"),
    });
    expect(rows[4][0]).toBe("Bank reconciliation");
    expect(rows.some((r) => String(r[0]).includes("'=HYPERLINK"))).toBe(true);
  });
});
