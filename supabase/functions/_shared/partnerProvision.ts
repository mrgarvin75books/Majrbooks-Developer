// Just-in-time accounts for MAJR Pro staff (decision 2026-12-11).
//
// When a MAJR Pro staff member signs in through partner-sso and has no MAJR
// Books account yet, partner-sso creates one and adds it to the linked firm as
// an active team member, so clicking "Bookkeeping" in MAJR Pro goes straight to
// the dashboard with no invite and no sign-up.
//
// Only for firms that opted in: partner_links.auto_provision_domains lists the
// email domains allowed (e.g. {prm3tax.com}); NULL or empty means never.
// The role is partner_links.auto_provision_role ('employee' or 'accountant',
// never 'admin'). The firm owner can change it later in User Permissions.
//
// Never: attaches an email that already has a MAJR Books account (a client,
// another firm's user, or a team member whose login email differs), creates
// owners or admins, or sets a password (the account signs in through SSO; the
// person can set a password with "Forgot password" if they ever need one).

import type { SupabaseClient, User } from "https://esm.sh/@supabase/supabase-js@2";
import { type ActiveLink, PartnerError } from "./partnerAuth.ts";

type Role = "employee" | "accountant";

// Same defaults as src/hooks/usePermissions.ts DEFAULT_PERMISSIONS (keep in sync).
const MODULE_DEFAULTS: Record<Role, Record<string, [boolean, boolean]>> = {
  accountant: {
    bookkeeping: [true, true], invoices: [true, true], payroll: [true, false], tax: [true, true],
    reports: [true, false], crm: [true, true], billing: [false, false], settings: [false, false], team: [false, false],
  },
  employee: {
    bookkeeping: [true, false], invoices: [true, false], payroll: [false, false], tax: [false, false],
    reports: [true, false], crm: [true, false], billing: [false, false], settings: [false, false], team: [false, false],
  },
};

export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

/** True if this firm creates accounts for this (already lower-cased) email. */
export function canProvision(link: ActiveLink, email: string): boolean {
  const domains = link.auto_provision_domains;
  if (!Array.isArray(domains) || domains.length === 0) return false;
  const d = emailDomain(email);
  return domains.some((x) => typeof x === "string" && x.trim().toLowerCase() === d);
}

function splitName(fullName: string | undefined, email: string): { first: string; last: string } {
  const name = (fullName ?? "").trim();
  if (name) {
    const i = name.lastIndexOf(" ");
    return i > 0 ? { first: name.slice(0, i), last: name.slice(i + 1) } : { first: name, last: "" };
  }
  return { first: email.slice(0, email.indexOf("@")), last: "" };
}

/**
 * Creates the account and its team membership. Returns the new user.
 * Throws not_authorized when the email can't be given an account in this firm.
 */
export async function provisionStaff(
  admin: SupabaseClient,
  link: ActiveLink,
  email: string,
  fullName?: string,
): Promise<User> {
  if (!canProvision(link, email)) throw new PartnerError("not_authorized", `auto-provisioning not allowed for ${email}`);
  const owner = link.books_user_id;
  const role: Role = link.auto_provision_role === "accountant" ? "accountant" : "employee";

  // This firm's rows for the email: a pending invite is reused; a linked row
  // whose login email differs means the person already has another account.
  const { data: rows, error: rowsError } = await admin
    .from("team_members")
    .select("id, user_id, email")
    .eq("owner_id", owner);
  if (rowsError) throw new Error(`team_members lookup failed: ${rowsError.message}`);
  const mine = (rows ?? []).filter((r: { email?: string | null }) => (r.email ?? "").trim().toLowerCase() === email);
  if (mine.some((r: { user_id?: string | null }) => r.user_id)) {
    throw new PartnerError("not_authorized", `${email} is already linked to another MAJR Books login in firm ${owner}`);
  }
  const pending = mine[0] as { id: string } | undefined;

  const name = splitName(fullName, email);
  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: {
      full_name: [name.first, name.last].filter(Boolean).join(" "),
      is_team_member: true, // no owner trial or default categories (handle_new_user)
      created_via: "majr_pro_sso",
    },
  });
  if (createError || !created?.user) {
    // Most often: the email already has a MAJR Books account outside this firm.
    throw new PartnerError("not_authorized", `could not create an account for ${email}: ${createError?.message ?? "no user"}`);
  }
  const user = created.user;

  const now = new Date().toISOString();
  const member = pending
    ? await admin
      .from("team_members")
      .update({ user_id: user.id, is_active: true, invite_accepted_at: now, invite_token: null })
      .eq("id", pending.id)
    : await admin.from("team_members").insert({
      owner_id: owner,
      user_id: user.id,
      email,
      first_name: name.first,
      last_name: name.last,
      role,
      is_active: true,
      can_edit: role === "accountant",
      invite_accepted_at: now,
    }).select("id").single();

  if (member.error) {
    await admin.auth.admin.deleteUser(user.id); // don't leave an account outside any firm
    throw new Error(`team_members write failed: ${member.error.message}`);
  }

  if (!pending) {
    const memberId = (member.data as { id: string }).id;
    const access = Object.entries(MODULE_DEFAULTS[role]).map(([module_name, [can_view, can_edit]]) => ({
      team_member_id: memberId,
      module_name,
      can_view,
      can_edit,
      can_delete: false,
    }));
    const { error: accessError } = await admin.from("module_access").insert(access);
    if (accessError) console.error("module_access insert failed:", accessError.message);
  }
  return user;
}
