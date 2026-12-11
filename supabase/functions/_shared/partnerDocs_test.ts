// Run: DENO_NO_PACKAGE_JSON=1 deno test --allow-env supabase/functions/
// partner-client-match, partner-upload-link and partner-upload-complete,
// against the in-memory FakeSupabase.
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1";
import { FakeSupabase } from "./fakeSupabase.ts";
import { AUD_API, AUD_SSO, newJti, signPartnerToken } from "./partnerAuth.ts";
import { handle as match } from "../partner-client-match/handler.ts";
import { handle as uploadLink, MAX_ATTEMPTS } from "../partner-upload-link/handler.ts";
import { handle as complete } from "../partner-upload-complete/handler.ts";

const SECRET = "test-secret-0123456789-abcdefghijklmnop";
const secrets = { current: SECRET, previous: null };
const OWNER_A = "aaaaaaaa-0000-4000-8000-000000000000";
const OWNER_B = "bbbbbbbb-0000-4000-8000-000000000000";
const C_ACME = "c1111111-0000-4000-8000-000000000000";
const C_BETA = "c2222222-0000-4000-8000-000000000000";
const C_LINKED = "c3333333-0000-4000-8000-000000000000";
const C_B = "cbbbbbbb-0000-4000-8000-000000000000";
const C_PCT = "c4444444-0000-4000-8000-000000000000";
const NOW = 1765000000000;

function seed() {
  const db = new FakeSupabase();
  db.tables.partner_links.push(
    { partner_firm_id: "firm_a", books_user_id: OWNER_A, is_active: true },
    { partner_firm_id: "firm_b", books_user_id: OWNER_B, is_active: true },
    { partner_firm_id: "firm_off", books_user_id: "dddddddd-0000-4000-8000-000000000000", is_active: false },
  );
  db.tables.clients.push(
    { id: C_ACME, user_id: OWNER_A, client_name: "Acme LLC", business_name: "Acme Holdings", email: "Books@Acme.test", notes: "keep", external_ref: null },
    { id: C_BETA, user_id: OWNER_A, client_name: "Beta Inc", business_name: null, email: null, external_ref: null },
    { id: C_LINKED, user_id: OWNER_A, client_name: "Acme LLC", business_name: null, email: "other@acme.test", external_ref: "PRO-OLD" },
    { id: C_PCT, user_id: OWNER_A, client_name: "100% Pure", business_name: null, email: null, external_ref: null },
    { id: C_B, user_id: OWNER_B, client_name: "Acme LLC", business_name: null, email: "books@acme.test", external_ref: "PRO-B" },
  );
  return db;
}

async function token(firm = "firm_a", aud: string = AUD_API) {
  const now = Math.floor(Date.now() / 1000);
  // deno-lint-ignore no-explicit-any
  return await signPartnerToken({ iss: "majr-pro", aud, firm, iat: now, exp: now + 60, jti: newJti() } as any, SECRET);
}

