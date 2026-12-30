/**
 * Approving many lines under review at once, category by category. Posting and
 * its checks stay in the database (approve_bank_lines); this only groups the
 * lines and sends them in batches.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { signedCents, type BankLine } from "./bankLines";
import type { ApproveResult } from "./consolidatedImport";
import type { Cents } from "./money";

export type BulkLine = Pick<BankLine,
  "id" | "txn_date" | "description" | "payee" | "amount" | "direction" | "bank_account_id" | "suggested_account_id" |
  "suggestion_source" | "suggestion_confidence" | "split" | "file_approval">;

export interface BulkGroup {
  /** Ledger account, or "split". */
  key: string;
  lines: BulkLine[];
  inCents: Cents;
  outCents: Cents;
}

export interface BulkGroups {
  groups: BulkGroup[];
  noCategory: number;
  /** The imported file says these aren't approved yet, so they are only approved one at a time. */
  pendingInFile: number;
}

export function groupForBulk(lines: BulkLine[]): BulkGroups {
  const byKey = new Map<string, BulkGroup>();
  let noCategory = 0, pendingInFile = 0;
  for (const l of lines) {
    if (l.file_approval === "pending") { pendingInFile++; continue; }
    const key = l.split && l.split.length >= 2 ? "split" : l.suggested_account_id;
    if (!key) { noCategory++; continue; }
    let g = byKey.get(key);
    if (!g) byKey.set(key, g = { key, lines: [], inCents: 0, outCents: 0 });
    g.lines.push(l);
    const c = signedCents(l);
    if (c >= 0) g.inCents += c; else g.outCents -= c;
  }
  return { groups: [...byKey.values()].sort((a, b) => b.lines.length - a.lines.length || a.key.localeCompare(b.key)), noCategory, pendingInFile };
}

const BATCH = 100;

/**
 * Approves lines with their own categories. `bankAccountId` is used only for
 * lines that have no bank account. A line the books refuse (e.g. a closed
 * period) fails its whole batch, so that batch is halved until only that line
 * is left out, with the reason. Any other error stops the run; what was already
 * posted is on the error's `partial`.
 */
export async function approveInBatches(
  db: SupabaseClient, ids: string[], bankAccountId: string | null, onProgress?: (done: number) => void,
): Promise<ApproveResult> {
  const total: ApproveResult = { approved: 0, skipped: [] };
  let done = 0;
  const run = async (batch: string[]): Promise<void> => {
    const { data, error } = await db.rpc("approve_bank_lines", { p_line_ids: batch, p_account_id: null, p_bank_account_id: bankAccountId });
    if (error) {
      // P0001: refused by a rule. 57014: the batch took too long.
      const splittable = error.code === "P0001" || error.code === "57014";
      if (splittable && batch.length > 1) {
        const half = Math.ceil(batch.length / 2);
        await run(batch.slice(0, half));
        await run(batch.slice(half));
        return;
      }
      if (error.code !== "P0001") throw Object.assign(new Error(error.message), { partial: total });
      total.skipped.push({ id: batch[0], reason: error.message.replace(/^[A-Z_]+: /, "") });
    } else {
      const r = data as unknown as ApproveResult;
      total.approved += r.approved;
      total.skipped.push(...r.skipped);
    }
    done += batch.length;
    onProgress?.(done);
  };
  for (let i = 0; i < ids.length; i += BATCH) await run(ids.slice(i, i + BATCH));
  return total;
}
