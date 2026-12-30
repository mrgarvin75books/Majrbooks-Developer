import { describe, expect, it } from "vitest";
import { aging, detectArapColumns, docStatus, findArapHeader, readArapRows, type ArapDoc } from "./arap";
import type { Cell } from "./statementImport";

const doc = (due_date: string | null, open: number): ArapDoc => ({ id: "x", source: "books", party: "A", number: null, doc_date: "2026-01-01", due_date, amount: 100, open, paid_on: null, void: false, maybe_paid: false });
const read = (rows: Cell[][], kind: "invoice" | "bill" = "invoice") => { const h = findArapHeader(rows); return readArapRows(rows, h, detectArapColumns(rows[h]), kind); };

describe("invoices and bills", () => {
  it("puts each open balance in one aging group", () => {
    const today = "2026-03-31";
    const b = aging([doc("2026-03-31", 1), doc("2026-03-30", 2), doc("2026-03-01", 4), doc("2026-02-28", 8), doc("2026-01-30", 16), doc("2026-01-29", 32), doc("2025-12-30", 64), doc("2026-01-01", 0), { ...doc("2026-01-01", 5), void: true }], today);
    expect(b.map((x) => [x.key, x.count, x.total])).toEqual([["current", 1, 100], ["1", 2, 600], ["31", 2, 2400], ["61", 1, 3200], ["91", 1, 6400]]);
    expect(aging([doc(null, 3)], today)[5]).toMatchObject({ key: "none", total: 300 });
  });

  it("describes when it is due", () => {
    const s = (d: ArapDoc) => docStatus(d, "2026-03-31").text;
    expect([s(doc("2026-03-30", 1)), s(doc("2026-03-31", 1)), s(doc("2026-04-05", 1)), s(doc(null, 1)), s(doc("2026-01-01", 0)), s({ ...doc("2026-01-01", 0), paid_on: "2026-02-03" })])
      .toEqual(["1 day late", "Due today", "Due in 5 days", "No due date", "Closed", "Paid Feb 3, 2026"]);
  });

  it("reads an aging detail report with titles, types and totals", () => {
    const r = read([["Alpha Plumbing"], ["A/R Aging Detail"], ["As of March 31, 2026"], [],
      ["Date", "Transaction type", "Num", "Customer", "Due date", "Amount", "Open balance"],
      ["1 - 30 days past due"],
      ["02/01/2026", "Invoice", 1001, "Acme Homes", "03/03/2026", "1,200.00", "200.00"],
      ["02/05/2026", "Payment", "", "Acme Homes", "02/05/2026", "-50.00", "-50.00"],
      ["Total for 1 - 30 days past due", null, null, null, null, "$1,150.00", "$150.00"],
      ["bad", "Invoice", "1002", "Birch", "", 5, 5], ["TOTAL", null, null, null, null, 1150, 150]]);
    expect(r.rows).toEqual([{ row: 7, party: "Acme Homes", number: "1001", doc_date: "2026-02-01", due_date: "2026-03-03", amount: "1200.00", open: "200.00" }]);
    expect(r.skipped).toEqual([{ row: 8, reason: "is a payment, not an invoice" }, { row: 10, reason: "the date is missing or could not be read" }]);
  });

  it("takes names from group headings when there is no name column", () => {
    const r = read([["Date", "Type", "No.", "Due Date", "Open Balance"], ["City Water"], ["2026-02-01", "Bill", "7", "2026-03-01", 70], ["Total for City Water", null, null, null, 70], ["Pipe Supply"], ["2026-02-02", "Bill", "", "", 30], ["2026-02-02", "Bill Payment (Check)", "", "", 30]], "bill");
    expect(r.rows.map((x) => [x.party, x.number, x.due_date, x.amount, x.open])).toEqual([["City Water", "7", "2026-03-01", "70.00", "70.00"], ["Pipe Supply", "", null, "30.00", "30.00"]]);
    expect(r.skipped).toHaveLength(1);
  });

  it("tells the due date and the amount due apart", () => {
    expect(detectArapColumns(["Vendor Name", "Bill #", "Bill Date", "Due", "Total", "Amount Due"])).toEqual({ party: 0, number: 1, doc_date: 2, due_date: 3, amount: 4, open: 5 });
    expect(findArapHeader([["hello"], ["a", "b"]])).toBe(-1);
  });
});
