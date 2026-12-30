// Run: DENO_NO_PACKAGE_JSON=1 deno test --allow-env --allow-net supabase/functions/_shared/plaid/
// The official Plaid SDK talks to a small local server that answers like Plaid.
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@1";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { plaidSetup } from "./client.ts";
import { openToken, sealToken } from "./crypto.ts";
import { sha256Hex, verifyPlaidWebhook } from "./verify.ts";
import { handle as bank, type Deps } from "../../bank-connections/handler.ts";
import { handle as webhook } from "../../plaid-webhook/handler.ts";

const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const ID = "11111111-1111-4111-8111-111111111111";
Deno.env.set("PLAID_CLIENT_ID", "cid"); Deno.env.set("PLAID_SECRET", "top-secret"); Deno.env.set("BANK_TOKEN_KEY", KEY); Deno.env.set("SUPABASE_URL", "https://x.test");

const b64 = (b: Uint8Array | string) => btoa(typeof b === "string" ? b : String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
const sign = async (body: string, over: Record<string, unknown> = {}, head: Record<string, unknown> = {}) => {
  const h = b64(JSON.stringify({ alg: "ES256", kid: "k1", typ: "JWT", ...head })), p = b64(JSON.stringify({ iat: Math.floor(Date.now() / 1000), request_body_sha256: await sha256Hex(body), ...over }));
  return `${h}.${p}.${b64(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${h}.${p}`))))}`;
};

const account = { account_id: "a1", name: "Checking", official_name: "Gold", mask: "0000", type: "depository", subtype: "checking", balances: { current: 10, available: 9, iso_currency_code: "USD" } };
const txn = (id: string, extra = {}) => ({ transaction_id: id, account_id: "a1", date: "2026-12-01", amount: 5, name: "SHOP " + id, merchant_name: "Shop", iso_currency_code: "USD", pending: false, location: { address: "1 Main St" }, ...extra });
type Reply = [number, unknown];
/** Runs a test with a fake Plaid and a fake database that records every call. */
async function world(run: (w: { deps: Deps; plaid: Record<string, unknown[]>; db: [string, Record<string, unknown>][]; reply: Record<string, (body: Record<string, unknown>) => Reply>; secret: Record<string, unknown>; role: { value: string }; dbError: Record<string, string>; hook: Record<string, unknown> }) => Promise<void>) {
  const calls: Record<string, unknown[]> = {}, db: [string, Record<string, unknown>][] = [], dbError: Record<string, string> = {}, role = { value: "client" }, hook = { action: "none" } as Record<string, unknown>;
  const secret: Record<string, unknown> = { status: "requested", days: 365, client_name: "Firm A", consent: true, token: null, cursor: null };
  const reply: Record<string, (b: Record<string, unknown>) => Reply> = {
    "/link/token/create": () => [200, { link_token: "link-1" }],
    "/item/public_token/exchange": () => [200, { access_token: "access-plain", item_id: "item-1" }],
    "/item/get": () => [200, { item: { item_id: "item-1", institution_id: "ins_1", institution_name: "First Platypus Bank", error: null } }],
    "/accounts/get": () => [200, { accounts: [account] }],
    "/item/remove": () => [200, { request_id: "r" }],
    "/transactions/sync": () => [200, { added: [], modified: [], removed: [], accounts: [account], next_cursor: "", has_more: false }],
    "/webhook_verification_key/get": () => [200, { key: { ...jwk, kid: "k1", expired_at: null } }],
  };
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, async (req) => {
    const path = new URL(req.url).pathname, body = await req.json();
    (calls[path] ??= []).push({ ...body, _secret: req.headers.get("plaid-secret") });
    const [status, data] = reply[path]?.(body) ?? [404, {}];
    return Response.json(data, { status });
  });
  const client = { rpc: (name: string, args: Record<string, unknown> = {}) => {
    db.push([name, args]);
    if (dbError[name]) return Promise.resolve({ data: null, error: { message: dbError[name] } });
    if (name === "_bank_connected") Object.assign(secret, { status: "active", token: args.p_token });
    const data = { bank_access: role.value, _bank_secret: { ...secret }, _bank_apply_sync: { stale: false, received: 1, added: 1 }, _bank_webhook: hook }[name] ?? null;
    return Promise.resolve({ data, error: null });
  } } as unknown as SupabaseClient;
  const setup = () => plaidSetup(`http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`);
  try { await run({ deps: { admin: () => client, asCaller: () => client, userId: () => Promise.resolve("user-1"), plaid: setup }, plaid: calls, db, reply, secret, role, dbError, hook }); } finally { await server.shutdown(); }
}
const post = async (deps: Deps, body: unknown) => { const r = await bank(new Request("https://x.test", { method: "POST", body: JSON.stringify(body) }), deps); return { status: r.status, body: await r.json() }; };
const names = (db: [string, unknown][]) => db.map(([n]) => n);

Deno.test("tokens: encrypted, tied to their connection, and unreadable with another key", async () => {
  const sealed = await sealToken("access-plain", ID, KEY);
  assert(sealed.startsWith("v1.") && !sealed.includes("access-plain"));
  assertEquals(await openToken(sealed, ID, KEY), "access-plain");
  assert(sealed !== await sealToken("access-plain", ID, KEY));
  await assertRejects(() => openToken(sealed, "other", KEY));
  await assertRejects(() => openToken(sealed, ID, btoa("x".repeat(32))));
  await assertRejects(() => sealToken("t", ID, "short"), Error, "32 bytes");
});

Deno.test("webhook signature: accepts Plaid's, refuses everything else", async () => {
  const lookup = () => Promise.resolve(jwk), body = '{\n  "a": 1\n}';
  assert(await verifyPlaidWebhook(await sign(body), body, lookup));
  assert(!await verifyPlaidWebhook(await sign(body), '{"a":1}', lookup), "changed body");
  assert(!await verifyPlaidWebhook(await sign(body, { iat: Math.floor(Date.now() / 1000) - 301 }), body, lookup), "too old");
  assert(!await verifyPlaidWebhook(await sign(body, {}, { alg: "none" }), body, lookup), "other algorithm");
  assert(!await verifyPlaidWebhook(await sign(body), body, () => Promise.resolve({ ...jwk, expired_at: 1 })), "expired key");
  const t = await sign(body); assert(!await verifyPlaidWebhook(t.slice(0, -6) + "AAAAAA", body, lookup), "bad signature");
  for (const junk of [null, "", "a.b.c", "a.b"]) assert(!await verifyPlaidWebhook(junk, body, lookup));
});

Deno.test("only the sandbox is allowed, and missing settings say so", () => {
  Deno.env.set("PLAID_ENV", "production");
  try { let m = ""; try { plaidSetup(); } catch (e) { m = (e as Error).message; } assertStringIncludes(m, "sandbox"); } finally { Deno.env.delete("PLAID_ENV"); }
});

Deno.test("link: needs consent, and asks Plaid for transactions only", () => world(async ({ deps, plaid, secret, role }) => {
  secret.consent = false;
  assertEquals((await post(deps, { action: "link", connection_id: ID })).status, 409);
  secret.consent = true;
  assertEquals((await post(deps, { action: "link", connection_id: ID })).body, { link_token: "link-1" });
  const c = plaid["/link/token/create"][0] as Record<string, unknown>;
  assertEquals([c.products, c.transactions, c.webhook, c.user, c._secret], [["transactions"], { days_requested: 365 }, "https://x.test/functions/v1/plaid-webhook", { client_user_id: "user-1" }, "top-secret"]);
  role.value = "staff";
  assertEquals((await post(deps, { action: "link", connection_id: ID })).status, 403);
  assertEquals((await post(deps, { action: "link", connection_id: "x" })).status, 400);
  assertEquals((await post(deps, { action: "drain", connection_id: ID })).status, 400);
}));

Deno.test("connected: the token is stored encrypted and never returned", () => world(async ({ deps, db }) => {
  const r = await post(deps, { action: "connected", connection_id: ID, public_token: "public-1" });
  assertEquals(r, { status: 200, body: { ok: true } });
  const saved = db.find(([n]) => n === "_bank_connected")![1];
  assertEquals(await openToken(saved.p_token as string, ID, KEY), "access-plain");
  assert(!JSON.stringify(db).includes("access-plain"));
  assertEquals([saved.p_institution, saved.p_environment, saved.p_user_id], ["First Platypus Bank", "sandbox", "user-1"]);
  assertEquals(saved.p_accounts, [{ id: "a1", name: "Checking", mask: "0000", type: "depository", subtype: "checking", currency: "USD", balance: 10, available: 9 }]);
  assert(names(db).includes("_bank_apply_sync"));
}));

Deno.test("connected: when it can't be saved, access is revoked at Plaid", () => world(async ({ deps, plaid, dbError }) => {
  dbError._bank_connected = "ALREADY_CONNECTED: one of these accounts is already connected";
  const r = await post(deps, { action: "connected", connection_id: ID, public_token: "public-1" });
  assertEquals([r.status, r.body.code], [409, "ALREADY_CONNECTED"]);
  assertEquals(plaid["/item/remove"].length, 1);
}));

const active = async (secret: Record<string, unknown>) => Object.assign(secret, { status: "active", token: await sealToken("access-plain", ID, KEY), cursor: "c0" });

Deno.test("sync: reads every page, skips pending, keeps only what is needed", () => world(async ({ deps, plaid, db, reply, secret, role }) => {
  await active(secret); role.value = "staff";
  reply["/transactions/sync"] = (b) => b.cursor === "c0"
    ? [200, { added: [txn("1"), txn("2", { pending: true }), txn("3")], modified: [], removed: [], accounts: [account], next_cursor: "c1", has_more: true }]
    : [200, { added: [], modified: [txn("1", { amount: 6 })], removed: [{ transaction_id: "3" }, { transaction_id: "9" }], accounts: [account], next_cursor: "c2", has_more: false }];
  assertEquals((await post(deps, { action: "sync", connection_id: ID })).body, { ok: true, received: 1, added: 1 });
  const s = db.find(([n]) => n === "_bank_apply_sync")![1];
  assertEquals([s.p_cursor, s.p_next_cursor, s.p_removed], ["c0", "c2", ["3", "9"]]);
  assertEquals(s.p_changed, [{ id: "1", account: "a1", date: "2026-12-01", amount: 6, name: "SHOP 1", merchant: "Shop", currency: "USD" }]);
  assertEquals(plaid["/transactions/sync"].length, 2);
}));

Deno.test("sync: starts again when the list changes while reading", () => world(async ({ deps, plaid, db, reply, secret, role }) => {
  await active(secret); role.value = "staff"; let n = 0;
  reply["/transactions/sync"] = (b) => {
    n++;
    if (n === 1) return [200, { added: [txn("old")], modified: [], removed: [], accounts: [account], next_cursor: "c1", has_more: true }];
    if (n === 2) return [400, { error_code: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" }];
    assertEquals(b.cursor, "c0");
    return [200, { added: [txn("new")], modified: [], removed: [], accounts: [account], next_cursor: "c3", has_more: false }];
  };
  assertEquals((await post(deps, { action: "sync", connection_id: ID })).status, 200);
  assertEquals((db.find(([x]) => x === "_bank_apply_sync")![1].p_changed as { id: string }[]).map((t) => t.id), ["new"]);
  assertEquals(plaid["/transactions/sync"].length, 3);
}));

Deno.test("sync: a sign-in problem is recorded, and no secret reaches the answer or the log", () => world(async ({ deps, db, reply, secret, role }) => {
  await active(secret); role.value = "staff";
  reply["/transactions/sync"] = () => [400, { error_code: "ITEM_LOGIN_REQUIRED", error_message: "secret detail" }];
  const log: string[] = [], old = console.error; console.error = (...a) => { log.push(a.map((x) => typeof x === "string" ? x : Deno.inspect(x, { depth: 9 })).join(" ")); };
  try {
    const r = await post(deps, { action: "sync", connection_id: ID });
    assertEquals(r.status, 502);
    const all = JSON.stringify(r.body) + log.join();
    for (const s of ["top-secret", "access-plain", "secret detail"]) assert(!all.includes(s), s);
  } finally { console.error = old; }
  assertEquals(db.find(([n]) => n === "_bank_attention")![1].p_attention, "login_required");
}));

Deno.test("relink: update mode without products; the client can't sync, staff can't relink", () => world(async ({ deps, plaid, db, reply, secret, role }) => {
  await active(secret);
  assertEquals((await post(deps, { action: "relink", connection_id: ID, accounts: true })).status, 200);
  const c = plaid["/link/token/create"][0] as Record<string, unknown>;
  assertEquals([c.access_token, c.products, c.update], ["access-plain", undefined, { account_selection_enabled: true }]);
  assertEquals((await post(deps, { action: "sync", connection_id: ID })).status, 403);
  reply["/item/get"] = () => [200, { item: { error: { error_code: "ITEM_LOGIN_REQUIRED" } } }];
  assertEquals((await post(deps, { action: "relinked", connection_id: ID })).status, 409);
  assert(!names(db).includes("_bank_attention"));
  role.value = "staff";
  assertEquals((await post(deps, { action: "relink", connection_id: ID })).status, 403);
}));

Deno.test("disconnect: revoked at Plaid first; kept if Plaid fails; fine if already gone", () => world(async ({ deps, db, reply, secret }) => {
  await active(secret);
  reply["/item/remove"] = () => [500, { error_code: "INTERNAL_SERVER_ERROR" }];
  assertEquals((await post(deps, { action: "disconnect", connection_id: ID })).status, 502);
  assert(!names(db).includes("_bank_disconnected"));
  reply["/item/remove"] = () => [400, { error_code: "ITEM_NOT_FOUND" }];
  assertEquals((await post(deps, { action: "disconnect", connection_id: ID })).status, 200);
  assert(names(db).includes("_bank_disconnected"));
}));

Deno.test("someone without access learns nothing and Plaid is never called", () => world(async ({ deps, plaid, dbError }) => {
  dbError.bank_access = "NOT_FOUND: this bank connection was not found";
  const r = await post(deps, { action: "disconnect", connection_id: ID });
  assertEquals([r.status, r.body.code], [404, "NOT_FOUND"]);
  dbError.bank_access = "relation \"x\" broke";
  assertEquals((await post(deps, { action: "sync", connection_id: ID })).body, { error: "Internal server error" });
  assertEquals(Object.keys(plaid), []);
}));

Deno.test("webhook: verified messages sync once done; failures ask Plaid to send again", () => world(async ({ deps, db, reply, secret, hook }) => {
  await active(secret);
  const send = async (m: unknown, token?: string) => { const body = JSON.stringify(m, null, 2); return (await webhook(new Request("https://x.test", { method: "POST", body, headers: { "Plaid-Verification": token ?? await sign(body) } }), deps.admin, deps.plaid)).status; };
  const m = { webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "item-1", environment: "sandbox" };
  assertEquals(await send(m, "x.y.z"), 401);
  assertEquals(db.length, 0);
  assertEquals(await send({ ...m, environment: "production" }), 200);
  assertEquals(db.length, 0);
  Object.assign(hook, { action: "sync", connection_id: ID });
  assertEquals(await send(m), 200);
  assertEquals(names(db), ["_bank_webhook", "_bank_secret", "_bank_apply_sync", "_bank_webhook_done"]);
  db.length = 0; reply["/transactions/sync"] = () => [500, { error_code: "INTERNAL_SERVER_ERROR" }];
  assertEquals(await send(m), 500 + 2);
  assert(!names(db).includes("_bank_webhook_done"));
  db.length = 0; hook.action = "revoked"; reply["/item/remove"] = () => [400, { error_code: "ITEM_NOT_FOUND" }];
  assertEquals(await send({ ...m, webhook_type: "ITEM", webhook_code: "USER_PERMISSION_REVOKED" }), 200);
  assert(names(db).includes("_bank_disconnected"));
}));
