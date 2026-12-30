/**
 * Bank lines under review in a client's books (accounting step B). Posting,
 * permissions and validation live in the database
 * (20261218100000_bank_line_posting.sql); these helpers only describe them
 * for the screens.
 */
import type { FileApproval } from "./fileApproval";
import { parseMoney, toCents, type Cents } from "./money";

export type BankLineStatus = "for_review" | "approved" | "excluded" | "matched";
export type SuggestionSource = "rule" | "history" | "category" | "manual" | "ai";

export interface SplitPart {
  account_id: string;
  amount: number | string;
  memo?: string | null;
}

export interface BankLine {
  id: string;
  client_id: string;
  business_id: string | null;
  import_id: string | null;
  txn_date: string;
  description: string;
  payee: string | null;
  amount: number;
  direction: "in" | "out";
  category: string;
  notes: string;
  status: BankLineStatus;
  bank_account_id: string | null;
  account_id: string | null;
  suggested_account_id: string | null;
  suggestion_source: SuggestionSource | null;
  suggestion_confidence: number | null;
  split: SplitPart[] | null;
  journal_entry_id: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  exclude_reason: string | null;
  /** What the imported file says about approval (worked out by the database). Missing until that update is installed. */
  file_approval?: FileApproval;
  created_at: string;
}

export const BANK_LINE_COLUMNS =
  "id, client_id, business_id, import_id, txn_date, description, payee, amount, direction, category, notes, status, " +
  "bank_account_id, account_id, suggested_account_id, suggestion_source, suggestion_confidence, split, journal_entry_id, " +
  "reviewed_by, reviewed_at, exclude_reason, created_at";

export const STATUS_LABELS: Record<BankLineStatus, string> = {
  for_review: "For review",
  approved: "Approved",
  matched: "Matched",
  excluded: "Excluded",
};

type Workflow = { status?: BankLineStatus; file_approval?: FileApproval };

/** In the books because the consolidated file it came from says it was approved. */
export const isConsolidated = (l: Workflow) =>
  (l.status === "approved" || l.status === "matched") && l.file_approval === "approved";

/**
 * Still waiting for a person: no category yet, or the imported file says it
 * isn't approved. Same rule as the firm dashboard. `status` is missing on
 * databases from before bank-line review.
 */
export const needsReview = (l: Workflow & { type: string }) =>
  (l.status ?? "for_review") === "for_review" && (l.type === "needs_review" || l.file_approval === "pending");

/**
 * Where a line is in Import -> Validation -> Consolidated -> Approved -> Completed.
 * All five are read from the line's one status, so they can't disagree.
 */
export function lineProgress(l: Workflow): [label: string, value: string][] {
  const posted = l.status === "approved" || l.status === "matched";
  if (l.status === "excluded") {
    return [["Transaction", "Excluded"], ["Consolidation", "Not applicable"], ["Approval", "Not applicable"], ["Review", "Completed"], ["Processing", "Not posted"]];
  }
  return [
    ["Transaction", isConsolidated(l) ? "Consolidated" : posted ? STATUS_LABELS[l.status!] : "For review"],
    ["Consolidation", isConsolidated(l) ? "Completed" : posted ? "Not from a consolidated file" : "Not completed"],
    ["Approval", posted ? "Approved" : l.file_approval === "approved" ? "Approved in the file, not posted yet" : "Pending"],
    ["Review", posted ? "Completed" : "Needs review"],
    ["Processing", posted ? "Processed" : "Not posted"],
  ];
}

export const SOURCE_LABELS: Record<SuggestionSource, string> = {
  rule: "Rule",
  history: "Same payee as before",
  category: "From import category",
  manual: "Chosen by a person",
  ai: "AI suggestion",
};

/** How sure a suggestion is, in words. A person's own choice isn't a guess. */
export function confidenceLabel(source: SuggestionSource | null, confidence: number | null): string | null {
  if (!source || source === "manual") return null;
  const c = confidence ?? 0;
  return c >= 0.9 ? "High" : c >= 0.75 ? "Medium" : "Low";
}

/** Signed cents: money in is positive, money out negative. */
export function signedCents(line: Pick<BankLine, "amount" | "direction">): Cents {
  const c = toCents(line.amount);
  return line.direction === "in" ? c : -c;
}

