/** Bank connections: types and wording shared by the staff page and the client portal. */

export type BankStatus = "requested" | "active" | "attention" | "disconnected" | "declined" | "cancelled";
export type BankAttention = "login_required" | "expiring" | "error" | null;

export interface MyBankConnection {
  id: string; status: BankStatus; attention: BankAttention; message: string | null; firm: string; client: string; institution: string | null;
  requested_at: string; connected_at: string | null; last_synced_at: string | null; ended_at: string | null; new_accounts: boolean; sandbox: boolean;
  consent: { version: string; wording: string; accepted_at: string | null };
  accounts: { name: string; mask: string | null; subtype: string | null }[];
}
export interface BankAccountRow {
  id: string; name: string; mask: string | null; type: string; subtype: string | null; currency: string | null; balance: number | null; balance_at: string | null;
  shared: boolean; usable: boolean; ledger_account_id: string | null; ledger_account: string | null; import_from: string | null; waiting: number; added: number; first_date: string | null;
}
export interface BankConnection {
  id: string; status: BankStatus; attention: BankAttention; institution: string | null; days_requested: number; message: string | null; requested_at: string;
  connected_at: string | null; ended_at: string | null; last_synced_at: string | null; last_error: string | null; sandbox: boolean; consent_at: string | null; accounts: BankAccountRow[];
}
export interface BankReviewRow {
  id: string; kind: "duplicate" | "changed" | "removed"; account: string; mask: string | null; date: string; direction: "in" | "out"; amount: number; description: string;
  before: { amount: number; direction: "in" | "out" } | null; line: { date: string; description: string; amount: number; status: string } | null;
}
export interface LedgerChoice { id: string; name: string; class: "asset" | "liability"; next_date: string | null }
export interface BankConnectionList { enabled: boolean; can_edit: boolean; client: boolean; has_portal: boolean; connections: BankConnection[]; ledger_accounts: LedgerChoice[]; review: BankReviewRow[] }

export const isLive = (s: BankStatus) => s === "active" || s === "attention";

/** Status as words and an alert level; color is never the only sign. */
export function bankStatus(c: Pick<BankConnection, "status" | "attention">): { text: string; tone: "good" | "attention" | "warning" | "none" } {
  switch (c.status) {
    case "active": return { text: "Connected", tone: "good" };
    case "attention": return c.attention === "login_required" ? { text: "Sign-in needed", tone: "warning" } : c.attention === "expiring" ? { text: "Expires soon", tone: "attention" } : { text: "Not updating", tone: "warning" };
    case "requested": return { text: "Waiting for client", tone: "attention" };
    case "declined": return { text: "Client said no", tone: "none" };
    case "cancelled": return { text: "Request withdrawn", tone: "none" };
    default: return { text: "Disconnected", tone: "none" };
  }
}

export const accountLabel = (a: { name: string; mask: string | null }) => (a.mask ? `${a.name} ····${a.mask}` : a.name);

/** The first day to bring in: right after what the books already hold, or the oldest the bank sent. */
export const suggestedStart = (ledger: LedgerChoice | undefined, firstDate: string | null, today: string) =>
  ledger?.next_date ? (ledger.next_date > today ? today : ledger.next_date) : firstDate ?? today;

/** What to keep while the client is away at their bank's own site. */
export interface PendingLink { connectionId: string; token: string; again: boolean }
const PENDING = "majr.bank-link";
export const savePending = (p: PendingLink) => sessionStorage.setItem(PENDING, JSON.stringify(p));
export const clearPending = () => sessionStorage.removeItem(PENDING);
export function readPending(): PendingLink | null {
  try {
    const p = JSON.parse(sessionStorage.getItem(PENDING) ?? "null");
    return p && typeof p.connectionId === "string" && typeof p.token === "string" ? { connectionId: p.connectionId, token: p.token, again: p.again === true } : null;
  } catch { return null; }
}
