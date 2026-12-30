import { describe, expect, it } from "vitest";
import { addMonths, categoryTotals, endOfMonth, groupMonths, healthMeasures, lastMonths, withinBooks, type MonthRow, type Overview } from "./financialIntelligence";

const row = (month: string, revenue: number, expenses: number, cash_end: number): MonthRow => ({
  month, revenue, expenses, net_profit: revenue - expenses, cash_in: revenue, cash_out: expenses,
  operating_cash: revenue - expenses, investing_cash: 0, financing_cash: 0, cash_end,
});

describe("financial intelligence helpers", () => {
  it("counts months without shifting a day", () => {
    expect(endOfMonth("2028-02-01")).toBe("2028-02-29");
    expect(addMonths("2026-01-01", -1)).toBe("2025-12-01");
    expect(lastMonths("2026-03-01", 12)).toEqual({ from: "2025-04-01", to: "2026-03-31" });
  });

  it("leaves out months before the books begin", () => {
    const year = { from: "2025-12-01", to: "2026-11-30" };
    expect(withinBooks(year, "2026-04-01")).toEqual({ from: "2026-04-01", to: "2026-11-30" });
    expect(withinBooks(year, "2025-01-01")).toEqual(year);
    expect(withinBooks(year, null)).toEqual(year);
    expect(withinBooks(year, "2026-12-01")).toBeNull();
  });

  it("groups by quarter: flows add up, the balance is the last one", () => {
    const g = groupMonths([row("2026-01-01", 100.1, 50, 10), row("2026-02-01", 200.2, 50, 20), row("2026-03-01", 300.3, 50, 30), row("2026-04-01", 1, 2, 29)], "quarterly");
    expect(g.map((x) => [x.label, x.revenue, x.cashEnd, x.partial])).toEqual([["Q1 2026", 60060, 3000, false], ["Q2 2026", 100, 2900, true]]);
    expect(groupMonths([row("2026-01-01", 1, 0, 1)], "annual")[0].partial).toBe(true);
    expect(groupMonths([row("2026-01-01", 1, 0, 1)], "monthly")[0].partial).toBe(false);
  });

  it("totals categories with shares and the period before", () => {
    const e = (id: string, amount: number) => ({ month: "2026-01-01", account_id: id, account_name: id, section: "expense", amount });
    const t = categoryTotals([e("Rent", 300), e("Rent", 300), e("Fuel", 200)], 2, [e("Rent", 500)]);
    expect(t.map((x) => [x.name, x.total, x.perMonth, x.previous])).toEqual([["Rent", 60000, 30000, 50000], ["Fuel", 20000, 10000, 0]]);
    expect(t[0].share).toBe(0.75);
    expect(categoryTotals([], 1)).toEqual([]);
  });

  it("never shows a health figure it can't work out", () => {
    expect(healthMeasures(null).every((m) => m.value === null && m.missing)).toBe(true);
    const run = { at: "", status: "ok", completeness: { months: 7, pending_lines: 0, pending_amount: 0 },
      metrics: { cash: 100, cash_days: 46, revenue_3m: 18000, net_profit_3m: 1300, current_assets: 300, current_liabilities: 200 } } as Overview["run"];
    expect(healthMeasures(run).map((m) => m.value)).toEqual(["46 days", "7.2%", "1.50"]);
    const noRevenue = { ...run!, metrics: { ...run!.metrics, revenue_3m: 0, current_liabilities: 0, cash: -5, cash_days: null } };
    expect(healthMeasures(noRevenue).map((m) => m.value)).toEqual([null, null, null]);
  });
});
