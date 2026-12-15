// Run: DENO_NO_PACKAGE_JSON=1 deno test --allow-env supabase/functions/
// partner-client-enroll ("+ Add to MAJR Books") and partner-client-status,
// against the in-memory FakeSupabase.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { FakeSupabase } from "./fakeSupabase.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { AUD_API, AUD_SSO, newJti, type PartnerAudience, signPartnerToken } from "./partnerAuth.ts";
import { formatAddress, handle as enroll, MESSAGES, normaliseTaxId } from "../partner-client-enroll/handler.ts";
import { handle as status } from "../partner-client-status/handler.ts";
import { handle as match } from "../partner-client-match/handler.ts";

const SECRET = "test-secret-0123456789-abcdefghijklmnop";
const secrets = { current: SECRET, previous: null };
const OWNER_A = "aaaaaaaa-0000-4000-8000-000000000000";
const OWNER_B = "bbbbbbbb-0000-4000-8000-000000000000";
const STAFF_A = "5aaaaaaa-0000-4000-8000-000000000000";
const STAFF_B = "5bbbbbbb-0000-4000-8000-000000000000";
const C_ACME = "c1111111-0000-4000-8000-000000000000";
const C_LINKED = "c3333333-0000-4000-8000-000000000000";
const C_B = "cbbbbbbb-0000-4000-8000-000000000000";

function seed() {
  const db = new FakeSupabase();
  db.users.set(OWNER_A, "support@prm3tax.com");
  db.users.set(OWNER_B, "owner@firmb.test");
  db.tables.partner_links.push(
    { partner_firm_id: "firm_a", books_user_id: OWNER_A, is_active: true, sync_tax_id: true },
    { partner_firm_id: "firm_b", books_user_id: OWNER_B, is_active: true, sync_tax_id: false },
    { partner_firm_id: "firm_off", books_user_id: "dddddddd-0000-4000-8000-000000000000", is_active: false },
  );
  db.tables.team_members.push(
    { owner_id: OWNER_A, user_id: STAFF_A, email: "Jane@prm3tax.com", is_active: true },
    { owner_id: OWNER_A, user_id: null, email: "pending@prm3tax.com", is_active: true },
    { owner_id: OWNER_B, user_id: STAFF_B, email: "bob@firmb.test", is_active: true },
  );
  db.tables.clients.push(
    { id: C_ACME, user_id: OWNER_A, client_name: "Acme LLC", business_name: "Acme Holdings", email: "books@acme.test", phone: null, address: "", notes: "keep", external_ref: null, assigned_staff_id: null },
    { id: C_LINKED, user_id: OWNER_A, client_name: "Linked Co", business_name: null, email: null, phone: "111", external_ref: "PRO-OLD" },
    { id: C_B, user_id: OWNER_B, client_name: "Acme LLC", business_name: null, email: "books@acme.test", external_ref: null },
  );
  return db;
}

const asClient = (db: FakeSupabase) => db as unknown as SupabaseClient;

async function token(firm = "firm_a", aud: PartnerAudience = AUD_API) {
  const now = Math.floor(Date.now() / 1000);
  return await signPartnerToken({ iss: "majr-pro", aud, firm, iat: now, exp: now + 60, jti: newJti() }, SECRET);
}

