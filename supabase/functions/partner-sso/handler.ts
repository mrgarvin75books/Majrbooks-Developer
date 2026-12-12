// POST /functions/v1/partner-sso  (request handling; index.ts only serves it)
//
// Exchanges a MAJR Pro SSO token for a one-time Supabase sign-in token for the
// staff member's OWN MAJR Books account (decision 2026-12-10). Called by the
// MAJR Books /sso page in the browser, body { "token": "<partner SSO JWT>" }.
//
// Steps: verify the partner token (aud majr-books-sso, HS256, <= 120 s) ->
// consume its jti (single use) -> require an active partner_links row ->
// resolve the user: the firm owner, or an active team member of that owner,
// whose MAJR Books email equals the token's `sub` -> check the account is not
// banned and that its books are exactly the mapped firm's -> generate a magic
// link server-side (no email is sent) -> return its hashed token. The page then
// calls supabase.auth.verifyOtp(), which creates a normal session.
//
// Option B (body { "pro_access_token": "<MAJR Pro Supabase access token>" }):
// the user's existing MAJR Pro login, checked with MAJR Pro's own Supabase Auth
// (see _shared/proSession.ts). There is no firm id, so the firm is the active
// partner_links row whose owner the user is, or is an active team member of.
//
// Accounts: if the person has no MAJR Books account yet and the firm opted in
// (partner_links.auto_provision_domains contains their email domain), one is
// created and added to the firm as an active team member
// (_shared/partnerProvision.ts). Otherwise no account is ever created.
// Never returns the service-role key or any secret.

import { type SupabaseClient, type User } from "https://esm.sh/@supabase/supabase-js@2";
import { getScopeOwnerId, serviceClient } from "../_shared/security.ts";
import {
  AUD_SSO,
  consumeJti,
  PartnerError,
  partnerAudit,
  partnerErrorBody,
  type ActiveLink,
  LINK_COLUMNS,
  type PartnerSecrets,
  readPartnerSecrets,
  requireActiveLink,
  verifyPartnerToken,
} from "../_shared/partnerAuth.ts";
import { type ProConfig, readProConfig, verifyProSession } from "../_shared/proSession.ts";
import { canProvision, provisionStaff } from "../_shared/partnerProvision.ts";

// Browser callers: only MAJR Books' own web origins.
function allowedOrigins(): string[] {
  const appUrl = Deno.env.get("APP_URL") || "https://majrbooks.com";
  const list = [appUrl, ...(Deno.env.get("ALLOWED_APP_ORIGINS") ?? "").split(",")];
  const out = new Set<string>();
  for (const raw of list) {
    try {
      const o = new URL(raw.trim()).origin;
      out.add(o);
      // majrbooks.com and www.majrbooks.com both serve the app
      const u = new URL(o);
      if (u.hostname.startsWith("www.")) out.add(`${u.protocol}//${u.hostname.slice(4)}`);
      else out.add(`${u.protocol}//www.${u.hostname}`);
    } catch { /* ignore malformed entries */ }
  }
  return [...out];
}

