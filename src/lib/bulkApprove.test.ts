import { describe, expect, it, vi } from "vitest";
import { approveInBatches, groupForBulk, setBankInBatches, type BulkLine } from "./bulkApprove";

const line = (id: string, over: Partial<BulkLine> = {}): BulkLine => ({
  id, txn_date: "2025-12-29", description: id, payee: null, amount: 10, direction: "out", bank_account_id: null,
  suggested_account_id: "fuel", suggestion_source: "category", suggestion_confidence: 0.6, split: null, file_approval: null, ...over,
});

describe("groupForBulk", () => {
  it("groups by category with totals, largest first", () => {
    const { groups } = groupForBulk([line("a", { suggested_account_id: "sales", direction: "in", amount: 197 }), line("b", { amount: 1.38 }), line("c", { amount: 3.41 }), line("d", { direction: "in", amount: 2 })]);
    expect(groups.map((g) => [g.key, g.lines.length, g.inCents, g.outCents])).toEqual([["fuel", 3, 200, 479], ["sales", 1, 19700, 0]]);
  });
  it("leaves out lines with no category and lines the file says are pending", () => {
    const r = groupForBulk([line("a", { suggested_account_id: null }), line("b", { file_approval: "pending" }), line("c", { file_approval: "approved" })]);
    expect([r.noCategory, r.pendingInFile, r.groups[0].lines.map((l) => l.id)]).toEqual([1, 1, ["c"]]);
  });
  it("keeps split lines in their own group", () => {
    expect(groupForBulk([line("a", { split: [{ account_id: "x", amount: 4 }, { account_id: "y", amount: 6 }] })]).groups[0].key).toBe("split");
  });
});

describe("groupForBulk for every line", () => {
  it("also lists lines with no category and pending ones", () => {
    const r = groupForBulk([line("a", { suggested_account_id: null }), line("b", { file_approval: "pending" })], true);
    expect([r.groups.map((g) => g.key).sort(), r.noCategory, r.pendingInFile]).toEqual([["fuel", "none"], 0, 0]);
  });
});

describe("setBankInBatches", () => {
  it("changes only lines under review and reports the rest", async () => {
    const eq = vi.fn();
    const update = vi.fn(() => ({ in: (_: string, batch: string[]) => ({ eq: (...a: unknown[]) => { eq(...a); return { select: async () => ({ data: batch.filter((id) => id !== "b").map((id) => ({ id })), error: null }) }; } }) }));
    const r = await setBankInBatches({ from: () => ({ update }) } as unknown as Parameters<typeof setBankInBatches>[0], ["a", "b", "c"], "boa");
    expect(r).toEqual({ changed: 2, skipped: [{ id: "b", reason: "no longer under review" }] });
    expect(update).toHaveBeenCalledWith({ bank_account_id: "boa" });
    expect(eq).toHaveBeenCalledWith("status", "for_review");
  });
});

describe("approveInBatches", () => {
  const ids = Array.from({ length: 250 }, (_, i) => `l${i}`);
  const db = (fn: (ids: string[]) => { code: string; message: string } | null) => {
    const rpc = vi.fn(async (_: string, a: { p_line_ids: string[]; p_bank_account_id: string | null }) => {
      const error = fn(a.p_line_ids);
      return error ? { data: null, error } : { data: { approved: a.p_line_ids.length, skipped: [] }, error: null };
    });
    return { rpc } as unknown as Parameters<typeof approveInBatches>[0] & { rpc: typeof rpc };
  };
  it("sends every line once, with the chosen bank account", async () => {
    const d = db(() => null), seen: number[] = [];
    expect(await approveInBatches(d, ids, "boa", (n) => seen.push(n))).toEqual({ changed: 250, skipped: [] });
    expect(seen).toEqual([100, 200, 250]);
    expect(d.rpc.mock.calls.every(([name, a]) => name === "approve_bank_lines" && a.p_bank_account_id === "boa")).toBe(true);
  });
  it("one refused line doesn't stop the others", async () => {
    const r = await approveInBatches(db((x) => (x.includes("l37") ? { code: "P0001", message: "PERIOD_CLOSED: the period is closed" } : null)), ids, null);
    expect(r).toEqual({ changed: 249, skipped: [{ id: "l37", reason: "the period is closed" }] });
  });
  it("stops on any other error and says what was posted", async () => {
    await expect(approveInBatches(db((x) => (x.includes("l150") ? { code: "42501", message: "no access" } : null)), ids, null))
      .rejects.toMatchObject({ message: "no access", partial: { changed: 100 } });
  });
});
