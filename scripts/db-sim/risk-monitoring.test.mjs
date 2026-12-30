#!/usr/bin/env node
/**
 * Risk monitoring: what each check finds, and what it leaves alone. Runs
 * against an in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   node scripts/db-sim/risk-monitoring.test.mjs
 *
 * DB_SIM_INSTALLER=1 tests the installer file.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}.sql`, "utf8");
const sql = process.env.DB_SIM_INSTALLER === "1"
  ? readFileSync(`${repo}/supabase/install/2027-01-02_risk_monitoring.sql`, "utf8") : mig("20270102100000_risk_monitoring");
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
ok((await fails(() => db.exec(mig("20270102100000_risk_monitoring")))).includes("install 20261231100000"), "refuses to install before client receivables and payables");
await db.exec(mig("20261231100000_client_receivables_payables"));
await db.exec(`DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$; ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS portal_user_id UUID;`);
await db.exec(sql); await db.exec(sql);
ok(true, "installs twice, without bank connections");

const books = async (u, c) => (await as(u, () => one(`SELECT public.ensure_client_books('${c}') AS id`))).id;
const B1 = await books(O, C1), B2 = await books(O, C2), B9 = await books(X, C9);
const chk = (await as(AC, () => one(`SELECT public.add_bank_account($1, 'Checking', 'checking', 'Bank', '1111', 0, NULL) AS id`, [B1]))).id;
const acct = async (n) => (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = $1 AND name = $2`, [B1, n])).id;
const line = async (client, d, desc, amount, dir = "out", type = "needs_review", uid = AC) => { const id = crypto.randomUUID();
  await as(uid, () => q(`INSERT INTO public.client_statement_transactions (id, client_id, txn_date, description, amount, direction, type, category, fingerprint, bank_account_id) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Needs review', $8, $9)`,
    [id, client, day(d), desc, amount, dir, type, "f" + id, client === C1 ? chk : null])); return id; };
const analyze = async (b = B1, uid = AC) => { await as(uid, () => q(`SELECT public.fi_run_analysis($1)`, [b])); return q(`SELECT * FROM public.fi_findings WHERE business_id = $1 AND category = 'risk' ORDER BY check_key, title`, [b]); };
const area = async (b = B1) => (await as(AC, () => one(`SELECT public.fi_overview($1) AS o`, [b]))).o.areas.find((a) => a.key === "risk");

// ---- Little history -------------------------------------------------------------------
await line(C2, -5, "OFFICE DEPOT 11", 300); await line(C2, -4, "OFFICE DEPOT 12", 300); await line(C2, -3, "NEW VENDOR INC", 9000);
let f = await analyze(B2);
ok(f.length === 1 && f[0].check_key === "possible_duplicate", "with little history only the checks that don't need it run", f.map((x) => x.title));
ok((await area(B2)).status === "attention" && f[0].severity === "moderate", "its status shows the open alert", [await area(B2), f[0]]);

// ---- A quiet year: nothing to report ---------------------------------------------------
for (let m = 14; m >= 1; m--) {
  const o = -m * 30;
  await line(C1, o, `RENT CITY PROPERTIES ${m}`, 3000); await line(C1, o + 2, `ACME SOFTWARE ${1000 + m}`, 200 + m); await line(C1, o + 3, `STAPLES ${m}`, 120 + 3 * m);
  await line(C1, o + 5, `CHECK ${1040 + m}`, 450); await line(C1, o + 6, `CHECK ${2040 + m}`, 450); await line(C1, o + 8, "TRANSFER TO SAVINGS", 9000, "out", "transfer");
  await line(C1, o + 10, `SQUARE DEPOSIT ${m}`, 4000 + 50 * m, "in"); await line(C1, o + 11, "TWICE WEEKLY CLEANING", 150); await line(C1, o + 13, "TWICE WEEKLY CLEANING", 150);
}
f = await analyze();
ok(f.length === 0, "rent, checks, transfers and a payee that always charges twice raise nothing", f.map((x) => x.what_detected));
ok((await area()).status === "healthy", "the area is healthy");

// ---- One of each -------------------------------------------------------------------------
const d1 = await line(C1, -9, "HOME SUPPLY 881", 640), d2 = await line(C1, -7, "HOME SUPPLY 893", 640);
await line(C1, -9, "LUMBER YARD 1", 700); await line(C1, -8, "LUMBER YARD 2", 700); await line(C1, -2, "LUMBER YARD REFUND", 700, "in"); // other name: not matched as a refund
await line(C1, -9, "TILE SHOP 1", 800); await line(C1, -8, "TILE SHOP 2", 800); await line(C1, -2, "TILE SHOP 3", 800, "in");
await line(C1, -6, "STAPLES 99", 1900);
await line(C1, -5, "BRIGHT CONSULTING", 2500);
await line(C1, -4, "WIRE OUT", 25000);
await line(C1, -4, "SBA LOAN PROCEEDS", 40000, "in");
await line(C1, -12, "ATM WITHDRAWAL MAIN ST", 600); await line(C1, -20, "ATM WITHDRAWAL 5TH AVE", 500); await line(C1, -20, "ATM FEE", 3);
await line(C1, -11, "NSF FEE", 35); await line(C1, -10, "OVERDRAFT ITEM FEE", 35);
for (const [d, a] of [[-15, 500], [-13, 800], [-11, 600]]) await line(C1, d, "ZELLE TO JOHN DOE", a);
await line(C1, -3, "NETFLIX.COM", 15.49); await line(C1, -3, "PETSMART 22", 110);
for (const d of [-14, -12, -10, -8, -5]) await line(C1, d, `ACME SOFTWARE ${d}`, 90 - d);
f = await analyze();
const by = (k) => f.filter((x) => x.check_key === k), T = (k) => by(k).map((x) => x.title).join("|");
ok(T("possible_duplicate") === "Possible duplicate payment: HOME SUPPLY 893|Possible duplicate payment: LUMBER YARD 2" && eq(by("possible_duplicate")[0].measure, 640), "possible duplicates, but not a refunded one", T("possible_duplicate"));
ok(T("unusual_payment") === "Unusual amount paid: STAPLES 99" && by("unusual_payment")[0].what_detected.includes("never more than"), "a payment far above the payee's usual amount", T("unusual_payment"));
ok(T("new_payee").includes("BRIGHT CONSULTING") && by("new_payee").length === 1, "a large first payment", T("new_payee"));
ok(T("large_withdrawal") === "Unusually large withdrawal: WIRE OUT" && by("large_withdrawal")[0].severity === "critical", "a withdrawal larger than any before", by("large_withdrawal"));
ok(T("unusual_deposit") === "Unusually large deposit: SBA LOAN PROCEEDS" && by("unusual_deposit")[0].severity === "high", "a deposit larger than any before", T("unusual_deposit"));
ok(eq(by("cash_withdrawn")[0]?.measure, 1100), "cash withdrawals, without the fee", by("cash_withdrawn")[0]);
ok(by("bank_charges").length === 1 && Number(by("bank_charges")[0].measure) === 2, "overdraft and returned payment lines");
ok(T("round_payments") === "Round amounts paid: ZELLE TO JOHN DOE", "round amounts, but not steady rent", T("round_payments"));
ok(eq(by("personal_question")[0]?.measure, 125.49), "purchases that may be personal, as a question", by("personal_question")[0]);
ok(T("frequent_payee").startsWith("Paid much more often than usual: ACME SOFTWARE"), "a payee charging more often", T("frequent_payee"));
ok(f.length === 11, "one alert for each, none twice", f.map((x) => x.title));
ok(f.every((x) => Array.isArray(x.facts.reasons) && x.facts.reasons.length >= 2 && x.facts.score >= 0), "every alert says why it has its risk level");
const drafts = await q(`SELECT body, status FROM public.fi_recommendations WHERE business_id = $1`, [B1]);
const words = [...f.flatMap((x) => [x.title, x.what_detected, x.why_it_matters, x.possible_impact, x.staff_action]), ...drafts.map((x) => x.body)].join(" ");
ok(!/fraud|theft|steal|embezzl|suspicious|launder|illegal/i.test(words), "the wording never accuses anyone");
ok(drafts.length > 0 && drafts.every((x) => x.status === "draft"), "client wording is only ever a draft");
ok((await q(`SELECT * FROM public.fi_finding_evidence WHERE finding_id = $1`, [by("possible_duplicate")[0].id])).map((x) => x.bank_line_id).sort().join() === [d1, d2].sort().join(), "the transactions behind an alert are attached");
ok((await one(`SELECT count(*)::int n FROM public.journal_entries WHERE business_id = $1`, [B1])).n === 0 && (await one(`SELECT count(*)::int n FROM public.client_statement_transactions WHERE business_id = $1 AND status <> 'for_review'`, [B1])).n === 0, "nothing in the books was changed");

// ---- Running again, and staff decisions -------------------------------------------------------
const n1 = f.length; f = await analyze();
ok(f.length === n1 && f.every((x) => !x.cleared_at), "running again adds no copies");
const dup = by("possible_duplicate")[0];
await as(AC, () => q(`SELECT public.fi_set_status($1, 'dismissed', 'Two separate jobs')`, [dup.id])); f = await analyze();
ok(f.find((x) => x.id === dup.id).status === "dismissed", "a dismissed alert stays dismissed");
const other = by("possible_duplicate")[1];
await db.exec(`UPDATE public.client_statement_transactions SET status = 'excluded', exclude_reason = 'copy' WHERE description = 'LUMBER YARD 2'`); f = await analyze();
ok(!!f.find((x) => x.id === other.id).cleared_at, "excluding the extra copy clears the alert");
await as(O, () => q(`SELECT public.fi_save_settings($1, 'books', '{"unusual_times": 50, "cash_amount": 5000}')`, [B1])); f = await analyze();
ok(!!by("cash_withdrawn")[0].cleared_at && f.length === n1, "settings change what is reported");
// A purchase posted to owner draws is no longer in question
const draws = await acct("Owner Draws"), pet = (await one(`SELECT id FROM public.client_statement_transactions WHERE description = 'PETSMART 22'`)).id;
await as(AC, () => q(`SELECT public.approve_bank_lines(ARRAY[$1]::uuid[], $2)`, [pet, draws])); f = await analyze();
ok(!!by("personal_question")[0].cleared_at, "recorded as money the owner took out: no longer asked");

// ---- Who can see it, and the other update ---------------------------------------------------------
ok((await as(X, () => q(`SELECT * FROM public.fi_findings WHERE business_id = $1`, [B1]))).length === 0 && (await as(K, () => q(`SELECT * FROM public.fi_findings`))).length === 0, "another firm and clients see nothing");
ok((await fails(() => as(AC, () => q(`SELECT * FROM public._fi_risk_lines($1, '2020-01-01', '2030-01-01')`, [B1])))).includes("permission denied"), "internal functions can't be called");
await line(C9, -3, "THING ONE", 500, "out", "needs_review", X); await line(C9, -3, "THING ONE", 500, "out", "needs_review", X);
ok((await analyze(B9, X)).length === 1 && (await q(`SELECT 1 FROM public.fi_findings WHERE business_id = $1`, [B9])).length >= 1, "each firm's analysis reads its own books");
await db.exec(mig("20270101100000_bank_connections"));
await db.exec(`UPDATE public.bank_feed_settings SET enabled = true; INSERT INTO public.bank_connections (business_id, client_id, status, connected_at) VALUES ('${B1}', '${C1}', 'active', now())`); f = await analyze(B1);
const checks = (await one(`SELECT checks_done FROM public.fi_runs WHERE business_id = $1 ORDER BY started_at DESC LIMIT 1`, [B1])).checks_done;
ok(checks.includes("unusual_payment") && checks.includes("bank_connection"), "installing bank connections later keeps both sets of checks", checks);

// ---- Size ---------------------------------------------------------------------------------------------
await db.exec(`INSERT INTO public.client_statement_transactions (client_id, txn_date, description, amount, direction, type, category, fingerprint)
  SELECT '${C2}', current_date - (i % 420), 'VENDOR ' || chr(65 + i % 26) || chr(65 + i % 17) || ' ' || i, 20 + (i * 37) % 900, CASE WHEN i % 5 = 0 THEN 'in' ELSE 'out' END, 'needs_review', 'Needs review', 'big' || i FROM generate_series(1, 8000) i`);
const t0 = Date.now(); await analyze(B2); const ms = Date.now() - t0;
ok(ms < 8000, `8,000 transactions analyzed in ${ms} ms`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
