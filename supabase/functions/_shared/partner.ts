// Verification of signed requests from MAJR Pro.
//
// Token format (compact, HMAC-SHA256 with the shared secret MAJR_PRO_SHARED_SECRET):
//   base64url(JSON payload) + "." + base64url(HMAC_SHA256(secret, first part))
//
// Every payload carries:
//   purpose  "sso" | "client-match" | "upload-link"
//   firm_id  MAJR Pro's firm id (must have an active row in partner_links)
//   jti      unique id; each token is accepted once
//   iat, exp Unix seconds; lifetime at most MAX_LIFETIME_SECONDS
// plus the fields each endpoint documents.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { HttpError } from "./security.ts";

export type PartnerPurpose = "sso" | "client-match" | "upload-link";

export interface PartnerPayload {
  purpose: PartnerPurpose;
  firm_id: string;
  jti: string;
  iat: number;
  exp: number;
  [key: string]: unknown;
}

const MAX_LIFETIME_SECONDS = 120;
const CLOCK_SKEW_SECONDS = 30;

function b64urlToBytes(value: string): Uint8Array {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}

/**
 * Verify a MAJR Pro token for one purpose, mark it used, and return its
 * payload together with the MAJR Books account that holds the firm's books.
 */
export async function verifyPartnerToken(
  admin: SupabaseClient,
  token: unknown,
  purpose: PartnerPurpose,
): Promise<{ payload: PartnerPayload; booksUserId: string }> {
  const secret = Deno.env.get("MAJR_PRO_SHARED_SECRET");
  if (!secret) throw new HttpError(503, "The MAJR Pro integration is not configured");

  if (typeof token !== "string" || token.length > 4096) throw new HttpError(400, "token is required");
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) throw new HttpError(401, "Invalid token");

  let given: Uint8Array;
  try {
    given = b64urlToBytes(sig);
  } catch {
    throw new HttpError(401, "Invalid token");
  }
  if (!timingSafeEqual(given, await hmac(secret, body))) throw new HttpError(401, "Invalid token");

  let payload: PartnerPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(body)));
  } catch {
    throw new HttpError(401, "Invalid token");
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.purpose !== purpose) throw new HttpError(401, "Token is for a different purpose");
  if (typeof payload.firm_id !== "string" || !payload.firm_id) throw new HttpError(401, "Token has no firm");
  if (typeof payload.jti !== "string" || payload.jti.length < 16 || payload.jti.length > 128) {
    throw new HttpError(401, "Token has no valid id");
  }
  if (typeof payload.iat !== "number" || typeof payload.exp !== "number") throw new HttpError(401, "Token has no expiry");
  if (payload.iat > now + CLOCK_SKEW_SECONDS) throw new HttpError(401, "Token is not valid yet");
  if (payload.exp < now - CLOCK_SKEW_SECONDS) throw new HttpError(401, "Token has expired");
  if (payload.exp - payload.iat > MAX_LIFETIME_SECONDS) throw new HttpError(401, "Token lifetime is too long");

  const { data: link, error: linkError } = await admin
    .from("partner_links")
    .select("books_user_id, is_active")
    .eq("partner_firm_id", payload.firm_id)
    .maybeSingle();
  if (linkError) throw linkError;
  if (!link || !link.is_active) throw new HttpError(403, "This firm is not linked to MAJR Books");

  // Single use: the primary key rejects a second insert of the same jti.
  const { error: useError } = await admin.from("partner_token_uses").insert({ jti: payload.jti });
  if (useError) {
    if (useError.code === "23505") throw new HttpError(401, "Token has already been used");
    throw useError;
  }
  // Housekeeping: used ids only matter until their tokens expire.
  await admin
    .from("partner_token_uses")
    .delete()
    .lt("used_at", new Date(Date.now() - 24 * 3600 * 1000).toISOString());

  return { payload, booksUserId: link.books_user_id as string };
}

export function optionalString(value: unknown, field: string, max = 255): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > max) throw new HttpError(400, `${field} is invalid`);
  return value.trim();
}

export function requiredString(value: unknown, field: string, max = 255): string {
  const v = optionalString(value, field, max);
  if (!v) throw new HttpError(400, `${field} is required`);
  return v;
}
