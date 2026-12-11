// Run: DENO_NO_PACKAGE_JSON=1 deno test --allow-env supabase/functions/partner-sso/
// Exercises the partner-sso decisions against a fake service-role client.
import { assertEquals, assertExists } from "jsr:@std/assert@1";
import { handle } from "./handler.ts";
import { AUD_API, AUD_SSO, newJti, signPartnerToken } from "../_shared/partnerAuth.ts";

const SECRET = "test-secret-0123456789-abcdefghijklmnop";
const secrets = { current: SECRET, previous: null };

const OWNER_A = "00000000-0000-4000-8000-0000000000a0";
const STAFF_A = "00000000-0000-4000-8000-0000000000a1";
const DRIFT_A = "00000000-0000-4000-8000-0000000000a2"; // invited as one email, logs in with another
const OWNER_B = "00000000-0000-4000-8000-0000000000b0";
const BANNED_A = "00000000-0000-4000-8000-0000000000a3";

const users: Record<string, { id: string; email: string; banned_until?: string }> = {
  [OWNER_A]: { id: OWNER_A, email: "Owner@FirmA.test" },
  [STAFF_A]: { id: STAFF_A, email: "staff@firma.test" },
  [DRIFT_A]: { id: DRIFT_A, email: "personal@gmail.test" },
  [OWNER_B]: { id: OWNER_B, email: "owner@firmb.test" },
  [BANNED_A]: { id: BANNED_A, email: "banned@firma.test", banned_until: "2999-01-01T00:00:00Z" },
};

const teamMembers = [
  { owner_id: OWNER_A, user_id: STAFF_A, email: "Staff@FirmA.test", is_active: true },
  { owner_id: OWNER_A, user_id: DRIFT_A, email: "drift@firma.test", is_active: true },
  { owner_id: OWNER_A, user_id: BANNED_A, email: "banned@firma.test", is_active: true },
  { owner_id: OWNER_A, user_id: null, email: "pending@firma.test", is_active: true },
  { owner_id: OWNER_A, user_id: OWNER_B, email: "owner@firmb.test", is_active: false },
];

type FakeLink = {
  books_user_id: string;
  is_active: boolean;
  auto_provision_domains?: string[] | null;
  auto_provision_role?: string | null;
};

