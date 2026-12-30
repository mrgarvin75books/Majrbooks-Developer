import { beforeEach, describe, expect, it, vi } from "vitest";
import { accountLabel, bankStatus, clearPending, readPending, savePending, suggestedStart } from "./bankConnections";

describe("bank connections", () => {
  it("says in words what state a connection is in", () => {
    const t = (status: never, attention: never = null as never) => bankStatus({ status, attention }).text;
    expect([t("active" as never), t("attention" as never, "login_required" as never), t("attention" as never, "expiring" as never), t("attention" as never, "error" as never), t("requested" as never), t("disconnected" as never)])
      .toEqual(["Connected", "Sign-in needed", "Expires soon", "Not updating", "Waiting for client", "Disconnected"]);
  });
  it("starts right after what the books already hold", () => {
    const l = (next_date: string | null) => ({ id: "1", name: "Checking", class: "asset" as const, next_date });
    expect(suggestedStart(l("2026-11-01"), "2026-01-05", "2026-12-30")).toBe("2026-11-01");
    expect(suggestedStart(l("2026-12-31"), "2026-01-05", "2026-12-30")).toBe("2026-12-30");
    expect(suggestedStart(l(null), "2026-01-05", "2026-12-30")).toBe("2026-01-05");
    expect(suggestedStart(undefined, null, "2026-12-30")).toBe("2026-12-30");
  });
  it("names accounts by their last digits only", () => { expect([accountLabel({ name: "Checking", mask: "0000" }), accountLabel({ name: "Cash", mask: null })]).toEqual(["Checking ····0000", "Cash"]); });
});

describe("returning from the bank's site", () => {
  beforeEach(() => {
    const kept = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  });
  it("remembers which connection was being made, and ignores junk", () => {
    savePending({ connectionId: "c", token: "t", again: false });
    expect(readPending()).toEqual({ connectionId: "c", token: "t", again: false });
    clearPending(); expect(readPending()).toBeNull();
    sessionStorage.setItem("majr.bank-link", "{bad"); expect(readPending()).toBeNull();
  });
});