async function call(
  fn: typeof match,
  db: FakeSupabase,
  body: unknown,
  opts: { firm?: string; aud?: string; bearer?: string } = {},
) {
  const bearer = opts.bearer ?? await token(opts.firm, opts.aud);
  const req = new Request("https://x.supabase.co/functions/v1/fn", {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  // deno-lint-ignore no-explicit-any
  const res = await (fn as any)(req, db, secrets, () => NOW);
  return { status: res.status, body: await res.json(), headers: res.headers };
}

const pdf = { file_name: "W-2 2026.pdf", content_type: "application/pdf", size_bytes: 1234 };

// ---------------------------------------------------------------------------
// partner-client-match
// ---------------------------------------------------------------------------
Deno.test("match: an already-linked client is returned", async () => {
  const db = seed();
  const r = await call(match, db, { external_ref: "PRO-OLD" });
  assertEquals(r.status, 200);
  assertEquals(r.body, { status: "matched", client_id: C_LINKED, client_name: "Acme LLC" });
  assertEquals(r.headers.get("Access-Control-Allow-Origin"), null); // server-to-server only
});

Deno.test("match: no match -> candidates to confirm, never auto-created", async () => {
  const db = seed();
  const before = db.tables.clients.length;
  const r = await call(match, db, { external_ref: "PRO-1", client_name: "acme llc", email: "BOOKS@acme.test" });
  assertEquals(r.status, 200);
  assertEquals(r.body.status, "needs_confirmation");
  // Only firm A's UNLINKED Acme; not the linked one, not firm B's.
  assertEquals(r.body.candidates.map((c: { client_id: string }) => c.client_id), [C_ACME]);
  assertEquals(db.tables.clients.length, before);
});

Deno.test("match: business name matches too; wildcards in names match nothing extra", async () => {
  const db = seed();
  const byBusiness = await call(match, db, { external_ref: "PRO-2", client_name: "Acme Holdings" });
  assertEquals(byBusiness.body.candidates.map((c: { client_id: string }) => c.client_id), [C_ACME]);
  const wild = await call(match, db, { external_ref: "PRO-3", client_name: "%" });
  assertEquals(wild.body.candidates, []);
  const star = await call(match, db, { external_ref: "PRO-4", client_name: "*" });
  assertEquals(star.body.candidates, []);
  const pct = await call(match, db, { external_ref: "PRO-5", client_name: "100% pure" });
  assertEquals(pct.body.candidates.map((c: { client_id: string }) => c.client_id), [C_PCT]);
  const none = await call(match, db, { external_ref: "PRO-6", client_name: "Nobody" });
  assertEquals(none.body, { status: "needs_confirmation", candidates: [] });
});

Deno.test("match: linking an existing client changes only external_ref", async () => {
  const db = seed();
  const r = await call(match, db, { external_ref: "PRO-1", link_to_client_id: C_ACME });
  assertEquals(r.body, { status: "matched", client_id: C_ACME });
  const acme = db.tables.clients.find((c) => c.id === C_ACME)!;
  assertEquals([acme.external_ref, acme.client_name, acme.email, acme.notes], ["PRO-1", "Acme LLC", "Books@Acme.test", "keep"]);
  assertEquals(db.tables.audit_logs.some((a) => a.action === "partner_client_linked"), true);
  // Asking again is answered from the stored link.
  const again = await call(match, db, { external_ref: "PRO-1" });
  assertEquals(again.body.client_id, C_ACME);
});

Deno.test("match: can't link another firm's client, or relink a linked one", async () => {
  const db = seed();
  const other = await call(match, db, { external_ref: "PRO-1", link_to_client_id: C_B });
  assertEquals([other.status, other.body.error], [404, "not_found"]);
  assertEquals(db.tables.clients.find((c) => c.id === C_B)!.external_ref, "PRO-B");
  const relink = await call(match, db, { external_ref: "PRO-NEW", link_to_client_id: C_LINKED });
  assertEquals([relink.status, relink.body.error], [409, "conflict"]);
  const taken = await call(match, db, { external_ref: "PRO-OLD", link_to_client_id: C_BETA });
  assertEquals([taken.status, taken.body.error], [409, "conflict"]);
});

Deno.test("match: create_if_missing creates once, then matches", async () => {
  const db = seed();
  const r = await call(match, db, { external_ref: "PRO-9", client_name: " New Co ", email: "new@co.test", create_if_missing: true });
  assertEquals([r.status, r.body.status], [200, "created"]);
  const created = db.tables.clients.find((c) => c.id === r.body.client_id)!;
  assertEquals([created.user_id, created.client_name, created.external_ref], [OWNER_A, "New Co", "PRO-9"]);
  const again = await call(match, db, { external_ref: "PRO-9", client_name: "New Co", create_if_missing: true });
  assertEquals(again.body, { status: "matched", client_id: r.body.client_id, client_name: "New Co" });
  assertEquals(db.tables.clients.filter((c) => c.external_ref === "PRO-9").length, 1);
});

Deno.test("match: the same external_ref in two firms is two different clients", async () => {
  const db = seed();
  const a = await call(match, db, { external_ref: "PRO-B", client_name: "X", create_if_missing: true });
  assertEquals(a.body.status, "created");
  assert(a.body.client_id !== C_B);
  const b = await call(match, db, { external_ref: "PRO-B" }, { firm: "firm_b" });
  assertEquals(b.body.client_id, C_B);
});

Deno.test("match: input and auth errors", async () => {
  const db = seed();
  const cases: [unknown, number, string][] = [
    [{ external_ref: "PRO 1" }, 400, "invalid_request"],
    [{}, 400, "invalid_request"],
    [{ external_ref: "PRO-1", create_if_missing: true }, 400, "invalid_request"],
    [{ external_ref: "PRO-1", link_to_client_id: "nope" }, 400, "invalid_request"],
    [{ external_ref: "PRO-1", link_to_client_id: C_ACME, create_if_missing: true }, 400, "invalid_request"],
  ];
  for (const [body, status, code] of cases) {
    const r = await call(match, db, body);
    assertEquals([r.status, r.body.error], [status, code], JSON.stringify(body));
  }
  assertEquals((await call(match, db, { external_ref: "PRO-1" }, { firm: "firm_off" })).status, 403);
  assertEquals((await call(match, db, { external_ref: "PRO-1" }, { firm: "firm_nope" })).status, 403);
  assertEquals((await call(match, db, { external_ref: "PRO-1" }, { aud: AUD_SSO })).status, 401);
  const t = await token();
  assertEquals((await call(match, db, { external_ref: "PRO-1" }, { bearer: t })).status, 200);
  const replay = await call(match, db, { external_ref: "PRO-1" }, { bearer: t });
  assertEquals([replay.status, replay.body.error], [401, "token_already_used"]);
});

// ---------------------------------------------------------------------------
// partner-upload-link / partner-upload-complete
// ---------------------------------------------------------------------------
Deno.test("upload: a link for the client's From MAJR Pro folder", async () => {
  const db = seed();
  const r = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-1:v1", ...pdf });
  assertEquals(r.status, 200);
  assertEquals(r.body.status, "uploading");
  assertEquals(r.body.path, `${OWNER_A}/${C_ACME}/From MAJR Pro/${NOW}_W-2_2026.pdf`);
  assertEquals(r.body.method, "PUT");
  assertEquals(r.body.headers, { "Content-Type": "application/pdf" });
  assertMatch(r.body.upload_url, /^https:\/\/fake\.supabase\.co\/storage\/v1\/object\/upload\/sign\/client-documents\//);
  const row = db.tables.partner_document_transfers[0];
  assertEquals([row.status, row.attempts, row.books_owner_id, row.client_id], ["uploading", 1, OWNER_A, C_ACME]);
});

Deno.test("upload: other firms' clients and mismatched refs are refused", async () => {
  const db = seed();
  const other = await call(uploadLink, db, { client_id: C_B, idempotency_key: "d1", ...pdf });
  assertEquals([other.status, other.body.error], [404, "not_found"]);
  const wrongRef = await call(uploadLink, db, { client_id: C_LINKED, external_ref: "PRO-X", idempotency_key: "d2", ...pdf });
  assertEquals(wrongRef.status, 404);
  const rightRef = await call(uploadLink, db, { client_id: C_LINKED, external_ref: "PRO-OLD", idempotency_key: "d3", ...pdf });
  assertEquals(rightRef.status, 200);
  assertEquals(db.signedPaths.length, 1);
});

Deno.test("upload: bad files are refused before anything is recorded", async () => {
  const db = seed();
  for (const bad of [
    { file_name: "x.exe", content_type: "application/x-msdownload", size_bytes: 10 },
    { file_name: "../x.pdf", content_type: "application/pdf", size_bytes: 10 },
    { file_name: "x.pdf", content_type: "application/pdf", size_bytes: 60_000_000 },
    { file_name: "x.png", content_type: "application/pdf", size_bytes: 10 },
  ]) {
    const r = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "bad", ...bad });
    assertEquals(r.status, 400, bad.file_name);
  }
  assertEquals(db.tables.partner_document_transfers.length, 0);
});

Deno.test("upload: retry reuses the destination; confirm; duplicates are prevented", async () => {
  const db = seed();
  const first = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-1", ...pdf });
  const retry = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-1", ...pdf });
  assertEquals([retry.body.transfer_id, retry.body.path], [first.body.transfer_id, first.body.path]);
  assertEquals(db.tables.partner_document_transfers[0].attempts, 2);

  // Not uploaded yet: completing just reports it.
  const early = await call(complete, db, { transfer_id: first.body.transfer_id });
  assertEquals([early.body.status, early.body.message], ["uploading", "file not received yet"]);

  db.upload(first.body.path, 1234);
  const done = await call(complete, db, { transfer_id: first.body.transfer_id });
  assertEquals(done.body, { transfer_id: first.body.transfer_id, status: "transferred" });
  assert(db.tables.audit_logs.some((a) => a.action === "partner_upload_transferred"));

  // Sending the same document again: no new URL, no second file.
  const dup = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-1", ...pdf });
  assertEquals([dup.body.status, dup.body.upload_url], ["transferred", undefined]);
  assertEquals(db.objects.size, 1);
  assertEquals((await call(complete, db, { transfer_id: first.body.transfer_id })).body.status, "transferred");
});

Deno.test("upload: an upload that arrived without confirmation is confirmed on retry", async () => {
  const db = seed();
  const first = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-2", ...pdf });
  db.upload(first.body.path, 1234);
  const retry = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-2", ...pdf });
  assertEquals(retry.body.status, "transferred");
  assertEquals(db.signedPaths.length, 1);
});

Deno.test("upload: wrong size is rejected and cleared; a retry then works", async () => {
  const db = seed();
  const first = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-3", ...pdf });
  db.upload(first.body.path, 999);
  const bad = await call(complete, db, { transfer_id: first.body.transfer_id });
  assertEquals(bad.body.status, "failed");
  assertMatch(bad.body.message, /received 999 bytes, expected 1234/);
  assertEquals(db.objects.size, 0);
  const retry = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-3", ...pdf });
  assertEquals([retry.body.status, retry.body.path], ["uploading", first.body.path]);
  db.upload(first.body.path, 1234);
  assertEquals((await call(complete, db, { transfer_id: first.body.transfer_id })).body.status, "transferred");
});

Deno.test("upload: reported failures, key reuse, attempt limit", async () => {
  const db = seed();
  const first = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-4", ...pdf });
  const failed = await call(complete, db, { transfer_id: first.body.transfer_id, result: "failed", error: "network timeout" });
  assertEquals(failed.body, { transfer_id: first.body.transfer_id, status: "failed", message: "network timeout" });

  const reuse = await call(uploadLink, db, { client_id: C_BETA, idempotency_key: "doc-4", ...pdf });
  assertEquals([reuse.status, reuse.body.error], [409, "conflict"]);

  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    assertEquals((await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-4", ...pdf })).status, 200);
  }
  const tooMany = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-4", ...pdf });
  assertEquals([tooMany.status, tooMany.body.error], [429, "too_many_attempts"]);

  const badResult = await call(complete, db, { transfer_id: first.body.transfer_id, result: "done" });
  assertEquals(badResult.status, 400);
});

Deno.test("upload: firms can't see or complete each other's transfers", async () => {
  const db = seed();
  const a = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-5", ...pdf });
  db.upload(a.body.path, 1234);
  const fromB = await call(complete, db, { transfer_id: a.body.transfer_id }, { firm: "firm_b" });
  assertEquals([fromB.status, fromB.body.error], [404, "not_found"]);
  // Same idempotency key in firm B is a separate transfer, and still can't target A's client.
  const bKey = await call(uploadLink, db, { client_id: C_ACME, idempotency_key: "doc-5", ...pdf }, { firm: "firm_b" });
  assertEquals(bKey.status, 404);
  // Firm switched off: everything stops.
  db.tables.partner_links[0].is_active = false;
  assertEquals((await call(complete, db, { transfer_id: a.body.transfer_id })).status, 403);
});

Deno.test("full flow: match -> create -> upload link -> upload -> transferred", async () => {
  const db = seed();
  const m = await call(match, db, { external_ref: "PRO-77", client_name: "Gamma Co" });
  assertEquals(m.body, { status: "needs_confirmation", candidates: [] });
  const c = await call(match, db, { external_ref: "PRO-77", client_name: "Gamma Co", create_if_missing: true });
  const link = await call(uploadLink, db, {
    client_id: c.body.client_id,
    external_ref: "PRO-77",
    idempotency_key: "pro-doc-123:v1",
    file_name: "Bank statement Nov.pdf",
    content_type: "application/pdf",
    size_bytes: 52000,
  });
  assertEquals(link.body.path, `${OWNER_A}/${c.body.client_id}/From MAJR Pro/${NOW}_Bank_statement_Nov.pdf`);
  db.upload(link.body.path, 52000);
  const done = await call(complete, db, { transfer_id: link.body.transfer_id });
  assertEquals(done.body.status, "transferred");
});
