// POST /functions/v1/partner-client-enroll  (request handling; index.ts only serves it)
//
// MAJR Pro's "+ Add to MAJR Books" button. Server-to-server from MAJR Pro: one
// call sends everything MAJR Pro already knows about a bookkeeping client, and
// MAJR Books creates the client in the right firm, or links the existing one.
//
//   Authorization: Bearer <partner token, aud "majr-books-api">
//   { external_ref, service_type, client_name, email?, phone?, business_name?,
//     address? (text or {line1,line2,city,state,postal_code,country}),
//     entity_type?, tax_id?, assigned_staff_email?, service_notes?,
//     requested_by?, link_to_client_id?, create_new? }
//
// Answers:
//   created             no client existed: a new one was created with every field
//   linked              staff chose an existing client (link_to_client_id):
//                       it now carries external_ref and its BLANK fields were filled
//   already_linked      a client of this firm already carries external_ref
//                       (its blank fields were filled; nothing was overwritten)
//   needs_confirmation  no client carries external_ref, but this firm has
//                       unlinked clients with the same email / name / business
//                       name. Nothing was created. Ask staff, then call again
//                       with link_to_client_id or create_new: true
//
// Guarantees:
//   - The firm comes only from the signed token (partner_links), never from the
//     request body, so a client can't be added to another firm's dashboard.
//   - One database call (partner_enroll_client) creates or links + fills: it
//     either fully succeeds or writes nothing. No partial or duplicate clients.
//   - Values already in MAJR Books are never overwritten.
//   - tax_id is accepted only for firms that opted in (partner_links.sync_tax_id).
//   - Every attempt is written to partner_client_syncs (field names only) and to
//     audit_logs.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { serviceClient } from "../_shared/security.ts";
import {
  assertExternalRef,
  assertPartnerUuid,
  authenticatePartnerApi,
  type ActiveLink,
  optionalText,
  PartnerError,
  partnerAudit,
  partnerErrorResponse,
  partnerJson,
  type PartnerSecrets,
  readJsonObject,
  readPartnerSecrets,
} from "../_shared/partnerAuth.ts";
import {
  candidateJson,
  clientProfilePath,
  clientProfileUrl,
  findCandidates,
} from "../_shared/partnerClients.ts";

export const SERVICE_TYPES = [
  "tax_preparation",
  "bookkeeping",
  "tax_and_bookkeeping",
  "tax_advisory",
  "other",
] as const;
export type ServiceType = typeof SERVICE_TYPES[number];
/** Service types for which MAJR Pro shows "Add to MAJR Books". */
export const BOOKKEEPING_SERVICES: readonly ServiceType[] = ["bookkeeping", "tax_and_bookkeeping"];

export const MESSAGES = {
  created: "Client successfully added to MAJR Books!",
  linked: "Client successfully added to MAJR Books! It was linked to the existing MAJR Books profile.",
  already_linked: "This client is already connected to MAJR Books.",
  needs_confirmation: "This client is already registered in MAJR Books. Would you like to link the existing client profile?",
} as const;

type Outcome = "created" | "linked" | "already_linked" | "needs_confirmation" | "failed";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function assertServiceType(value: unknown): ServiceType {
  if (typeof value !== "string" || !(SERVICE_TYPES as readonly string[]).includes(value)) {
    throw new PartnerError("invalid_request", "service_type", `service_type must be one of: ${SERVICE_TYPES.join(", ")}`);
  }
  return value as ServiceType;
}

function optionalEmail(value: unknown, field: string): string | null {
  const text = optionalText(value, field, 254);
  if (text && !EMAIL_RE.test(text)) throw new PartnerError("invalid_request", field, `${field} must be an email address`);
  return text;
}

/** Address as one line of text, from a string or {line1, line2, city, state, postal_code, country}. */
export function formatAddress(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string") return optionalText(value, "address", 500);
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PartnerError("invalid_request", "address", "address must be text or an object");
  }
  const a = value as Record<string, unknown>;
  const part = (k: string) => optionalText(a[k], `address.${k}`, 200);
  const cityLine = [part("city"), [part("state"), part("postal_code")].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const text = [part("line1"), part("line2"), cityLine, part("country")].filter(Boolean).join(", ");
  if (text.length > 500) throw new PartnerError("invalid_request", "address", "address is too long");
  return text || null;
}

/**
 * EIN (12-3456789) or SSN/ITIN (123-45-6789). Nine bare digits are read as an
 * EIN. Returned in the dashed form the database requires. Never logged.
 */
