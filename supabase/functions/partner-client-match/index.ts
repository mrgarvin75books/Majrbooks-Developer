// MAJR Pro → find or create the matching MAJR Books client. Server-to-server.
//
// POST { token }. Token payload (see _shared/partner.ts):
//   purpose "client-match", firm_id, jti, iat, exp,
//   external_ref   MAJR Pro's id for the client (required)
//   client_name    required when the client has to be created
//   email, phone, business_name, contact_name   optional, used only on create
//
// Returns { client_id, created }. Existing clients are never modified.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { corsHeaders, errorResponse, HttpError, jsonResponse, serviceClient } from "../_shared/security.ts";
import { optionalString, requiredString, verifyPartnerToken } from "../_shared/partner.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
    const { token } = await req.json().catch(() => ({}));
    const admin = serviceClient();
    const { payload, booksUserId } = await verifyPartnerToken(admin, token, "client-match");
    const externalRef = requiredString(payload.external_ref, "external_ref", 128);

    const find = async () => {
      const { data, error } = await admin
        .from("clients")
        .select("id")
        .eq("user_id", booksUserId)
        .eq("external_ref", externalRef)
        .maybeSingle();
      if (error) throw error;
      return data?.id as string | undefined;
    };

    const existing = await find();
    if (existing) return jsonResponse({ client_id: existing, created: false });

    const { data: inserted, error } = await admin
      .from("clients")
      .insert({
        user_id: booksUserId,
        external_ref: externalRef,
        client_name: requiredString(payload.client_name, "client_name"),
        email: optionalString(payload.email, "email", 254),
        phone: optionalString(payload.phone, "phone", 50),
        business_name: optionalString(payload.business_name, "business_name"),
        contact_name: optionalString(payload.contact_name, "contact_name"),
      })
      .select("id")
      .single();

    if (error) {
      // Two requests raced; the unique index kept one. Return that one.
      if (error.code === "23505") {
        const raced = await find();
        if (raced) return jsonResponse({ client_id: raced, created: false });
      }
      throw error;
    }
    return jsonResponse({ client_id: inserted.id, created: true });
  } catch (error) {
    return errorResponse(error);
  }
});
