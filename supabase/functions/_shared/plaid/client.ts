// Plaid settings, the official SDK client, and safe error handling.
//
// Function secrets (Supabase > Edge Functions > Secrets):
//   PLAID_CLIENT_ID, PLAID_SECRET   the SANDBOX keys
//   PLAID_ENV                       sandbox (the only value accepted for now)
//   BANK_TOKEN_KEY                  32 random bytes in base64; encrypts tokens
//   PLAID_REDIRECT_URI              optional; <app address>/client-banks

import { type Plaid, PlaidClient, PlaidEnvironment } from "npm:plaid@53.0.0";
import { HttpError } from "../security.ts";

export interface PlaidSetup {
  api: PlaidClient;
  environment: "sandbox";
  tokenKey: string;
  redirectUri: string | null;
  webhookUrl: string;
}

/** Reads the settings. Real banks stay out of reach until the go-live list is done. */
export function plaidSetup(baseUrl?: string): PlaidSetup {
  const id = Deno.env.get("PLAID_CLIENT_ID"), secret = Deno.env.get("PLAID_SECRET"), tokenKey = Deno.env.get("BANK_TOKEN_KEY");
  if (!id || !secret || !tokenKey) throw new HttpError(503, "Bank connections aren't set up yet.");
  if ((Deno.env.get("PLAID_ENV") ?? "sandbox") !== "sandbox") throw new HttpError(503, "Only Plaid's sandbox is allowed for now.");
  const api = new PlaidClient({ clientId: id, secret, timeoutInSeconds: 30, ...(baseUrl ? { baseUrl } : { environment: PlaidEnvironment.Sandbox }) });
  return { api, environment: "sandbox", tokenKey, redirectUri: Deno.env.get("PLAID_REDIRECT_URI") || null, webhookUrl: `${Deno.env.get("SUPABASE_URL")}/functions/v1/plaid-webhook` };
}

/** Plaid's error code, or null. The error itself is never passed on: it can carry private details. */
export function plaidErrorCode(error: unknown): string | null {
  const code = (error as { body?: { error_code?: unknown } })?.body?.error_code;
  return typeof code === "string" ? code.slice(0, 100) : null;
}

/** Turns a failed Plaid call into one that is safe to log and show. */
export async function callPlaid<T>(what: string, call: () => PromiseLike<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new PlaidError(what, plaidErrorCode(error) ?? "NO_ANSWER");
  }
}
export class PlaidError extends HttpError {
  code: string;
  constructor(what: string, code: string) {
    super(502, "The bank service didn't answer as expected. Please try again in a few minutes.");
    this.code = code;
    console.error(`Plaid ${what} failed: ${code}`);
  }
}

/** The parts of an account we keep. Never the account or routing number. */
export const accountRow = (a: Plaid.AccountBase) => ({
  id: a.account_id, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype,
  currency: a.balances.iso_currency_code, balance: a.balances.current, available: a.balances.available,
});

/** The parts of a transaction we keep. */
export const transactionRow = (t: Plaid.Transaction) => ({
  id: t.transaction_id, account: t.account_id, date: t.date, amount: t.amount,
  name: t.name, merchant: t.merchant_name ?? null, currency: t.iso_currency_code,
});
