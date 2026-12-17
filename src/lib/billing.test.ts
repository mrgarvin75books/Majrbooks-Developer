import { describe, expect, it } from "vitest";
import {
  agingDoc,
  describeFrequency,
  monthlyEquivalentCents,
  monthlyFactor,
  statementDoc,
  statementTotals,
  summarizeAging,
  type AgingRow,
  type StatementRow,
} from "@/lib/billing";

const agingRow = (over: Partial<AgingRow>): AgingRow => ({
  client_id: "c1", client_name: "Alpha", invoice_id: crypto.randomUUID(), invoice_number: "INV-1",
  issue_date: "2026-01-01", due_date: "2026-01-31", amount: 100, paid: 0, balance: 100, days_past_due: 0, bucket: "current", ...over,
});

describe("describeFrequency", () => {
  it("names the fixed frequencies", () => {
    expect(describeFrequency("monthly")).toBe("Monthly");
    expect(describeFrequency("biweekly")).toBe("Every 2 weeks");
  });
  it("spells out custom schedules", () => {
    expect(describeFrequency("custom", 1, "week")).toBe("Every week");
    expect(describeFrequency("custom", 3, "month")).toBe("Every 3 months");
  });
});

describe("monthly equivalent (same factors as the database)", () => {
  it("weekly 120 is 520 a month; quarterly 300 is 100; every 2 months 60 is 30", () => {
    expect(monthlyEquivalentCents(12000, "weekly")).toBe(52000);
    expect(monthlyEquivalentCents(30000, "quarterly")).toBe(10000);
    expect(monthlyEquivalentCents(6000, "custom", 2, "month")).toBe(3000);
  });
  it("unknown frequencies count as nothing", () => {
    expect(monthlyFactor("hourly")).toBe(0);
  });
});

describe("summarizeAging", () => {
  const rows = [
    agingRow({ client_id: "c1", client_name: "Alpha", balance: "100.10", bucket: "current" }),
    agingRow({ client_id: "c1", client_name: "Alpha", balance: 50, bucket: "31_60" }),
    agingRow({ client_id: null, client_name: "Walk-in ", balance: 500, bucket: "over_90" }),
    agingRow({ client_id: null, client_name: "walk-in", balance: 1, bucket: "1_30" }),
  ];
  const s = summarizeAging(rows);
  it("groups by client, unlinked invoices by name, largest balance first", () => {
    expect(s.clients.map((c) => [c.clientName, c.total])).toEqual([["Walk-in ", 50100], ["Alpha", 15010]]);
  });
  it("bucket totals add up to the grand total", () => {
    expect(s.totals).toEqual({ current: 10010, "1_30": 100, "31_60": 5000, "61_90": 0, over_90: 50000 });
    expect(s.total).toBe(65110);
  });
  it("lays out a summary and a detail report", () => {
    expect(agingDoc(s, false).rows).toHaveLength(3);
    const detail = agingDoc(s, true);
    expect(detail.rows).toHaveLength(7);
    expect(detail.rows[detail.rows.length - 1].cells.at(-1)).toBe(65110);
  });
});

describe("statement", () => {
  const rows: StatementRow[] = [
    { line_no: 0, line_date: "2026-02-01", kind: "opening", reference: null, description: "Balance forward", charge: null, credit: null, balance: "1000.00", invoice_id: null },
    { line_no: 1, line_date: "2026-02-15", kind: "invoice", reference: "INV-2", description: "Invoice INV-2", charge: "500.00", credit: "0", balance: "1500.00", invoice_id: "i2" },
    { line_no: 2, line_date: "2026-02-20", kind: "payment", reference: "CHK 1", description: "Payment", charge: "0", credit: "400.00", balance: "1100.00", invoice_id: "i1" },
  ];
  it("totals: opening + charges - payments = closing", () => {
    const t = statementTotals(rows);
    expect(t).toEqual({ opening: 100000, charges: 50000, credits: 40000, closing: 110000 });
    expect(t.opening + t.charges - t.credits).toBe(t.closing);
  });
  it("ends with the amount due and the aging note", () => {
    const doc = statementDoc(rows, { current: 110000, "1_30": 0, "31_60": 0, "61_90": 0, over_90: 0 });
    expect(doc.rows.at(-1)?.cells).toEqual(["Amount due", "", "", 50000, 40000, 110000]);
    expect(doc.rows[2].cells[3]).toBeNull();
    expect(doc.notes[0]).toContain("Current $1,100.00");
  });
});
