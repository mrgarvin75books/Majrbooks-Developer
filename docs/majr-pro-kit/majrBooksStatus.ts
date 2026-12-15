/**
 * MAJR Pro: "Add to MAJR Books" — shared, framework-free logic.
 * Copy into MAJR Pro (e.g. src/lib/majrBooksStatus.ts). Used by the button,
 * the client list column and its filters. No secrets, safe in the browser.
 */

export const SERVICE_TYPES = [
  "tax_preparation",
  "bookkeeping",
  "tax_and_bookkeeping",
  "tax_advisory",
  "other",
] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];

export const SERVICE_TYPE_LABELS: Record<ServiceType, string> = {
  tax_preparation: "Tax Preparation",
  bookkeeping: "Bookkeeping",
  tax_and_bookkeeping: "Tax Preparation + Bookkeeping",
  tax_advisory: "Tax Advisory",
  other: "Other Services",
};

/** Clients with these services get the "+ Add to MAJR Books" button. */
export function needsBookkeeping(service: string | null | undefined): boolean {
  return service === "bookkeeping" || service === "tax_and_bookkeeping";
}

/** What MAJR Books' partner-client-status says about one client. */
export type BooksStatus =
  | { status: "added"; client_id: string; profile_url: string; last_synced_at: string | null }
  | { status: "failed"; last_error: string | null; last_attempt_at: string }
  | { status: "not_added"; pending_confirmation?: boolean; last_attempt_at?: string | null };

/**
 * The button's four states (brief §6), plus "retry" after a failure.
 *   add      "+ Add to MAJR Books"       not added yet
 *   adding   "Adding..."                 request in flight
 *   added    "Added to MAJR Books ✓"     just added in this session
 *   view     "View in MAJR Books"        already connected (or after "added")
 *   retry    "Retry Add to MAJR Books"   the last attempt failed
 *   hidden   no button: client doesn't need bookkeeping and isn't connected
 */
export type ButtonState = "add" | "adding" | "added" | "view" | "retry" | "hidden";

export function buttonState(args: {
  service: string | null | undefined;
  books: BooksStatus | null | undefined;
  inFlight?: boolean;
  justAdded?: boolean;
}): ButtonState {
  if (args.inFlight) return "adding";
  if (args.justAdded) return "added";
  if (args.books?.status === "added") return "view";
  if (!needsBookkeeping(args.service)) return "hidden";
  if (args.books?.status === "failed") return "retry";
  return "add";
}

export const BUTTON_LABELS: Record<Exclude<ButtonState, "hidden">, string> = {
  add: "+ Add to MAJR Books",
  adding: "Adding...",
  added: "Added to MAJR Books ✓",
  view: "View in MAJR Books",
  retry: "Retry Add to MAJR Books",
};

/** "MAJR Books Status" column text. */
export function statusLabel(service: string | null | undefined, books: BooksStatus | null | undefined): string {
  if (books?.status === "added") return "Added";
  if (books?.status === "failed") return "Sync failed";
  if (!needsBookkeeping(service)) return "—";
  if (books?.status === "not_added" && books.pending_confirmation) return "Awaiting confirmation";
  return "Not added";
}

/** Client list filters (brief §8). */
export type BooksFilter = "all" | "bookkeeping_required" | "added" | "not_added" | "failed";

export const FILTER_LABELS: Record<BooksFilter, string> = {
  all: "All clients",
  bookkeeping_required: "Bookkeeping Required",
  added: "Already Added to MAJR Books",
  not_added: "Not Yet Added to MAJR Books",
  failed: "Synchronization Failed",
};

export function matchesFilter(
  filter: BooksFilter,
  service: string | null | undefined,
  books: BooksStatus | null | undefined,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "bookkeeping_required":
      return needsBookkeeping(service);
    case "added":
      return books?.status === "added";
    case "not_added":
      return needsBookkeeping(service) && books?.status !== "added";
    case "failed":
      return books?.status === "failed";
  }
}

/** Friendly text for MAJR Books error codes. */
export function errorMessage(code: string | null | undefined): string {
  switch (code) {
    case "not_eligible":
      return "Only clients with Bookkeeping services can be added to MAJR Books.";
    case "integration_disabled":
      return "Your firm's MAJR Books connection is turned off. Contact your MAJR Books administrator.";
    case "integration_not_configured":
      return "The MAJR Books connection isn't set up yet.";
    case "conflict":
      return "That MAJR Books client is already linked to a different MAJR Pro client.";
    case "not_found":
      return "That MAJR Books client wasn't found in your firm.";
    case "invalid_request":
      return "Some client details are missing or invalid. Check the client profile and try again.";
    default:
      return "We couldn't add this client to MAJR Books. Please try again.";
  }
}

export const WARNING_MESSAGES: Record<string, string> = {
  assigned_staff_not_in_firm:
    "The assigned staff member doesn't have a MAJR Books login in your firm yet, so the client was left unassigned there.",
  tax_id_not_synced: "The EIN / Tax ID was not sent: your firm hasn't enabled tax ID transfer to MAJR Books.",
};
