// POST /functions/v1/partner-client-status  (request handling; index.ts only serves it)
//
// MAJR Pro's client list: the "MAJR Books Status" column and its filters.
// Server-to-server from MAJR Pro, for up to 500 MAJR Pro client ids at once.
//
//   Authorization: Bearer <partner token, aud "majr-books-api">
//   { external_refs: ["<MAJR Pro client id>", ...] }
//
// Answer: { clients: [ { external_ref, status, ... } ], counts: {...} }
//   added       a client of this firm carries external_ref
//               + client_id, client_name, service_type, profile_url, last_synced_at
//   failed      not added, and the latest "Add to MAJR Books" attempt failed
//               + last_error (error code), last_attempt_at
//   not_added   not added (pending_confirmation: true when the latest attempt
//               is waiting for staff to choose "link" or "create")
//
// Only this firm's clients are ever looked at, so a reference from another
// firm reads as not_added.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { serviceClient } from "../_shared/security.ts";
import {
  assertExternalRef,
  authenticatePartnerApi,
  PartnerError,
  partnerErrorResponse,
  partnerJson,
  type PartnerSecrets,
  readJsonObject,
  readPartnerSecrets,
} from "../_shared/partnerAuth.ts";
import { clientProfileUrl } from "../_shared/partnerClients.ts";

export const MAX_REFS = 500;
const CHUNK = 100; // keeps PostgREST "in" filters short

interface ClientRow {
  id: string;
  client_name: string;
  external_ref: string;
  service_type: string | null;
}
interface SyncRow {
  external_ref: string;
  outcome: string;
  error: string | null;
  created_at: string;
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export async function handle(
  req: Request,
  admin: SupabaseClient = serviceClient(),
  secrets: PartnerSecrets = readPartnerSecrets(),
): Promise<Response> {
  try {
    const { link } = await authenticatePartnerApi(req, admin, secrets);
    const owner = link.books_user_id;

    const body = await readJsonObject(req);
    if (!Array.isArray(body.external_refs) || body.external_refs.length === 0 || body.external_refs.length > MAX_REFS) {
      throw new PartnerError("invalid_request", "external_refs", `external_refs must be a list of 1-${MAX_REFS} client ids`);
    }
    const refs = [...new Set(body.external_refs.map((r) => assertExternalRef(r, "external_refs[]")))];

    const clients = new Map<string, ClientRow>();
    const latestSync = new Map<string, SyncRow>();
    const lastSuccess = new Map<string, string>();

    for (const part of chunks(refs, CHUNK)) {
      const { data: rows, error } = await admin
        .from("clients")
        .select("id, client_name, external_ref, service_type")
        .eq("user_id", owner)
        .in("external_ref", part);
      if (error) throw new Error(`clients lookup failed: ${error.message}`);
      for (const r of (rows ?? []) as ClientRow[]) clients.set(r.external_ref, r);

      const { data: syncs, error: syncError } = await admin
        .from("partner_client_syncs")
        .select("external_ref, outcome, error, created_at")
        .eq("books_owner_id", owner)
        .in("external_ref", part)
        .order("created_at", { ascending: false })
        .limit(5000);
      // The log is informative only: without it, statuses still come from clients.
      if (syncError) console.error("partner_client_syncs lookup failed:", syncError.message);
      const sorted = ((syncs ?? []) as SyncRow[]).sort((a, b) => b.created_at.localeCompare(a.created_at));
      for (const s of sorted) {
        if (!latestSync.has(s.external_ref)) latestSync.set(s.external_ref, s);
        if (s.outcome !== "failed" && s.outcome !== "needs_confirmation" && !lastSuccess.has(s.external_ref)) {
          lastSuccess.set(s.external_ref, s.created_at);
        }
      }
    }

    const counts = { added: 0, not_added: 0, failed: 0 };
    const result = refs.map((ref) => {
      const c = clients.get(ref);
      if (c) {
        counts.added++;
        return {
          external_ref: ref,
          status: "added" as const,
          client_id: c.id,
          client_name: c.client_name,
          service_type: c.service_type,
          profile_url: clientProfileUrl(c.id),
          last_synced_at: lastSuccess.get(ref) ?? null,
        };
      }
      const s = latestSync.get(ref);
      if (s?.outcome === "failed") {
        counts.failed++;
        return { external_ref: ref, status: "failed" as const, last_error: s.error, last_attempt_at: s.created_at };
      }
      counts.not_added++;
      return {
        external_ref: ref,
        status: "not_added" as const,
        pending_confirmation: s?.outcome === "needs_confirmation",
        last_attempt_at: s?.created_at ?? null,
      };
    });

    return partnerJson({ clients: result, counts });
  } catch (error) {
    return partnerErrorResponse(error);
  }
}
