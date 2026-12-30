// Brings one connection up to date. Everything is fetched first and saved in
// one database step, so an interrupted sync leaves nothing half done.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { accountRow, callPlaid, PlaidError, type PlaidSetup, transactionRow } from "./client.ts";
import { openToken } from "./crypto.ts";

export interface Secret { status: string; days: number; client_name: string; consent: boolean; token: string | null; cursor: string | null }

/** Calls a database function meant only for server code. */
export async function rpc<T>(admin: SupabaseClient, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await admin.rpc(name, args);
  if (error) throw new DbError(error.message);
  return data as T;
}
export class DbError extends Error {}

const LOGIN = ["ITEM_LOGIN_REQUIRED", "ACCESS_NOT_GRANTED", "NO_ACCOUNTS"];
const LIMIT = 100; // pages of 500

export async function syncConnection(admin: SupabaseClient, plaid: PlaidSetup, id: string): Promise<{ received: number; added: number; stale: boolean }> {
  const secret = await rpc<Secret | null>(admin, "_bank_secret", { p_connection_id: id });
  if (!secret?.token) throw new DbError("NOT_CONNECTED: this bank is not connected");
  const access_token = await openToken(secret.token, id, plaid.tokenKey);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const changed = new Map<string, ReturnType<typeof transactionRow>>(), removed = new Set<string>();
        let accounts: ReturnType<typeof accountRow>[] = [], cursor = secret.cursor, more = true;
        for (let page = 0; more; page++) {
          if (page >= LIMIT) throw new Error("Too many pages in one bank sync");
          const from = cursor;
          const d = await callPlaid("transactions/sync", () => plaid.api.transactions.sync({ access_token, count: 500, ...(from ? { cursor: from } : {}) }));
          for (const t of [...d.added, ...d.modified]) if (!t.pending) { changed.set(t.transaction_id, transactionRow(t)); removed.delete(t.transaction_id); }
          for (const t of d.removed) { changed.delete(t.transaction_id); removed.add(t.transaction_id); }
          if (d.accounts?.length) accounts = d.accounts.map(accountRow);
          cursor = d.next_cursor || null; more = d.has_more;
        }
        return { received: 0, added: 0, ...await rpc<{ stale: boolean; received?: number; added?: number }>(admin, "_bank_apply_sync", {
          p_connection_id: id, p_cursor: secret.cursor, p_next_cursor: cursor, p_accounts: accounts, p_changed: [...changed.values()], p_removed: [...removed],
        }) };
      } catch (error) {
        // The list changed while we were reading it: start again from the same place.
        if (error instanceof PlaidError && error.code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < 3) continue;
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof PlaidError && LOGIN.includes(error.code)) await rpc(admin, "_bank_attention", { p_connection_id: id, p_attention: "login_required", p_error: error.code });
    throw error;
  }
}

/** Revokes access at Plaid, then removes the token and unused data here. */
export async function disconnect(admin: SupabaseClient, plaid: PlaidSetup, id: string, userId: string | null, reason: string): Promise<void> {
  const secret = await rpc<Secret | null>(admin, "_bank_secret", { p_connection_id: id });
  if (secret?.token) {
    const access_token = await openToken(secret.token, id, plaid.tokenKey);
    try {
      await callPlaid("item/remove", () => plaid.api.item.remove({ access_token }));
    } catch (error) {
      // Already gone at Plaid is what we want. Anything else: keep the token, so it can be tried again.
      if (!(error instanceof PlaidError) || !["ITEM_NOT_FOUND", "INVALID_ACCESS_TOKEN", "USER_PERMISSION_REVOKED"].includes(error.code)) throw error;
    }
  }
  await rpc(admin, "_bank_disconnected", { p_connection_id: id, p_user_id: userId, p_reason: reason });
}
