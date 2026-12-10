// Run: DENO_NO_PACKAGE_JSON=1 deno test --allow-env supabase/functions/_shared/partner*_test.ts
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  assertExternalRef,
  assertIdempotencyKey,
  AUD_API,
  AUD_SSO,
  authenticatePartnerApi,
  consumeJti,
  newJti,
  PartnerError,
  partnerErrorBody,
  type PartnerClaims,
  requireActiveLink,
  signPartnerToken,
  verifyPartnerToken,
} from "./partnerAuth.ts";

const SECRET = "test-secret-0123456789-abcdefghijklmnop";
const OLD_SECRET = "old-secret-0123456789-abcdefghijklmnopq";
const NOW = 1_800_000_000;
const secrets = { current: SECRET, previous: null };

function claims(over: Partial<PartnerClaims> = {}): PartnerClaims {
  return {
    iss: "majr-pro",
    aud: AUD_SSO,
    firm: "firm_123",
    sub: "staff@firm.test",
    iat: NOW,
    exp: NOW + 60,
    jti: "jti-aaaaaaaaaaaaaaaa",
    ...over,
  };
}

async function expectCode(p: Promise<unknown>, code: string) {
  const err = await assertRejects(() => p as Promise<unknown>, PartnerError);
  assertEquals((err as PartnerError).code, code);
}

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

Deno.test("accepts a valid SSO token", async () => {
  const token = await signPartnerToken(claims(), SECRET);
  const c = await verifyPartnerToken(token, { audience: AUD_SSO, secrets, nowSeconds: NOW + 5 });
  assertEquals(c.firm, "firm_123");
  assertEquals(c.sub, "staff@firm.test");
});

