import { describe, expect, it } from "vitest";
import cases from "../../scripts/db-sim/file-approval-cases.json";
import { isConsolidated, lineProgress, needsReview } from "./bankLines";
import { approvalEvidence, matchSavedLines, placeLines } from "./consolidatedImport";
import { fileApprovalOf, matchBankAccount, type ApprovalCells } from "./fileApproval";
import { sheetCategory } from "./sheetCategories";
import { detectColumns, parseLines, type Cell, type ParsedLine } from "./statementImport";

describe("fileApprovalOf", () => {
  it.each(cases as [ApprovalCells, string | null][])("%j is %s", (cells, expected) => {
    expect(fileApprovalOf(cells)).toBe(expected);
  });
});

describe("status columns in a workbook", () => {
  const read = (rows: Cell[][]) => parseLines(rows, 0, detectColumns(rows[0])).lines;

  it("finds them, and doesn't take the approval date for the transaction date", () => {
    const [l] = read([
      ["Approved Date", "Date", "Description", "Amount", "Transaction Status", "Consolidation Status", "Approval Status", "Review Status", "Processing Status", "Approved By", "Reference", "GL Account"],
      ["2/1/2026", "1/5/2026", "STAPLES", -20, "Consolidated", "Completed", "Approved", "Completed", "Processed", "Dana", "INV-7", "6080"],
    ]);
    expect(l.date).toBe("2026-01-05");
    expect(l.approval).toEqual({
      transaction: "Consolidated", consolidation: "Completed", approval: "Approved", review: "Completed", processing: "Processed",
      approved_by: "Dana", approved_on: "2/1/2026", reference: "INV-7", account: "6080",
    });
    expect(fileApprovalOf(l.approval)).toBe("approved");
  });

  it("adds nothing for an ordinary bank file", () => {
    expect(read([["Date", "Description", "Amount"], ["1/5/2026", "STAPLES", -20]])[0].approval).toBeUndefined();
  });

  it("treats a blank cell in an approval column as not approved", () => {
    const l = read([["Date", "Description", "Amount", "Approved"], ["1/5/2026", "A", -20, true], ["1/6/2026", "B", -20, null], ["1/7/2026", "C", -20, false]]);
    expect(l.map((x) => fileApprovalOf(x.approval))).toEqual(["approved", "pending", "pending"]);
  });

  it("reads 'Needs review?' as the opposite question", () => {
    const l = read([
      ["Date", "Description", "Amount", "Approval", "Review Status", "Needs Review?"],
      ["1/5/2026", "A", -20, "Approved", "Completed", "No"], ["1/6/2026", "B", -20, "Approved", "Completed", "Yes"], ["1/7/2026", "C", -20, "Approved", "Pending", "No"],
    ]);
    expect(l.map((x) => fileApprovalOf(x.approval))).toEqual(["approved", "pending", "pending"]);
  });
});

const line = (p: Partial<ParsedLine> = {}): ParsedLine => ({ row: 2, date: "2026-01-05", description: "FEE", cents: 1200, direction: "out", ...p });
const BANKS = [{ id: "chk", name: "Chase Checking 1234" }, { id: "sav", name: "Savings" }];
const yes = { approval: "Approved" };

describe("bank accounts", () => {
  it("matches a name or the last 4 digits, never a guess", () => {
    expect(matchBankAccount("savings", BANKS)).toBe("sav");
    expect(matchBankAccount("Checking ...1234", BANKS)).toBe("chk");
    expect(matchBankAccount("Checking", BANKS)).toBeNull();
    expect(matchBankAccount("x1234", [...BANKS, { id: "b", name: "Other 1234" }])).toBeNull();
  });

  it("puts each line of a several-bank file in its own bank, and an approved line of an unknown bank in none", () => {
    const placed = placeLines([line({ bank: "Savings", approval: yes }), line({ bank: "x1234", approval: yes }), line({ bank: "Amex", approval: yes }), line({ bank: "Amex" })], BANKS, "sav");
    expect(placed.map((p) => p.bankAccountId)).toEqual(["sav", "chk", null, "sav"]);
  });

  it("uses the chosen bank for a one-bank file", () => {
    expect(placeLines([line({ bank: "Whatever" }), line()], BANKS, "chk").map((p) => p.bankAccountId)).toEqual(["chk", "chk"]);
  });
});

