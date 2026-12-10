// POST /functions/v1/partner-upload-complete  (request handling; index.ts only serves it)
//
// Server-to-server from MAJR Pro, after PUTting a file to the signed URL:
//
//   Authorization: Bearer <partner token, aud "majr-books-api">
//   { transfer_id }                                    -> confirm / poll
//   { transfer_id, result: "failed", error?: "..." }   -> report a failed upload
//
// Confirms only what is really in storage: the object must exist at the
// transfer's path with exactly the declared size. A wrong-size object is
// removed so a retry can upload again. Not there yet -> status stays
// "uploading" (safe to poll). Calling it again is harmless.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { serviceClient } from "../_shared/security.ts";
import {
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
import { findStoredObject, PARTNER_BUCKET } from "../_shared/partnerFiles.ts";

export async function handle(
  req: Request,
  admin: SupabaseClient = serviceClient(),
  secrets: PartnerSecrets = readPartnerSecrets(),
): Promise<Response> {
  try {
    const { claims, link } = await authenticatePartnerApi(req, admin, secrets);
    const body = await readJsonObject(req);
    const transferId = assertPartnerUuid(body.transfer_id, "transfer_id");
    const reportedFailure = body.result === "failed";
    if (body.result !== undefined && body.result !== null && !reportedFailure) {
      throw new PartnerError("invalid_request", "result", 'result may only be "failed"');
    }
    const reportedError = optionalText(body.error, "error", 500);

    // Only this firm's transfers, and only while the link is active.
    const { data: transfer, error } = await admin
      .from("partner_document_transfers")
      .select("id, client_id, status, storage_path, size_bytes, original_name")
      .eq("id", transferId)
      .eq("partner_firm_id", claims.firm)
      .eq("books_owner_id", link.books_user_id)
      .maybeSingle();
    if (error) throw new Error(`transfer lookup failed: ${error.message}`);
    if (!transfer) throw new PartnerError("not_found", `transfer ${transferId}`, "transfer not found");

    const finish = async (status: string, message: string | null, action: string, extra: Record<string, unknown> = {}) => {
      const { error: updateError } = await admin
        .from("partner_document_transfers")
        .update({ status, error: message })
        .eq("id", transfer.id);
      if (updateError) throw new Error(`transfer update failed: ${updateError.message}`);
      await partnerAudit(admin, {
        ownerId: link.books_user_id,
        action,
        entityType: "client",
        entityId: transfer.client_id,
        details: { partner_firm_id: claims.firm, transfer_id: transfer.id, file_name: transfer.original_name, ...extra },
        req,
      });
      return partnerJson({ transfer_id: transfer.id, status, ...(message ? { message } : {}) });
    };

    if (transfer.status === "transferred") {
      return partnerJson({ transfer_id: transfer.id, status: "transferred" });
    }

    if (reportedFailure) {
      return await finish("failed", reportedError ?? "upload failed (reported by MAJR Pro)", "partner_upload_failed");
    }

    const stored = await findStoredObject(admin, transfer.storage_path);
    if (!stored) {
      return partnerJson({ transfer_id: transfer.id, status: transfer.status, message: "file not received yet" });
    }
    if (stored.size !== transfer.size_bytes) {
      await admin.storage.from(PARTNER_BUCKET).remove([transfer.storage_path]);
      return await finish(
        "failed",
        `received ${stored.size ?? "unknown"} bytes, expected ${transfer.size_bytes}; please retry`,
        "partner_upload_failed",
        { received_bytes: stored.size },
      );
    }
    return await finish("transferred", null, "partner_upload_transferred", { size_bytes: transfer.size_bytes });
  } catch (error) {
    return partnerErrorResponse(error);
  }
}