export function normaliseTaxId(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new PartnerError("invalid_request", "tax_id", "tax_id must be text");
  const t = value.trim();
  if (/^\d{3}-\d{2}-\d{4}$/.test(t)) return t;
  if (/^\d{2}-?\d{7}$/.test(t)) {
    const d = t.replace("-", "");
    return `${d.slice(0, 2)}-${d.slice(2)}`;
  }
  throw new PartnerError("invalid_request", "tax_id", "tax_id must be an EIN (12-3456789) or SSN/ITIN (123-45-6789)");
}

/** The firm's main account or an active staff member with this email, or null. */
async function resolveStaff(admin: SupabaseClient, ownerId: string, email: string): Promise<string | null> {
  const wanted = email.toLowerCase();
  const { data: owner } = await admin.auth.admin.getUserById(ownerId);
  if ((owner?.user?.email ?? "").toLowerCase() === wanted) return ownerId;

  const { data: members, error } = await admin
    .from("team_members")
    .select("user_id, email")
    .eq("owner_id", ownerId)
    .eq("is_active", true)
    .not("user_id", "is", null);
  if (error) throw new Error(`team_members lookup failed: ${error.message}`);
  const m = (members ?? []).find((x: { email: string | null }) => (x.email ?? "").toLowerCase() === wanted);
  return (m?.user_id as string | undefined) ?? null;
}

/** Whether this firm allows MAJR Pro to send tax IDs. False if unknown. */
async function taxIdAllowed(admin: SupabaseClient, firm: string): Promise<boolean> {
  const { data, error } = await admin
    .from("partner_links")
    .select("sync_tax_id")
    .eq("partner_firm_id", firm)
    .maybeSingle();
  return !error && data?.sync_tax_id === true;
}

async function logSync(
  admin: SupabaseClient,
  link: ActiveLink,
  entry: {
    externalRef: string;
    clientId?: string | null;
    outcome: Outcome;
    serviceType?: string | null;
    requestedBy?: string | null;
    filled?: string[];
    warnings?: string[];
    error?: string | null;
  },
): Promise<string> {
  const now = new Date().toISOString();
  try {
    const { error } = await admin.from("partner_client_syncs").insert({
      partner_firm_id: link.partner_firm_id,
      books_owner_id: link.books_user_id,
      external_ref: entry.externalRef,
      client_id: entry.clientId ?? null,
      outcome: entry.outcome,
      service_type: entry.serviceType ?? null,
      requested_by: entry.requestedBy ?? null,
      fields_filled: entry.filled ?? [],
      warnings: entry.warnings ?? [],
      error: entry.error ?? null,
      created_at: now,
    });
    if (error) console.error("partner_client_syncs insert failed:", error.message);
  } catch (err) {
    console.error("partner_client_syncs insert failed:", err instanceof Error ? err.message : err);
  }
  return now;
}

