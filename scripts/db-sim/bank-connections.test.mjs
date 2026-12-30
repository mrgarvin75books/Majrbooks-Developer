#!/usr/bin/env node
/**
 * Bank connections: consent, access, syncing into the review queue, what
 * happens when the bank changes its mind, and disconnecting. Runs against an
 * in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   node scripts/db-sim/bank-connections.test.mjs
 *
 * DB_SIM_INSTALLER=1 tests the installer file.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}.sql`, "utf8");
const sql = process.env.DB_SIM_INSTALLER === "1"
  ? readFileSync(`${repo}/supabase/install/2027-01-01_bank_connections.sql`, "utf8") : mig("20270101100000_bank_connections");
const db = new PGlite({ parsers: { 1082: (v) => v } });
const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
// Firm A: owner O, accountant AC, employees E1 (assigned to C1) and E2. Firm B: X. K: a portal client.
const O = U("0a"), X = U("0b"), AC = U("02"), E1 = U("03"), E2 = U("04"), K = U("0e"), K2 = U("0f"), C1 = U("c1"), C2 = U("c2"), C9 = U("c9");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => { if (cond) { pass++; console.log(`ok - ${name}`); } else { fail++; console.log(`NOT OK - ${name} ${typeof extra === "string" ? extra : JSON.stringify(extra)}`); } };
async function as(uid, fn, role = "authenticated") {
  await db.exec(`SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}
const q = async (s, p) => (await db.query(s, p)).rows;
const one = async (s, p) => (await q(s, p))[0];
const fails = async (fn) => { try { await fn(); return "no error"; } catch (e) { return e.message; } };
const eq = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
await db.exec(`
CREATE TABLE IF NOT EXISTS public.bills (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, vendor_name TEXT NOT NULL, bill_number TEXT,
  amount NUMERIC NOT NULL, due_date DATE NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
INSERT INTO auth.users (id, email, email_confirmed_at) SELECT id::uuid, e, now() FROM (VALUES ('${O}', 'o@a.test'), ('${X}', 'o@b.test'), ('${AC}', 'ac@a.test'), ('${E1}', 'e1@a.test'), ('${E2}', 'e2@a.test'), ('${K}', 'k@c.test'), ('${K2}', 'k2@c.test')) v(id, e);
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES ('${O}', 'Owner A', 'o@a.test', 'Firm A'), ('${X}', 'Owner B', 'o@b.test', 'Firm B');
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user'), ('${K}', 'client'), ('${K2}', 'client');`);
for (const f of ["20261105100000_phase2_businesses", "20261105110000_phase2_ledger_engine", "20261106100000_phase1_dashboard_permissions", "20261107100000_client_statement_transactions",
  "20261110100000_fix_client_statement_owner_trigger", "20261212100000_firm_workspace", "20261217090000_firm_books_after_ledger", "20261217100000_client_books",
  "20261218100000_bank_line_posting", "20261219100000_ledger_reports", "20261220100000_bank_reconciliation"]) await db.exec(mig(f));
await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${AC}', 'ac@a.test', 'Cal', 'A', 'accountant', now()), ('${O}', '${E1}', 'e1@a.test', 'Eve', 'One', 'employee', now()), ('${O}', '${E2}', 'e2@a.test', 'Eli', 'Two', 'employee', now());
INSERT INTO public.clients (id, user_id, client_name, business_name, status, assigned_staff_id) VALUES
 ('${C1}', '${O}', 'Alice', 'Alpha Plumbing', 'active', '${E1}'), ('${C2}', '${O}', 'Bob', NULL, 'active', NULL), ('${C9}', '${X}', 'Other', NULL, 'active', NULL);`);
await db.exec(mig("20261230100000_financial_intelligence"));
ok((await fails(() => db.exec(mig("20270101100000_bank_connections")))).includes("install 20261231100000"), "refuses to install before client receivables and payables");
await db.exec(mig("20261231100000_client_receivables_payables"));
await db.exec(`DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$; GRANT USAGE ON SCHEMA public TO service_role;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS portal_user_id UUID;`);
await db.exec(sql); await db.exec(sql);
ok(true, "installs twice");

const books = async (u, c) => (await as(u, () => one(`SELECT public.ensure_client_books('${c}') AS id`))).id;
const B1 = await books(O, C1), B2 = await books(O, C2), B9 = await books(X, C9);
await db.exec(`UPDATE public.clients SET portal_user_id = '${K}' WHERE id = '${C1}'; UPDATE public.clients SET portal_user_id = '${K2}' WHERE id = '${C9}';`);
const FIRM = (await one(`SELECT public.default_business_id('${O}') AS id`)).id;
const run = async (role, uid, f, args) => as(uid, async () => { const k = Object.keys(args); return (await one(`SELECT public.${f}(${k.map((x, i) => `${x} => $${i + 1}`).join(", ")}) AS r`, k.map((x) => (args[x] !== null && typeof args[x] === "object" && !Array.isArray(args[x]?.ids ?? args[x]) ? JSON.stringify(args[x]) : args[x])))).r; }, role);
const call = (uid, f, args = {}) => run("authenticated", uid, f, args);
const J = (v) => JSON.stringify(v);
const srv = (f, args = {}) => run("service_role", null, f, args);
const bank = async (b, name, kind = "checking", uid = AC) => (await as(uid, () => one(`SELECT public.add_bank_account($1, $2, $3, 'Bank', '1111', 0, NULL) AS id`, [b, name, kind]))).id;

// ---- Off until switched on ------------------------------------------------------
ok((await fails(() => call(AC, "bank_request", { p_business_id: B1 }))).includes("NOT_ENABLED"), "nothing can be requested while switched off");
ok((await call(K, "my_bank_connections")).connections.length === 0 && (await call(AC, "bank_feed_on")) === false, "and clients see nothing");
await db.exec(`UPDATE public.bank_feed_settings SET enabled = true`);

// ---- Request and consent ----------------------------------------------------------
ok((await fails(() => call(AC, "bank_request", { p_business_id: B2 }))).includes("NO_PORTAL"), "needs a client with a portal account");
ok((await fails(() => call(O, "bank_request", { p_business_id: FIRM }))).includes("CLIENT_BOOKS_ONLY"), "client books only");
ok((await fails(() => call(E1, "bank_request", { p_business_id: B1 }))).includes("FORBIDDEN"), "an employee can't request");
const c1 = await call(AC, "bank_request", { p_business_id: B1, p_days: 365, p_message: "For your December books" });
ok((await fails(() => call(AC, "bank_request", { p_business_id: B1 }))).includes("ALREADY_REQUESTED"), "one open request at a time");
let mine = (await call(K, "my_bank_connections")).connections;
ok(mine.length === 1 && mine[0].firm === "Firm A" && mine[0].consent.wording.includes("up to 12 months of past transactions") && mine[0].consent.accepted_at === null, "the client sees who asks, for what", mine);
const connect = (id, uid, item, accounts, inst = "ins_1") => srv("_bank_connected", { p_connection_id: id, p_user_id: uid, p_item_id: item, p_token: "v1.cipher", p_environment: "sandbox", p_institution_id: inst, p_institution: "First Platypus Bank", p_accounts: J(accounts) });
const acct = (id, mask, type = "depository", subtype = "checking", currency = "USD", balance = 1200.5) => ({ id, name: `Plaid ${subtype}`, mask, type, subtype, currency, balance, available: balance });
const ACC = [acct("a-chk", "0000"), acct("a-card", "3333", "credit", "credit card", "USD", 410), acct("a-eur", "7777", "depository", "savings", "EUR")];
ok((await fails(() => connect(c1, K, "item-1", ACC))).includes("NO_CONSENT"), "can't connect before the client agrees");
const V = mine[0].consent.version;
ok((await fails(() => call(K, "bank_give_consent", { p_connection_id: c1, p_version: "old" }))).includes("CONSENT_CHANGED"), "agreeing to old wording is refused");
ok((await fails(() => call(AC, "bank_give_consent", { p_connection_id: c1, p_version: V }))).includes("FORBIDDEN"), "staff can't agree for the client");
ok((await fails(() => call(K2, "bank_give_consent", { p_connection_id: c1, p_version: V }))).includes("NOT_FOUND"), "nor can another client");
await call(K, "bank_give_consent", { p_connection_id: c1, p_version: V }); await call(K, "bank_give_consent", { p_connection_id: c1, p_version: V });
const cons = await q(`SELECT * FROM public.bank_consents`);
ok(cons.length === 1 && cons[0].user_id === K && cons[0].wording.includes("can't move money"), "consent is stored once, with the wording shown");
ok((await fails(() => connect(c1, K2, "item-1", ACC))).includes("NO_CONSENT"), "someone else can't use that consent");
await connect(c1, K, "item-1", ACC);
ok((await fails(() => connect(c1, K, "item-x", ACC))).includes("NOT_OPEN"), "a request connects once");

// ---- Matching accounts and bringing transactions in ----------------------------------
const chk = await bank(B1, "Checking"), card = await bank(B1, "Card", "credit_card"), other = await bank(B9, "Other", "checking", X);
// An imported statement already holds two of the bank's transactions
const imp = async (date, desc, amount, dir) => { const id = crypto.randomUUID(); await as(AC, () => q(`INSERT INTO public.client_statement_transactions (id, client_id, txn_date, description, amount, direction, type, category, fingerprint, bank_account_id) VALUES ($1, '${C1}', $2, $3, $4, $5, 'needs_review', 'Needs review', $6, $7)`, [id, date, desc, amount, dir, "f" + id, chk])); return id; };
const i1 = await imp(day(-20), "COFFEE SHOP 12", 4.5, "out");
const tx = (id, date, amount, name, extra = {}) => ({ id, account: "a-chk", date, amount, name, merchant: null, currency: "USD", ...extra });
const sync = (id, from, to, changed = [], removed = [], accounts = ACC) => srv("_bank_apply_sync", { p_connection_id: id, p_cursor: from, p_next_cursor: to, p_accounts: J(accounts), p_changed: J(changed), p_removed: J(removed) });
let r = await sync(c1, null, "cur1", [tx("t1", day(-19), 4.5, "Coffee Shop"), tx("t2", day(-19), 4.5, "Coffee Shop"), tx("t3", day(-10), -900, "ACME DEPOSIT", { merchant: "Acme Homes" }), tx("t4", day(-60), 77, "OLD BILL"), tx("t5", day(-5), 0, "ZERO"), tx("t6", day(-5), 10, "EUR THING", { currency: "EUR" }), tx("t7", day(-4), 25, "CARD FOOD", { account: "a-card" }), tx("tz", day(-4), 5, "X", { account: "unknown" })]);
ok(r.received === 6 && r.added === 0, "synced, but nothing reaches the books before staff match the account", r);
let L = await call(AC, "bank_connections_list", { p_business_id: B1 }); let A = Object.fromEntries(L.connections[0].accounts.map((x) => [x.mask, x]));
ok(A["0000"].waiting === 4 && A["0000"].usable && !A["7777"].usable && L.ledger_accounts.find((x) => x.id === chk).next_date === day(-19), "staff see what is waiting and where the books end", A);
ok((await fails(() => call(AC, "bank_match_account", { p_account_id: A["0000"].id, p_ledger_account_id: card, p_from: day(-30) }))).includes("INVALID_ACCOUNT"), "a bank account can't feed a card account");
ok((await fails(() => call(AC, "bank_match_account", { p_account_id: A["0000"].id, p_ledger_account_id: other, p_from: day(-30) }))).includes("INVALID_ACCOUNT"), "nor another firm's account");
ok((await fails(() => call(AC, "bank_match_account", { p_account_id: A["7777"].id, p_ledger_account_id: chk, p_from: day(-30) }))).includes("NOT_SUPPORTED"), "other currencies are refused");
ok((await fails(() => call(E1, "bank_match_account", { p_account_id: A["0000"].id, p_ledger_account_id: chk, p_from: day(-30) }))).includes("FORBIDDEN"), "employees can look, not match");
const added = await call(AC, "bank_match_account", { p_account_id: A["0000"].id, p_ledger_account_id: chk, p_from: day(-30) });
const line = async (t) => one(`SELECT l.* FROM public.client_statement_transactions l JOIN public.bank_feed_transactions f ON f.line_id = l.id WHERE f.plaid_transaction_id = $1`, [t]);
const feed = async (t) => one(`SELECT * FROM public.bank_feed_transactions WHERE plaid_transaction_id = $1`, [t]);
// t1 and t2 are two coffees; the statement has one. t4 is before the start date.
ok(added === 2 && (await feed("t1")).candidate_line_id === i1 && (await feed("t2")).state === "added" && (await feed("t4")).state === "held", "two added, one possible duplicate held, one too old", [added, await feed("t1")]);
const l3 = await line("t3");
ok(l3.direction === "in" && eq(l3.amount, 900) && l3.payee === "Acme Homes" && l3.status === "for_review" && l3.bank_account_id === chk && l3.business_id === B1, "money in arrives for review, not posted", l3);
ok((await one(`SELECT count(*)::int n FROM public.journal_entries WHERE business_id = $1`, [B1])).n === 0, "nothing is posted");
L = await call(AC, "bank_connections_list", { p_business_id: B1 });
ok(L.review.length === 1 && L.review[0].line.description === "COFFEE SHOP 12", "the possible duplicate is shown with the line it resembles", L.review);
ok((await fails(async () => call(AC, "bank_review", { p_ids: [(await feed("t1")).id], p_action: "post" }))).includes("INVALID"), "unknown action refused");
await call(AC, "bank_review", { p_ids: [(await feed("t1")).id], p_action: "same" });
ok((await feed("t1")).line_id === i1 && (await one(`SELECT count(*)::int n FROM public.client_statement_transactions WHERE client_id = '${C1}'`)).n === 3, "marking it the same adds nothing");

// Same amount three days apart; the books hold only the later one. The exact date wins.
await db.exec("BEGIN");
const i2 = await imp(day(-12), "FUEL", 33, "out");
await sync(c1, "cur1", "curx", [tx("n1", day(-15), 33, "Fuel"), tx("n2", day(-12), 33, "Fuel")]);
ok((await feed("n2")).candidate_line_id === i2 && (await feed("n1")).state === "added", "the closest date is taken as the possible duplicate", [await feed("n1"), await feed("n2")]);
await db.exec("ROLLBACK");

// ---- The bank changes its mind ------------------------------------------------------
ok((await sync(c1, null, "zzz", [tx("t9", day(-1), 1, "late")])).stale === true && !(await feed("t9")), "a sync from an old position saves nothing");
const sales = (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = $1 AND name = 'Sales Revenue'`, [B1])).id;
await as(AC, () => q(`SELECT public.approve_bank_lines(ARRAY['${l3.id}']::uuid[], '${sales}')`));
r = await sync(c1, "cur1", "cur2", [tx("t2", day(-18), 5.25, "Coffee Shop + tip"), tx("t3", day(-10), -950, "ACME DEPOSIT", { merchant: "Acme Homes" }), tx("t8", day(-2), 60, "FUEL")]);
const l2 = await line("t2");
ok(eq(l2.amount, 5.25) && l2.txn_date === day(-18) && l2.description === "Coffee Shop + tip", "a line under review follows the bank");
ok((await feed("t3")).flag === "changed" && eq((await line("t3")).amount, 900) && r.flagged === 1, "a posted line is flagged, the books stay as they are", r);
await sync(c1, "cur2", "cur3", [], ["t3", "t8", "nope", "t4"]);
ok((await feed("t3")).flag === "removed" && (await line("t3")).status === "approved", "removed after posting: flagged");
const x8 = await one(`SELECT * FROM public.client_statement_transactions WHERE fingerprint = 'plaid:t8'`);
ok(x8.status === "excluded" && x8.exclude_reason === "The bank removed this transaction" && (await feed("t4")).state === "skipped", "removed before posting: excluded, not deleted");
const analyze = async (b) => { await one(`SELECT public._fi_analyze($1, current_date, 'manual', NULL)`, [b]); return Object.fromEntries((await q(`SELECT * FROM public.fi_findings WHERE business_id = $1 AND cleared_at IS NULL`, [b])).map((x) => [x.check_key, x])); };
let F = await analyze(B1);
ok(F.bank_changed?.severity === "moderate" && !F.bank_connection, "an alert says the bank changed something in the books");
await call(AC, "bank_review", { p_ids: [(await feed("t3")).id], p_action: "seen" });
F = await analyze(B1);
ok(!F.bank_changed, "and clears once checked");

// ---- Undoing an import --------------------------------------------------------------
await q(`DELETE FROM public.client_statement_transactions WHERE id = $1`, [i1]);
await sync(c1, "cur3", "cur4");
ok((await line("t1"))?.fingerprint === "plaid:t1", "if the imported line goes away, the bank's copy takes its place");

// ---- Messages from Plaid --------------------------------------------------------------
const hook = (id, type, code, extra = {}) => srv("_bank_webhook", { p_event_id: id, p_item_id: "item-1", p_type: type, p_code: code, ...extra });
ok((await hook("e1", "TRANSACTIONS", "SYNC_UPDATES_AVAILABLE")).action === "sync" && (await hook("e1", "TRANSACTIONS", "SYNC_UPDATES_AVAILABLE")).action === "sync", "new transactions: sync, again if the first try didn't finish");
await srv("_bank_webhook_done", { p_event_id: "e1" });
ok((await hook("e1", "TRANSACTIONS", "SYNC_UPDATES_AVAILABLE")).action === "none", "a finished message is ignored");
ok((await srv("_bank_webhook", { p_event_id: "e9", p_item_id: "unknown", p_type: "ITEM", p_code: "ERROR" })).action === "none", "unknown banks are ignored");
await hook("e2", "ITEM", "ERROR", { p_error: "ITEM_LOGIN_REQUIRED" });
ok((await call(K, "my_bank_connections")).connections[0].attention === "login_required" && (await analyze(B1)).bank_connection?.title === "First Platypus Bank is not sending transactions", "a sign-in problem shows to client and staff");
await hook("e3", "ITEM", "LOGIN_REPAIRED");
ok((await call(K, "my_bank_connections")).connections[0].status === "active", "and clears when repaired");
await hook("e4", "ITEM", "PENDING_DISCONNECT"); await sync(c1, "cur4", "cur5");
ok((await call(K, "my_bank_connections")).connections[0].attention === "expiring", "a coming expiry stays until the client signs in again");
await srv("_bank_attention", { p_connection_id: c1, p_attention: null });
await db.exec(`UPDATE public.bank_connections SET last_synced_at = now() - interval '13 hours'`);
ok((await srv("_bank_due")).join() === c1, "the nightly catch-up finds connections not synced lately");

// ---- The same bank twice, and disconnecting ----------------------------------------------
const c2 = await call(AC, "bank_request", { p_business_id: B1, p_days: 90 });
await call(K, "bank_give_consent", { p_connection_id: c2, p_version: V });
ok((await fails(() => connect(c2, K, "item-2", [acct("b-chk", "0000")]))).includes("ALREADY_CONNECTED"), "the same account can't be connected twice");
ok((await fails(() => q(`DELETE FROM public.clients WHERE id = '${C1}'`))).includes("BANK_CONNECTED"), "a client with a live connection can't be deleted");
await db.exec(`INSERT INTO public.bank_feed_transactions (account_id, plaid_transaction_id, txn_date, direction, amount, description) VALUES ('${A["3333"].id}', 'held', current_date, 'out', 1, 'x')`);
const lines = (await one(`SELECT count(*)::int n FROM public.client_statement_transactions WHERE client_id = '${C1}'`)).n;
await srv("_bank_disconnected", { p_connection_id: c1, p_user_id: K, p_reason: "client" });
const left = await one(`SELECT (SELECT count(*)::int FROM public.bank_connection_secrets) s, (SELECT count(*)::int FROM public.bank_feed_transactions WHERE line_id IS NULL) f, (SELECT count(balance)::int FROM public.bank_connection_accounts) b, (SELECT count(*)::int FROM public.bank_consents WHERE connection_id = '${c1}' AND ended_at IS NULL) g, (SELECT count(*)::int FROM public.client_statement_transactions WHERE client_id = '${C1}') l`);
ok(left.s === 0 && left.f === 0 && left.b === 0 && left.g === 0 && left.l === lines, "disconnecting deletes the token, balances and unused data; accounting records stay", left);
ok((await fails(() => sync(c1, "cur5", "cur6"))).includes("NOT_CONNECTED"), "and nothing more can arrive");
// Reconnected: new ids for the same transactions
await connect(c2, K, "item-2", [acct("b-chk", "0000")]);
await sync(c2, null, "n1", [tx("n2", day(-18), 5.25, "Coffee Shop + tip", { account: "b-chk" }), tx("n3", day(-1), 12, "NEW", { account: "b-chk" })], [], [acct("b-chk", "0000")]);
L = await call(AC, "bank_connections_list", { p_business_id: B1 });
await call(AC, "bank_match_account", { p_account_id: L.connections.find((x) => x.id === c2).accounts[0].id, p_ledger_account_id: chk, p_from: day(-30) });
ok((await feed("n2")).state === "duplicate" && (await feed("n3")).state === "added", "after reconnecting, known transactions aren't added twice");
await call(AC, "bank_review", { p_ids: [(await feed("n2")).id], p_action: "add" });
ok((await feed("n2")).state === "added", "staff can still add one as a separate transaction");

// ---- Who can do what ------------------------------------------------------------------------
for (const [who, uid] of [["another firm", X], ["another client", K2], ["an unassigned employee", E2], ["someone signed out", null]]) { const n2 = (await feed("n2")).id;
  ok(/NOT_FOUND/.test(await fails(() => call(uid, "bank_access", { p_connection_id: c2 }))) && /NOT_FOUND/.test(await fails(() => call(uid, "bank_connections_list", { p_business_id: B1 }))) && /NOT_FOUND/.test(await fails(() => call(uid, "bank_review", { p_ids: [n2], p_action: "seen" })))
    && (await call(uid, "my_bank_connections")).connections.length === 0 && /NOT_FOUND/.test(await fails(() => call(uid, "bank_decline", { p_connection_id: c2 }))), `${who} gets nothing`); }
ok((await call(K, "bank_access", { p_connection_id: c2 })) === "client" && (await call(AC, "bank_access", { p_connection_id: c2 })) === "staff" && /NOT_FOUND/.test(await fails(() => call(E1, "bank_access", { p_connection_id: c2 }))), "the server function learns who is asking");
ok(/NOT_FOUND/.test(await fails(() => call(K, "bank_connections_list", { p_business_id: B1 }))), "the client doesn't see the staff page");
for (const t of ["bank_connections", "bank_connection_secrets", "bank_consents", "bank_connection_accounts", "bank_feed_transactions", "plaid_webhook_events", "bank_feed_settings"])
  if (!/permission denied/.test(await fails(() => as(O, () => q(`SELECT * FROM public.${t}`))))) ok(false, `${t} can be read directly`);
ok(true, "no table can be read directly, not even by the firm owner");
ok(/permission denied/.test(await fails(() => call(O, "_bank_secret", { p_connection_id: c2 }))) && /permission denied/.test(await fails(() => call(K, "_bank_apply_sync", { p_connection_id: c2, p_cursor: null, p_next_cursor: null, p_accounts: "[]", p_changed: "[]", p_removed: "[]" }))), "server-only functions are closed to signed-in people");
ok(/permission denied/.test(await fails(() => run("anon", null, "my_bank_connections", {}))), "signed-out visitors can't call anything");
ok(!(J(L) + J(await call(K, "my_bank_connections"))).includes("v1.cipher") && !J(L).includes("item-"), "no screen ever receives the token");
const c3 = await call(AC, "bank_request", { p_business_id: B1 }); await call(K, "bank_decline", { p_connection_id: c3 });
ok((await one(`SELECT status FROM public.bank_connections WHERE id = $1`, [c3])).status === "declined", "a client can say no");
const audit = (await q(`SELECT DISTINCT action FROM public.audit_logs WHERE action LIKE 'bank_%' AND entity_type = 'bank_connection'`)).map((x) => x.action).sort().join();
ok(audit === "bank_account_matched,bank_connected,bank_consent_given,bank_disconnected,bank_feed_reviewed,bank_request_declined,bank_requested", "every step is in the audit log", audit);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