async function call(fn: typeof enroll, db: FakeSupabase, body: unknown, opts: { firm?: string; aud?: PartnerAudience } = {}) {
  const req = new Request("https://x.supabase.co/functions/v1/fn", {
    method: "POST",
    headers: { Authorization: `Bearer ${await token(opts.firm, opts.aud)}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await fn(req, asClient(db), secrets);
  return { status: res.status, body: await res.json(), headers: res.headers };
}

const newClient = {
  external_ref: "PRO-100",
  service_type: "bookkeeping",
  client_name: "Brand New Bakery",
  email: "owner@bakery.test",
  phone: "(512) 555-0100",
  business_name: "Brand New Bakery LLC",
  address: { line1: "1 Main St", line2: "Suite 2", city: "Austin", state: "TX", postal_code: "78701", country: "US" },
  entity_type: "Single-member LLC",
  tax_id: "123456789",
  assigned_staff_email: "jane@PRM3TAX.com",
  service_notes: "Monthly bookkeeping, starts Jan",
  requested_by: "jane@prm3tax.com",
};

// ---------------------------------------------------------------------------
// partner-client-enroll
// ---------------------------------------------------------------------------
Deno.test("enroll: a new bookkeeping client is created in one click with every field", async () => {
  const db = seed();
  const r = await call(enroll, db, newClient);
  assertEquals([r.status, r.body.status, r.body.message], [200, "created", MESSAGES.created]);
  assertEquals(r.body.message, "Client successfully added to MAJR Books!");
  const c = db.tables.clients.find((x) => x.id === r.body.client_id)!;
  assertEquals(c.user_id, OWNER_A);
  assertEquals(c.external_ref, "PRO-100");
  assertEquals(c.address, "1 Main St, Suite 2, Austin, TX 78701, US");
  assertEquals([c.client_type, c.tax_id, c.service_type, c.assigned_staff_id], ["Single-member LLC", "12-3456789", "bookkeeping", STAFF_A]);
  assertEquals([c.phone, c.notes, c.business_name], ["(512) 555-0100", "Monthly bookkeeping, starts Jan", "Brand New Bakery LLC"]);
  assertEquals(r.body.profile_path, `/client/${c.id}`);
  assertEquals(r.body.profile_url, `https://majrbooks.com/sso#to=${encodeURIComponent(`/client/${c.id}`)}`);
  assertEquals(r.body.warnings, []);
  assert(r.body.fields_filled.includes("tax_id"));
  assertEquals(r.headers.get("Access-Control-Allow-Origin"), null); // server-to-server only
  // Logged, with field names but never values.
  const log = db.tables.partner_client_syncs.at(-1)!;
  assertEquals([log.outcome, log.client_id, log.requested_by, log.partner_firm_id], ["created", c.id, "jane@prm3tax.com", "firm_a"]);
  assert(!JSON.stringify(db.tables.partner_client_syncs).includes("12-3456789"));
  assert(!JSON.stringify(db.tables.audit_logs).includes("12-3456789"));
  assertEquals(db.tables.audit_logs.at(-1)!.action, "partner_client_created");
});

Deno.test("enroll: clicking again never creates a duplicate", async () => {
  const db = seed();
  const first = await call(enroll, db, newClient);
  const before = db.tables.clients.length;
  const again = await call(enroll, db, { ...newClient, phone: "999" });
  assertEquals([again.status, again.body.status, again.body.client_id], [200, "already_linked", first.body.client_id]);
  assertEquals(db.tables.clients.length, before);
  assertEquals(db.tables.clients.find((c) => c.id === first.body.client_id)!.phone, "(512) 555-0100"); // not overwritten
  assertEquals(again.body.fields_filled, []);
});

Deno.test("enroll: only bookkeeping clients can be added", async () => {
  const db = seed();
  for (const service_type of ["tax_preparation", "tax_advisory", "other"]) {
    const r = await call(enroll, db, { ...newClient, service_type });
    assertEquals([r.status, r.body.error], [422, "not_eligible"], service_type);
  }
  const both = await call(enroll, db, { ...newClient, service_type: "tax_and_bookkeeping" });
  assertEquals(both.body.status, "created");
  const bad = await call(enroll, db, { ...newClient, external_ref: "PRO-X", service_type: "gardening" });
  assertEquals([bad.status, bad.body.error], [400, "invalid_request"]);
  // Ineligible clicks are not "failed synchronizations".
  assertEquals(db.tables.partner_client_syncs.filter((s) => s.outcome === "failed").length, 0);
});

Deno.test("enroll: an existing match asks staff first and creates nothing", async () => {
  const db = seed();
  const before = db.tables.clients.length;
  const r = await call(enroll, db, { ...newClient, client_name: "acme llc", email: "BOOKS@acme.test", business_name: null });
  assertEquals(r.body.status, "needs_confirmation");
  assertEquals(r.body.message, "This client is already registered in MAJR Books. Would you like to link the existing client profile?");
  // Only firm A's unlinked Acme; never the linked client or firm B's Acme.
  assertEquals(r.body.candidates.map((c: { client_id: string }) => c.client_id), [C_ACME]);
  assertEquals(db.tables.clients.length, before);
  assertEquals(db.tables.partner_client_syncs.at(-1)!.outcome, "needs_confirmation");
});

Deno.test("enroll: linking fills only blank fields and keeps MAJR Books data", async () => {
  const db = seed();
  const r = await call(enroll, db, { ...newClient, client_name: "Acme LLC", email: "new@acme.test", link_to_client_id: C_ACME });
  assertEquals([r.body.status, r.body.client_id, r.body.client_name], ["linked", C_ACME, "Acme LLC"]);
  assert(r.body.message.startsWith("Client successfully added to MAJR Books!"));
  const c = db.tables.clients.find((x) => x.id === C_ACME)!;
  assertEquals([c.external_ref, c.email, c.notes, c.business_name], ["PRO-100", "books@acme.test", "keep", "Acme Holdings"]);
  assertEquals([c.phone, c.address, c.assigned_staff_id, c.service_type], ["(512) 555-0100", "1 Main St, Suite 2, Austin, TX 78701, US", STAFF_A, "bookkeeping"]);
  assertEquals(r.body.fields_filled, ["address", "assigned_staff_id", "client_type", "phone", "service_type", "tax_id"]);
});

Deno.test("enroll: create_new skips the question when staff confirmed it's a different client", async () => {
  const db = seed();
  const r = await call(enroll, db, { ...newClient, client_name: "Acme LLC", email: "books@acme.test", create_new: true });
  assertEquals(r.body.status, "created");
  assert(r.body.client_id !== C_ACME);
  const both = await call(enroll, db, { ...newClient, link_to_client_id: C_ACME, create_new: true });
  assertEquals([both.status, both.body.error], [400, "invalid_request"]);
});

Deno.test("enroll: firm isolation: the firm comes from the token, never the body", async () => {
  const db = seed();
  const other = await call(enroll, db, { ...newClient, link_to_client_id: C_B });
  assertEquals([other.status, other.body.error], [404, "not_found"]);
  assertEquals(db.tables.clients.find((c) => c.id === C_B)!.external_ref, null);
  // Firm B's staff can't be assigned to a firm A client.
  const r = await call(enroll, db, { ...newClient, assigned_staff_email: "bob@firmb.test" });
  assertEquals(r.body.status, "created");
  assertEquals(r.body.warnings, ["assigned_staff_not_in_firm"]);
  assertEquals(db.tables.clients.find((c) => c.id === r.body.client_id)!.assigned_staff_id, null);
  // Same reference in firm B is a separate client, in firm B.
  const b = await call(enroll, db, { ...newClient, tax_id: null, assigned_staff_email: "bob@firmb.test" }, { firm: "firm_b" });
  assertEquals(b.body.status, "created");
  const cb = db.tables.clients.find((c) => c.id === b.body.client_id)!;
  assertEquals([cb.user_id, cb.assigned_staff_id], [OWNER_B, STAFF_B]);
  const off = await call(enroll, db, newClient, { firm: "firm_off" });
  assertEquals([off.status, off.body.error], [403, "integration_disabled"]);
});

Deno.test("enroll: tax ID is sent only for firms that opted in", async () => {
  const db = seed();
  const r = await call(enroll, db, { ...newClient, assigned_staff_email: null }, { firm: "firm_b" });
  assertEquals(r.body.status, "created");
  assertEquals(r.body.warnings, ["tax_id_not_synced"]);
  assertEquals(db.tables.clients.find((c) => c.id === r.body.client_id)!.tax_id, null);
  const bad = await call(enroll, db, { ...newClient, external_ref: "PRO-T", tax_id: "12-34" });
  assertEquals([bad.status, bad.body.error], [400, "invalid_request"]);
});

Deno.test("enroll: pending invites and the firm owner resolve correctly as assigned staff", async () => {
  const db = seed();
  const pending = await call(enroll, db, { ...newClient, assigned_staff_email: "pending@prm3tax.com" });
  assertEquals(pending.body.warnings, ["assigned_staff_not_in_firm"]);
  const owner = await call(enroll, db, { ...newClient, external_ref: "PRO-200", assigned_staff_email: "Support@prm3tax.com" });
  assertEquals(db.tables.clients.find((c) => c.id === owner.body.client_id)!.assigned_staff_id, OWNER_A);
});

Deno.test("enroll: a database failure writes nothing, is logged as failed, and can be retried", async () => {
  const db = seed();
  const before = db.tables.clients.length;
  db.failNextEnroll = "connection reset";
  const r = await call(enroll, db, newClient);
  assertEquals([r.status, r.body.error], [500, "internal_error"]);
  assertEquals(db.tables.clients.length, before);
  const log = db.tables.partner_client_syncs.at(-1)!;
  assertEquals([log.outcome, log.error], ["failed", "internal_error"]);
  const retry = await call(enroll, db, newClient);
  assertEquals(retry.body.status, "created");
  assertEquals(db.tables.clients.filter((c) => c.external_ref === "PRO-100").length, 1);
});

Deno.test("enroll: conflicts are refused and logged", async () => {
  const db = seed();
  const relink = await call(enroll, db, { ...newClient, link_to_client_id: C_LINKED });
  assertEquals([relink.status, relink.body.error], [409, "conflict"]);
  const moved = await call(enroll, db, { ...newClient, external_ref: "PRO-OLD", link_to_client_id: C_ACME });
  assertEquals([moved.status, moved.body.error], [409, "conflict"]);
  assertEquals(db.tables.partner_client_syncs.filter((s) => s.outcome === "failed").map((s) => s.error), ["conflict", "conflict"]);
});

Deno.test("enroll: token rules are the same as the other partner endpoints", async () => {
  const db = seed();
  const sso = await call(enroll, db, newClient, { aud: AUD_SSO });
  assertEquals([sso.status, sso.body.error], [401, "invalid_token"]);
  const req = new Request("https://x/fn", { method: "POST", body: JSON.stringify(newClient) });
  const none = await enroll(req, asClient(db), secrets);
  assertEquals(none.status, 401);
  const missing = await call(enroll, db, { external_ref: "PRO-1", service_type: "bookkeeping" });
  assertEquals([missing.status, missing.body.error], [400, "invalid_request"]);
});

Deno.test("enroll: works alongside partner-client-match", async () => {
  const db = seed();
  const m = await call(match, db, { external_ref: "PRO-100", client_name: "X", create_if_missing: true });
  assertEquals(m.body.status, "created");
  const e = await call(enroll, db, newClient);
  assertEquals([e.body.status, e.body.client_id], ["already_linked", m.body.client_id]);
  assert(e.body.fields_filled.includes("phone"));
});

Deno.test("helpers: address and tax ID formats", () => {
  assertEquals(formatAddress("  9 Elm Rd  "), "9 Elm Rd");
  assertEquals(formatAddress({ city: "Austin", state: "TX" }), "Austin, TX");
  assertEquals(formatAddress({}), null);
  assertEquals(normaliseTaxId("12-3456789"), "12-3456789");
  assertEquals(normaliseTaxId("123456789"), "12-3456789");
  assertEquals(normaliseTaxId("123-45-6789"), "123-45-6789");
  assertEquals(normaliseTaxId(""), null);
});

// ---------------------------------------------------------------------------
// partner-client-status
// ---------------------------------------------------------------------------
Deno.test("status: added / failed / not added, for this firm only", async () => {
  const db = seed();
  const added = await call(enroll, db, newClient);
  await call(enroll, db, { ...newClient, external_ref: "PRO-ASK", client_name: "Acme LLC", email: null, business_name: null }); // needs_confirmation
  db.failNextEnroll = "boom";
  await call(enroll, db, { ...newClient, external_ref: "PRO-FAIL" });

  const r = await call(status, db, { external_refs: ["PRO-100", "PRO-OLD", "PRO-ASK", "PRO-FAIL", "PRO-NONE", "PRO-100"] });
  assertEquals(r.status, 200);
  const by = Object.fromEntries(r.body.clients.map((c: { external_ref: string }) => [c.external_ref, c]));
  assertEquals(r.body.clients.length, 5); // duplicates collapsed
  assertEquals([by["PRO-100"].status, by["PRO-100"].client_id, by["PRO-100"].service_type], ["added", added.body.client_id, "bookkeeping"]);
  assertEquals(by["PRO-100"].profile_url, added.body.profile_url);
  assert(by["PRO-100"].last_synced_at);
  assertEquals([by["PRO-OLD"].status, by["PRO-OLD"].last_synced_at], ["added", null]); // linked before this feature
  assertEquals([by["PRO-ASK"].status, by["PRO-ASK"].pending_confirmation], ["not_added", true]);
  assertEquals([by["PRO-FAIL"].status, by["PRO-FAIL"].last_error], ["failed", "internal_error"]);
  assertEquals([by["PRO-NONE"].status, by["PRO-NONE"].pending_confirmation], ["not_added", false]);
  assertEquals(r.body.counts, { added: 2, not_added: 2, failed: 1 });

  // A later success clears "failed".
  await call(enroll, db, { ...newClient, external_ref: "PRO-FAIL" });
  const again = await call(status, db, { external_refs: ["PRO-FAIL"] });
  assertEquals(again.body.clients[0].status, "added");

  // Firm B sees none of firm A's links.
  const b = await call(status, db, { external_refs: ["PRO-100", "PRO-OLD"] }, { firm: "firm_b" });
  assertEquals(b.body.clients.map((c: { status: string }) => c.status), ["not_added", "not_added"]);
});

Deno.test("status: input limits", async () => {
  const db = seed();
  for (const external_refs of [[], "PRO-1", Array.from({ length: 501 }, (_, i) => `R${i}`), ["bad ref"]]) {
    const r = await call(status, db, { external_refs });
    assertEquals([r.status, r.body.error], [400, "invalid_request"]);
  }
  const many = await call(status, db, { external_refs: Array.from({ length: 500 }, (_, i) => `R${i}`) });
  assertEquals([many.status, many.body.counts.not_added], [200, 500]);
});
