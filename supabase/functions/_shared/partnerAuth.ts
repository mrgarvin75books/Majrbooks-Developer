// MAJR Pro partner tokens: verification, replay protection, partner-link lookup
// and audit logging. Server-only. See docs/PARTNER-INTEGRATION-PLAN.md §4.
//
// A partner token is a compact JWT signed with HS256 by MAJR Pro's SERVER using
// the shared secret. MAJR Books accepts it only if:
//   - header.alg is exactly HS256 (no "none", no RS/ES confusion);
//   - header.kid selects a configured secret ("current" or "previous");
//   - iss = "majr-pro" and aud is the audience this endpoint expects
//     (an SSO token can't call the API and vice versa);
//   - it is not expired, not issued in the future, and lives <= 120 s;
//   - jti has never been seen before (consumeJti; single use).
//
// Secrets: PARTNER_SHARED_SECRET (required; at least 32 characters) and
// PARTNER_SHARED_SECRET_PREVIOUS (optional, only during rotation). If
// PARTNER_SHARED_SECRET is unset, every partner endpoint refuses all requests:
// that is the emergency off switch.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { HttpError } from "./security.ts";

export const PARTNER_ISSUER = "majr-pro";
export const AUD_SSO = "majr-books-sso";
export const AUD_API = "majr-books-api";
export type PartnerAudience = typeof AUD_SSO | typeof AUD_API;

export const MAX_TOKEN_LIFETIME_S = 120;
export const CLOCK_SKEW_S = 30;
const MIN_SECRET_LENGTH = 32;
const MAX_TOKEN_LENGTH = 4096;

export interface PartnerSecrets {
  current?: string | null;
  previous?: string | null;
}

export interface PartnerClaims {
  iss: string;
  aud: PartnerAudience;
  firm: string;
  sub?: string;
  iat: number;
  exp: number;
  jti: string;
}

/** Error codes returned to callers. Details go to the server log only. */
export type PartnerErrorCode =
  | "integration_not_configured"
  | "invalid_token"
  | "expired_token"
  | "token_already_used"
  | "integration_disabled"
  | "not_authorized"
  | "invalid_request"
  | "not_found"
  | "conflict"
  | "not_eligible"
  | "too_many_attempts";

const STATUS: Record<PartnerErrorCode, number> = {
  integration_not_configured: 503,
  invalid_token: 401,
  expired_token: 401,
  token_already_used: 401,
  integration_disabled: 403,
  not_authorized: 403,
  invalid_request: 400,
  not_found: 404,
  conflict: 409,
  not_eligible: 422,
  too_many_attempts: 429,
};

export class PartnerError extends HttpError {
  code: PartnerErrorCode;
  detail?: string;
  constructor(code: PartnerErrorCode, detail?: string, message?: string) {
    super(STATUS[code], message ?? code);
    this.code = code;
    this.detail = detail;
  }
}

export function readPartnerSecrets(): PartnerSecrets {
  return {
    current: Deno.env.get("PARTNER_SHARED_SECRET") ?? null,
    previous: Deno.env.get("PARTNER_SHARED_SECRET_PREVIOUS") ?? null,
  };
}

// ---------------------------------------------------------------------------
// base64url / HMAC
// ---------------------------------------------------------------------------
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("bad base64url");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

function usableSecret(secret: string | null | undefined): secret is string {
  return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH;
}

// ---------------------------------------------------------------------------
// Signing (used by MAJR Pro's reference implementation, the test signer and tests)
// ---------------------------------------------------------------------------
export async function signPartnerToken(
  claims: PartnerClaims,
  secret: string,
  kid: "current" | "previous" = "current",
): Promise<string> {
  const header = b64urlEncode(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT", kid })));
  const payload = b64urlEncode(encoder.encode(JSON.stringify(claims)));
  const signingInput = `${header}.${payload}`;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(signingInput));
  return `${signingInput}.${b64urlEncode(new Uint8Array(sig))}`;
}

