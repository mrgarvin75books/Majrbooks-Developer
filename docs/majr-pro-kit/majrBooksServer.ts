/**
 * MAJR Pro SERVER helper for "Add to MAJR Books". Never import this in browser
 * code: it reads PARTNER_SHARED_SECRET.
 *
 * Node 18+ (global fetch, node:crypto). Copy into MAJR Pro's server code and
 * call it from the routes your button uses, for example:
 *   POST /api/clients/:id/majr-books        -> enrollInMajrBooks(...)
 *   POST /api/clients/majr-books-status     -> majrBooksStatuses(...)
 *   POST /api/clients/:id/majr-books-link   -> majrBooksViewUrl(...)
 * Those routes must check, with MAJR Pro's own session and permissions, that
 * the signed-in staff member may act on that client and belongs to that firm.
 *
 * Environment (server only):
 *   PARTNER_SHARED_SECRET   the shared secret (>= 32 characters)
 *   MAJR_BOOKS_API          https://wtroounrwpbanemprwwp.supabase.co/functions/v1
 *   MAJR_BOOKS_APP          https://majrbooks.com
 * Contract: docs/PARTNER-INTEGRATION.md §4.5–4.7 in the MAJR Books repository.
 */
import { createHmac, randomBytes } from "node:crypto";

const API = (process.env.MAJR_BOOKS_API ?? "https://wtroounrwpbanemprwwp.supabase.co/functions/v1").replace(/\/$/, "");
const APP = (process.env.MAJR_BOOKS_APP ?? "https://majrbooks.com").replace(/\/$/, "");

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** A fresh single-use partner token (60 s). One per request: tokens work once. */
export function partnerToken(firmId: string, audience: "majr-books-api" | "majr-books-sso", staffEmail?: string): string {
  const secret = process.env.PARTNER_SHARED_SECRET ?? "";
  if (secret.length < 32) throw new Error("PARTNER_SHARED_SECRET is not configured");
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT", kid: "current" };
  const claims = {
    iss: "majr-pro",
    aud: audience,
    firm: firmId,
    ...(staffEmail ? { sub: staffEmail } : {}),
    iat: now,
    exp: now + 60,
    jti: b64url(randomBytes(18)),
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${input}.${b64url(createHmac("sha256", secret).update(input).digest())}`;
}

export class MajrBooksError extends Error {
  constructor(public code: string, public httpStatus: number, message?: string) {
    super(message ?? code);
  }
}

async function post<T>(firmId: string, fn: string, body: unknown, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${API}/${fn}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${partnerToken(firmId, "majr-books-api")}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json as T;
      // 5xx: safe to retry (the enroll call is idempotent per external_ref).
      if (res.status >= 500 && i + 1 < attempts) continue;
      throw new MajrBooksError(json.error ?? "internal_error", res.status, json.message);
    } catch (e) {
      if (e instanceof MajrBooksError) throw e;
      lastError = e; // network error / timeout: retry once
    }
  }
  throw new MajrBooksError("internal_error", 502, lastError instanceof Error ? lastError.message : undefined);
}

/** The MAJR Pro client record, as your database has it. Map your columns here. */
export interface ProClient {
  id: string;                      // MAJR Pro client id -> external_ref
  serviceType: string;             // tax_preparation | bookkeeping | tax_and_bookkeeping | tax_advisory | other
  fullName: string;
  email?: string | null;
  phone?: string | null;
  businessName?: string | null;
  address?: string | { line1?: string; line2?: string; city?: string; state?: string; postal_code?: string; country?: string } | null;
  entityType?: string | null;      // e.g. "S Corporation", "Single-member LLC"
  taxId?: string | null;           // only sent if the firm enabled it in MAJR Books
  assignedStaffEmail?: string | null;
  serviceNotes?: string | null;
}

export type EnrollResult =
  | {
      status: "created" | "linked" | "already_linked";
      message: string;
      client_id: string;
      client_name: string;
      profile_url: string;
      fields_filled: string[];
      warnings: string[];
      synced_at: string;
    }
  | {
      status: "needs_confirmation";
      message: string;
      candidates: { client_id: string; client_name: string; business_name: string | null; email: string | null }[];
      warnings: string[];
    };

/**
 * "+ Add to MAJR Books". Pass `choice` on the second call, after staff answered
 * "This client is already registered in MAJR Books. Would you like to link the
 * existing client profile?".
 */
export async function enrollInMajrBooks(
  firmId: string,
  client: ProClient,
  requestedBy: string,
  choice?: { linkTo: string } | { createNew: true },
): Promise<EnrollResult> {
  return await post<EnrollResult>(firmId, "partner-client-enroll", {
    external_ref: client.id,
    service_type: client.serviceType,
    client_name: client.fullName,
    email: client.email ?? null,
    phone: client.phone ?? null,
    business_name: client.businessName ?? null,
    address: client.address ?? null,
    entity_type: client.entityType ?? null,
    tax_id: client.taxId ?? null,
    assigned_staff_email: client.assignedStaffEmail ?? null,
    service_notes: client.serviceNotes ?? null,
    requested_by: requestedBy,
    ...(choice && "linkTo" in choice ? { link_to_client_id: choice.linkTo } : {}),
    ...(choice && "createNew" in choice ? { create_new: true } : {}),
  });
}

/** Status for up to 500 MAJR Pro client ids (client list column + filters). */
export async function majrBooksStatuses(firmId: string, clientIds: string[]) {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < clientIds.length; i += 500) {
    const res = await post<{ clients: { external_ref: string }[] }>(firmId, "partner-client-status", {
      external_refs: clientIds.slice(i, i + 500),
    });
    for (const c of res.clients) out[c.external_ref] = c;
  }
  return out;
}

/**
 * "View in MAJR Books": a one-time link that signs the staff member in and opens
 * the client's profile. Mint it when the button is clicked (it works once and
 * expires in 60 s), then window.open() it in the browser.
 */
export function majrBooksViewUrl(firmId: string, staffEmail: string, majrBooksClientId: string): string {
  const token = partnerToken(firmId, "majr-books-sso", staffEmail);
  return `${APP}/sso#t=${token}&to=${encodeURIComponent(`/client/${majrBooksClientId}`)}`;
}
