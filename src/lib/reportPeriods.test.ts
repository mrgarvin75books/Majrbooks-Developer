import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  addMonths, asOfColumns, formatIsoDate, fiscalYearStart, isValidIso, periodColumns, periodLabel, presetRange, previousPeriod, previousYear,
  quarterStart, MAX_COLUMNS,
} from "./reportPeriods";

describe("presets", () => {
  const today = "2026-05-17";
  it("calendar fiscal year", () => {
    expect(presetRange("this_month", today)).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    expect(presetRange("last_month", today)).toEqual({ from: "2026-04-01", to: "2026-04-30" });
    expect(presetRange("this_quarter", today)).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(presetRange("last_quarter", today)).toEqual({ from: "2026-01-01", to: "2026-03-31" });
    expect(presetRange("this_year", today)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(presetRange("last_year", today)).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    expect(presetRange("year_to_date", today)).toEqual({ from: "2026-01-01", to: today });
  });
  it("fiscal year starting in July", () => {
    expect(presetRange("this_year", today, 7)).toEqual({ from: "2025-07-01", to: "2026-06-30" });
    expect(presetRange("this_quarter", today, 7)).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(presetRange("last_year", today, 7)).toEqual({ from: "2024-07-01", to: "2025-06-30" });
    expect(fiscalYearStart("2026-07-01", 7)).toBe("2026-07-01");
    expect(quarterStart("2026-08-15", 7)).toBe("2026-07-01");
  });
  it("leap years and month ends", () => {
    expect(presetRange("last_month", "2024-03-31")).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(addMonths("2026-03-31", -1)).toBe("2026-02-28");
    expect(addMonths("2026-01-31", 13)).toBe("2027-02-28");
  });
});

describe("comparisons", () => {
  it("previous period of whole months stays whole months", () => {
    expect(previousPeriod("2026-03-01", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(previousPeriod("2026-04-01", "2026-06-30")).toEqual({ from: "2026-01-01", to: "2026-03-31" });
  });
  it("previous period of odd days has the same length", () => {
    expect(previousPeriod("2026-03-10", "2026-03-19")).toEqual({ from: "2026-02-28", to: "2026-03-09" });
  });
  it("same period last year", () => {
    expect(previousYear("2024-02-01", "2024-02-29")).toEqual({ from: "2023-02-01", to: "2023-02-28" });
    expect(previousYear("2026-01-01", "2026-05-17")).toEqual({ from: "2025-01-01", to: "2025-05-17" });
  });
  it("monthly columns cover the period exactly, then a total", () => {
    const { columns, total } = periodColumns("2026-01-15", "2026-04-10", "monthly");
    expect(total).toBe(true);
    expect(columns.map((c) => [c.from, c.to])).toEqual([
      ["2026-01-15", "2026-01-31"], ["2026-02-01", "2026-02-28"], ["2026-03-01", "2026-03-31"], ["2026-04-01", "2026-04-10"],
      ["2026-01-15", "2026-04-10"],
    ]);
    expect(columns.at(-1)!.label).toBe("Total");
  });
  it("quarterly columns", () => {
    const { columns } = periodColumns("2026-01-01", "2026-12-31", "quarterly");
    expect(columns.map((c) => c.label)).toEqual(["Jan - Mar 2026", "Apr - Jun 2026", "Jul - Sep 2026", "Oct - Dec 2026", "Total"]);
  });
  it("never more columns than the database accepts, and splits are contiguous", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 4000 }), fc.integer({ min: 0, max: 2000 }), fc.constantFrom("monthly", "quarterly", "none", "previous_period", "previous_year"),
      (startOffset, len, cmp) => {
        const base = Date.UTC(2020, 0, 1) + startOffset * 86_400_000;
        const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
        const from = iso(base), to = iso(base + len * 86_400_000);
        const { columns, total } = periodColumns(from, to, cmp as never);
        expect(columns.length).toBeLessThanOrEqual(MAX_COLUMNS);
        expect(columns.every((c) => isValidIso(c.from) && isValidIso(c.to) && c.from <= c.to)).toBe(true);
        if (total) {
          const parts = columns.slice(0, -1);
          expect(parts[0].from).toBe(from);
          for (let i = 1; i < parts.length; i++) expect(parts[i].from > parts[i - 1].to).toBe(true);
        }
      }));
  });
  it("as-of columns", () => {
    expect(asOfColumns("2026-03-31", "previous_period").map((c) => c.to)).toEqual(["2026-03-31", "2026-02-28"]);
    expect(asOfColumns("2026-03-31", "previous_year").map((c) => c.to)).toEqual(["2026-03-31", "2025-03-31"]);
    expect(asOfColumns("2026-03-31", "quarterly").map((c) => c.to)).toEqual(["2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31"]);
    const monthly = asOfColumns("2026-03-15", "monthly");
    expect(monthly).toHaveLength(12);
    expect(monthly[11].to).toBe("2026-03-15");
    expect(monthly[0].to).toBe("2025-04-15");
  });
});

describe("labels", () => {
  it("reads naturally", () => {
    expect(periodLabel("2026-03-01", "2026-03-31")).toBe("Mar 2026");
    expect(periodLabel("2026-01-01", "2026-12-31")).toBe("2026");
    expect(periodLabel("2025-07-01", "2026-06-30")).toBe("Jul 2025 - Jun 2026");
    expect(periodLabel("2026-03-10", "2026-03-19")).toBe("Mar 10 - Mar 19, 2026");
  });
  it("validates dates", () => {
    expect(isValidIso("2026-02-29")).toBe(false);
    expect(isValidIso("2024-02-29")).toBe(true);
    expect(isValidIso("2026-13-01")).toBe(false);
    expect(isValidIso("")).toBe(false);
  });
  it("formats dates without throwing on odd input", () => {
    expect(formatIsoDate("2026-03-01")).toBe("Mar 1, 2026");
    expect(formatIsoDate("2026-03-01T00:00:00Z")).toBe("Mar 1, 2026");
    expect(formatIsoDate("soon")).toBe("soon");
  });
});
