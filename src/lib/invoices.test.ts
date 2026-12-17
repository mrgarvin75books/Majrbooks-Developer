import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  agingBucket,
  daysBetween,
  formatInvoiceDate,
  invoiceBalanceCents,
  invoiceDisplayStatus,
  invoiceTotals,
  lineAmountCents,
  todayISO,
} from "./invoices";

describe("invoiceDisplayStatus", () => {
  const asOf = "2026-04-15";
  it("keeps draft and void", () => {
    expect(invoiceDisplayStatus({ status: "draft", due_date: "2026-01-01", amount: 10 }, asOf)).toBe("draft");
    expect(invoiceDisplayStatus({ status: "void", due_date: "2026-01-01", amount: 10 }, asOf)).toBe("void");
    expect(invoiceDisplayStatus({ status: "cancelled", due_date: "2026-01-01", amount: 10 }, asOf)).toBe("void");
  });
  it("works out overdue from the due date", () => {
    expect(invoiceDisplayStatus({ status: "sent", due_date: "2026-04-14", amount: 10, amount_paid: 0 }, asOf)).toBe("overdue");
    expect(invoiceDisplayStatus({ status: "sent", due_date: "2026-04-15", amount: 10, amount_paid: 0 }, asOf)).toBe("sent");
    expect(invoiceDisplayStatus({ status: "partially_paid", due_date: "2026-04-14", amount: 10, amount_paid: 4 }, asOf)).toBe("overdue");
    expect(invoiceDisplayStatus({ status: "partially_paid", due_date: "2026-05-01", amount: 10, amount_paid: 4 }, asOf)).toBe("partially_paid");
  });
  it("paid is never overdue", () => {
    expect(invoiceDisplayStatus({ status: "paid", due_date: "2026-01-01", amount: 10, amount_paid: 10 }, asOf)).toBe("paid");
    expect(invoiceDisplayStatus({ status: "paid", due_date: "2026-01-01", amount: 10, amount_paid: 0 }, asOf)).toBe("paid");
  });
  it("reads old statuses", () => {
    expect(invoiceDisplayStatus({ status: "pending", due_date: "2026-05-01", amount: 10 }, asOf)).toBe("sent");
    expect(invoiceDisplayStatus({ status: "overdue", due_date: "2026-05-01", amount: 10 }, asOf)).toBe("sent");
    expect(invoiceDisplayStatus({ status: "pending", due_date: "2026-05-01", amount: 10, amount_paid: 10 }, asOf)).toBe("paid");
  });
});

describe("totals (same as save_invoice)", () => {
  it("brief example: 10 hours x $40 and a $350 fee, $50 off, 8.25% tax", () => {
    const t = invoiceTotals([{ quantity: 10, rate: 40 }, { quantity: 1, rate: 350 }], 50, 8.25);
    expect(t).toEqual({ subtotal: 75000, discount: 5000, tax: 5775, total: 75775 });
  });
  it("rounds each line half away from zero", () => {
    expect(lineAmountCents({ quantity: "1.5", rate: "0.335" })).toBe(50);   // 0.5025 -> 0.50
    expect(lineAmountCents({ quantity: "3", rate: "0.335" })).toBe(101);    // 1.005 -> 1.01
    expect(lineAmountCents({ quantity: 1, rate: 1.005 })).toBe(101);
  });
  it("no tax rate means no tax", () => {
    expect(invoiceTotals([{ quantity: 2, rate: 10 }], null, null).total).toBe(2000);
  });
  it("total = subtotal - discount + tax for any input", () => {
    fc.assert(fc.property(
      fc.array(fc.record({ quantity: fc.integer({ min: 1, max: 100000 }), rate: fc.integer({ min: 0, max: 10_000_000 }) }), { minLength: 1, maxLength: 10 }),
      fc.integer({ min: 0, max: 10000 }),
      (raw, ratePct) => {
        const lines = raw.map((l) => ({ quantity: (l.quantity / 100).toFixed(2), rate: (l.rate / 100).toFixed(2) }));
        const t = invoiceTotals(lines, 0, (ratePct / 100).toFixed(2));
        expect(t.total).toBe(t.subtotal - t.discount + t.tax);
        const exact = lines.reduce((s, l) => s + Number(l.quantity) * Number(l.rate), 0);
        expect(Math.abs(t.subtotal / 100 - exact)).toBeLessThanOrEqual(0.005 * lines.length + 1e-6);
      }));
  });
});

describe("dates and aging", () => {
  it("days between dates across months", () => {
    expect(daysBetween("2026-03-03", "2026-04-30")).toBe(58);
    expect(daysBetween("2026-04-30", "2026-04-30")).toBe(0);
  });
  it("buckets match ar_aging()", () => {
    expect(agingBucket("2026-04-30", "2026-04-30")).toBe("current");
    expect(agingBucket("2026-04-15", "2026-04-30")).toBe("1_30");
    expect(agingBucket("2026-03-03", "2026-04-30")).toBe("31_60");
    expect(agingBucket("2026-01-31", "2026-04-30")).toBe("61_90");
    expect(agingBucket("2026-01-01", "2026-04-30")).toBe("over_90");
  });
  it("formats dates without a time zone shift", () => {
    expect(formatInvoiceDate("2026-03-01")).toBe("Mar 1, 2026");
  });
  it("today is local", () => {
    expect(todayISO(new Date(2026, 0, 5, 23, 30))).toBe("2026-01-05");
  });
  it("balance in cents", () => {
    expect(invoiceBalanceCents({ amount: "757.75", amount_paid: "300" })).toBe(45775);
  });
});