export async function handle(
  req: Request,
  admin: SupabaseClient = serviceClient(),
  secrets: PartnerSecrets = readPartnerSecrets(),
): Promise<Response> {
  let link: ActiveLink | null = null;
  let externalRef: string | null = null;
  let serviceType: string | null = null;
  let requestedBy: string | null = null;
  try {
    const auth = await authenticatePartnerApi(req, admin, secrets);
    link = auth.link;
    const owner = link.books_user_id;

    // ---- Input
    const body = await readJsonObject(req);
    externalRef = assertExternalRef(body.external_ref);
    serviceType = assertServiceType(body.service_type);
    requestedBy = optionalEmail(body.requested_by, "requested_by");
    if (!BOOKKEEPING_SERVICES.includes(serviceType as ServiceType)) {
      throw new PartnerError(
        "not_eligible",
        `service_type ${serviceType}`,
        "Only clients with Bookkeeping or Tax Preparation + Bookkeeping services can be added to MAJR Books",
      );
    }
    const clientName = optionalText(body.client_name, "client_name", 200);
    if (!clientName) throw new PartnerError("invalid_request", "client_name", "client_name is required");
    const email = optionalEmail(body.email, "email");
    const phone = optionalText(body.phone, "phone", 50);
    const businessName = optionalText(body.business_name, "business_name", 200);
    const address = formatAddress(body.address);
    const entityType = optionalText(body.entity_type, "entity_type", 60);
    const taxIdInput = normaliseTaxId(body.tax_id);
    const staffEmail = optionalEmail(body.assigned_staff_email, "assigned_staff_email");
    const serviceNotes = optionalText(body.service_notes, "service_notes", 2000);
    const linkTo = body.link_to_client_id === undefined || body.link_to_client_id === null
      ? null
      : assertPartnerUuid(body.link_to_client_id, "link_to_client_id");
    const createNew = body.create_new === true;
    if (linkTo && createNew) {
      throw new PartnerError("invalid_request", "both link and create", "send link_to_client_id or create_new, not both");
    }

    // ---- Firm-scoped extras
    const warnings: string[] = [];
    let staffId: string | null = null;
    if (staffEmail) {
      staffId = await resolveStaff(admin, owner, staffEmail);
      if (!staffId) warnings.push("assigned_staff_not_in_firm");
    }
    let taxId: string | null = null;
    if (taxIdInput) {
      if (await taxIdAllowed(admin, link.partner_firm_id)) taxId = taxIdInput;
      else warnings.push("tax_id_not_synced");
    }

    // ---- Already linked? Otherwise, are there possible duplicates to confirm first?
    const { data: existing, error: lookupError } = await admin
      .from("clients")
      .select("id")
      .eq("user_id", owner)
      .eq("external_ref", externalRef)
      .maybeSingle();
    if (lookupError) throw new Error(`client lookup failed: ${lookupError.message}`);

    if (!existing && !linkTo && !createNew) {
      const candidates = await findCandidates(admin, owner, { email, clientName, businessName });
      if (candidates.length > 0) {
        await logSync(admin, link, { externalRef, outcome: "needs_confirmation", serviceType, requestedBy, warnings });
        return partnerJson({
          status: "needs_confirmation",
          message: MESSAGES.needs_confirmation,
          candidates: candidates.map(candidateJson),
          warnings,
        });
      }
    }

    // ---- Create, or link + fill blanks: one atomic database call
    const fields: Record<string, string | null> = {
      client_name: clientName,
      email,
      phone,
      business_name: businessName,
      address,
      client_type: entityType,
      tax_id: taxId,
      service_type: serviceType,
      notes: serviceNotes,
      assigned_staff_id: staffId,
    };
    const { data, error } = await admin.rpc("partner_enroll_client", {
      p_owner: owner,
      p_external_ref: externalRef,
      p_link_to: linkTo,
      p_fields: fields,
    });
    if (error) throw new Error(`partner_enroll_client failed: ${error.message}`);
    const result = (Array.isArray(data) ? data[0] : data) as
      | { client_id: string | null; outcome: string; filled: string[] | null }
      | undefined;
    if (!result) throw new Error("partner_enroll_client returned nothing");
    if (result.outcome === "not_found") {
      throw new PartnerError("not_found", `client ${linkTo}`, "client not found");
    }
    if (result.outcome === "conflict") {
      throw new PartnerError("conflict", `client ${linkTo ?? existing?.id}`, "that client is already linked to a different MAJR Pro client");
    }
    if (!["created", "linked", "already_linked"].includes(result.outcome) || !result.client_id) {
      throw new Error(`unexpected outcome ${result.outcome}`);
    }
    const outcome = result.outcome as "created" | "linked" | "already_linked";
    const clientId = result.client_id;
    const filled = result.filled ?? [];

    const { data: saved } = await admin.from("clients").select("client_name").eq("id", clientId).maybeSingle();

    const syncedAt = await logSync(admin, link, {
      externalRef, clientId, outcome, serviceType, requestedBy, filled, warnings,
    });
    await partnerAudit(admin, {
      ownerId: owner,
      action: `partner_client_${outcome === "already_linked" ? "synced" : outcome}`,
      entityType: "client",
      entityId: clientId,
      details: {
        partner_firm_id: link.partner_firm_id,
        external_ref: externalRef,
        source: "add_to_majr_books",
        requested_by: requestedBy,
        fields_filled: filled,
        warnings,
      },
      req,
    });

    return partnerJson({
      status: outcome,
      message: MESSAGES[outcome],
      client_id: clientId,
      client_name: (saved?.client_name as string | undefined) ?? clientName,
      profile_path: clientProfilePath(clientId),
      profile_url: clientProfileUrl(clientId),
      fields_filled: filled,
      warnings,
      synced_at: syncedAt,
    });
  } catch (error) {
    // Record the failure so MAJR Pro's client list can show "Synchronization failed".
    if (link && externalRef && !(error instanceof PartnerError && error.code === "invalid_request")) {
      const code = error instanceof PartnerError ? error.code : "internal_error";
      if (code !== "not_eligible") {
        await logSync(admin, link, { externalRef, outcome: "failed", serviceType, requestedBy, error: code });
      }
      await partnerAudit(admin, {
        ownerId: link.books_user_id,
        action: "partner_client_enroll_failed",
        entityType: "client",
        details: { partner_firm_id: link.partner_firm_id, external_ref: externalRef, reason: code },
        req,
      });
    }
    return partnerErrorResponse(error);
  }
}
