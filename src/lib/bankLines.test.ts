import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  accountFingerprint, confidenceLabel, guessPayee, payeeKey, readyToApprove, signedCents, splitProblem, splitTotalCents,
} from "./bankLines";

describe("guessPayee", () => {
  it("drops card and ACH prefixes, reference numbers and dates", () => {
    expect(guessPayee("POS PURCHASE STARBUCKS #1234 SEATTLE WA")).toBe("Starbucks Seattle WA");
    expect(guessPayee("PURCHASE AUTHORIZED ON 03/14 OFFICE DEPOT 00123 CARD 4321")).toBe("Office Depot");
    expect(guessPayee("ACH DEBIT COMCAST CABLE 8774")).toBe("Comcast Cable");
    expect(guessPayee("SQ *BLUE BOTTLE COFFEE")).toBe("Blue Bottle Coffee");
  });
  it("returns null when nothing readable is left", () => {
    expect(guessPayee("CHECK 1042")).toBe("Check");
    expect(guessPayee("#123456 0099")).toBeNull();
  });
  it("never throws and stays within 200 characters", () => {
    fc.assert(fc.property(fc.string({ maxLength: 500 }), (s) => {
      const p = guessPayee(s);
      return p === null || (p.length > 0 && p.length <= 200);
    }));
  });
});

describe("payeeKey (mirrors bank_payee_key in the database)", () => {
  it("ignores case, digits and punctuation", () => {
    expect(payeeKey("Staples", "x")).toBe("staples");
    expect(payeeKey("STAPLES #77", "x")).toBe("staples");
    expect(payeeKey(null, "STAPLES 0042")).toBe("staples");
    expect(payeeKey("  ", "Comcast, Inc.")).toBe("comcast inc");
  });
});

describe("splits", () => {
  const parts = (a: (string | number)[]) => a.map((amount, i) => ({ account_id: `acc${i}`, amount }));
  it("adds parts in cents without floating-point drift", () => {
    expect(splitTotalCents(parts(["0.10", "0.20"]))).toBe(30);
    expect(splitTotalCents(parts([33.33, 33.33, 33.34]))).toBe(10000);
  });
  it("accepts an exact split and explains a wrong one", () => {
    expect(splitProblem(parts(["30.00", 20]), 5000, "bank")).toBeNull();
    expect(splitProblem(parts([30, 10]), 5000, "bank")).toMatch(/short/);
    expect(splitProblem(parts([30, 30]), 5000, "bank")).toMatch(/more than/);
    expect(splitProblem(parts([50]), 5000, "bank")).toMatch(/two parts/);
    expect(splitProblem([{ account_id: "bank", amount: 25 }, { account_id: "x", amount: 25 }], 5000, "bank")).toMatch(/own bank account/);
    expect(splitProblem([{ account_id: "", amount: 25 }, { account_id: "x", amount: 25 }], 5000, "bank")).toMatch(/category/);
    expect(splitProblem(parts([0, 50]), 5000, "bank")).toMatch(/greater than zero/);
  });
  it("any split of a total into whole-cent parts is valid", () => {
    fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 2, maxLength: 20 }), (cents) => {
      const total = cents.reduce((a, b) => a + b, 0);
      return splitProblem(cents.map((c, i) => ({ account_id: `a${i}`, amount: (c / 100).toFixed(2) })), total, "bank") === null;
    }));
  });
});

describe("line helpers", () => {
  it("signs money in and out", () => {
    expect(signedCents({ amount: 12.34, direction: "in" })).toBe(1234);
    expect(signedCents({ amount: 12.34, direction: "out" })).toBe(-1234);
  });
  it("knows when a line can be approved in one click", () => {
    const base = { status: "for_review" as const, bank_account_id: "b", split: null, suggested_account_id: "c" };
    expect(readyToApprove(base)).toBe(true);
    expect(readyToApprove({ ...base, bank_account_id: null })).toBe(false);
    expect(readyToApprove({ ...base, suggested_account_id: null })).toBe(false);
    expect(readyToApprove({ ...base, suggested_account_id: null, split: [{ account_id: "a", amount: 1 }, { account_id: "b", amount: 1 }] })).toBe(true);
    expect(readyToApprove({ ...base, status: "approved" })).toBe(false);
  });
  it("labels confidence; a person's choice has none", () => {
    expect(confidenceLabel("rule", 0.95)).toBe("High");
    expect(confidenceLabel("history", 0.8)).toBe("Medium");
    expect(confidenceLabel("category", 0.6)).toBe("Low");
    expect(confidenceLabel("manual", 1)).toBeNull();
  });
  it("prefixes fingerprints with the bank account", () => {
    expect(accountFingerprint("b1", "f")).toBe("b1:f");
    expect(accountFingerprint(null, "f")).toBe("f");
  });
});
