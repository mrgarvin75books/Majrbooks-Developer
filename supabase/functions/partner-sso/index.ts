// MAJR Pro single sign-on.
//
// MAJR Pro opens  https://majrbooks.com/sso?t=<token>
// The /sso page posts { token } here. Token payload (see _shared/partner.ts):
//   purpose "sso", firm_id, jti, iat, exp,
//   email     the MAJR Pro user's email (required)
//   redirect  optional path inside MAJR Books to land on, e.g. "/dashboard"
//
// The email must belong to the firm's linked MAJR Books account or one of its
// active team members. No account is created; each person gets their own
// ordinary session. Returns { token_hash, type, redirect } for verifyOtp.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { corsHeaders, errorResponse, HttpError, jsonResponse, serviceClient } from "../_shared/security.ts";
import { requiredString, verifyPartnerToken } from "../_shared/partner.ts";

function safeRedirect(value: unknown): string {
  if (typeof value !== "string") return "/dashboard";
  // Same-site paths only: "/x" but not "//host" or "/\host".
  if (!/^\/(?![/\\])[\w\-./?=&%#]*$/.test(value) || value.length > 512) return "/dashboard";
  return value;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
    const { token } = await req.json().catch(() => ({}));
    const admin = serviceClient();
    const { payload, booksUserId } = await verifyPartnerToken(admin, token, "sso");
    const email = requiredString(payload.email, "email", 254);

    const { data: rows, error } = await admin.rpc("partner_resolve_books_user", {
      p_owner: booksUserId,
      p_email: email,
    });
    if (error) throw error;
    const match = Array.isArray(rows) ? rows[0] : null;
    if (!match) {
      throw new HttpError(
        403,
        "This email has no MAJR Books login for this firm. Ask the firm's owner to invite you from Team.",
      );
    }

    const { data: link, error: linkError } = await admin.auth.admin.generateLink({
      type: "magiclink",
      email: match.email,
    });
    if (linkError || !link?.properties?.hashed_token) {
      throw linkError ?? new Error("Could not create a sign-in link");
    }

    return jsonResponse({
      token_hash: link.properties.hashed_token,
      type: "magiclink",
      redirect: safeRedirect(payload.redirect),
    });
  } catch (error) {
    return errorResponse(error);
  }
});