describe("matchSavedLines", () => {
  const print = "2026-01-05|out|1200|fee|1";
  const U = "00000000-0000-0000-0000-00000000000";

  it("finds a line saved with the same bank, or with none", () => {
    const placed = placeLines([line()], BANKS, U + "1");
    expect(matchSavedLines(placed, [{ id: "a", fingerprint: `${U}1:${print}`, bank_account_id: U + "1" }])[0]).toMatchObject({ line: { id: "a" }, otherBank: false });
    expect(matchSavedLines(placed, [{ id: "a", fingerprint: print, bank_account_id: null }])[0]).toMatchObject({ line: { id: "a" } });
    expect(matchSavedLines(placed, [{ id: "a", fingerprint: `${U}2:${print}`, bank_account_id: U + "2" }])[0]).toBeNull();
  });

  it("doesn't add a several-bank file again when it was first imported into one bank", () => {
    const placed = placeLines([line({ bank: "Savings" }), line({ bank: "x1234", description: "OTHER" })], BANKS, null);
    expect(matchSavedLines(placed, [{ id: "a", fingerprint: `${U}1:${print}`, bank_account_id: "chk" }])[0]).toMatchObject({ line: { id: "a" }, otherBank: true });
  });

  it("uses a saved line once", () => {
    const placed = placeLines([line({ bank: "Savings" }), line({ bank: "x1234" })], BANKS, null);
    const m = matchSavedLines(placed, [{ id: "a", fingerprint: print, bank_account_id: "chk" }]);
    expect(m[0]).toBeNull();
    expect(m[1]).toMatchObject({ line: { id: "a" }, otherBank: false });
  });
});

describe("approvalEvidence", () => {
  const file = { importId: "i", fileName: "f.xlsx", severalBanks: false };
  const ev = (sheet: ParsedLine["sheet"]) => approvalEvidence(line({ approval: yes, sheet }), sheetCategory(sheet), file)!;

  it("keeps the file's category, never a guessed one", () => {
    expect(ev({ category: "Meals" })).toMatchObject({ approval: "Approved", category: "Meals", category_name: "Meals", row: 2, import_id: "i" });
    expect(approvalEvidence(line({ approval: yes }), null, file)).not.toHaveProperty("category_name");
    expect(ev({ category: "Utilities", include: "N" })).not.toHaveProperty("category_name");
    expect(ev({ category: "Utilities", include: "N" })).not.toHaveProperty("category");
    expect(ev({ treatment: "Excluded - personal" })).toMatchObject({ category_name: "Owner draw or personal" });
  });

  it("is empty when the file has no status columns", () => {
    expect(approvalEvidence(line(), null, file)).toBeNull();
  });
});

describe("workflow labels", () => {
  it("reads all five from the one status", () => {
    expect(lineProgress({ status: "approved", file_approval: "approved" }).map((x) => x[1])).toEqual(["Consolidated", "Completed", "Approved", "Completed", "Processed"]);
    expect(isConsolidated({ status: "for_review", file_approval: "approved" })).toBe(false);
    expect(isConsolidated({ status: "approved", file_approval: null })).toBe(false);
  });

  it("never lists a line in the books as needing review", () => {
    expect(needsReview({ status: "approved", type: "needs_review" })).toBe(false);
    expect(needsReview({ status: "for_review", type: "expense", file_approval: "pending" })).toBe(true);
    expect(needsReview({ status: "for_review", type: "expense" })).toBe(false);
    expect(needsReview({ type: "needs_review" })).toBe(true);
  });
});