export function newJti(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return b64urlEncode(bytes);
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------
const FIRM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const JTI_RE = /^[A-Za-z0-9_-]{16,128}$/;

export async function verifyPartnerToken(
  token: unknown,
  opts: { audience: PartnerAudience; secrets: PartnerSecrets; nowSeconds?: number },
): Promise<PartnerClaims> {
  if (!usableSecret(opts.secrets.current)) {
    throw new PartnerError("integration_not_configured", "PARTNER_SHARED_SECRET missing or shorter than 32 characters");
  }
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new PartnerError("invalid_token", "missing or oversized token");
  }
  const parts = token.split(".");
  if (parts.length !== 3) throw new PartnerError("invalid_token", "not a compact JWS");
  const [h, p, s] = parts;

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    header = JSON.parse(decoder.decode(b64urlDecode(h)));
    payload = JSON.parse(decoder.decode(b64urlDecode(p)));
    signature = b64urlDecode(s);
  } catch {
    throw new PartnerError("invalid_token", "undecodable token");
  }
  if (!header || typeof header !== "object" || !payload || typeof payload !== "object") {
    throw new PartnerError("invalid_token", "header/payload not objects");
  }

  if (header.alg !== "HS256") throw new PartnerError("invalid_token", `alg ${String(header.alg)} not allowed`);
  const kid = header.kid ?? "current";
  const secret = kid === "current" ? opts.secrets.current : kid === "previous" ? opts.secrets.previous : null;
  if (!usableSecret(secret)) throw new PartnerError("invalid_token", `unknown kid ${String(kid)}`);

  // crypto.subtle.verify compares in constant time.
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), signature, encoder.encode(`${h}.${p}`));
  if (!ok) throw new PartnerError("invalid_token", "bad signature");

  // Claims are checked only after the signature is known to be good.
  const { iss, aud, firm, sub, iat, exp, jti } = payload as Record<string, unknown>;
  if (iss !== PARTNER_ISSUER) throw new PartnerError("invalid_token", "wrong issuer");
  if (aud !== opts.audience) throw new PartnerError("invalid_token", `wrong audience ${String(aud)}`);
  if (typeof firm !== "string" || !FIRM_RE.test(firm)) throw new PartnerError("invalid_token", "bad firm claim");
  if (typeof jti !== "string" || !JTI_RE.test(jti)) throw new PartnerError("invalid_token", "bad jti claim");
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) throw new PartnerError("invalid_token", "bad iat/exp");
  if (sub !== undefined && (typeof sub !== "string" || sub.length === 0 || sub.length > 254)) {
    throw new PartnerError("invalid_token", "bad sub claim");
  }

  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const issuedAt = iat as number;
  const expiresAt = exp as number;
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_TOKEN_LIFETIME_S) {
    throw new PartnerError("invalid_token", "lifetime out of range");
  }
  if (issuedAt > now + CLOCK_SKEW_S) throw new PartnerError("invalid_token", "issued in the future");
  if (now >= expiresAt + CLOCK_SKEW_S) throw new PartnerError("expired_token", "expired");

  return { iss, aud, firm, sub: sub as string | undefined, iat: issuedAt, exp: expiresAt, jti } as PartnerClaims;
}