function corsFor(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
  if (allowedOrigins().includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function respond(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsFor(req), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function isBanned(user: User): boolean {
  const until = (user as { banned_until?: string | null }).banned_until;
  return !!until && new Date(until).getTime() > Date.now();
}

/** The owner, or an active team member of the owner, whose email is `email`. */
async function resolveUser(admin: SupabaseClient, ownerId: string, email: string): Promise<User> {
  const { data: ownerData, error: ownerError } = await admin.auth.admin.getUserById(ownerId);
  if (ownerError || !ownerData?.user) throw new PartnerError("not_authorized", `owner ${ownerId} not found`);
  if ((ownerData.user.email ?? "").toLowerCase() === email) return ownerData.user;

  const { data: members, error } = await admin
    .from("team_members")
    .select("user_id, email")
    .eq("owner_id", ownerId)
    .eq("is_active", true)
    .not("user_id", "is", null);
  if (error) throw new Error(`team_members lookup failed: ${error.message}`);

  for (const m of members ?? []) {
    if ((m.email ?? "").toLowerCase() !== email) continue;
    const { data } = await admin.auth.admin.getUserById(m.user_id);
    // The login email must match too, not only the address the invite went to.
    if (data?.user && (data.user.email ?? "").toLowerCase() === email) return data.user;
  }
  throw new PartnerError("not_authorized", `no MAJR Books user for ${email} in firm ${ownerId}`);
}

/**
 * The firm user: their existing account, or (if the firm opted in) a new one.
 * A concurrent first sign-in may create the account between our lookup and
 * createUser; then the lookup is simply repeated.
 */
async function resolveOrProvision(
  admin: SupabaseClient,
  link: ActiveLink,
  email: string,
  fullName: string | undefined,
  details: Record<string, unknown>,
): Promise<User> {
  try {
    return await resolveUser(admin, link.books_user_id, email);
  } catch (e) {
    if (!(e instanceof PartnerError) || !canProvision(link, email)) throw e;
  }
  try {
    const user = await provisionStaff(admin, link, email, fullName);
    details.account_created = true;
    return user;
  } catch (e) {
    if (!(e instanceof PartnerError)) throw e;
    return await resolveUser(admin, link.books_user_id, email).catch(() => {
      throw e;
    });
  }
}

/** Option B: the active firm this user belongs to (owner or active team member). */
async function linkForUser(
  admin: SupabaseClient,
  email: string,
  fullName: string | undefined,
  details: Record<string, unknown>,
): Promise<{ link: ActiveLink; user: User }> {
  const { data: links, error } = await admin
    .from("partner_links")
    .select(LINK_COLUMNS)
    .eq("is_active", true);
  if (error) throw new Error(`partner_links lookup failed: ${error.message}`);

  const active = (links ?? []) as ActiveLink[];
  const matches: { link: ActiveLink; user: User }[] = [];
  for (const link of active) {
    try {
      matches.push({ link, user: await resolveUser(admin, link.books_user_id, email) });
    } catch (e) {
      if (!(e instanceof PartnerError)) throw e;
    }
  }
  if (matches.length === 0) {
    // No account yet: create one only if exactly one firm takes this email domain.
    const takers = active.filter((l) => canProvision(l, email));
    if (takers.length !== 1) {
      // The detail is logged server-side only (partnerErrorBody). It says why no
      // account was created: no firm takes this domain, or more than one does.
      throw new PartnerError(
        "not_authorized",
        `no linked MAJR Books user for ${email}; firms auto-provisioning its domain: ${
          takers.map((l) => l.partner_firm_id).join(",") || "none"
        } (of ${active.length} active)`,
      );
    }
    return { link: takers[0], user: await resolveOrProvision(admin, takers[0], email, fullName, details) };
  }
  // The firm whose books this user actually works in.
  const scopeOwner = await getScopeOwnerId(admin, matches[0].user.id);
  const match = matches.find((m) => m.link.books_user_id === scopeOwner);
  if (!match) throw new PartnerError("not_authorized", `user ${matches[0].user.id} works in ${scopeOwner}, which is not linked`);
  return match;
}

export async function handle(
  req: Request,
  admin: SupabaseClient = serviceClient(),
  secrets: PartnerSecrets = readPartnerSecrets(),
  pro: ProConfig | null = readProConfig(),
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsFor(req) });
  if (req.method !== "POST") return respond(req, { error: "invalid_request" }, 405);

  let ownerForAudit: string | null = null;
  let firmForAudit: string | null = null;
  let method = "partner_token";

  try {
    let body: { token?: unknown; pro_access_token?: unknown };
    try {
      body = await req.json();
    } catch {
      throw new PartnerError("invalid_request", "body is not JSON");
    }

    let email: string;
    let link: ActiveLink;
    let user: User;
    const details: Record<string, unknown> = {};

    if (body?.pro_access_token !== undefined) {
      // Option B: existing MAJR Pro login
      method = "majr_pro_session";
      const proUser = await verifyProSession(body.pro_access_token, pro, fetchFn);
      email = proUser.email;
      ({ link, user } = await linkForUser(admin, email, proUser.fullName, details));
      ownerForAudit = link.books_user_id;
      firmForAudit = link.partner_firm_id;
      details.pro_user_id = proUser.id;
    } else {
      // Option A: signed single-use pass from MAJR Pro's server
      const claims = await verifyPartnerToken(body?.token, { audience: AUD_SSO, secrets });
      firmForAudit = claims.firm;
      email = (claims.sub ?? "").trim().toLowerCase();
      if (!email || !email.includes("@")) throw new PartnerError("invalid_token", "SSO token has no staff email (sub)");

      await consumeJti(admin, claims, "sso");
      link = await requireActiveLink(admin, claims.firm);
      ownerForAudit = link.books_user_id;
      details.jti = claims.jti;
      user = await resolveOrProvision(admin, link, email, undefined, details);
    }

    if (isBanned(user)) throw new PartnerError("not_authorized", `user ${user.id} is banned`);

    // The session must open exactly the mapped firm's books.
    const scopeOwner = await getScopeOwnerId(admin, user.id);
    if (scopeOwner !== link.books_user_id) {
      throw new PartnerError("not_authorized", `user ${user.id} works in ${scopeOwner}, not ${link.books_user_id}`);
    }

    const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
      type: "magiclink",
      email: user.email!,
    });
    const hashedToken = linkData?.properties?.hashed_token;
    if (linkError || !hashedToken) throw new Error(`generateLink failed: ${linkError?.message ?? "no token"}`);
    const verificationType = linkData.properties.verification_type ?? "magiclink";

    await partnerAudit(admin, {
      ownerId: link.books_user_id,
      userId: user.id,
      action: "partner_sso",
      entityType: "partner_link",
      details: { partner_firm_id: link.partner_firm_id, staff_email: email, method, ...details },
      req,
    });

    return respond(req, { token_hash: hashedToken, type: verificationType, redirect_to: "/dashboard" });
  } catch (error) {
    if (ownerForAudit && error instanceof PartnerError) {
      await partnerAudit(admin, {
        ownerId: ownerForAudit,
        action: "partner_sso_denied",
        entityType: "partner_link",
        details: { partner_firm_id: firmForAudit, reason: error.code, method },
        req,
      });
    }
    const { status, body } = partnerErrorBody(error);
    return respond(req, body, status);
  }
}
