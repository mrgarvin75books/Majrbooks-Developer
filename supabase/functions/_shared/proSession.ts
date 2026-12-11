// Option B sign-in: trust a user's EXISTING MAJR Pro login.
//
// MAJR Pro also runs on Supabase Auth. When MAJR Books is embedded in MAJR Pro,
// the MAJR Pro page hands the /sso page the signed-in user's current MAJR Pro
// access token by postMessage (never in a URL). partner-sso asks MAJR Pro's
// own Supabase Auth server who that token belongs to (GET /auth/v1/user), so a
// forged, expired or signed-out token is refused by MAJR Pro itself. No shared
// secret is needed.
//
// The token is used for that one check only: never stored, logged or returned.
//
// Configuration (Supabase function secrets; both public values, from MAJR Pro):
//   PARTNER_PRO_SUPABASE_URL   e.g. https://<ref>.supabase.co
//   PARTNER_PRO_SUPABASE_KEY   MAJR Pro's publishable (anon) key
// Unset either one to switch Option B off (answers integration_not_configured).

import { PartnerError } from "./partnerAuth.ts";

export interface ProConfig {
  url: string;
  key: string;
}

export interface ProUser {
  id: string;
  email: string;
  /** Display name from MAJR Pro's user_metadata, if any (used only to name a new account). */
  fullName?: string;
}

const MAX_TOKEN_LENGTH = 8192;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const TIMEOUT_MS = 5000;

export function readProConfig(): ProConfig | null {
  const rawUrl = (Deno.env.get("PARTNER_PRO_SUPABASE_URL") ?? "").trim();
  const key = (Deno.env.get("PARTNER_PRO_SUPABASE_KEY") ?? "").trim();
  if (!rawUrl || !key) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return null;
    return { url: u.origin, key };
  } catch {
    return null;
  }
}

export async function verifyProSession(
  token: unknown,
  config: ProConfig | null,
  fetchFn: typeof fetch = fetch,
): Promise<ProUser> {
  if (!config) throw new PartnerError("integration_not_configured", "MAJR Pro login check is not configured");
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH || !JWT_SHAPE.test(token)) {
    throw new PartnerError("invalid_token", "MAJR Pro session token is malformed");
  }

  let res: Response;
  try {
    res = await fetchFn(`${config.url}/auth/v1/user`, {
      headers: { apikey: config.key, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`MAJR Pro auth unreachable: ${(e as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    throw new PartnerError("expired_token", `MAJR Pro rejected the session (${res.status})`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`MAJR Pro auth answered ${res.status}`);
  }

  const user = await res.json().catch(() => null) as {
    id?: unknown;
    email?: unknown;
    email_confirmed_at?: unknown;
    is_anonymous?: unknown;
    user_metadata?: { full_name?: unknown; name?: unknown } | null;
  } | null;
  const email = typeof user?.email === "string" ? user.email.trim().toLowerCase() : "";
  if (!user || typeof user.id !== "string" || !email.includes("@")) {
    throw new PartnerError("not_authorized", "MAJR Pro user has no email");
  }
  if (user.is_anonymous === true) throw new PartnerError("not_authorized", "anonymous MAJR Pro user");
  if (!user.email_confirmed_at) throw new PartnerError("not_authorized", "MAJR Pro email not confirmed");
  const rawName = user.user_metadata?.full_name ?? user.user_metadata?.name;
  const fullName = typeof rawName === "string" && rawName.trim() ? rawName.trim().slice(0, 200) : undefined;
  return { id: user.id, email, fullName };
}
