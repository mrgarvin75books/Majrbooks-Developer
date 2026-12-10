// POST /functions/v1/partner-upload-link  (request handling; index.ts only serves it)
//
// Server-to-server from MAJR Pro: "I want to send this document to this
// client." Returns a signed upload URL for one new file in the client's
// "From MAJR Pro" folder. MAJR Pro PUTs the bytes straight to storage; the
// file never passes through this function.
//
//   Authorization: Bearer <partner token, aud "majr-books-api">
//   { client_id, external_ref?, idempotency_key, file_name, content_type,
//     size_bytes, sha256? }
//
// Idempotent per (firm, idempotency_key):
//   - already transferred      -> { status: "transferred" }, no new URL
//   - earlier attempt unfinished -> same destination path, new URL
//     (if the file actually arrived, it is confirmed instead)
//   - at most MAX_ATTEMPTS URLs per key
// The client must belong to the firm mapped in partner_links; otherwise 404.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { serviceClient } from "../_shared/security.ts";
import {
  assertExternalRef,
  assertIdempotencyKey,
  assertPartnerUuid,
  authenticatePartnerApi,
  PartnerError,
  partnerAudit,
  partnerErrorResponse,
  partnerJson,
  type PartnerSecrets,
  readJsonObject,
  readPartnerSecrets,
} from "../_shared/partnerAuth.ts";
import {
  buildPartnerStoragePath,
  findStoredObject,
  PARTNER_BUCKET,
  validateFileMeta,
} from "../_shared/partnerFiles.ts";

export const MAX_ATTEMPTS = 5;

interface TransferRow {
  id: string;
  client_id: string;
  status: "pending" | "uploading" | "transferred" | "failed";
  storage_path: string;
  size_bytes: number;
  attempts: number;
  original_name: string;
}

