/**
 * What an imported spreadsheet says about a line's approval.
 *
 * The database decides (file_approval_of in 20270102110000_consolidated_import.sql);
 * this is the same rule for the import preview. Both are tested against
 * scripts/db-sim/file-approval-cases.json.
 */
export type FileApproval = "approved" | "pending" | null;

/** The file's own words, kept with the line as evidence (import_approval). */
export interface ApprovalCells {
  approval?: string;
  consolidation?: string;
  review?: string;
  transaction?: string;
  processing?: string;
  approved_by?: string;
  approved_on?: string;
  reference?: string;
  /** Ledger account the file assigns (number, name or both). */
  account?: string;
}

export const STATUS_KEYS = ["approval", "consolidation", "review", "transaction", "processing"] as const;

const APPROVED = /^(approved( ?(and|[&/,+-]) ?consolidated)?|consolidated ?(and|[&/,+-]) ?approved)$/;
const TICKED = /^(yes|y|true|x|✓|✔|✅)$/;
const DONE = /^(consolidated|completed?|done|processed|posted|cleared|reviewed|reconciled)$/;
const PENDING = /^(pending|unapproved|unreviewed|unverified|rejected|declined|draft|open|incomplete|on hold|hold|in progress|in review|under review|(needs?|for|to) (review|approval)|not [a-z ]+|no)\b/;

const norm = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * "approved" only when the approval column (or, without one, the transaction
 * status) says so and no other status column disagrees. A blank or unknown
 * word in an approval column is "pending". Null when the file says nothing
 * about approval: being in a spreadsheet is not an approval.
 */
export function fileApprovalOf(cells: ApprovalCells | null | undefined): FileApproval {
  if (!cells) return null;
  const present = STATUS_KEYS.filter((k) => cells[k] !== undefined).map((k) => [k, norm(cells[k])] as const);
  if (!present.length) return null;
  const agrees = (v: string) => APPROVED.test(v) || TICKED.test(v) || DONE.test(v);
  const othersAgree = (source: string) => present.every(([k, v]) => k === source || agrees(v));
  if (cells.approval !== undefined) {
    const v = norm(cells.approval);
    return (APPROVED.test(v) || TICKED.test(v)) && othersAgree("approval") ? "approved" : "pending";
  }
  if (cells.transaction !== undefined && APPROVED.test(norm(cells.transaction)) && othersAgree("transaction")) return "approved";
  return present.some(([, v]) => PENDING.test(v)) ? "pending" : null;
}

const cleanName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** The bank account in the books a file's bank cell names: same name, or the only one ending in the same 4 digits. */
export function matchBankAccount(cell: string | undefined, accounts: { id: string; name: string }[]): string | null {
  const text = cleanName(cell ?? "");
  if (!text) return null;
  const same = accounts.filter((a) => cleanName(a.name) === text);
  if (same.length) return same.length === 1 ? same[0].id : null;
  const last4 = /(\d{4})$/.exec(text)?.[1];
  const byDigits = last4 ? accounts.filter((a) => cleanName(a.name).endsWith(last4)) : [];
  return byDigits.length === 1 ? byDigits[0].id : null;
}

/** True when a file's bank cells name more than one account. */
export const coversSeveralBanks = (cells: (string | undefined)[]) =>
  new Set(cells.map((c) => cleanName(c ?? "")).filter(Boolean)).size > 1;