Deno.test("rejects a bad signature", async () => {
  const token = await signPartnerToken(claims(), "another-secret-0123456789-abcdefghijk");
  await expectCode(verifyPartnerToken(token, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
});

Deno.test("rejects a tampered payload", async () => {
  const token = await signPartnerToken(claims(), SECRET);
  const [h, , s] = token.split(".");
  const forged = `${h}.${b64(claims({ firm: "other_firm" }))}.${s}`;
  await expectCode(verifyPartnerToken(forged, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
});

Deno.test("rejects alg none and other algorithms", async () => {
  for (const alg of ["none", "HS512", "RS256"]) {
    const t = `${b64({ alg, typ: "JWT" })}.${b64(claims())}.`;
    await expectCode(verifyPartnerToken(t, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
  }
});

Deno.test("an SSO token can't be used on the API and vice versa", async () => {
  const sso = await signPartnerToken(claims({ aud: AUD_SSO }), SECRET);
  await expectCode(verifyPartnerToken(sso, { audience: AUD_API, secrets, nowSeconds: NOW }), "invalid_token");
  const api = await signPartnerToken(claims({ aud: AUD_API }), SECRET);
  await expectCode(verifyPartnerToken(api, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
});

Deno.test("rejects wrong issuer", async () => {
  const t = await signPartnerToken(claims({ iss: "someone-else" }), SECRET);
  await expectCode(verifyPartnerToken(t, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
});

Deno.test("rejects expired tokens (after the 30 s skew allowance)", async () => {
  const t = await signPartnerToken(claims(), SECRET);
  // still ok just after exp, inside the skew window
  await verifyPartnerToken(t, { audience: AUD_SSO, secrets, nowSeconds: NOW + 60 + 29 });
  await expectCode(verifyPartnerToken(t, { audience: AUD_SSO, secrets, nowSeconds: NOW + 60 + 30 }), "expired_token");
});

Deno.test("rejects tokens issued in the future", async () => {
  const t = await signPartnerToken(claims({ iat: NOW + 100, exp: NOW + 160 }), SECRET);
  await expectCode(verifyPartnerToken(t, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
});

Deno.test("rejects tokens that live longer than 120 s or have exp <= iat", async () => {
  const long = await signPartnerToken(claims({ exp: NOW + 121 }), SECRET);
  await expectCode(verifyPartnerToken(long, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
  const backwards = await signPartnerToken(claims({ exp: NOW }), SECRET);
  await expectCode(verifyPartnerToken(backwards, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
});

Deno.test("rejects missing or malformed claims", async () => {
  const cases: Partial<PartnerClaims>[] = [
    { firm: "" },
    { firm: "bad firm!" },
    { jti: "short" },
    { jti: "has spaces in it ....." },
    { iat: 1.5 as unknown as number },
    { sub: "" },
  ];
  for (const over of cases) {
    const t = await signPartnerToken(claims(over), SECRET);
    await expectCode(verifyPartnerToken(t, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
  }
});

Deno.test("rejects garbage tokens", async () => {
  for (const t of [undefined, null, 42, "", "a.b", "a.b.c.d", "!!!.###.$$$", "x".repeat(5000)]) {
    await expectCode(verifyPartnerToken(t, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
  }
});

Deno.test("is switched off when the secret is missing or too short", async () => {
  const t = await signPartnerToken(claims(), SECRET);
  await expectCode(verifyPartnerToken(t, { audience: AUD_SSO, secrets: { current: null }, nowSeconds: NOW }), "integration_not_configured");
  await expectCode(verifyPartnerToken(t, { audience: AUD_SSO, secrets: { current: "short" }, nowSeconds: NOW }), "integration_not_configured");
});

Deno.test("key rotation: kid=previous uses the previous secret only", async () => {
  const both = { current: SECRET, previous: OLD_SECRET };
  const viaPrevious = await signPartnerToken(claims(), OLD_SECRET, "previous");
  await verifyPartnerToken(viaPrevious, { audience: AUD_SSO, secrets: both, nowSeconds: NOW });
  // once the previous secret is removed, old-key tokens stop working
  await expectCode(verifyPartnerToken(viaPrevious, { audience: AUD_SSO, secrets, nowSeconds: NOW }), "invalid_token");
  // an old-key token labelled "current" fails
  const mislabeled = await signPartnerToken(claims(), OLD_SECRET, "current");
  await expectCode(verifyPartnerToken(mislabeled, { audience: AUD_SSO, secrets: both, nowSeconds: NOW }), "invalid_token");
});

Deno.test("newJti is unique and passes the jti format", async () => {
  const ids = new Set(Array.from({ length: 200 }, () => newJti()));
  assertEquals(ids.size, 200);
  const t = await signPartnerToken(claims({ jti: [...ids][0] }), SECRET);
  await verifyPartnerToken(t, { audience: AUD_SSO, secrets, nowSeconds: NOW });
});

// ---------------------------------------------------------------------------
// Database helpers, against a small fake of the supabase-js query builder
// ---------------------------------------------------------------------------
function fakeAdmin(links: Record<string, { books_user_id: string; is_active: boolean }> = {}) {
  const used = new Set<string>();
  const inserts: { table: string; row: Record<string, unknown> }[] = [];
  return {
    inserts,
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const chain = {
        insert(row: Record<string, unknown>) {
          inserts.push({ table, row });
          if (table === "partner_token_uses") {
            if (used.has(row.jti as string)) return Promise.resolve({ error: { code: "23505", message: "duplicate" } });
            used.add(row.jti as string);
          }
          return Promise.resolve({ error: null });
        },
        select() { return chain; },
        delete() { return chain; },
        lt() { return Promise.resolve({ error: null }); },
        eq(col: string, val: unknown) { filters[col] = val; return chain; },
        maybeSingle() {
          const firm = filters.partner_firm_id as string;
          const link = links[firm];
          return Promise.resolve({ data: link ? { partner_firm_id: firm, ...link } : null, error: null });
        },
      };
      return chain;
    },
  };
}

Deno.test("consumeJti: first use passes, replay is rejected", async () => {
  const admin = fakeAdmin();
  const c = claims();
  // deno-lint-ignore no-explicit-any
  await consumeJti(admin as any, c, "sso");
  // deno-lint-ignore no-explicit-any
  await expectCode(consumeJti(admin as any, c, "sso"), "token_already_used");
});

Deno.test("requireActiveLink: missing and inactive firms get the same answer", async () => {
  const admin = fakeAdmin({
    on: { books_user_id: "00000000-0000-0000-0000-0000000000a1", is_active: true },
    off: { books_user_id: "00000000-0000-0000-0000-0000000000b1", is_active: false },
  });
  // deno-lint-ignore no-explicit-any
  const link = await requireActiveLink(admin as any, "on");
  assertEquals(link.books_user_id, "00000000-0000-0000-0000-0000000000a1");
  // deno-lint-ignore no-explicit-any
  await expectCode(requireActiveLink(admin as any, "off"), "integration_disabled");
  // deno-lint-ignore no-explicit-any
  await expectCode(requireActiveLink(admin as any, "missing"), "integration_disabled");
});

Deno.test("authenticatePartnerApi: bearer API token, single use, active firm", async () => {
  const admin = fakeAdmin({ firm_123: { books_user_id: "00000000-0000-0000-0000-0000000000a1", is_active: true } });
  const now = Math.floor(Date.now() / 1000);
  const token = await signPartnerToken(claims({ aud: AUD_API, iat: now, exp: now + 60, jti: newJti() }), SECRET);
  const req = () => new Request("https://x/functions/v1/partner-upload-link", { headers: { Authorization: `Bearer ${token}` } });
  // deno-lint-ignore no-explicit-any
  const { link } = await authenticatePartnerApi(req(), admin as any, secrets);
  assertEquals(link.partner_firm_id, "firm_123");
  // deno-lint-ignore no-explicit-any
  await expectCode(authenticatePartnerApi(req(), admin as any, secrets), "token_already_used");
  // deno-lint-ignore no-explicit-any
  await expectCode(authenticatePartnerApi(new Request("https://x"), admin as any, secrets), "invalid_token");
});

Deno.test("error bodies expose a code, never internals", () => {
  const r = partnerErrorBody(new PartnerError("invalid_token", "bad signature for firm X"));
  assertEquals(r.status, 401);
  assertEquals(r.body, { error: "invalid_token" });
  const boom = partnerErrorBody(new Error("connection string postgres://secret"));
  assertEquals(boom.status, 500);
  assertEquals(boom.body, { error: "internal_error" });
});

Deno.test("input validators", () => {
  assertEquals(assertExternalRef("PRO-123:abc"), "PRO-123:abc");
  for (const bad of ["", "has space", "../x", "a/b", "x".repeat(129), 7]) {
    let threw = false;
    try { assertExternalRef(bad); } catch (e) { threw = e instanceof PartnerError; }
    assert(threw, `expected ${String(bad)} to be rejected`);
  }
  assertEquals(assertIdempotencyKey("doc-1:v2"), "doc-1:v2");
  let threw = false;
  try { assertIdempotencyKey("doc 1"); } catch { threw = true; }
  assert(threw);
});