export async function handle(
  req: Request,
  admin: SupabaseClient = serviceClient(),
  secrets: PartnerSecrets = readPartnerSecrets(),
  now: () => number = Date.now,
): Promise<Response> {
  let ownerForAudit: string | null = null;
  let firmForAudit: string | null = null;
  try {
    const { claims, link } = await authenticatePartnerApi(req, admin, secrets);
    const owner = link.books_user_id;
    ownerForAudit = owner;
    firmForAudit = claims.firm;

    const body = await readJsonObject(req);
    const clientId = assertPartnerUuid(body.client_id, "client_id");
    const externalRef = body.external_ref === undefined || body.external_ref === null
      ? null
      : assertExternalRef(body.external_ref);
    const idempotencyKey = assertIdempotencyKey(body.idempotency_key);
    const file = validateFileMeta(body);

    // The client must belong to this firm (and match external_ref if given).
    const { data: client, error: clientError } = await admin
      .from("clients")
      .select("id, external_ref")
      .eq("id", clientId)
      .eq("user_id", owner)
      .maybeSingle();
    if (clientError) throw new Error(`client lookup failed: ${clientError.message}`);
    if (!client || (externalRef !== null && client.external_ref !== externalRef)) {
      throw new PartnerError("not_found", `client ${clientId} not in firm ${claims.firm}`, "client not found");
    }

    const loadTransfer = async (): Promise<TransferRow | null> => {
      const { data, error } = await admin
        .from("partner_document_transfers")
        .select("id, client_id, status, storage_path, size_bytes, attempts, original_name")
        .eq("partner_firm_id", claims.firm)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (error) throw new Error(`transfer lookup failed: ${error.message}`);
      return data as TransferRow | null;
    };

    let transfer = await loadTransfer();

    if (transfer) {
      if (transfer.client_id !== clientId) {
        throw new PartnerError("conflict", "idempotency key reused for another client", "idempotency_key was already used for a different client");
      }
      if (transfer.status === "transferred") {
        return partnerJson({ transfer_id: transfer.id, status: "transferred", path: transfer.storage_path });
      }
      // An earlier attempt may have uploaded without confirming: confirm it now.
      const stored = await findStoredObject(admin, transfer.storage_path);
      if (stored && stored.size === transfer.size_bytes) {
        await admin.from("partner_document_transfers")
          .update({ status: "transferred", error: null })
          .eq("id", transfer.id);
        return partnerJson({ transfer_id: transfer.id, status: "transferred", path: transfer.storage_path });
      }
      if (stored) {
        // Wrong size at our reserved path: clear it so the retry can upload.
        await admin.storage.from(PARTNER_BUCKET).remove([transfer.storage_path]);
      }
      if (transfer.attempts >= MAX_ATTEMPTS) {
        throw new PartnerError("too_many_attempts", `transfer ${transfer.id}`, `this document has already been tried ${MAX_ATTEMPTS} times`);
      }
      // A retry may correct the file details; keep the path unless the name changed.
      const samePath = transfer.storage_path.endsWith(`_${file.safeName}`);
      const path = samePath ? transfer.storage_path : buildPartnerStoragePath(owner, clientId, file.safeName, now());
      const { error: updateError } = await admin.from("partner_document_transfers").update({
        original_name: file.originalName,
        content_type: file.contentType,
        size_bytes: file.sizeBytes,
        sha256: file.sha256,
        storage_path: path,
        status: "pending",
        error: null,
      }).eq("id", transfer.id);
      if (updateError) throw new Error(`transfer update failed: ${updateError.message}`);
      transfer = { ...transfer, storage_path: path, size_bytes: file.sizeBytes, status: "pending" };
    } else {
      const path = buildPartnerStoragePath(owner, clientId, file.safeName, now());
      const { data: inserted, error: insertError } = await admin
        .from("partner_document_transfers")
        .insert({
          partner_firm_id: claims.firm,
          books_owner_id: owner,
          client_id: clientId,
          idempotency_key: idempotencyKey,
          original_name: file.originalName,
          content_type: file.contentType,
          size_bytes: file.sizeBytes,
          sha256: file.sha256,
          storage_path: path,
          status: "pending",
        })
        .select("id, client_id, status, storage_path, size_bytes, attempts, original_name")
        .single();
      if (insertError) {
        // Two requests with the same key at once: the other one won.
        if ((insertError as { code?: string }).code === "23505") {
          throw new PartnerError("conflict", "concurrent request", "this document is already being transferred; retry in a moment");
        }
        throw new Error(`transfer insert failed: ${insertError.message}`);
      }
      transfer = inserted as TransferRow;
    }

    const { data: signed, error: signError } = await admin.storage
      .from(PARTNER_BUCKET)
      .createSignedUploadUrl(transfer.storage_path);
    if (signError || !signed?.signedUrl) {
      await admin.from("partner_document_transfers")
        .update({ status: "failed", error: "could not create upload URL" })
        .eq("id", transfer.id);
      throw new Error(`createSignedUploadUrl failed: ${signError?.message ?? "no url"}`);
    }

    await admin.from("partner_document_transfers")
      .update({ status: "uploading", attempts: transfer.attempts + 1, error: null })
      .eq("id", transfer.id);

    await partnerAudit(admin, {
      ownerId: owner,
      action: "partner_upload_link",
      entityType: "client",
      entityId: clientId,
      details: {
        partner_firm_id: claims.firm,
        transfer_id: transfer.id,
        file_name: file.originalName,
        size_bytes: file.sizeBytes,
        attempt: transfer.attempts + 1,
      },
      req,
    });

    return partnerJson({
      transfer_id: transfer.id,
      status: "uploading",
      upload_url: signed.signedUrl,
      token: signed.token,
      path: transfer.storage_path,
      method: "PUT",
      headers: { "Content-Type": file.contentType },
    });
  } catch (error) {
    if (ownerForAudit && error instanceof PartnerError && !["invalid_request", "conflict"].includes(error.code)) {
      await partnerAudit(admin, {
        ownerId: ownerForAudit,
        action: "partner_upload_link_denied",
        entityType: "client",
        details: { partner_firm_id: firmForAudit, reason: error.code },
        req,
      });
    }
    return partnerErrorResponse(error);
  }
}
