// POST /functions/v1/bank-connections   (signed-in users; index.ts only serves it)
//
//   { action: "link",       connection_id }                 client: opens Plaid's window for a request
//   { action: "relink",     connection_id, accounts? }      client: sign in again, or choose other accounts
//   { action: "connected",  connection_id, public_token }   client: finished the first time
//   { action: "relinked",   connection_id }                 client: finished signing in again
//   { action: "disconnect", connection_id }                 client or staff
//   { action: "sync",       connection_id }                 staff: update now
//
// Who the caller is comes from the database (bank_access), asked with the
// caller's own sign-in. The access token never leaves the server.

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { assertUuid, corsHeaders, errorResponse, HttpError, jsonResponse, requireUser, serviceClient } from "../_shared/security.ts";
import { accountRow, callPlaid, type PlaidSetup, plaidSetup } from "../_shared/plaid/client.ts";
import { openToken, sealToken } from "../_shared/plaid/crypto.ts";
import { DbError, disconnect, rpc, type Secret, syncConnection } from "../_shared/plaid/sync.ts";

export interface Deps {
  admin: () => SupabaseClient;
  asCaller: (req: Request) => SupabaseClient;
  userId: (req: Request) => Promise<string>;
  plaid: () => PlaidSetup;
}
const live: Deps = {
  admin: serviceClient,
  asCaller: (req) => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: { persistSession: false }, global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  }),
  userId: async (req) => (await requireUser(req)).id,
  plaid: plaidSetup,
};

const CLIENT_ONLY = ["link", "relink", "connected", "relinked"];

export async function handle(req: Request, deps: Deps = live): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    if (req.method !== "POST") throw new HttpError(405, "Use POST");
    const userId = await deps.userId(req);
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const id = assertUuid(body?.connection_id, "connection_id"), action = body?.action;
    const role = await rpc<string>(deps.asCaller(req), "bank_access", { p_connection_id: id });
    if (typeof action !== "string" || ![...CLIENT_ONLY, "disconnect", "sync"].includes(action)) throw new HttpError(400, "Unknown action");
    if (CLIENT_ONLY.includes(action) && role !== "client") throw new HttpError(403, "Only the client can connect their own bank.");
    if (action === "sync" && role !== "staff") throw new HttpError(403, "Only your accounting team can do this.");

    const plaid = deps.plaid(), admin = deps.admin();
    const secret = await rpc<Secret | null>(admin, "_bank_secret", { p_connection_id: id });
    if (!secret) throw new HttpError(404, "This bank connection was not found.");
    const connected = secret.status === "active" || secret.status === "attention";
    const token = async () => {
      if (!connected || !secret.token) throw new HttpError(409, "This bank is no longer connected.");
      return await openToken(secret.token, id, plaid.tokenKey);
    };

    if (action === "link" || action === "relink") {
      if (action === "link" && secret.status !== "requested") throw new HttpError(409, "This request is no longer open.");
      if (action === "link" && !secret.consent) throw new HttpError(409, "Please read and accept the agreement first.");
      const access_token = action === "relink" ? await token() : undefined;
      const d = await callPlaid("link/token/create", () => plaid.api.link.createToken({
        client_name: secret.client_name, language: "en", country_codes: ["US"], user: { client_user_id: userId },
        ...(plaid.redirectUri ? { redirect_uri: plaid.redirectUri } : {}),
        ...(access_token
          ? { access_token, ...(body?.accounts === true ? { update: { account_selection_enabled: true } } : {}) }
          : { products: ["transactions"], transactions: { days_requested: secret.days }, webhook: plaid.webhookUrl }),
      }));
      return jsonResponse({ link_token: d.link_token });
    }

    if (action === "connected") {
      if (secret.status !== "requested" || !secret.consent) throw new HttpError(409, "This request is no longer open.");
      const publicToken = body?.public_token;
      if (typeof publicToken !== "string" || publicToken.length > 500) throw new HttpError(400, "public_token is required");
      const { access_token, item_id } = await callPlaid("item/public_token/exchange", () => plaid.api.item.exchangePublicToken({ public_token: publicToken }));
      try {
        // Asked from Plaid, not taken from the browser.
        const { item } = await callPlaid("item/get", () => plaid.api.item.get({ access_token }));
        const { accounts } = await callPlaid("accounts/get", () => plaid.api.accounts.get({ access_token }));
        await rpc(admin, "_bank_connected", {
          p_connection_id: id, p_user_id: userId, p_item_id: item_id, p_token: await sealToken(access_token, id, plaid.tokenKey), p_environment: plaid.environment,
          p_institution_id: item.institution_id ?? null, p_institution: item.institution_name ?? "Bank", p_accounts: accounts.map(accountRow),
        });
      } catch (error) {
        // Not saved here, so it must not stay open at Plaid either.
        await callPlaid("item/remove", () => plaid.api.item.remove({ access_token })).catch(() => undefined);
        throw error;
      }
      // Usually nothing is ready yet; Plaid sends a message when it is.
      await syncConnection(admin, plaid, id).catch(() => undefined);
      return jsonResponse({ ok: true });
    }

    if (action === "relinked") {
      const access_token = await token();
      const { item } = await callPlaid("item/get", () => plaid.api.item.get({ access_token }));
      if (item.error) throw new HttpError(409, "Your bank still needs you to sign in. Please try again.");
      await rpc(admin, "_bank_attention", { p_connection_id: id, p_attention: null });
      await syncConnection(admin, plaid, id).catch(() => undefined);
      return jsonResponse({ ok: true });
    }

    if (!connected) throw new HttpError(409, "This bank is no longer connected.");
    if (action === "disconnect") {
      await disconnect(admin, plaid, id, userId, role);
      return jsonResponse({ ok: true });
    }
    const r = await syncConnection(admin, plaid, id);
    return jsonResponse({ ok: true, received: r.received, added: r.added });
  } catch (error) {
    if (error instanceof DbError) {
      // Our own messages look like "CODE: text"; anything else stays private.
      const m = error.message.match(/^([A-Z_]+): (.+)$/);
      if (m) return jsonResponse({ error: m[2].charAt(0).toUpperCase() + m[2].slice(1), code: m[1] }, m[1] === "NOT_FOUND" ? 404 : 409);
    }
    return errorResponse(error);
  }
}
