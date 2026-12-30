#!/usr/bin/env node
/**
 * Financial Intelligence engine (phase 1) database checks, run against an
 * in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   node scripts/db-sim/financial-intelligence.test.mjs
 *
 * Two firms, staff in every role and a portal client. One client's books
 * (Alpha) have seven months of activity; every expected figure is worked out
 * by hand in the comments. DB_SIM_INSTALLER=1 tests the installer file;
 * DB_SIM_NEXT=1 also installs the later phases, which replace
 * parts of the engine, and expects the same results.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const fiSql = process.env.DB_SIM_INSTALLER === "1"
  ? readFileSync(`${repo}/supabase/install/2026-12-30_financial_intelligence.sql`, "utf8")
  : mig("20261230100000_financial_intelligence.sql");
const db = new PGlite({ parsers: { 1082: (v) => v } });

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
// Firm A: owner O, admin A1, accountant AC, employees E1 (assigned to C1) and
// E2, AM (accountant with module-by-module access, no reports). Firm B: X.
// K: the portal client of C1.
const O = U("0a"), X = U("0b"), A1 = U("01"), AC = U("02"), E1 = U("03"), E2 = U("04"), AM = U("05"), K = U("0e");
const C1 = U("c1"), C2 = U("c2"), C3 = U("c3"), C9 = U("c9");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`ok - ${name}`); } else { fail++; console.log(`NOT OK - ${name} ${extra}`); }
};
async function as(uid, fn, role = "authenticated") {
  await db.exec(`SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
async function fails(fn) { try { await fn(); return null; } catch (e) { return e.message; } }
const has = (err, code) => typeof err === "string" && err.includes(code);
const n = (v) => Number(v);
const eq = (a, b) => Math.abs(n(a) - n(b)) < 0.005;

await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
await db.exec(`
INSERT INTO auth.users (id, email, email_confirmed_at) SELECT id::uuid, e, now() FROM (VALUES
 ('${O}', 'owner@firm-a.test'), ('${X}', 'owner@firm-b.test'), ('${A1}', 'admin@firm-a.test'), ('${AC}', 'acct@firm-a.test'),
 ('${E1}', 'emp1@firm-a.test'), ('${E2}', 'emp2@firm-a.test'), ('${AM}', 'am@firm-a.test'), ('${K}', 'alice@alpha.test')) v(id, e);
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES
 ('${O}', 'Owner A', 'owner@firm-a.test', 'Firm A Bookkeeping'), ('${X}', 'Owner B', 'owner@firm-b.test', 'Firm B Bookkeeping');
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user'), ('${K}', 'client');
`);
for (const f of ["20261105100000_phase2_businesses.sql", "20261105110000_phase2_ledger_engine.sql", "20261106100000_phase1_dashboard_permissions.sql",
  "20261107100000_client_statement_transactions.sql", "20261110100000_fix_client_statement_owner_trigger.sql", "20261212100000_firm_workspace.sql",
  "20261217090000_firm_books_after_ledger.sql", "20261217100000_client_books.sql", "20261218100000_bank_line_posting.sql"]) await db.exec(mig(f));
ok(has(await fails(() => db.exec(mig("20261230100000_financial_intelligence.sql"))), "install 20261219100000_ledger_reports.sql first"), "refuses to install before the reports");
await db.exec(mig("20261219100000_ledger_reports.sql"));
await db.exec(mig("20261220100000_bank_reconciliation.sql"));
await db.exec(`
INSERT INTO public.team_members (id, owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${U("71")}', '${O}', '${A1}', 'admin@firm-a.test', 'Ada', 'Admin', 'admin', now()),
 ('${U("72")}', '${O}', '${AC}', 'acct@firm-a.test', 'Cal', 'Accountant', 'accountant', now()),
 ('${U("73")}', '${O}', '${E1}', 'emp1@firm-a.test', 'Eve', 'One', 'employee', now()),
 ('${U("74")}', '${O}', '${E2}', 'emp2@firm-a.test', 'Eli', 'Two', 'employee', now()),
 ('${U("75")}', '${O}', '${AM}', 'am@firm-a.test', 'Amy', 'Module', 'accountant', now());
INSERT INTO public.module_access (team_member_id, module_name, can_view, can_edit) VALUES ('${U("75")}', 'bookkeeping', true, true), ('${U("75")}', 'reports', false, false);
INSERT INTO public.clients (id, user_id, client_name, business_name, status, assigned_staff_id) VALUES
 ('${C1}', '${O}', 'Alice Smith', 'Alpha Plumbing LLC', 'active', '${E1}'), ('${C2}', '${O}', 'Bob Jones', NULL, 'active', NULL),
 ('${C3}', '${O}', 'Seasonal', 'Snow Removal', 'active', NULL), ('${C9}', '${X}', 'Other firm client', NULL, 'active', NULL);
`);
await db.exec(fiSql);
const access = await q(`SELECT * FROM public.module_access WHERE module_name = 'financial_intelligence'`);
ok(access.length === 1 && access[0].can_view && access[0].can_edit, "staff with module-by-module access get what they have in Bookkeeping");
await db.exec(`UPDATE public.module_access SET can_edit = false WHERE module_name = 'financial_intelligence'`);
await db.exec(fiSql);
ok((await one(`SELECT can_edit FROM public.module_access WHERE module_name = 'financial_intelligence'`)).can_edit === false, "installs twice, and keeps access an owner changed");

// ---------------------------------------------------------------------------
// Alpha's books: opening balance 1,000 on 2025-08-31, then Sep 2025 to Mar 2026
//   sales 10,000 a month to December, 6,000 from January
//   rent 3,000, supplies 1,000 (5,000 in March), owner draw 2,000
//   Acme Software through the bank: 200 a month, 300 in March
// ---------------------------------------------------------------------------
if (process.env.DB_SIM_NEXT === "1") {
  await db.exec(`CREATE TABLE IF NOT EXISTS public.bills (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID, vendor_name TEXT, bill_number TEXT, amount NUMERIC, due_date DATE, status TEXT)`);
  await db.exec(mig("20261231100000_client_receivables_payables.sql"));
  await db.exec(`ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS portal_user_id UUID`);
  await db.exec(mig("20270102100000_risk_monitoring.sql"));
  await db.exec(mig("20270101100000_bank_connections.sql"));
}
const mk = async (owner, client) => (await as(owner, () => one(`SELECT public.ensure_client_books('${client}') AS id`))).id;
const B1 = await mk(O, C1), B2 = await mk(O, C2), B3 = await mk(O, C3), B9 = await mk(X, C9);
const acct = async (biz, name) => (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = $1 AND name = $2`, [biz, name])).id;
const bank = async (uid, biz, name, amt, date) => (await as(uid, () => one(`SELECT public.add_bank_account($1, $2, 'checking', 'Bank', '1234', $3, $4) AS id`, [biz, name, amt, date]))).id;
const journal = (uid, biz, date, memo, dr, cr, amount) => as(uid, async () => (await one(`SELECT public.post_journal_entry($1, $2, $3, NULL, $4::jsonb) AS id`,
  [biz, date, memo, JSON.stringify([{ account_id: dr, debit: amount, credit: 0 }, { account_id: cr, debit: 0, credit: amount }])])).id);
const chk = await bank(AC, B1, "Checking", 1000, "2025-08-31");
const sav = await bank(AC, B1, "Savings", 0, "2025-08-31");
const [SALES, RENT, SUPPLIES, OFFICE, DRAWS, EQUIP, UNCAT] = await Promise.all(["Sales Revenue", "Rent", "Supplies", "Office Expenses", "Owner Draws", "Equipment", "Uncategorized Expense"].map((x) => acct(B1, x)));
let seq = 0;
const line = async (client, bankId, date, desc, amount, dir) => {
  const id = U("5" + (seq++).toString(16).padStart(1, "0")).slice(0, 34) + (seq + 10).toString(16).padStart(2, "0");
  await as(AC, () => q(`INSERT INTO public.client_statement_transactions (id, client_id, txn_date, description, amount, direction, type, category, fingerprint, bank_account_id)
    VALUES ($1, $2, $3, $4, $5, $6, 'needs_review', 'Needs review', $7, $8)`, [id, client, date, desc, amount, dir, "fp" + id, bankId]));
  return id;
};
const MONTHS = ["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03"];
let marchSupplies;
for (const [i, mo] of MONTHS.entries()) {
  await journal(AC, B1, `${mo}-02`, "Rent", RENT, chk, 3000);
  await journal(AC, B1, `${mo}-28`, "Sales", chk, SALES, i < 4 ? 10000 : 6000);
  const e = await journal(AC, B1, `${mo}-15`, i === 6 ? "Big box of fittings" : "Supplies", SUPPLIES, chk, i === 6 ? 5000 : 1000);
  if (i === 6) marchSupplies = e;
  await journal(AC, B1, `${mo}-20`, "Draw", DRAWS, chk, 2000);
  const l = await line(C1, chk, `${mo}-10`, `ACME SOFTWARE ${1000 + i}`, i === 6 ? 300 : 200, "out");
  await as(AC, () => q(`SELECT public.approve_bank_lines(ARRAY['${l}']::uuid[], '${OFFICE}')`));
}
// Must not count as spending: a transfer between own accounts, and a mistake that was voided.
await journal(AC, B1, "2026-02-05", "To savings", sav, chk, 500);
const wrong = await journal(AC, B1, "2026-02-03", "Rent entered twice", RENT, chk, 9999);
await as(AC, () => q(`SELECT public.void_journal_entry('${wrong}', 'duplicate')`));
await line(C1, chk, "2026-02-01", "MYSTERY CHECK 88", 75, "out"); // never reviewed

const analyze = async (biz, asOf) => (await one(`SELECT public._fi_analyze($1, $2, 'manual', NULL) AS id`, [biz, asOf])).id;
const found = async (biz) => Object.fromEntries((await q(`SELECT * FROM public.fi_findings WHERE business_id = $1`, [biz])).map((f) => [f.check_key, f]));
const run1 = await one(`SELECT * FROM public.fi_runs WHERE id = $1`, [await analyze(B1, "2026-04-10")]);
let F = await found(B1);

// ---------------------------------------------------------------------------
// Figures
// ---------------------------------------------------------------------------
const mon = await as(AC, () => q(`SELECT * FROM public.fi_monthly($1, '2025-09-01', '2026-03-31')`, [B1]));
const mar = mon[6], feb = mon[5];
ok(mon.length === 7 && eq(mar.revenue, 6000) && eq(mar.expenses, 8300) && eq(mar.net_profit, -2300), "March: revenue 6,000, expenses 3,000+5,000+300 = 8,300, loss 2,300", JSON.stringify(mar));
ok(eq(mar.cash_in, 6000) && eq(mar.cash_out, 10300), "March cash out includes the 2,000 draw: 10,300");
ok(eq(feb.cash_out, 6200) && eq(feb.expenses, 4200) && eq(feb.cash_in, 6000), "February ignores the transfer and the voided entry", JSON.stringify(feb));
ok(eq(mar.operating_cash, -2300) && eq(mar.financing_cash, -2000), "March operating -2,300, financing (draw) -2,000");
ok(eq(mar.cash_end, 11500), "cash at the end of March: 1,000 + 4x3,800 - 2x200 - 4,300 = 11,500", mar.cash_end);
const pl = await as(AC, () => q(`SELECT col, section, sum(amount) AS a FROM public.report_profit_loss($1, '{2025-12-01,2026-03-01}', '{2025-12-31,2026-03-31}') GROUP BY 1, 2`, [B1]));
ok(eq(pl.find((r) => r.col === 2 && r.section === "expense").a, mar.expenses) && eq(pl.find((r) => r.col === 1 && r.section === "income").a, mon[3].revenue), "agrees with the Profit and Loss report");
const cf = await as(AC, () => q(`SELECT * FROM public.report_cash_flow($1, '{2026-03-01}', '{2026-03-31}')`, [B1]));
ok(eq(cf.find((r) => r.line_key === "summary.ending").amount, mar.cash_end) && eq(cf.filter((r) => r.section === "operating").reduce((s, r) => s + n(r.amount), 0), mar.operating_cash), "agrees with the Cash Flow report");

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------
ok(run1.status === "ok" && run1.completeness.eval_month === "2026-03-01" && run1.completeness.months === 7, "run ok: March is the last complete month, 7 months of history", JSON.stringify(run1.completeness));
ok(run1.metrics.cash_days === 46 && eq(run1.metrics.revenue_3m, 18000) && eq(run1.metrics.net_profit_3m, 1300), "figures kept with the run", JSON.stringify(run1.metrics));
// 11,500 / ((6,200 + 6,200 + 10,300) / 3 x 12 / 365) = 46.2 days
ok(F.cash_runway?.severity === "moderate" && F.cash_runway.facts.days === 46 && /\$11,500\.00/.test(F.cash_runway.what_detected), "low cash cushion: 46 days, Moderate", F.cash_runway?.what_detected);
ok(F.revenue_decline?.severity === "high" && eq(F.revenue_decline.facts.change_pct, -40), "revenue down 40% (10,000 to 6,000), High", JSON.stringify(F.revenue_decline?.facts));
ok(F.expense_increase?.severity === "high" && eq(F.expense_increase.facts.change_pct, 32.5), "expenses up 32.5% (4,200 to 5,566.67), High", JSON.stringify(F.expense_increase?.facts));
ok(F.outflow_spike?.severity === "moderate" && F.outflow_spike.period === "2026-03-01" && eq(F.outflow_spike.facts.average, 6200), "cash out 10,300 against 6,200, Moderate");
ok(F.category_spike?.severity === "high" && /^Supplies was higher/.test(F.category_spike.title), "Supplies 5,000 against 1,000, High", F.category_spike?.title);
ok(F.payee_increase?.severity === "moderate" && eq(F.payee_increase.facts.change_pct, 50) && /\$1,200\.00 more a year/.test(F.payee_increase.possible_impact), "Acme Software up 50%, 1,200 a year", F.payee_increase?.possible_impact);
ok(F.unreviewed_lines?.severity === "low" && /1 bank transaction/.test(F.unreviewed_lines.what_detected) && /\$75\.00 of money out/.test(F.unreviewed_lines.possible_impact), "one unreviewed bank line, 75 out", F.unreviewed_lines?.possible_impact);
ok(F.unreconciled?.facts.count === 2, "two accounts never reconciled");
ok(!F.net_loss && !F.operating_cash_negative && !F.negative_cash && !F.margin_decline && !F.books_behind && !F.uncategorized && !F.undeposited, "nothing reported that isn't there", Object.keys(F).join());
const ev = await q(`SELECT * FROM public.fi_finding_evidence WHERE finding_id = $1 ORDER BY sort`, [F.category_spike.id]);
ok(ev[0].entry_id === marchSupplies && eq(ev[0].amount, 5000) && ev[0].label.includes("fittings"), "evidence points at the 5,000 entry");
ok((await q(`SELECT * FROM public.fi_finding_evidence WHERE finding_id = $1`, [F.payee_increase.id])).length === 7, "evidence lists the seven Acme bank lines");
const all = await q(`SELECT title || what_detected || why_it_matters || possible_impact || staff_action AS t FROM public.fi_findings UNION ALL SELECT body FROM public.fi_recommendations`);
ok(all.every((r) => r.t && !/fraud/i.test(r.t)), "every answer is filled in and none accuses anyone");
ok(all.every((r) => !/null|NaN|%s/i.test(r.t)), "no unfilled wording");

// ---------------------------------------------------------------------------
// The engine changes nothing in the books
// ---------------------------------------------------------------------------
const sum = async () => JSON.stringify(await one(`SELECT (SELECT md5(string_agg(e::text, '' ORDER BY id)) FROM public.journal_entries e) a, (SELECT md5(string_agg(l::text, '' ORDER BY id)) FROM public.journal_entry_lines l) b,
  (SELECT md5(string_agg(t::text, '' ORDER BY id)) FROM public.client_statement_transactions t) c, (SELECT md5(string_agg(a::text, '' ORDER BY id)) FROM public.chart_of_accounts a) d`));
const before = await sum();
const count0 = (await one(`SELECT count(*) c FROM public.fi_findings`)).c;
await analyze(B1, "2026-04-10");
ok(await sum() === before, "ledger, bank lines and accounts are untouched");
ok((await one(`SELECT count(*) c FROM public.fi_findings`)).c === count0, "a second run adds no duplicates");
ok((await one(`SELECT count(*) c FROM public.fi_recommendations WHERE finding_id = $1`, [F.cash_runway.id])).c == 1, "and no second draft");

// ---------------------------------------------------------------------------
// Roles and isolation
// ---------------------------------------------------------------------------
const seen = (uid) => as(uid, async () => n((await one(`SELECT count(*) c FROM public.fi_findings`)).c));
const total = n(count0);
ok(await seen(O) === total && await seen(A1) === total && await seen(AC) === total && await seen(AM) === total, "owner, admin and accountants see the client's findings");
ok(await seen(E1) === total && await seen(E2) === 0, "employees: only the client assigned to them");
ok(await seen(X) === 0 && await seen(K) === 0, "another firm and the portal client see nothing");
for (const t of ["fi_runs", "fi_finding_evidence", "fi_finding_events", "fi_recommendations"])
  ok(n((await as(X, () => one(`SELECT count(*) c FROM public.${t}`))).c) === 0 && n((await as(AC, () => one(`SELECT count(*) c FROM public.${t}`))).c) > 0, `${t}: visible to the firm only`);
for (const [who, uid] of [["another firm", X], ["the portal client", K], ["an unassigned employee", E2]]) {
  ok(has(await fails(() => as(uid, () => q(`SELECT public.fi_overview('${B1}')`))), "NOT_FOUND"), `${who} can't open the overview`);
  ok(has(await fails(() => as(uid, () => q(`SELECT * FROM public.fi_monthly('${B1}', '2026-01-01', '2026-03-31')`))), "NOT_FOUND"), `${who} can't read monthly figures`);
  ok(has(await fails(() => as(uid, () => q(`SELECT public.fi_set_status('${F.cash_runway.id}', 'under_review')`))), "NOT_FOUND"), `${who} can't change a finding`);
  ok((await as(uid, () => q(`SELECT * FROM public.fi_portfolio()`))).every((r) => r.business_id !== B1), `${who} doesn't see the books listed`);
}
ok(has(await fails(() => as(E1, () => q(`SELECT public.fi_add_note('${F.cash_runway.id}', 'hello')`))), "FORBIDDEN"), "an assigned employee can view but not work");
ok(has(await fails(() => as(AM, () => q(`SELECT public.fi_run_analysis('${B1}')`))), "FORBIDDEN"), "an accountant whose edit access was turned off can't run it");
ok(has(await fails(() => as(AC, () => q(`UPDATE public.fi_findings SET status = 'resolved'`))), "permission denied"), "no direct writes to findings");
ok(has(await fails(() => as(AC, () => q(`INSERT INTO public.fi_recommendations (finding_id, business_id, body, status, decided_at) VALUES ('${F.cash_runway.id}', '${B1}', 'x', 'approved', now())`))), "permission denied"), "no approving around the function");
ok(has(await fails(() => as(AC, () => q(`SELECT public._fi_analyze('${B9}', current_date, 'manual', NULL)`))), "permission denied"), "internal functions can't be called");
ok(has(await fails(() => as(AC, () => q(`SELECT * FROM public.fi_run_due()`))), "permission denied"), "the nightly run can't be started from the app");
ok(has(await fails(() => as(null, () => q(`SELECT * FROM public.fi_portfolio()`), "anon")), "permission denied"), "signed-out visitors can't call anything");
ok(has(await fails(() => q(`UPDATE public.fi_finding_events SET note = 'x'`)), "APPEND_ONLY"), "history can't be rewritten");

// ---------------------------------------------------------------------------
// Working a finding
// ---------------------------------------------------------------------------
const get = (id) => one(`SELECT * FROM public.fi_findings WHERE id = $1`, [id]);
const act = (uid, sql) => as(uid, () => q(sql));
await act(AC, `SELECT public.fi_mark_reviewed('${F.cash_runway.id}')`);
let g = await get(F.cash_runway.id);
ok(g.status === "under_review" && g.reviewed_by === AC, "mark reviewed: New becomes Under Review, with who and when");
ok(has(await fails(() => act(AC, `SELECT public.fi_set_status('${g.id}', 'dismissed')`)), "REASON_REQUIRED"), "dismissing needs a reason");
ok(has(await fails(() => act(AC, `SELECT public.fi_set_status('${g.id}', 'closed', 'x')`)), "INVALID_STATUS"), "unknown status refused");
await act(AC, `SELECT public.fi_assign('${g.id}', '${E1}')`);
ok((await get(g.id)).assigned_to === E1, "assigned to the employee who has this client");
ok(has(await fails(() => act(AC, `SELECT public.fi_assign('${g.id}', '${E2}')`)), "INVALID_ASSIGNEE") && has(await fails(() => act(AC, `SELECT public.fi_assign('${g.id}', '${X}')`)), "INVALID_ASSIGNEE"), "not to someone who can't open the books");
ok((await as(AC, () => q(`SELECT name FROM public.fi_assignees('${B1}')`))).length === 5, "five people can be assigned");
await act(AC, `SELECT public.fi_add_note('${g.id}', 'Called Alice')`);

const rec = await one(`SELECT * FROM public.fi_recommendations WHERE finding_id = '${g.id}'`);
ok(rec.status === "draft" && /46 days/.test(rec.body), "client wording starts as a draft");
ok(has(await fails(() => act(AC, `SELECT public.fi_decide_recommendation('${rec.id}', 'reject')`)), "REASON_REQUIRED"), "rejecting needs a reason");
await as(AC, () => q(`SELECT public.fi_decide_recommendation($1, 'approve', $2)`, [rec.id, "Alice, let's talk about your cash."]));
const rec2 = await one(`SELECT * FROM public.fi_recommendations WHERE id = '${rec.id}'`);
ok(rec2.status === "approved" && rec2.edited && rec2.decided_by === AC, "approved with edited wording, by whom is recorded");
ok(has(await fails(() => act(AC, `SELECT public.fi_decide_recommendation('${rec.id}', 'approve')`)), "ALREADY_DECIDED"), "can't approve twice");
await analyze(B1, "2026-04-10");
ok((await one(`SELECT body FROM public.fi_recommendations WHERE id = '${rec.id}'`)).body.startsWith("Alice,") && n((await one(`SELECT count(*) c FROM public.fi_recommendations WHERE finding_id = '${g.id}'`)).c) === 1, "a new analysis doesn't touch approved wording");
const kinds = (await q(`SELECT kind FROM public.fi_finding_events WHERE finding_id = '${g.id}' ORDER BY created_at`)).map((r) => r.kind).join();
ok(kinds === "detected,reviewed,assigned,note,recommendation", "history in order", kinds);
ok(n((await one(`SELECT count(*) c FROM public.audit_logs WHERE entity_type IN ('fi_finding', 'fi_recommendation')`)).c) === 2, "assignment and approval are in the audit log");

// Closed findings stay closed, unless clearly worse or back after going away.
await as(AC, () => q(`SELECT public.fi_set_status($1, 'dismissed', 'Planned stock purchase')`, [F.category_spike.id]));
await as(AC, () => q(`SELECT public.fi_set_status($1, 'dismissed', 'Owner is putting in money')`, [g.id]));
await as(AC, () => q(`SELECT public.fi_set_status($1, 'resolved', 'Reviewed with client')`, [F.unreviewed_lines.id]));
await analyze(B1, "2026-04-11");
ok((await get(F.category_spike.id)).status === "dismissed" && (await get(g.id)).status === "dismissed" && (await get(F.unreviewed_lines.id)).status === "resolved", "dismissed and resolved findings stay closed while nothing changes");
await journal(AC, B1, "2026-04-08", "Truck", EQUIP, chk, 8000); // cash 3,500: 14 days -> High
await analyze(B1, "2026-04-11");
g = await get(g.id);
ok(g.status === "new" && g.severity === "high" && g.closed_reason === null, "a dismissed finding comes back when it gets clearly worse", `${g.status} ${g.severity} ${g.facts.days}`);
ok(n((await one(`SELECT count(*) c FROM public.fi_recommendations WHERE finding_id = '${g.id}' AND status = 'draft'`)).c) === 1, "with a fresh draft to decide on");
await q(`UPDATE public.client_statement_transactions SET status = 'excluded', exclude_reason = 'test' WHERE status = 'for_review'`);
await analyze(B1, "2026-04-11");
ok((await get(F.unreviewed_lines.id)).cleared_at !== null, "marked as no longer found once it is gone");
await q(`UPDATE public.client_statement_transactions SET status = 'for_review', exclude_reason = NULL WHERE status = 'excluded'`);
await analyze(B1, "2026-04-11");
ok((await get(F.unreviewed_lines.id)).status === "new", "a resolved finding that comes back is New again");
// The next month: April looks fine, so March's finding must not be called gone.
await analyze(B1, "2026-05-10");
ok((await get(F.outflow_spike.id)).cleared_at === null, "a one-month finding isn't cleared just because the month passed");

// ---------------------------------------------------------------------------
// Not enough data, seasonality, losses, negative cash, uncategorized
// ---------------------------------------------------------------------------
await analyze(B2, "2026-04-10");
let ov = (await as(AC, () => one(`SELECT public.fi_overview('${B2}') AS o`))).o;
ok(ov.run.status === "no_data" && ov.areas.every((a) => a.status === "not_enough_data") && ov.receivable === null, "empty books: not enough data, never Healthy", JSON.stringify(ov.areas));
const chk2 = await bank(AC, B2, "Checking", 100, "2026-02-01");
const [S2, R2, U2] = await Promise.all(["Sales Revenue", "Rent", "Uncategorized Expense"].map((x) => acct(B2, x)));
await journal(AC, B2, "2026-02-02", "Sales", chk2, S2, 1000);
await journal(AC, B2, "2026-03-28", "Rent", R2, chk2, 1500);
await analyze(B2, "2026-04-10");
let F2 = await found(B2);
ov = (await as(AC, () => one(`SELECT public.fi_overview('${B2}') AS o`))).o;
ok(ov.run.status === "limited" && !F2.net_loss && !F2.revenue_decline && ov.areas.find((a) => a.key === "profitability").status === "not_enough_data", "two months: trends aren't judged", JSON.stringify(ov.areas));
ok(F2.negative_cash?.severity === "critical" && /-\$400\.00/.test(F2.negative_cash.what_detected) && ov.areas.find((a) => a.key === "cash_flow").status === "critical", "cash of 100 + 1,000 - 1,500 = -400 is Critical", F2.negative_cash?.what_detected);
await journal(AC, B2, "2026-04-28", "Unknown", U2, chk2, 700);
await analyze(B2, "2026-05-10");
F2 = await found(B2);
ok(F2.uncategorized?.severity === "moderate" && eq(F2.uncategorized.facts.amount, 700), "700 uncategorized");
ok(F2.net_loss?.severity === "high" && eq(F2.net_loss.facts.loss, 1200), "loss of 1,200 on 1,000 of revenue, High", JSON.stringify(F2.net_loss?.facts));
await analyze(B2, "2026-07-20");
ok((await found(B2)).books_behind?.severity === "moderate", "83 days without activity: the books are behind");

// Snow removal: 9,000 from October to March, 2,000 from April to September, for 18 months.
const chk3 = await bank(AC, B3, "Checking", 50000, "2024-09-30");
const S3 = await acct(B3, "Sales Revenue");
for (let i = 0; i < 18; i++) {
  const d = new Date(Date.UTC(2024, 9 + i, 28)).toISOString().slice(0, 10), mth = Number(d.slice(5, 7));
  await journal(AC, B3, d, "Sales", chk3, S3, mth >= 10 || mth <= 3 ? 9000 : 2000);
}
await analyze(B3, "2025-07-05");
ok(!!(await found(B3)).revenue_decline, "first spring: the drop is reported");
const F3t = (await found(B3)).revenue_decline.staff_action;
ok(/seasonal/.test(F3t), "and says there isn't enough history to know if it is seasonal");
await db.exec(`DELETE FROM public.fi_findings WHERE business_id = '${B3}'`);
for (const d of ["2026-04-28", "2026-05-28", "2026-06-28"]) await journal(AC, B3, d, "Sales", chk3, S3, 2000);
await analyze(B3, "2026-07-05");
ok(!(await found(B3)).revenue_decline, "second spring, same as last year: not reported");

// ---------------------------------------------------------------------------
// Overview, portfolio, settings, nightly
// ---------------------------------------------------------------------------
await act(AC, `SELECT public.fi_run_analysis('${B1}')`);
ov = (await as(AC, () => one(`SELECT public.fi_overview('${B1}') AS o`))).o;
ok(ov.role === "work" && ov.cash_accounts.length === 2 && eq(ov.cash_accounts.reduce((s, a) => s + n(a.balance), 0), 3500) && ov.books_changed === false, "overview: cash accounts add up to 3,500", JSON.stringify(ov.cash_accounts));
ok(ov.counts.drafts > 0 && ov.counts.open >= ov.counts.new, "counts");
await journal(AC, B1, "2026-04-09", "Small", SUPPLIES, chk, 1);
ok((await as(AC, () => one(`SELECT public.fi_overview('${B1}') AS o`))).o.books_changed === true, "says when the books changed after the analysis");
const pf = await as(AC, () => q(`SELECT * FROM public.fi_portfolio()`));
ok(pf.some((r) => r.kind === "firm") && pf.filter((r) => r.kind === "client").length === 3 && pf.every((r) => r.business_id !== B9), "portfolio: the firm's books and its three clients", pf.map((r) => r.name).join());
ok((await as(E1, () => q(`SELECT * FROM public.fi_portfolio() WHERE kind = 'client'`))).length === 1, "an employee's portfolio has only the assigned client");
const exp = await as(AC, () => q(`SELECT * FROM public.fi_expenses('${B1}', '2026-03-01', '2026-03-31')`));
ok(eq(exp.reduce((s, r) => s + n(r.amount), 0), 8300) && exp[0].account_name === "Supplies", "expense breakdown adds up to 8,300");
const pay = await as(AC, () => q(`SELECT * FROM public.fi_payees('${B1}', '2025-09-01', '2026-03-31')`));
ok(pay.length === 1 && eq(pay[0].total, 1500) && pay[0].months === 7, "payees: Acme 6x200 + 300 = 1,500 in seven months");
ok(has(await fails(() => as(AC, () => q(`SELECT * FROM public.fi_monthly('${B1}', '2026-01-15', '2026-03-31')`))), "INVALID_PERIOD"), "periods start on the first of a month");

const save = (uid, scope, s, biz = B1) => as(uid, () => q(`SELECT public.fi_save_settings($1, $2, $3)`, [biz, scope, JSON.stringify(s)]));
ok(has(await fails(() => save(AC, "firm", { min_amount: 100 })), "FORBIDDEN"), "accountants can't change thresholds");
ok(has(await fails(() => save(X, "firm", { min_amount: 100 })), "NOT_FOUND"), "nor another firm");
ok(has(await fails(() => save(O, "firm", { min_amount: "100" })), "INVALID_SETTING") && has(await fails(() => save(O, "firm", { nope: 1 })), "INVALID_SETTING") && has(await fails(() => save(O, "books", { cash_days_high: 90 })), "INVALID_SETTING"), "bad values refused");
await save(O, "firm", { min_amount: 100, review_days: 10 });
await save(A1, "books", { min_amount: 500 });
const st = (await as(AC, () => one(`SELECT public.fi_get_settings('${B1}') AS s`))).s;
ok(st.effective.min_amount === 500 && st.effective.review_days === 10 && st.effective.cash_days_high === 30, "client setting over firm setting over default");
ok((await one(`SELECT public._fi_thresholds('${B9}') AS s`)).s.min_amount === 250, "another firm keeps the defaults");

const due = await one(`SELECT * FROM public.fi_run_due()`);
ok(n(due.analyzed) >= 3 && n(due.failed) === 0, "nightly run analyzes every set of books with data", JSON.stringify(due));
ok(n((await one(`SELECT * FROM public.fi_run_due()`)).analyzed) === 0, "and only once a day");
await db.exec(`DELETE FROM public.fi_runs WHERE trigger = 'nightly'; ALTER TABLE public.fi_findings ADD CONSTRAINT boom CHECK (business_id <> '${B1}') NOT VALID;`);
const due2 = await one(`SELECT * FROM public.fi_run_due()`);
ok(n(due2.failed) === 1 && n(due2.analyzed) >= 2, "one failing set of books doesn't stop the others", JSON.stringify(due2));
const bad = await one(`SELECT * FROM public.fi_runs WHERE status = 'failed'`);
ok(bad.business_id === B1 && /^[0-9A-Z]{5}$/.test(bad.error_code), "a failure records a code only, no client data");
ok((await as(AC, () => one(`SELECT public.fi_overview('${B1}') AS o`))).o.last_failed_at !== null, "and the overview says so");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
