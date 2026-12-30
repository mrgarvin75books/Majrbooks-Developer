#!/usr/bin/env node
/**
 * AI insights: switches, limits, what leaves the database, and approval. Runs
 * against an in-memory Postgres (PGlite). No AI service is called.
 *
 *   node scripts/db-sim/ai-insights.test.mjs
 *
 * DB_SIM_INSTALLER=1 tests the installer file.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}.sql`, "utf8");
const sql = process.env.DB_SIM_INSTALLER === "1" ? readFileSync(`${repo}/supabase/install/2027-01-03_ai_insights.sql`, "utf8") : mig("20270103100000_ai_insights");
const db = new PGlite();
const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
// Firm A: owner O, accountant AC, employee E1 (assigned to C1) and E2. Firm B: X. K: a portal client.
const O = U("0a"), X = U("0b"), AC = U("02"), E1 = U("03"), E2 = U("04"), K = U("0e"), C1 = U("c1"), C2 = U("c2"), C9 = U("c9");
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => { if (cond) { pass++; console.log(`ok - ${name}`); } else { fail++; console.log(`NOT OK - ${name} ${typeof extra === "string" ? extra : JSON.stringify(extra)}`); } };
async function as(uid, fn, role = "authenticated") {
  await db.exec(`SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}
const q = async (s, p) => (await db.query(s, p)).rows;
const one = async (s, p) => (await q(s, p))[0];
const fails = async (fn) => { try { await fn(); return "no error"; } catch (e) { return e.message; } };

for (const f of ["supabase-stub", "ledger-stub"]) await db.exec(readFileSync(new URL(`./${f}.sql`, import.meta.url), "utf8"));
await db.exec(`
CREATE TABLE IF NOT EXISTS public.bills (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, vendor_name TEXT NOT NULL, bill_number TEXT, amount NUMERIC NOT NULL, due_date DATE NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
INSERT INTO auth.users (id, email, email_confirmed_at) SELECT id::uuid, e, now() FROM (VALUES ('${O}', 'o@a.test'), ('${X}', 'o@b.test'), ('${AC}', 'ac@a.test'), ('${E1}', 'e1@a.test'), ('${E2}', 'e2@a.test'), ('${K}', 'k@c.test')) v(id, e);
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES ('${O}', 'Owner A', 'o@a.test', 'Firm A'), ('${X}', 'Owner B', 'o@b.test', 'Firm B');
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user'), ('${K}', 'client');`);
for (const f of ["20261105100000_phase2_businesses", "20261105110000_phase2_ledger_engine", "20261106100000_phase1_dashboard_permissions", "20261107100000_client_statement_transactions",
  "20261110100000_fix_client_statement_owner_trigger", "20261212100000_firm_workspace", "20261217090000_firm_books_after_ledger", "20261217100000_client_books",
  "20261218100000_bank_line_posting", "20261219100000_ledger_reports", "20261220100000_bank_reconciliation"]) await db.exec(mig(f));
await db.exec(`DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$; GRANT USAGE ON SCHEMA public TO service_role;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS portal_user_id UUID;
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${AC}', 'ac@a.test', 'Cal', 'A', 'accountant', now()), ('${O}', '${E1}', 'e1@a.test', 'Eve', 'One', 'employee', now()), ('${O}', '${E2}', 'e2@a.test', 'Eli', 'Two', 'employee', now());
INSERT INTO public.clients (id, user_id, client_name, business_name, status, assigned_staff_id, portal_user_id) VALUES
 ('${C1}', '${O}', 'Alice', 'Alpha Plumbing', 'active', '${E1}', '${K}'), ('${C2}', '${O}', 'Bob', NULL, 'active', NULL, NULL), ('${C9}', '${X}', 'Other', NULL, 'active', NULL, NULL);`);
ok((await fails(() => db.exec(mig("20270103100000_ai_insights")))).includes("Financial Intelligence update first"), "refuses to install before Financial Intelligence");
for (const f of ["20261230100000_financial_intelligence", "20261231100000_client_receivables_payables", "20270102100000_risk_monitoring"]) await db.exec(mig(f));
await db.exec(sql); const last = (await db.exec(sql)).at(-1);
if (process.env.DB_SIM_INSTALLER === "1") ok(JSON.stringify(Object.values(last.rows[0]).map(Number)) === "[7,0,0,0]", "the installer's check shows 7, 0, 0, 0", last.rows[0]);
ok(true, "installs twice");

const books = async (u, c) => (await as(u, () => one(`SELECT public.ensure_client_books('${c}') AS id`))).id;
const B1 = await books(O, C1), B2 = await books(O, C2), B9 = await books(X, C9);
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const line = (client, d, desc, amount) => as(AC, () => q(`INSERT INTO public.client_statement_transactions (id, client_id, txn_date, description, amount, direction, type, category, fingerprint) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'out', 'needs_review', 'Needs review', gen_random_uuid()::text)`, [client, day(d), desc, amount]));
const status = async (u = AC, b = B1) => (await as(u, () => one(`SELECT public.fi_ai_status($1) AS s`, [b]))).s;
const save = (u, on, n, b = B1) => as(u, () => q(`SELECT public.fi_ai_save($1, $2, $3)`, [b, on, n]));
const start = async (u = AC, b = B1) => (await as(u, () => one(`SELECT public.fi_ai_start($1) AS s`, [b]))).s;
const finish = (run, insights, o = {}) => as(null, () => one(`SELECT public._fi_ai_finish($1, 'm', $2, $3, $4, $5::jsonb) AS n`, [run, o.in === undefined ? 1000 : o.in, 500, o.error ?? null, JSON.stringify(insights)]), "service_role");
const insights = (u = AC) => as(u, () => q(`SELECT * FROM public.fi_insights ORDER BY created_at, position`));
const decide = (u, id, d, text = null, why = null) => as(u, () => q(`SELECT public.fi_decide_insight($1, $2, $3, $4)`, [id, d, text, why]));

// ---- Off at first ------------------------------------------------------------------------
let s = await status();
ok(!s.available && !s.enabled && s.used === 0 && s.limit === 50, "installed switched off", s);
ok((await fails(() => start())).includes("AI_OFF"), "nothing runs while it is off");
ok((await fails(() => save(O, true, 50))).includes("AI_OFF"), "a firm can't switch it on before the platform does");
await db.exec(`UPDATE public.fi_ai_platform SET enabled = true`);
ok((await fails(() => start())).includes("owner or admin has to turn on"), "each firm has to switch it on too");
for (const [u, name] of [[AC, "an accountant"], [E1, "an employee"]]) ok((await fails(() => save(u, true, 50))).includes("FORBIDDEN"), `${name} can't switch it on`);
ok((await fails(() => save(X, true, 50))).includes("NOT_FOUND"), "another firm can't switch it on");
ok((await fails(() => save(O, true, 101))).includes("from 1 to 100"), "the firm's limit can't pass the platform's");
await save(O, true, 2);
s = await status(); ok(s.available && s.enabled && s.limit === 2, "the owner switches it on with a limit", s);
ok(!(await status(X, B9)).enabled, "that changes nothing for another firm");

// ---- What leaves the database --------------------------------------------------------------
ok((await fails(() => start())).includes("NO_ANALYSIS"), "asks for an analysis first");
await as(AC, () => q(`SELECT public.fi_run_analysis($1)`, [B2]));
ok((await fails(() => start(AC, B2))).includes("NOTHING_OPEN"), "nothing is asked when no alert is open");
await line(C1, -5, "JANE DOE CONSULTING", 900); await line(C1, -4, "JANE DOE CONSULTING", 900);
await as(AC, () => q(`SELECT public.fi_run_analysis($1)`, [B1]));
for (const [u, code, name] of [[E1, "FORBIDDEN", "an employee with view access"], [E2, "NOT_FOUND", "an unassigned employee"], [K, "NOT_FOUND", "the client"], [X, "NOT_FOUND", "another firm"]])
  ok((await fails(() => start(u))).includes(code), `${name} can't start a run`, await fails(() => start(u)));
let r = await start();
const dup = r.alerts.find((a) => a.check === "possible_duplicate");
ok(dup && dup.facts.amount === 900 && dup.level, "the run gets the open alerts with their figures", r);
ok(r.alerts.every((a) => Object.values(a.facts).every((v) => typeof v === "number")), "only numbers leave the facts");
ok(!JSON.stringify(r.alerts.map(({ title, ...x }) => x)).includes("JANE") && !JSON.stringify(r).includes("Alpha"), "names appear only in the title, which is not sent");
ok((await fails(() => start())).includes("BUSY") && (await status()).running, "one run at a time for a client");

// ---- Saving --------------------------------------------------------------------------------
const mk = (title, ids, extra = {}) => ({ title, explanation: "E", next_step: "N", client_text: "Dear client", figures: [{ label: "amount", value: "$900.00", finding_id: ids[0] }], finding_ids: ids, ...extra });
for (const [u, role] of [[AC, "authenticated"], [O, "authenticated"], [null, "anon"]]) ok((await fails(() => as(u, () => q(`SELECT public._fi_ai_finish($1, 'm', 1, 1, NULL, '[]')`, [r.run_id]), role))).includes("permission denied"), `${role} users can't save insights themselves`);
ok((await finish(r.run_id, [mk("One", [dup.id]), mk("Two", [dup.id, U("99")], { client_text: "" })])).n === 2, "the server saves them");
ok((await fails(() => finish(r.run_id, [mk("Again", [dup.id])]))).includes("NOT_RUNNING"), "a run is saved only once");
let list = await insights();
ok(list.length === 2 && list.every((i) => i.status === "draft") && list[1].client_text === null && list[1].finding_ids.length === 1, "they are drafts, linked only to this client's alerts", list);
ok((await insights(E1)).length === 2, "the assigned employee can read them");
for (const [u, name] of [[E2, "an unassigned employee"], [K, "the client"], [X, "another firm"]]) ok((await insights(u)).length === 0, `${name} sees none`);
ok((await fails(() => as(null, () => q(`SELECT * FROM public.fi_insights`), "anon"))).includes("permission denied"), "signed-out visitors see none");
ok((await fails(() => as(AC, () => q(`UPDATE public.fi_insights SET status = 'approved'`)))).includes("permission denied"), "nobody can change them directly");
for (const t of ["fi_ai_platform", "fi_ai_settings", "fi_ai_runs"]) ok((await fails(() => as(O, () => q(`SELECT * FROM public.${t}`)))).includes("permission denied"), `${t} can't be read directly`);

// ---- Decisions -----------------------------------------------------------------------------
const [a, b] = list;
ok((await fails(() => decide(E1, a.id, "approve"))).includes("FORBIDDEN"), "an employee can't approve");
for (const u of [K, X, E2]) ok((await fails(() => decide(u, a.id, "approve"))).includes("NOT_FOUND"), "outsiders can't decide");
const before = JSON.stringify([await q(`SELECT * FROM public.fi_findings ORDER BY id`), await q(`SELECT count(*) FROM public.journal_entries`), await q(`SELECT * FROM public.client_statement_transactions ORDER BY id`)]);
await decide(AC, a.id, "approve", "Edited text");
let row = await one(`SELECT * FROM public.fi_insights WHERE id = $1`, [a.id]);
ok(row.status === "approved" && row.client_text === "Edited text" && row.edited && row.decided_by === AC, "approving saves the edited wording and who did it", row);
ok(JSON.stringify([await q(`SELECT * FROM public.fi_findings ORDER BY id`), await q(`SELECT count(*) FROM public.journal_entries`), await q(`SELECT * FROM public.client_statement_transactions ORDER BY id`)]) === before, "approving changes no alert, entry or transaction");
ok((await fails(() => decide(AC, a.id, "approve"))).includes("ALREADY_DECIDED"), "it can't be approved twice");
ok((await fails(() => decide(AC, b.id, "maybe"))).includes("INVALID_DECISION"), "only approve or reject");
ok((await insights(K)).length === 0, "the client still sees nothing after approval");

// ---- Limits and new runs -------------------------------------------------------------------
r = await start(); await finish(r.run_id, [], { in: null, error: "AI request failed" });
ok((await status()).used === 1, "a run that was never charged doesn't count", await status());
ok((await insights()).filter((i) => i.status === "draft").length === 1, "a failed run leaves the drafts alone");
r = await start(); await finish(r.run_id, [mk("Three", [dup.id])]);
list = await insights();
ok(list.map((i) => i.status).join() === "approved,replaced,draft", "new drafts replace undecided ones; decisions stay", list.map((i) => i.status));
ok((await fails(() => start())).includes("used its 2 AI runs"), "the firm's monthly limit holds", await fails(() => start()));
await save(O, true, 50); await db.exec(`UPDATE public.fi_ai_platform SET total_monthly_max = 2`);
ok((await fails(() => start())).includes("reached their limit"), "the platform's monthly limit holds");
await db.exec(`UPDATE public.fi_ai_platform SET total_monthly_max = 500, firm_monthly_max = 30`);
ok((await status()).limit === 30, "lowering the platform's limit lowers the firm's");
await db.exec(`UPDATE public.fi_ai_runs SET started_at = now() - interval '40 days'`);
ok((await status()).used === 0, "the count starts again each month");
r = await start(); await db.exec(`UPDATE public.fi_ai_runs SET started_at = now() - interval '6 minutes' WHERE status = 'running'`);
ok(!(await status()).running, "a run without an answer stops blocking after five minutes");
const usedBefore = (await status()).used; r = await start();
ok((await one(`SELECT count(*)::int AS n FROM public.fi_ai_runs WHERE error = 'No answer' AND input_tokens = 0`)).n === 1 && (await status()).used >= usedBefore, "and still counts, because it may have been charged");
await finish(r.run_id, [mk("Four", [dup.id])]);
const four = (await insights()).at(-1); await decide(AC, four.id, "reject", null, "Not useful");
ok((await fails(() => decide(AC, four.id, "approve"))).includes("ALREADY_DECIDED"), "a rejected insight can't be approved");
r = await start(); await finish(r.run_id, [mk("Five", [dup.id])]); const five = (await insights()).at(-1); await decide(AC, five.id, "approve", "");
row = await one(`SELECT * FROM public.fi_insights WHERE id = $1`, [five.id]); ok(row.status === "approved" && row.client_text === null && row.edited, "clearing the client text approves the insight without it", row);
ok((await one(`SELECT status, decision_reason FROM public.fi_insights WHERE id = $1`, [four.id])).decision_reason === "Not useful", "rejecting keeps the reason");
await save(O, false, 30); ok((await fails(() => start())).includes("AI_OFF"), "the owner can switch it off again");
ok((await q(`SELECT DISTINCT action FROM public.audit_logs WHERE action IN ('fi_ai_settings', 'fi_ai_run', 'fi_insight')`)).length === 3, "switching, runs and decisions are in the audit log");
await db.exec(mig("20270102100000_risk_monitoring"));
ok((await fails(() => as(null, () => q(`SELECT public._fi_ai_finish(gen_random_uuid(), 'm', 1, 1, NULL, '[]')`), "service_role"))).includes("NOT_RUNNING"), "running an earlier update again doesn't lock the server out");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
