/**
 * Importing a consolidated workbook: which bank account each line belongs to,
 * which lines are already saved, and what is kept as proof of approval.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Categorized } from "./categorizeRules";
import { coversSeveralBanks, fileApprovalOf, matchBankAccount, type ApprovalCells } from "./fileApproval";
import { fingerprints, type ParsedLine } from "./statementImport";

export interface PlacedLine {
  bankAccountId: string | null;
  fingerprint: string;
  /** The line may already be saved under another bank account, so look there too. */
  anyBank: boolean;
  /** The file covers several bank accounts, so a line saved under another one is a conflict. */
  severalBanks: boolean;
}

/**
 * Bank account and fingerprint of each line. In a file that covers several
 * bank accounts a line goes to the one its own cell names. An approved line
 * whose bank isn't in the books gets none, so it can't be posted to the wrong
 * account. Everything else uses the account chosen in the dialog.
 */
export function placeLines(lines: ParsedLine[], accounts: { id: string; name: string }[], chosen: string | null): PlacedLine[] {
  const several = coversSeveralBanks(lines.map((l) => l.bank));
  const banks = lines.map((l) => {
    if (!several) return chosen;
    return matchBankAccount(l.bank, accounts) ?? (fileApprovalOf(l.approval) === "approved" ? null : chosen);
  });
  // Occurrence numbers are counted per bank account, as when each is imported on its own.
  const keys = new Array<string>(lines.length);
  for (const bank of new Set(banks)) {
    const idx = banks.flatMap((b, i) => (b === bank ? [i] : []));
    fingerprints(idx.map((i) => lines[i])).forEach((k, n) => { keys[idx[n]] = k; });
  }
  return lines.map((l, i) => ({
    bankAccountId: banks[i],
    fingerprint: keys[i],
    anyBank: several || (banks[i] === null && l.approval !== undefined),
    severalBanks: several,
  }));
}

export interface SavedLine {
  id: string;
  fingerprint: string;
  bank_account_id?: string | null;
  status?: string;
}

/**
 * Finds the saved line for each file line, or null when it is new. A saved
 * line is used once. A line saved with another bank account counts only for
 * `anyBank` lines, and only after every exact match has been made.
 */
export function matchSavedLines(placed: PlacedLine[], saved: SavedLine[]): ({ line: SavedLine; otherBank: boolean } | null)[] {
  const byKey = new Map<string, SavedLine[]>();
  for (const s of saved) {
    const raw = s.fingerprint.replace(/^[0-9a-f-]{36}:/, "");
    byKey.set(raw, [...(byKey.get(raw) ?? []), s]);
  }
  const used = new Set<string>();
  const take = (p: PlacedLine, fits: (s: SavedLine) => boolean) => {
    const s = byKey.get(p.fingerprint)?.find((x) => !used.has(x.id) && fits(x));
    if (s) used.add(s.id);
    return s ?? null;
  };
  const found = placed.map((p) => take(p, (s) => !!s.bank_account_id && s.bank_account_id === p.bankAccountId));
  placed.forEach((p, i) => { found[i] ??= take(p, (s) => !s.bank_account_id); });
  return placed.map((p, i) => {
    if (found[i]) return { line: found[i]!, otherBank: false };
    const other = p.anyBank ? take(p, () => true) : null;
    // When no bank account was chosen or named, the saved line's own is the answer, not a conflict.
    return other && { line: other, otherBank: p.severalBanks || p.bankAccountId !== null };
  });
}

/** What is kept with a line as proof: the file's own words, and the category the file (not a rule) gave. */
export function approvalEvidence(
  line: ParsedLine, fromSheet: Categorized | null, file: { importId: string; fileName: string; severalBanks: boolean },
): Record<string, string | number> | null {
  if (!line.approval) return null;
  const outside = fromSheet?.type === "transfer" || fromSheet?.type === "personal";
  // "Not on Schedule C" doesn't say it was an owner draw; only post that when the file does.
  const guessed = fromSheet?.type === "personal" && !/personal|draw|owner/i.test(line.sheet?.treatment ?? "");
  const all: Record<string, string | number | undefined> = {
    ...line.approval,
    category: outside ? undefined : line.sheet?.category?.slice(0, 200),
    bank: file.severalBanks ? line.bank : undefined,
    category_name: guessed ? undefined : fromSheet?.category,
    import_id: file.importId,
    file_name: file.fileName.slice(0, 255),
    row: line.row,
  };
  return Object.fromEntries(Object.entries(all).filter((e): e is [string, string | number] => e[1] !== undefined));
}

export interface ApproveResult { approved: number; skipped: { id: string; reason: string }[] }

/** Posts lines their file approves, in batches. The database checks each one and says why any is left. */
export async function approveImportedLines(db: SupabaseClient, ids: string[], bankAccountId: string | null = null): Promise<ApproveResult> {
  const total: ApproveResult = { approved: 0, skipped: [] };
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.rpc("approve_imported_lines", { p_line_ids: ids.slice(i, i + 200), p_bank_account_id: bankAccountId });
    if (error) throw Object.assign(new Error(error.message), { partial: total });
    const r = data as unknown as ApproveResult;
    total.approved += r.approved;
    total.skipped.push(...r.skipped);
  }
  return total;
}

/** "12: possible duplicate of another line", most common first. */
export function reasonCounts(skipped: { reason: string }[]): [reason: string, count: number][] {
  const n = new Map<string, number>();
  for (const s of skipped) n.set(s.reason, (n.get(s.reason) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]);
}

let installed = false;
/** Whether the database has the consolidated-import update (20270102110000). Screens work without it. */
export async function fileApprovalInstalled(db: SupabaseClient): Promise<boolean> {
  if (!installed) installed = !(await db.from("client_statement_transactions").select("file_approval").limit(1)).error;
  return installed;
}