function fakeAdmin(links: Record<string, FakeLink>, opts: { failMemberInsert?: boolean } = {}) {
  const usedJti = new Set<string>();
  const audits: Record<string, unknown>[] = [];
  const generated: string[] = [];
  const created: string[] = [];
  const deleted: string[] = [];
  const moduleAccess: Record<string, unknown>[] = [];
  // Per-instance copies: provisioning tests add users and rows.
  const userDb: Record<string, { id: string; email: string; banned_until?: string }> = structuredClone(users);
  const members: Record<string, unknown>[] = teamMembers.map((m, i) => ({ id: `tm-${i}`, ...m }));
  const admin = {
    audits,
    generated,
    created,
    deleted,
    moduleAccess,
    members,
    userDb,
    auth: {
      admin: {
        getUserById: (id: string) =>
          Promise.resolve(userDb[id] ? { data: { user: userDb[id] }, error: null } : { data: { user: null }, error: { message: "nf" } }),
        generateLink: ({ email }: { type: string; email: string }) => {
          generated.push(email);
          return Promise.resolve({ data: { properties: { hashed_token: `hash-for-${email}`, verification_type: "magiclink" } }, error: null });
        },
        createUser: ({ email }: { email: string }) => {
          if (Object.values(userDb).some((u) => u.email.toLowerCase() === email.toLowerCase())) {
            return Promise.resolve({ data: { user: null }, error: { message: "A user with this email address has already been registered" } });
          }
          const id = `00000000-0000-4000-8000-${String(created.length + 1).padStart(12, "c")}`;
          userDb[id] = { id, email };
          created.push(email);
          return Promise.resolve({ data: { user: userDb[id] }, error: null });
        },
        deleteUser: (id: string) => {
          delete userDb[id];
          deleted.push(id);
          return Promise.resolve({ error: null });
        },
      },
    },
    from(table: string) {
      const filters: [string, string, unknown][] = [];
      let patch: Record<string, unknown> | null = null;
      const rows = () => {
        let list: Record<string, unknown>[] = [];
        if (table === "team_members") list = members;
        if (table === "partner_links") list = Object.entries(links).map(([k, v]) => ({ partner_firm_id: k, ...v }));
        return list.filter((r) =>
          filters.every(([op, col, val]) => (op === "eq" ? r[col] === val : op === "notnull" ? r[col] !== null : true))
        );
      };
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (c: string, v: unknown) => (filters.push(["eq", c, v]), chain),
        not: (c: string) => (filters.push(["notnull", c, null]), chain),
        delete: () => chain,
        update: (p: Record<string, unknown>) => ((patch = p), chain),
        lt: () => Promise.resolve({ error: null }),
        maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
        then: (res: (v: unknown) => unknown) => {
          if (patch) {
            for (const r of rows()) Object.assign(r, patch);
            return Promise.resolve({ data: null, error: null }).then(res);
          }
          return Promise.resolve({ data: rows(), error: null }).then(res);
        },
        insert: (row: Record<string, unknown> | Record<string, unknown>[]) => {
          let result: { error: unknown } = { error: null };
          let newId: string | null = null;
          if (table === "partner_token_uses") {
            const r = row as Record<string, unknown>;
            if (usedJti.has(r.jti as string)) result = { error: { code: "23505", message: "dup" } };
            else usedJti.add(r.jti as string);
          }
          if (table === "audit_logs") audits.push(row as Record<string, unknown>);
          if (table === "module_access") moduleAccess.push(...(row as Record<string, unknown>[]));
          if (table === "team_members") {
            if (opts.failMemberInsert) result = { error: { message: "insert failed" } };
            else {
              newId = `tm-new-${members.length}`;
              members.push({ id: newId, ...(row as Record<string, unknown>) });
            }
          }
          return Object.assign(Promise.resolve(result), {
            select: () => ({ single: () => Promise.resolve({ data: newId ? { id: newId } : null, error: result.error }) }),
          });
        },
      };
      return chain;
    },
  };
  return admin;
}

const LINKS = {
  firm_a: { books_user_id: OWNER_A, is_active: true },
  firm_b: { books_user_id: OWNER_B, is_active: true },
  firm_off: { books_user_id: OWNER_B, is_active: false },
};

async function token(over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return await signPartnerToken(
    // deno-lint-ignore no-explicit-any
    { iss: "majr-pro", aud: AUD_SSO, firm: "firm_a", sub: "owner@firma.test", iat: now, exp: now + 60, jti: newJti(), ...over } as any,
    SECRET,
  );
}

