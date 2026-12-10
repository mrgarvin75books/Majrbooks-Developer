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

function fakeAdmin(links: Record<string, { books_user_id: string; is_active: boolean }>) {
  const usedJti = new Set<string>();
  const audits: Record<string, unknown>[] = [];
  const generated: string[] = [];
  const admin = {
    audits,
    generated,
    auth: {
      admin: {
        getUserById: (id: string) =>
          Promise.resolve(users[id] ? { data: { user: users[id] }, error: null } : { data: { user: null }, error: { message: "nf" } }),
        generateLink: ({ email }: { type: string; email: string }) => {
          generated.push(email);
          return Promise.resolve({ data: { properties: { hashed_token: `hash-for-${email}`, verification_type: "magiclink" } }, error: null });
        },
      },
    },
    from(table: string) {
      const filters: [string, string, unknown][] = [];
      const rows = () => {
        let list: Record<string, unknown>[] = [];
        if (table === "team_members") list = teamMembers;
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
        lt: () => Promise.resolve({ error: null }),
        maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
        then: (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(res),
        insert: (row: Record<string, unknown>) => {
          if (table === "partner_token_uses") {
            if (usedJti.has(row.jti as string)) return Promise.resolve({ error: { code: "23505", message: "dup" } });
            usedJti.add(row.jti as string);
          }
          if (table === "audit_logs") audits.push(row);
          return Promise.resolve({ error: null });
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
