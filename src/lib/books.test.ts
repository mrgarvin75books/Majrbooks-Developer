import { describe, expect, it } from "vitest";
import { booksKey, canKeepBooksRole, sortAccounts, suggestAccountNumber } from "./books";
import { csvCell, toCsv } from "./csv";

describe("csv", () => {
  it("quotes commas, quotes and newlines", () => {
    expect(csvCell('Smith, "Bob"')).toBe('"Smith, ""Bob"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell("plain")).toBe("plain");
  });
  it("neutralises spreadsheet formulas in text", () => {
    expect(csvCell("=HYPERLINK(\"http://x\")")).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(csvCell("+1+2")).toBe("\"'+1+2\"");
    expect(csvCell("@SUM(A1)")).toBe("\"'@SUM(A1)\"");
    expect(csvCell("-cmd")).toBe("\"'-cmd\"");
  });
  it("keeps numbers numeric, including negatives", () => {
    expect(csvCell(-12.5)).toBe("-12.5");
    expect(csvCell(0)).toBe("0");
    expect(csvCell(null)).toBe("");
    expect(csvCell(Number.NaN)).toBe("");
  });
  it("joins rows with CRLF", () => {
    expect(toCsv([["a", 1], ["b", 2]])).toBe("a,1\r\nb,2");
  });
});

describe("books helpers", () => {
  it("only owners, admins and accountants keep books", () => {
    expect(["owner", "admin", "accountant"].every(canKeepBooksRole)).toBe(true);
    expect(canKeepBooksRole("staff")).toBe(false);
    expect(canKeepBooksRole(null)).toBe(false);
  });
  it("remembers client books by client until they exist", () => {
    expect(booksKey({ kind: "client", client_id: "c1", business_id: null })).toBe("client:c1");
    expect(booksKey({ kind: "client", client_id: "c1", business_id: "b1" })).toBe("client:c1");
    expect(booksKey({ kind: "firm", client_id: null, business_id: "b0" })).toBe("business:b0");
  });
  it("sorts by class, then number numerically, then name", () => {
    const rows = [
      { account_class: "expense", account_number: "6010", name: "Bank Charges" },
      { account_class: "asset", account_number: "1200", name: "AR" },
      { account_class: "asset", account_number: "1050", name: "UF" },
      { account_class: "asset", account_number: null, name: "No number" },
      { account_class: "income", account_number: "4000", name: "Sales" },
      { account_class: null, account_number: "1", name: "Unclassified" },
    ];
    expect(sortAccounts(rows).map((r) => r.name)).toEqual(["UF", "AR", "No number", "Sales", "Bank Charges", "Unclassified"]);
  });
  it("suggests the next free number in the class range", () => {
    expect(suggestAccountNumber("expense", ["6000", "6010"])).toBe("6020");
    expect(suggestAccountNumber("asset", [])).toBe("1000");
    const allTens = Array.from({ length: 100 }, (_, i) => String(2000 + i * 10));
    expect(suggestAccountNumber("liability", allTens)).toBe("2001");
  });
});