function post(body: unknown, origin = "https://majrbooks.com") {
  return new Request("https://x.supabase.co/functions/v1/partner-sso", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function call(admin: ReturnType<typeof fakeAdmin>, req: Request) {
  // deno-lint-ignore no-explicit-any
  const res = await handle(req, admin as any, secrets);
  return { status: res.status, body: await res.json(), headers: res.headers };
}

Deno.test("firm owner is signed in as themself (email match is case-insensitive)", async () => {
  const admin = fakeAdmin(LINKS);
  const r = await call(admin, post({ token: await token({ sub: "OWNER@firma.test" }) }));
  assertEquals(r.status, 200);
  assertEquals(r.body, { token_hash: "hash-for-Owner@FirmA.test", type: "magiclink", redirect_to: "/dashboard" });
  assertEquals(r.headers.get("Cache-Control"), "no-store");
  const audit = admin.audits.find((a) => a.action === "partner_sso");
  assertExists(audit);
  assertEquals(audit.user_id, OWNER_A);
});

Deno.test("an active team member is signed in as their own account", async () => {
  const admin = fakeAdmin(LINKS);
  const r = await call(admin, post({ token: await token({ sub: "staff@firma.test" }) }));
  assertEquals(r.status, 200);
  assertEquals(admin.generated, ["staff@firma.test"]);
});

Deno.test("no account is created for unknown staff; pending invites and email mismatches are refused", async () => {
  for (const sub of ["newperson@firma.test", "pending@firma.test", "drift@firma.test", "personal@gmail.test"]) {
    const admin = fakeAdmin(LINKS);
    const r = await call(admin, post({ token: await token({ sub }) }));
    assertEquals(r.status, 403, sub);
    assertEquals(r.body.error, "not_authorized");
    assertEquals(admin.generated.length, 0);
  }
});

Deno.test("firm A's token can't sign in firm B's owner or B's people", async () => {
  const admin = fakeAdmin(LINKS);
  const r = await call(admin, post({ token: await token({ firm: "firm_a", sub: "owner@firmb.test" }) }));
  assertEquals(r.status, 403);
  assertEquals(admin.generated.length, 0);
});

Deno.test("banned users are refused", async () => {
  const admin = fakeAdmin(LINKS);
  const r = await call(admin, post({ token: await token({ sub: "banned@firma.test" }) }));
  assertEquals(r.status, 403);
});

Deno.test("inactive and unknown firms are refused with the same answer", async () => {
  for (const firm of ["firm_off", "firm_nope"]) {
    const admin = fakeAdmin(LINKS);
    const r = await call(admin, post({ token: await token({ firm, sub: "owner@firmb.test" }) }));
    assertEquals(r.status, 403);
    assertEquals(r.body, { error: "integration_disabled" });
  }
});

Deno.test("a token works once", async () => {
  const admin = fakeAdmin(LINKS);
  const t = await token();
  assertEquals((await call(admin, post({ token: t }))).status, 200);
  const again = await call(admin, post({ token: t }));
  assertEquals(again.status, 401);
  assertEquals(again.body.error, "token_already_used");
});

Deno.test("expired, API-audience, unsigned, missing-sub and malformed requests are refused", async () => {
  const admin = fakeAdmin(LINKS);
  const now = Math.floor(Date.now() / 1000);
  const expired = await call(admin, post({ token: await token({ iat: now - 300, exp: now - 240 }) }));
  assertEquals([expired.status, expired.body.error], [401, "expired_token"]);
  const api = await call(admin, post({ token: await token({ aud: AUD_API }) }));
  assertEquals([api.status, api.body.error], [401, "invalid_token"]);
  const noSub = await call(admin, post({ token: await token({ sub: undefined }) }));
  assertEquals([noSub.status, noSub.body.error], [401, "invalid_token"]);
  const notJson = await call(admin, post("not json"));
  assertEquals(notJson.status, 400);
  const noToken = await call(admin, post({}));
  assertEquals(noToken.status, 401);
  assertEquals(admin.generated.length, 0);
});

Deno.test("CORS: only MAJR Books origins are allowed to read the answer", async () => {
  const admin = fakeAdmin(LINKS);
  const ok = await call(admin, post({ token: await token() }, "https://www.majrbooks.com"));
  assertEquals(ok.headers.get("Access-Control-Allow-Origin"), "https://www.majrbooks.com");
  const evil = await call(admin, post({ token: await token() }, "https://evil.example"));
  assertEquals(evil.headers.get("Access-Control-Allow-Origin"), null);
  // deno-lint-ignore no-explicit-any
  const pre = await handle(new Request("https://x", { method: "OPTIONS", headers: { Origin: "https://majrbooks.com" } }), admin as any, secrets);
  assertEquals(pre.status, 204);
});

Deno.test("switched off when the shared secret is not configured", async () => {
  const admin = fakeAdmin(LINKS);
  // deno-lint-ignore no-explicit-any
  const res = await handle(post({ token: await token() }), admin as any, { current: null });
  assertEquals(res.status, 503);
});

// ---------------------------------------------------------------------------
// Option B: the user's existing MAJR Pro login (pro_access_token)
// ---------------------------------------------------------------------------
const PRO = { url: "https://pro.supabase.test", key: "sb_publishable_test" };
const proUsers: Record<string, Record<string, unknown>> = {
  "aaa.owner.sig": { id: "pro-1", email: "Owner@FirmA.test", email_confirmed_at: "2026-01-01T00:00:00Z" },
  "aaa.staff.sig": { id: "pro-2", email: "staff@firma.test", email_confirmed_at: "2026-01-01T00:00:00Z" },
  "aaa.ownerb.sig": { id: "pro-3", email: "owner@firmb.test", email_confirmed_at: "2026-01-01T00:00:00Z" },
  "aaa.stranger.sig": { id: "pro-4", email: "someone@else.test", email_confirmed_at: "2026-01-01T00:00:00Z" },
  "aaa.unconfirmed.sig": { id: "pro-5", email: "staff@firma.test", email_confirmed_at: null },
  "aaa.anon.sig": { id: "pro-6", email: "staff@firma.test", email_confirmed_at: "2026-01-01T00:00:00Z", is_anonymous: true },
  "aaa.pending.sig": { id: "pro-7", email: "pending@firma.test", email_confirmed_at: "2026-01-01T00:00:00Z" },
};

function proFetch() {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn = ((url: string, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({ url, headers });
    const token = (headers.Authorization ?? "").replace(/^Bearer /, "");
    const user = headers.apikey === PRO.key ? proUsers[token] : undefined;
    return Promise.resolve(
      user
        ? new Response(JSON.stringify(user), { status: 200 })
        : new Response(JSON.stringify({ msg: "invalid JWT" }), { status: 401 }),
    );
  }) as typeof fetch;
  return { fn, calls };
}

async function callPro(
  admin: ReturnType<typeof fakeAdmin>,
  body: unknown,
  opts: { pro?: typeof PRO | null; fetch?: ReturnType<typeof proFetch> } = {},
) {
  const f = opts.fetch ?? proFetch();
  // deno-lint-ignore no-explicit-any
  const res = await handle(post(body), admin as any, { current: null, previous: null }, opts.pro === undefined ? PRO : opts.pro, f.fn);
  return { status: res.status, body: await res.json(), calls: f.calls };
}

Deno.test("MAJR Pro login: the firm owner gets their own account, checked with MAJR Pro's auth", async () => {
  const admin = fakeAdmin(LINKS);
  const r = await callPro(admin, { pro_access_token: "aaa.owner.sig" });
  assertEquals(r.status, 200);
  assertEquals(r.body.token_hash, "hash-for-Owner@FirmA.test");
  assertEquals(r.calls.length, 1);
  assertEquals(r.calls[0].url, "https://pro.supabase.test/auth/v1/user");
  assertEquals(r.calls[0].headers.apikey, PRO.key);
  const audit = admin.audits.find((a) => a.action === "partner_sso")!;
  const details = audit.details as Record<string, unknown>;
  assertEquals([details.method, details.partner_firm_id, details.pro_user_id], ["majr_pro_session", "firm_a", "pro-1"]);
  // The MAJR Pro token is never written down.
  assertEquals(JSON.stringify(admin.audits).includes("aaa.owner.sig"), false);
});

Deno.test("MAJR Pro login: team members get their own account; the firm is found from the person", async () => {
  const admin = fakeAdmin(LINKS);
  assertEquals((await callPro(admin, { pro_access_token: "aaa.staff.sig" })).status, 200);
  const b = await callPro(admin, { pro_access_token: "aaa.ownerb.sig" });
  assertEquals(b.status, 200);
  assertEquals(admin.generated, ["staff@firma.test", "owner@firmb.test"]);
});

Deno.test("MAJR Pro login: no MAJR Books account, pending invite, firm switched off -> refused", async () => {
  for (const t of ["aaa.stranger.sig", "aaa.pending.sig"]) {
    const admin = fakeAdmin(LINKS);
    const r = await callPro(admin, { pro_access_token: t });
    assertEquals([r.status, r.body.error], [403, "not_authorized"], t);
    assertEquals(admin.generated.length, 0);
  }
  const off = fakeAdmin({ firm_a: { books_user_id: OWNER_A, is_active: false } });
  const r = await callPro(off, { pro_access_token: "aaa.owner.sig" });
  assertEquals([r.status, r.body.error], [403, "not_authorized"]);
});

Deno.test("MAJR Pro login: unconfirmed or anonymous MAJR Pro users are refused", async () => {
  for (const t of ["aaa.unconfirmed.sig", "aaa.anon.sig"]) {
    const admin = fakeAdmin(LINKS);
    const r = await callPro(admin, { pro_access_token: t });
    assertEquals([r.status, r.body.error], [403, "not_authorized"], t);
  }
});

Deno.test("MAJR Pro login: tokens MAJR Pro rejects, malformed tokens, and switched off", async () => {
  const admin = fakeAdmin(LINKS);
  const rejected = await callPro(admin, { pro_access_token: "aaa.forged.sig" });
  assertEquals([rejected.status, rejected.body.error], [401, "expired_token"]);
  for (const bad of ["not-a-jwt", 123, "", "a.b.c.d", "x".repeat(9000)]) {
    const r = await callPro(admin, { pro_access_token: bad });
    assertEquals([r.status, r.body.error], [401, "invalid_token"], String(bad).slice(0, 20));
    assertEquals(r.calls.length, 0);
  }
  const off = await callPro(admin, { pro_access_token: "aaa.owner.sig" }, { pro: null });
  assertEquals([off.status, off.body.error], [503, "integration_not_configured"]);
  assertEquals(admin.generated.length, 0);
});

Deno.test("MAJR Pro login: MAJR Pro's auth being down is an error, not a sign-in", async () => {
  const admin = fakeAdmin(LINKS);
  const down = { fn: (() => Promise.reject(new Error("timeout"))) as typeof fetch, calls: [] };
  const r = await callPro(admin, { pro_access_token: "aaa.owner.sig" }, { fetch: down });
  assertEquals(r.status, 500);
  assertEquals(admin.generated.length, 0);
});

Deno.test("Option A still works with Option B configured", async () => {
  const admin = fakeAdmin(LINKS);
  // deno-lint-ignore no-explicit-any
  const res = await handle(post({ token: await token() }), admin as any, secrets, PRO, proFetch().fn);
  assertEquals(res.status, 200);
});

// ---------------------------------------------------------------------------
// Accounts created on first sign-in (partner_links.auto_provision_domains)
// ---------------------------------------------------------------------------
const AUTO = {
  firm_a: { books_user_id: OWNER_A, is_active: true, auto_provision_domains: ["firma.test"] },
  firm_b: { books_user_id: OWNER_B, is_active: true },
};
proUsers["aaa.newstaff.sig"] = { id: "pro-8", email: "New.Person@FirmA.test", email_confirmed_at: "2026-01-01T00:00:00Z", user_metadata: { full_name: "New Person" } };
proUsers["aaa.otherdomain.sig"] = { id: "pro-9", email: "new@gmail.test", email_confirmed_at: "2026-01-01T00:00:00Z" };
proUsers["aaa.ownerbagain.sig"] = { id: "pro-10", email: "owner@firmb.test", email_confirmed_at: "2026-01-01T00:00:00Z" };

Deno.test("first sign-in creates the account as an active employee and signs in (MAJR Pro login)", async () => {
  const admin = fakeAdmin(AUTO);
  const r = await callPro(admin, { pro_access_token: "aaa.newstaff.sig" });
  assertEquals(r.status, 200);
  assertEquals(admin.created, ["new.person@firma.test"]);
  assertEquals(admin.generated, ["new.person@firma.test"]);
  const m = admin.members.find((x) => x.email === "new.person@firma.test")!;
  assertEquals([m.owner_id, m.role, m.is_active, m.first_name, m.last_name], [OWNER_A, "employee", true, "New", "Person"]);
  assertEquals(admin.moduleAccess.length, 9);
  assertEquals(admin.moduleAccess.some((a) => a.can_delete), false);
  const audit = admin.audits.find((a) => a.action === "partner_sso")!;
  assertEquals((audit.details as Record<string, unknown>).account_created, true);

  // Second sign-in reuses the account.
  const again = await callPro(admin, { pro_access_token: "aaa.newstaff.sig" });
  assertEquals(again.status, 200);
  assertEquals(admin.created.length, 1);
});

Deno.test("first sign-in creates the account (signed pass)", async () => {
  const admin = fakeAdmin(AUTO);
  const r = await call(admin, post({ token: await token({ sub: "Fresh@FirmA.test" }) }));
  assertEquals(r.status, 200);
  assertEquals(admin.created, ["fresh@firma.test"]);
  const m = admin.members.find((x) => x.email === "fresh@firma.test")!;
  assertEquals([m.first_name, m.role], ["fresh", "employee"]);
});

Deno.test("accountant role when the firm chose it", async () => {
  const admin = fakeAdmin({ firm_a: { ...AUTO.firm_a, auto_provision_role: "accountant" } });
  assertEquals((await callPro(admin, { pro_access_token: "aaa.newstaff.sig" })).status, 200);
  assertEquals(admin.members.find((x) => x.email === "new.person@firma.test")!.role, "accountant");
});

Deno.test("a pending invite is completed instead of adding a second row", async () => {
  const admin = fakeAdmin(AUTO);
  const before = admin.members.length;
  const r = await callPro(admin, { pro_access_token: "aaa.pending.sig" });
  assertEquals(r.status, 200);
  assertEquals(admin.members.length, before);
  const m = admin.members.find((x) => x.email === "pending@firma.test")!;
  assertEquals([m.user_id !== null, m.is_active, m.invite_token], [true, true, null]);
  assertEquals(admin.moduleAccess.length, 0); // the owner's chosen access is kept
});

Deno.test("no account is created: other domain, firm not opted in, firm off, existing account elsewhere", async () => {
  // Domain not allowed
  let admin = fakeAdmin(AUTO);
  let r = await callPro(admin, { pro_access_token: "aaa.otherdomain.sig" });
  assertEquals([r.status, r.body.error, admin.created.length], [403, "not_authorized", 0]);
  // Firm without auto_provision_domains (today's behaviour)
  admin = fakeAdmin(LINKS);
  r = await callPro(admin, { pro_access_token: "aaa.newstaff.sig" });
  assertEquals([r.status, r.body.error, admin.created.length], [403, "not_authorized", 0]);
  // Firm switched off
  admin = fakeAdmin({ firm_a: { ...AUTO.firm_a, is_active: false } });
  r = await callPro(admin, { pro_access_token: "aaa.newstaff.sig" });
  assertEquals([r.status, r.body.error, admin.created.length], [403, "not_authorized", 0]);
  // Signed pass for a firm switched off
  const off = await call(fakeAdmin({ firm_a: { ...AUTO.firm_a, is_active: false } }), post({ token: await token({ sub: "x@firma.test" }) }));
  assertEquals([off.status, off.body.error], [403, "integration_disabled"]);
  // The email already has a MAJR Books account in another firm: never moved or duplicated
  admin = fakeAdmin({ firm_a: { ...AUTO.firm_a, auto_provision_domains: ["firmb.test"] }, firm_b: AUTO.firm_b });
  const t = await call(admin, post({ token: await token({ sub: "owner@firmb.test" }) }));
  assertEquals([t.status, t.body.error, admin.created.length], [403, "not_authorized", 0]);
});

Deno.test("an invited member whose login email differs is not given a second account", async () => {
  const admin = fakeAdmin(AUTO);
  const r = await call(admin, post({ token: await token({ sub: "drift@firma.test" }) }));
  assertEquals([r.status, r.body.error, admin.created.length], [403, "not_authorized", 0]);
});

Deno.test("if the team row can't be written, the new account is removed and nobody is signed in", async () => {
  const admin = fakeAdmin(AUTO, { failMemberInsert: true });
  const r = await callPro(admin, { pro_access_token: "aaa.newstaff.sig" });
  assertEquals(r.status, 500);
  assertEquals(admin.deleted.length, 1);
  assertEquals(admin.generated.length, 0);
});