/** Extracts a bearer token from the Authorization header (server-to-server calls). */
export function bearerFrom(req: Request): string | null {
  const match = (req.headers.get("Authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

// ---------------------------------------------------------------------------
// Database checks
// ---------------------------------------------------------------------------

/**
 * Records the token's jti. A second use of the same token fails on the
 * primary key and is reported as token_already_used.
 */
export async function consumeJti(
  admin: SupabaseClient,
  claims: PartnerClaims,
  purpose: "sso" | "api",
): Promise<void> {
  const { error } = await admin.from("partner_token_uses").insert({
    jti: claims.jti,
    partner_firm_id: claims.firm,
    purpose,
    expires_at: new Date((claims.exp + CLOCK_SKEW_S) * 1000).toISOString(),
  });
  if (error) {
    if ((error as { code?: string }).code === "23505") throw new PartnerError("token_already_used", claims.jti);
    throw new Error(`consumeJti failed: ${error.message}`);
  }
  // Occasionally prune entries that expired more than a day ago.
  if (Math.random() < 0.05) {
    const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    await admin.from("partner_token_uses").delete().lt("expires_at", cutoff);
  }
}

export interface ActiveLink {
  partner_firm_id: string;
  books_user_id: string;
  /** Email domains whose staff partner-sso may create accounts for (null = never). */
  auto_provision_domains?: string[] | null;
  /** team_members role for accounts created that way. */
  auto_provision_role?: "employee" | "accountant" | null;
}

export const LINK_COLUMNS = "partner_firm_id, books_user_id, is_active, auto_provision_domains, auto_provision_role";

/**
 * Returns the active mapping for this MAJR Pro firm. Missing and inactive
 * mappings get the same answer, so a caller can't tell which firms exist.
 */
export async function requireActiveLink(admin: SupabaseClient, firm: string): Promise<ActiveLink> {
  const { data, error } = await admin
    .from("partner_links")
    .select(LINK_COLUMNS)
    .eq("partner_firm_id", firm)
    .maybeSingle();
  if (error) throw new Error(`partner_links lookup failed: ${error.message}`);
  if (!data || !data.is_active) throw new PartnerError("integration_disabled", `firm ${firm}`);
  return {
    partner_firm_id: data.partner_firm_id,
    books_user_id: data.books_user_id,
    auto_provision_domains: data.auto_provision_domains ?? null,
    auto_provision_role: data.auto_provision_role ?? null,
  };
}

/** Full check for a server-to-server API call: token, single use, active link. */
export async function authenticatePartnerApi(
  req: Request,
  admin: SupabaseClient,
  secrets: PartnerSecrets = readPartnerSecrets(),
): Promise<{ claims: PartnerClaims; link: ActiveLink }> {
  const claims = await verifyPartnerToken(bearerFrom(req), { audience: AUD_API, secrets });
  await consumeJti(admin, claims, "api");
  const link = await requireActiveLink(admin, claims.firm);
  return { claims, link };
}

/** Writes an audit_logs row. Never throws: auditing must not break the request. */
export async function partnerAudit(
  admin: SupabaseClient,
  entry: {
    ownerId: string;
    userId?: string | null;
    action: string;
    entityType: string;
    entityId?: string | null;
    details?: Record<string, unknown>;
    req?: Request;
  },
): Promise<void> {
  try {
    const ip = entry.req?.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
    await admin.from("audit_logs").insert({
      owner_id: entry.ownerId,
      user_id: entry.userId ?? null,
      action: entry.action,
      entity_type: entry.entityType,
      entity_id: entry.entityId ?? null,
      details: entry.details ?? {},
      ip_address: ip,
    });
  } catch (err) {
    console.error("partner audit failed:", err instanceof Error ? err.message : err);
  }
}

/** JSON error body for partner endpoints: a stable code, never internals. */
export function partnerErrorBody(error: unknown): { status: number; body: { error: string; message?: string } } {
  if (error instanceof PartnerError) {
    if (error.detail) console.warn(`partner ${error.code}: ${error.detail}`);
    return { status: error.status, body: { error: error.code, ...(error.message !== error.code ? { message: error.message } : {}) } };
  }
  if (error instanceof HttpError) return { status: error.status, body: { error: "invalid_request", message: error.message } };
  console.error("partner endpoint error:", error instanceof Error ? error.message : error);
  return { status: 500, body: { error: "internal_error" } };
}

// ---------------------------------------------------------------------------
// Input validators shared by the partner endpoints
// ---------------------------------------------------------------------------
const EXTERNAL_REF_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export function assertExternalRef(value: unknown, field = "external_ref"): string {
  if (typeof value !== "string" || !EXTERNAL_REF_RE.test(value)) {
    throw new PartnerError("invalid_request", `${field}`, `${field} must be 1-128 letters, digits or _.:-`);
  }
  return value;
}

const IDEMPOTENCY_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
export function assertIdempotencyKey(value: unknown): string {
  if (typeof value !== "string" || !IDEMPOTENCY_RE.test(value)) {
    throw new PartnerError("invalid_request", "idempotency_key", "idempotency_key must be 1-200 letters, digits or _.:-");
  }
  return value;
}

export function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  // deno-lint-ignore no-control-regex -- rejecting control characters is the point
  if (typeof value !== "string" || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new PartnerError("invalid_request", field, `${field} must be text of at most ${max} characters`);
  }
  return value.trim() || null;
}

// ---------------------------------------------------------------------------
// Server-to-server responses (partner-client-match, partner-upload-*)
// ---------------------------------------------------------------------------

/**
 * JSON response for MAJR Pro's server. Deliberately no CORS headers: these
 * endpoints are not meant to be called from a browser.
 */
export function partnerJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export function partnerErrorResponse(error: unknown): Response {
  const { status, body } = partnerErrorBody(error);
  return partnerJson(body, status);
}

/** Parses a JSON object body or throws invalid_request. */
export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  if (req.method !== "POST") throw new PartnerError("invalid_request", `method ${req.method}`, "use POST");
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new PartnerError("invalid_request", "body is not JSON", "body must be JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PartnerError("invalid_request", "body is not an object", "body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function assertPartnerUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new PartnerError("invalid_request", field, `${field} must be a valid id`);
  }
  return value.toLowerCase();
}
