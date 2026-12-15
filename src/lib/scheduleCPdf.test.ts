import { describe, expect, it } from "vitest";
import { computeSummary, type ScheduleCTransaction } from "./scheduleC";
import { buildProfitLossPdf, buildScheduleCPdf, pdfFileName, pdfSafe } from "./scheduleCPdf";

const tx = (p: Partial<ScheduleCTransaction>): ScheduleCTransaction => ({
  date: "2026-01-15", description: "x", amount: 0, category: "Other expenses", type: "expense", notes: "", ...p,
});

const transactions = [
  tx({ type: "income", category: "Sales / gross receipts", amount: 10000, description: "Stripe payout" }),
  tx({ type: "income", category: "Other business income", amount: 250.5 }),
  tx({ type: "expense", category: "Cost of goods sold", amount: 3000 }),
  tx({ type: "expense", category: "Advertising", amount: 400.3, description: "Meta ads" }),
  tx({ type: "expense", category: "Meals", amount: 200 }),
  tx({ type: "expense", category: "Software and subscriptions", amount: 49.99 }),
  tx({ type: "transfer", category: "Transfer between accounts", amount: 5000 }),
];
const summary = computeSummary(transactions);
const meta = { clientName: "Acme LLC", taxYear: 2026, preparedOn: new Date(2026, 11, 15) };
const text = (doc: { output: (t: "arraybuffer") => ArrayBuffer }) => new TextDecoder("latin1").decode(doc.output("arraybuffer"));

describe("Profit and Loss PDF", () => {
  it("prints the computed figures", () => {
    const out = text(buildProfitLossPdf(summary, meta));
    expect(out.startsWith("%PDF-")).toBe(true);
    expect(out).toContain("(Profit and Loss)");
    expect(out).toContain("$10,250.50"); // total income
    expect(out).toContain("$7,250.50"); // gross profit
    expect(out).toContain("(Net profit)");
    expect(summary.pnl.netProfit).toBe(660021);
    expect(out).toContain("$6,600.21");
  });

  it("adds a supporting transactions page when transactions are given", () => {
    const doc = buildProfitLossPdf(summary, { ...meta, transactions });
    expect(doc.getNumberOfPages()).toBe(2);
    const out = text(doc);
    expect(out).toContain("(Supporting transactions)");
    expect(out).toContain("(Stripe payout)");
  });

  it("labels a loss", () => {
    const loss = computeSummary([tx({ type: "expense", category: "Advertising", amount: 50 })]);
    expect(text(buildProfitLossPdf(loss, meta))).toContain("(Net loss)");
  });
});

describe("Schedule C PDF", () => {
  it("prints the form lines from the summary", () => {
    const out = text(buildScheduleCPdf(summary, meta));
    expect(out).toContain("(SCHEDULE C \\(Form 1040\\))");
    expect(out).toContain("(2026)");
    expect(out).toContain("$10,000.00"); // line 1
    expect(out).toContain("$3,000.00"); // line 4
    expect(out).toContain("$100.00"); // meals at 50%
    expect(out).toContain("(Depletion)"); // blank lines still listed
    expect(out).toContain("Part V");
    const net = summary.scheduleC.line31NetProfit;
    expect(net).toBe(1025050 - 300000 - 40030 - 10000 - 4999);
    expect(out).toContain("$6,700.21");
  });

  it("shows the confirmed stamp only when confirmed", () => {
    expect(text(buildScheduleCPdf(summary, meta))).not.toContain("CLIENT CONFIRMED");
    expect(text(buildScheduleCPdf(summary, { ...meta, confirmed: true }))).toContain("CLIENT CONFIRMED");
  });

  it("handles an empty summary", () => {
    expect(() => buildScheduleCPdf(computeSummary([]), meta)).not.toThrow();
    expect(() => buildProfitLossPdf(computeSummary([]), meta)).not.toThrow();
  });
});

describe("helpers", () => {
  it("builds safe file names", () => {
    expect(pdfFileName("schedule-c", "Joe's Café & Co.", 2025)).toBe("schedule-c-joe-s-caf-co-2025.pdf");
    expect(pdfFileName("profit-and-loss", "", 2025)).toBe("profit-and-loss-client-2025.pdf");
  });

  it("keeps text within the PDF font's character set", () => {
    expect(pdfSafe("A — B “c” 日本")).toBe('A - B "c" ??');
  });
});