/** The category a line will post with if approved now (its split, else its suggestion). */
export function pendingCategory(line: Pick<BankLine, "split" | "suggested_account_id">): "split" | string | null {
  if (line.split && line.split.length >= 2) return "split";
  return line.suggested_account_id;
}

/** True when approving the line right now would post it without asking anything more. */
export function readyToApprove(line: Pick<BankLine, "status" | "bank_account_id" | "split" | "suggested_account_id">): boolean {
  return line.status === "for_review" && !!line.bank_account_id && pendingCategory(line) !== null;
}

/** Sum of the split parts in cents, ignoring parts whose amount can't be read. */
export function splitTotalCents(parts: Pick<SplitPart, "amount">[]): Cents {
  return parts.reduce<Cents>((sum, p) => sum + (parseMoney(String(p.amount ?? "")) ?? 0), 0);
}

/**
 * Checks a split the way the database will (>= 2 parts, each > 0, all with an
 * account, summing to the line). Returns a message, or null when it's valid.
 */
export function splitProblem(parts: SplitPart[], lineCents: Cents, bankAccountId: string | null): string | null {
  if (parts.length < 2) return "A split needs at least two parts.";
  for (const p of parts) {
    if (!p.account_id) return "Choose a category for every part.";
    if (p.account_id === bankAccountId) return "A part can't use the line's own bank account.";
    const c = parseMoney(String(p.amount ?? ""));
    if (c === null || c <= 0) return "Every part needs an amount greater than zero.";
  }
  const diff = lineCents - splitTotalCents(parts);
  if (diff !== 0) return diff > 0 ? "The parts are short of the line amount." : "The parts are more than the line amount.";
  return null;
}

const PREFIXES = [
  /^(pos|debit card|check ?card|visa|mc) (purchase|debit|pmt|payment)\b/,
  /^purchase authorized on \d{1,2}\/\d{1,2}\b/,
  /^(recurring )?(debit card|card) purchase\b/,
  /^(ach|electronic|online|web) (debit|credit|pmt|payment|withdrawal|deposit)\b/,
  /^(ach|pos|dbt|ppd|ccd|web|tel)\b/,
  /^(sq|tst|sp|py|pp|in|dd|ck) ?\*/,
  /^paypal ?\*/,
];

/**
 * A readable payee from a bank description, without AI: drops card and ACH
 * prefixes, reference numbers, dates and card digits, and title-cases what's
 * left ("POS PURCHASE STARBUCKS #1234 SEATTLE WA" -> "Starbucks Seattle WA").
 * Returns null when nothing readable is left.
 */
export function guessPayee(description: string): string | null {
  let d = description.toLowerCase().replace(/\s+/g, " ").trim();
  for (let changed = true; changed; ) {
    changed = false;
    for (const re of PREFIXES) {
      const next = d.replace(re, "").replace(/^[\s:*#-]+/, "");
      if (next !== d) { d = next; changed = true; }
    }
  }
  d = d
    .replace(/\b(card|acct|account|ref|id|conf|trace|ppd id|web id)[ :#]*[x*\d-]{3,}\b/g, " ")
    .replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, " ")
    .replace(/[#*]\s*\d+/g, " ")
    .replace(/\b[x*]{2,}\d*\b/g, " ")
    .replace(/\b\d{4,}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!/[a-z]{2}/.test(d)) return null;
  const words = d.split(" ").slice(0, 6);
  return words
    .map((w) => (/^[a-z]{2}$/.test(w) && words.indexOf(w) === words.length - 1 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ")
    .slice(0, 200);
}

/** Same key the database uses to learn from earlier approvals (bank_payee_key). */
export function payeeKey(payee: string | null, description: string): string | null {
  const base = (payee && payee.trim() ? payee : description ?? "").toLowerCase();
  const k = base.replace(/[^a-z]+/g, " ").trim();
  return k || null;
}

/** Fingerprints of lines imported into a bank account are prefixed with it, so the same line in two accounts isn't a duplicate. */
export function accountFingerprint(bankAccountId: string | null, fingerprint: string): string {
  return bankAccountId ? `${bankAccountId}:${fingerprint}` : fingerprint;
}
