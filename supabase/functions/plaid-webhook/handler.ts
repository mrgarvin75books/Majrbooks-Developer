// POST /functions/v1/plaid-webhook   (called by Plaid; index.ts only serves it)
//
// Public address, so nothing is believed until Plaid's signature checks out.
// A message handled before is ignored. If the work fails the answer is an error and
// Plaid sends it again; the nightly catch-up covers anything lost.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { errorResponse, HttpError, jsonResponse, serviceClient } from "../_shared/security.ts";
import { callPlaid, type PlaidSetup, plaidSetup } from "../_shared/plaid/client.ts";
import { disconnect, rpc, syncConnection } from "../_shared/plaid/sync.ts";
import { sha256Hex, verifyPlaidWebhook } from "../_shared/plaid/verify.ts";

const keys = new Map<string, JsonWebKey>();
const MAX_BODY = 100_000;

export async function handle(req: Request, admin: () => SupabaseClient = serviceClient, setup: () => PlaidSetup = plaidSetup): Promise<Response> {
  try {
    if (req.method !== "POST") throw new HttpError(405, "Use POST");
    const token = req.headers.get("plaid-verification");
    if (!token || Number(req.headers.get("content-length") ?? 0) > MAX_BODY) throw new HttpError(401, "Not verified");
    const raw = await req.text(), plaid = setup();
    const ok = raw.length <= MAX_BODY && await verifyPlaidWebhook(token, raw, async (kid) => {
      const known = keys.get(kid);
      if (known) return known;
      const { key } = await callPlaid("webhook_verification_key/get", () => plaid.api.webhook.getVerificationKey({ key_id: kid }));
      if (!key.expired_at) keys.set(kid, key as unknown as JsonWebKey);
      return key as unknown as JsonWebKey;
    });
    if (!ok) throw new HttpError(401, "Not verified");

    const m = JSON.parse(raw) as { webhook_type?: string; webhook_code?: string; item_id?: string; environment?: string; account_id?: string; error?: { error_code?: string } | null };
    if (!m.item_id || !m.webhook_type || !m.webhook_code || m.environment !== plaid.environment) return jsonResponse({ ok: true });
    const event = await sha256Hex(token);
    const { action, connection_id } = await rpc<{ action: string; connection_id?: string }>(admin(), "_bank_webhook", {
      p_event_id: event, p_item_id: m.item_id, p_type: m.webhook_type, p_code: m.webhook_code, p_error: m.error?.error_code ?? null, p_account: m.account_id ?? null,
    });
    if (connection_id && action === "sync") await syncConnection(admin(), plaid, connection_id);
    if (connection_id && action === "revoked") await disconnect(admin(), plaid, connection_id, null, "revoked at the bank");
    await rpc(admin(), "_bank_webhook_done", { p_event_id: event });
    return jsonResponse({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
