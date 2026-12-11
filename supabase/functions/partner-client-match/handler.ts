// POST /functions/v1/partner-client-match  (request handling; index.ts only serves it)
//
// Server-to-server from MAJR Pro: which MAJR Books client is MAJR Pro's client
// `external_ref`? Runs once per client; MAJR Pro stores the answer.
//
//   Authorization: Bearer <partner token, aud "majr-books-api">
//   { external_ref, client_name?, email?, business_name?,
//     link_to_client_id?, create_if_missing? }
//
// Answers (decision 2026-12-10: confirm before creating):
//   matched             a client of this firm already carries external_ref, or
//                       link_to_client_id was linked to it now
//   needs_confirmation  no match; up to 5 existing, unlinked clients whose
//                       email / name / business name match exactly
//                       (case-insensitive) are offered for staff to choose
//   created             create_if_missing was true and no match existed
//
// Never changes any client field except filling an empty external_ref.
// Every lookup is scoped to the firm owner from partner_links.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { serviceClient } from "../_shared/security.ts";
import {
  assertExternalRef,
  assertPartnerUuid,
  authenticatePartnerApi,
  optionalText,
  PartnerError,
  partnerAudit,
  partnerErrorResponse,
  partnerJson,
  type PartnerSecrets,
  readJsonObject,
  readPartnerSecrets,
} from "../_shared/partnerAuth.ts";

const MAX_CANDIDATES = 5;

interface ClientRow {
  id: string;
  client_name: string;
  business_name: string | null;
  email: string | null;
}

/** Escapes a value for an exact ILIKE match (no wildcards). */
function likeExact(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

async function findCandidates(
  admin: SupabaseClient,
  ownerId: string,
  criteria: { email: string | null; clientName: string | null; businessName: string | null },
): Promise<ClientRow[]> {
  const found = new Map<string, ClientRow>();
  const tries: [keyof ClientRow, string | null][] = [
    ["email", criteria.email],
    ["client_name", criteria.clientName],
    ["business_name", criteria.businessName],
    ["client_name", criteria.businessName],
    ["business_name", criteria.clientName],
  ];
  for (const [column, value] of tries) {
    if (!value || found.size >= MAX_CANDIDATES) continue;
    const { data, error } = await admin
      .from("clients")
      .select("id, client_name, business_name, email")
      .eq("user_id", ownerId)
      .is("external_ref", null)
      .ilike(column, likeExact(value))
      .limit(20);
    if (error) throw new Error(`candidate lookup failed: ${error.message}`);
    // Re-check exactly in code: PostgREST also treats "*" as a wildcard.
    for (const row of (data ?? []) as ClientRow[]) {
      const cell = (row[column] ?? "").trim().toLowerCase();
      if (cell === value.trim().toLowerCase() && found.size < MAX_CANDIDATES) found.set(row.id, row);
    }
  }
  return [...found.values()];
}

export async function handle(
  req: Request,
  admin: SupabaseClient = serviceClient(),
  secrets: PartnerSecrets = readPartnerSecrets(),
): Promise<Response> {
  let ownerForAudit: string | null = null;
  let firmForAudit: string | null = null;
  try {
    const { claims, link } = await authenticatePartnerApi(req, admin, secrets);
    ownerForAudit = link.books_user_id;
    firmForAudit = claims.firm;
    const owner = link.books_user_id;

    const body = await readJsonObject(req);
    const externalRef = assertExternalRef(body.external_ref);
    const clientName = optionalText(body.client_name, "client_name", 200);
    const email = optionalText(body.email, "email", 254);
    const businessName = optionalText(body.business_name, "business_name", 200);
    const linkTo = body.link_to_client_id === undefined || body.link_to_client_id === null
      ? null
      : assertPartnerUuid(body.link_to_client_id, "link_to_client_id");
    const createIfMissing = body.create_if_missing === true;
    if (linkTo && createIfMissing) {
      throw new PartnerError("invalid_request", "both link and create", "send link_to_client_id or create_if_missing, not both");
    }

    const audit = (action: string, clientId: string | null, details: Record<string, unknown> = {}) =>
      partnerAudit(admin, {
        ownerId: owner,
        action,
        entityType: "client",
        entityId: clientId,
        details: { partner_firm_id: claims.firm, external_ref: externalRef, ...details },
        req,
      });

    // 1. Already mapped?
    const { data: existing, error: lookupError } = await admin
      .from("clients")
      .select("id, client_name")
      .eq("user_id", owner)
      .eq("external_ref", externalRef)
      .maybeSingle();
    if (lookupError) throw new Error(`client lookup failed: ${lookupError.message}`);
    if (existing) {
      if (linkTo && linkTo !== existing.id) {
        throw new PartnerError("conflict", "ref already mapped elsewhere", "external_ref is already linked to another client");
      }
      return partnerJson({ status: "matched", client_id: existing.id, client_name: existing.client_name });
    }

    // 2. Staff chose an existing client.
    if (linkTo) {
      const { data: result, error } = await admin.rpc("partner_link_client", {
        p_owner: owner,
        p_client_id: linkTo,
        p_external_ref: externalRef,
      });
      if (error) throw new Error(`partner_link_client failed: ${error.message}`);
      if (result === "not_found") throw new PartnerError("not_found", `client ${linkTo}`, "client not found");
      if (result === "conflict") {
        throw new PartnerError("conflict", `client ${linkTo}`, "that client is already linked to a different MAJR Pro client");
      }
      await audit("partner_client_linked", linkTo);
      return partnerJson({ status: "matched", client_id: linkTo });
    }

    // 3. Staff confirmed it's a new client.
    if (createIfMissing) {
      if (!clientName) throw new PartnerError("invalid_request", "client_name", "client_name is required to create a client");
      const { data: newId, error } = await admin.rpc("partner_create_client", {
        p_owner: owner,
        p_external_ref: externalRef,
        p_client_name: clientName,
        p_email: email,
        p_business_name: businessName,
      });
      if (error || !newId) throw new Error(`partner_create_client failed: ${error?.message ?? "no id"}`);
      await audit("partner_client_created", newId as string);
      return partnerJson({ status: "created", client_id: newId });
    }

    // 4. Offer possible matches for staff to confirm.
    const candidates = await findCandidates(admin, owner, { email, clientName, businessName });
    return partnerJson({
      status: "needs_confirmation",
      candidates: candidates.map((c) => ({
        client_id: c.id,
        client_name: c.client_name,
        business_name: c.business_name,
        email: c.email,
      })),
    });
  } catch (error) {
    if (ownerForAudit && error instanceof PartnerError && error.code !== "invalid_request") {
      await partnerAudit(admin, {
        ownerId: ownerForAudit,
        action: "partner_client_match_denied",
        entityType: "client",
        details: { partner_firm_id: firmForAudit, reason: error.code },
        req,
      });
    }
    return partnerErrorResponse(error);
  }
}
