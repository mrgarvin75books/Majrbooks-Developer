import { describe, expect, it } from "vitest";
import { buttonState, matchesFilter, needsBookkeeping, statusLabel, type BooksStatus } from "./majrBooksStatus";

const added: BooksStatus = { status: "added", client_id: "c1", profile_url: "https://majrbooks.com/sso#to=%2Fclient%2Fc1", last_synced_at: null };
const failed: BooksStatus = { status: "failed", last_error: "internal_error", last_attempt_at: "2026-12-15T00:00:00Z" };
const notAdded: BooksStatus = { status: "not_added" };

describe("MAJR Pro kit: Add to MAJR Books", () => {
  it("offers the button only for bookkeeping services", () => {
    expect(needsBookkeeping("bookkeeping")).toBe(true);
    expect(needsBookkeeping("tax_and_bookkeeping")).toBe(true);
    for (const s of ["tax_preparation", "tax_advisory", "other", null, undefined]) expect(needsBookkeeping(s)).toBe(false);
  });

  it("walks through the button states", () => {
    expect(buttonState({ service: "bookkeeping", books: notAdded })).toBe("add");
    expect(buttonState({ service: "bookkeeping", books: null })).toBe("add");
    expect(buttonState({ service: "bookkeeping", books: notAdded, inFlight: true })).toBe("adding");
    expect(buttonState({ service: "bookkeeping", books: added, justAdded: true })).toBe("added");
    expect(buttonState({ service: "bookkeeping", books: added })).toBe("view");
    expect(buttonState({ service: "bookkeeping", books: failed })).toBe("retry");
    expect(buttonState({ service: "tax_preparation", books: notAdded })).toBe("hidden");
    // A connected client keeps "View" even if its service changes later.
    expect(buttonState({ service: "tax_preparation", books: added })).toBe("view");
  });

  it("labels the status column and filters the list", () => {
    expect(statusLabel("bookkeeping", added)).toBe("Added");
    expect(statusLabel("bookkeeping", failed)).toBe("Sync failed");
    expect(statusLabel("bookkeeping", { status: "not_added", pending_confirmation: true })).toBe("Awaiting confirmation");
    expect(statusLabel("tax_advisory", notAdded)).toBe("—");
    expect(matchesFilter("bookkeeping_required", "tax_and_bookkeeping", null)).toBe(true);
    expect(matchesFilter("bookkeeping_required", "tax_preparation", null)).toBe(false);
    expect(matchesFilter("added", "bookkeeping", added)).toBe(true);
    expect(matchesFilter("not_added", "bookkeeping", notAdded)).toBe(true);
    expect(matchesFilter("not_added", "bookkeeping", failed)).toBe(true);
    expect(matchesFilter("not_added", "tax_preparation", notAdded)).toBe(false);
    expect(matchesFilter("failed", "bookkeeping", failed)).toBe(true);
    expect(matchesFilter("failed", "bookkeeping", added)).toBe(false);
  });
});
