// MAJR Pro → a short-lived signed upload URL for one client's documents.
// Server-to-server; the file goes straight to storage, never through here.
//
// POST { token }. Token payload (see _shared/partner.ts):
//   purpose "upload-link", firm_id, jti, iat, exp,
//   client_id   MAJR Books client id (from partner-client-match)
//   file_name   original file name (required)
//   folder      optional sub-folder, e.g. "2026/Tax documents"
//
// The file lands at {owner_id}/{client_id}/{folder}/{timestamp}_{file_name},
// which is exactly where the client's Documents tab already looks.
// Returns { path, signed_url, token }: PUT the file body to signed_url
// (or use storage.uploadToSignedUrl(path, token, file)).
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { assertUuid, corsHeaders, errorResponse, HttpError, jsonResponse, serviceClient } from "../_shared/security.ts";
import { optionalString, requiredString, verifyPartnerToken } from "../_shared/partner.ts";

function safeFolder(value: string | null): string[] {
  if (!value) return [];
  const parts = value.split("/").map((p) => p.trim()).filter(Boolean);
  if (parts.length > 5) throw new HttpError(400, "folder is too deep");
  for (const p of parts) {
    if (p === "." || p === ".." || !/^[\w .()-]{1,80}$/.test(p)) throw new HttpError(400, "folder is invalid");
  }
  return parts;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
    const { token } = await req.json().catch(() => ({}));
    const admin = serviceClient();
    const { payload, booksUserId } = await verifyPartnerToken(admin, token, "upload-link");
    const clientId = assertUuid(payload.client_id, "client_id");
    const fileName = requiredString(payload.file_name, "file_name", 200);
    const folder = safeFolder(optionalString(payload.folder, "folder", 400));

    // The client must belong to this firm's books.
    const { data: client, error } = await admin
      .from("clients")
      .select("id")
      .eq("id", clientId)
      .eq("user_id", booksUserId)
      .maybeSingle();
    if (error) throw error;
    if (!client) throw new HttpError(404, "Client not found for this firm");

    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const path = [booksUserId, clientId, ...folder, `${Date.now()}_${safeName}`].join("/");

    const { data: signed, error: signError } = await admin.storage
      .from("client-documents")
      .createSignedUploadUrl(path);
    if (signError || !signed) throw signError ?? new Error("Could not create an upload link");

    return jsonResponse({ path, signed_url: signed.signedUrl, token: signed.token });
  } catch (error) {
    return errorResponse(error);
  }
});
