#!/usr/bin/env node
/**
 * Firm-workspace database checks, run against an in-memory Postgres (PGlite).
 * No Docker, no Supabase project, nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/firm-workspace.test.mjs
 *
 * Builds a minimal stand-in for the Supabase schema (supabase-stub.sql), runs
 * the real migrations this feature builds on, then
 * 20261212100000_firm_workspace.sql (twice, to prove it is idempotent), and
 * checks row-level security, login routing, client assignment and the
 * firm_dashboard() numbers as the main account, staff and another firm.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite();

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const O = U("0a"), X = U("0b"), S1 = U("01"), S2 = U("02"), S3 = U("03"), S4 = U("04");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`ok - ${name}`); }
  else { fail++; console.log(`NOT OK - ${name} ${extra}`); }
};

async function as(uid, fn) {
  await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}
const q = async (sql, params) => (await db.query(sql, params)).rows;
async function fails(fn) { try { await fn(); return null; } catch (e) { return e.message; } }

await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(`
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
 ('${O}', 'support@prm3tax.com', now()), ('${X}', 'other@firm.com', now()),
 ('${S1}', 'staff1@company.com', now()), ('${S2}', 'staff2@company.com', now()),
 ('${S3}', 'staff3@company.com', now()), ('${S4}', 'staff4@company.com', NULL);
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES
 ('${O}', 'PRM3 Support', 'support@prm3tax.com', 'Prolific Tax & Multi Services'),
 ('${X}', 'Other Owner', 'other@firm.com', 'Other Firm'),
 ('${S1}', 'Staff One', 'staff1@company.com', NULL), ('${S2}', 'Staff Two', 'staff2@company.com', NULL),
 ('${S3}', 'Staff Three', 'staff3@company.com', 'Staff3 own'), ('${S4}', 'Staff Four', 'staff4@company.com', NULL);
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'admin'), ('${X}', 'user'), ('${S1}', 'user'), ('${S2}', 'user'), ('${S3}', 'user'), ('${S4}', 'user');
`);

// Existing migrations this one builds on
await db.exec(mig("20261105100000_phase2_businesses.sql"));
await db.exec(mig("20261107100000_client_statement_transactions.sql"));
await db.exec(mig("20261110100000_fix_client_statement_owner_trigger.sql"));

// Team: S1 employee + S2 accountant accepted; S3 and S4 pending (no user_id)
await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${S1}', 'staff1@company.com', 'Staff', 'One', 'employee', now()),
 ('${O}', '${S2}', 'staff2@company.com', 'Staff', 'Two', 'accountant', now());
INSERT INTO public.team_members (owner_id, email, first_name, last_name, role) VALUES
 ('${O}', 'STAFF3@company.com', 'Staff', 'Three', 'accountant'),
 ('${O}', 'staff4@company.com', 'Staff', 'Four', 'employee');
`);

const s3OwnBiz = (await q(`SELECT id FROM public.businesses WHERE owner_user_id = '${S3}' AND is_default`))[0]?.id;
ok(!!s3OwnBiz, "precondition: self-registered staff3 has an empty business of their own");

// The migration under test (run twice: must be idempotent)
const firm = mig("20261212100000_firm_workspace.sql");
await db.exec(firm);
await db.exec(firm);
ok(true, "migration runs twice without error");

// Data
await db.exec(`
INSERT INTO public.clients (id, user_id, client_name, status) VALUES
 ('${U("c1")}', '${O}', 'Alpha LLC', 'active'), ('${U("c2")}', '${O}', 'Beta Co', 'active'), ('${U("c3")}', '${O}', 'Gamma', 'inactive'),
 ('${U("c9")}', '${X}', 'Outsider client', 'active');
INSERT INTO public.client_statement_transactions (client_id, user_id, txn_date, description, amount, direction, type, category, fingerprint) VALUES
 ('${U("c1")}', '${O}', '2025-03-01', 'Sale', 1000, 'in', 'income', 'Sales / gross receipts', 'a'),
 ('${U("c1")}', '${O}', '2025-03-02', 'Refund to customer', 100, 'out', 'income', 'Sales / gross receipts', 'b'),
 ('${U("c1")}', '${O}', '2025-03-03', 'Office Depot', 200, 'out', 'expense', 'Office expense', 'c'),
 ('${U("c1")}', '${O}', '2025-03-04', 'Office Depot refund', 50, 'in', 'expense', 'Office expense', 'd'),
 ('${U("c2")}', '${O}', '2025-04-01', 'Gas', 80, 'out', 'expense', 'Car and truck expenses', 'e'),
 ('${U("c2")}', '${O}', '2025-04-02', 'Venmo ???', 30, 'out', 'needs_review', 'Needs review', 'f'),
 ('${U("c2")}', '${O}', '2024-12-31', 'Old year sale', 500, 'in', 'income', 'Sales / gross receipts', 'g'),
 ('${U("c9")}', '${X}', '2025-01-01', 'Outsider sale', 9999, 'in', 'income', 'Sales / gross receipts', 'h');
INSERT INTO public.tax_returns (user_id, client_id, tax_year) VALUES ('${O}', '${U("c1")}', 2025);
INSERT INTO public.transactions (user_id, amount, type, date) VALUES ('${O}', 300, 'income', '2025-05-01'), ('${O}', 120, 'expense', '2025-05-02');
INSERT INTO public.invoices (id, user_id, amount, status) VALUES ('${U("e1")}', '${O}', 500, 'sent');
`);

// ---- Read access
const s1Clients = await as(S1, () => q(`SELECT client_name FROM public.clients ORDER BY 1`));
ok(s1Clients.length === 3 && !s1Clients.some((c) => c.client_name === "Outsider client"), "employee sees the firm's 3 clients and nothing from another firm", JSON.stringify(s1Clients));
const xClients = await as(X, () => q(`SELECT client_name FROM public.clients`));
ok(xClients.length === 1, "another firm still sees only its own client");
const s1Tax = await as(S1, () => q(`SELECT * FROM public.tax_returns`));
ok(s1Tax.length === 0, "employee without Tax view permission does not see tax returns");
const s2Tax = await as(S2, () => q(`SELECT * FROM public.tax_returns`));
ok(s2Tax.length === 1, "accountant sees the firm's tax returns");
const s1Profile = await as(S1, () => q(`SELECT business_name FROM public.profiles WHERE id IN ('${O}', '${X}')`));
ok(s1Profile.length === 1 && s1Profile[0].business_name === "Prolific Tax & Multi Services", "staff can read the firm profile, not other firms'");
const s1Team = await as(S1, () => q(`SELECT invite_token FROM public.team_members`));
ok(s1Team.length === 1, "staff cannot list colleagues' team rows (invite tokens stay private)", JSON.stringify(s1Team));

// ---- Write access
let err = await as(S1, () => fails(() => q(`INSERT INTO public.clients (user_id, client_name) VALUES ('${O}', 'From employee')`)));
ok(!!err, "employee (view-only CRM) cannot add a firm client");
err = await as(S2, () => fails(() => q(`INSERT INTO public.clients (user_id, client_name) VALUES ('${O}', 'From accountant')`)));
ok(!err, "accountant can add a firm client", err ?? "");
err = await as(S2, () => fails(() => q(`INSERT INTO public.clients (user_id, client_name) VALUES ('${X}', 'Into other firm')`)));
ok(!!err, "accountant cannot add a client to another firm");
const del = await as(S2, () => q(`DELETE FROM public.clients WHERE client_name = 'From accountant' RETURNING id`));
ok(del.length === 0, "accountant (no delete permission) cannot delete a firm client");
const upd = await as(S2, () => q(`UPDATE public.clients SET notes = 'x' WHERE id = '${U("c1")}' RETURNING id`));
ok(upd.length === 1, "accountant can update a firm client");
err = await as(S2, () => fails(() => q(`UPDATE public.clients SET user_id = '${X}' WHERE id = '${U("c1")}'`)));
ok(!!err, "accountant cannot move a client to another firm");

// invoice payments
err = await as(S2, () => fails(() => q(`INSERT INTO public.invoice_payments (user_id, invoice_id, amount) VALUES ('${O}', '${U("e1")}', 50)`)));
ok(!err, "accountant can record a payment on a firm invoice", err ?? "");
err = await as(S1, () => fails(() => q(`INSERT INTO public.invoice_payments (user_id, invoice_id, amount) VALUES ('${O}', '${U("e1")}', 50)`)));
ok(!!err, "employee (view-only invoices) cannot record a payment");

// module_access overrides role defaults
const s1Member = (await q(`SELECT id FROM public.team_members WHERE user_id = '${S1}'`))[0].id;
await db.exec(`INSERT INTO public.module_access (team_member_id, module_name, can_view, can_edit) VALUES ('${s1Member}', 'crm', true, true)`);
err = await as(S1, () => fails(() => q(`INSERT INTO public.clients (user_id, client_name) VALUES ('${O}', 'Employee with CRM edit')`)));
ok(!err, "module_access 'crm edit' lets the employee add a client", err ?? "");
const s1Tx = await as(S1, () => q(`SELECT * FROM public.transactions`));
ok(s1Tx.length === 0, "once module rows exist, modules not listed are denied (bookkeeping)");
await db.exec(`DELETE FROM public.module_access WHERE team_member_id = '${s1Member}'`);

// ---- Login routing
const s1Firm = await as(S1, () => q(`SELECT * FROM public.my_firm()`));
ok(s1Firm[0]?.firm_owner_id === O && s1Firm[0]?.my_role === "employee" && s1Firm[0]?.firm_name === "Prolific Tax & Multi Services" && s1Firm[0]?.owner_email === "support@prm3tax.com",
  "my_firm(): staff resolves to the firm, with firm name and main account", JSON.stringify(s1Firm));
const oFirm = await as(O, () => q(`SELECT * FROM public.my_firm()`));
ok(oFirm[0]?.firm_owner_id === O && oFirm[0]?.my_role === "owner" && oFirm[0]?.is_owner === true, "my_firm(): main account is the owner");

const s3Before = await as(S3, () => q(`SELECT * FROM public.my_firm()`));
ok(s3Before[0]?.firm_owner_id === S3, "before claiming, self-registered staff3 is on their own");
const s3Claim = await as(S3, () => q(`SELECT public.claim_team_membership() AS n`));
ok(s3Claim[0].n === 1, "claim_team_membership links staff3 by verified email (case-insensitive)");
const s3After = await as(S3, () => q(`SELECT * FROM public.my_firm()`));
ok(s3After[0]?.firm_owner_id === O && s3After[0]?.my_role === "accountant", "after claiming, staff3 is routed to the firm");
const s3Again = await as(S3, () => q(`SELECT public.claim_team_membership() AS n`));
ok(s3Again[0].n === 0, "claiming again changes nothing");
const s4Claim = await as(S4, () => q(`SELECT public.claim_team_membership() AS n`));
ok(s4Claim[0].n === 0, "unverified email cannot claim a staff seat");
const xClaim = await as(X, () => q(`SELECT public.claim_team_membership() AS n`));
ok(xClaim[0].n === 0, "unrelated account claims nothing");

const s3Biz = await as(S3, () => q(`SELECT * FROM public.current_business()`));
const oBiz = (await q(`SELECT id FROM public.businesses WHERE owner_user_id = '${O}' AND is_default`))[0]?.id;
ok(s3Biz[0]?.business_id === oBiz && s3Biz[0]?.business_id !== s3OwnBiz, "current_business(): staff3 now works in the firm's books, not their empty ones", JSON.stringify(s3Biz));
const bizCount = (await q(`SELECT count(*)::int AS n FROM public.businesses`))[0].n;
await as(S1, () => q(`SELECT * FROM public.current_business()`));
ok((await q(`SELECT count(*)::int AS n FROM public.businesses`))[0].n === bizCount, "a staff login creates no new business");

// ---- Assignment
err = await as(S2, () => fails(() => q(`UPDATE public.clients SET assigned_staff_id = '${X}' WHERE id = '${U("c1")}'`)));
ok(!!err, "cannot assign a client to someone outside the firm");
err = await as(S2, () => fails(() => q(`UPDATE public.clients SET assigned_staff_id = '${S1}' WHERE id = '${U("c1")}'`)));
ok(!err, "can assign a client to firm staff", err ?? "");
err = await as(O, () => fails(() => q(`UPDATE public.clients SET assigned_staff_id = '${O}' WHERE id = '${U("c2")}'`)));
ok(!err, "can assign a client to the main account", err ?? "");

const staff = await as(S1, () => q(`SELECT * FROM public.firm_staff()`));
ok(staff.length === 4 && staff[0].role === "owner" && !staff.some((s) => s.user_id === S4), "firm_staff(): main account first, linked staff only", JSON.stringify(staff.map((s) => s.name)));

// ---- Dashboard
const dash = (await as(S1, () => q(`SELECT public.firm_dashboard(2025, false) AS d`)))[0].d;
const t = dash.totals;
ok(t.clients === 5 && t.active_clients === 4, "dashboard: client counts are the firm's", JSON.stringify(t));
ok(t.transactions === 6, "dashboard: 2025 bank lines only (2024 line and other firm excluded)", t.transactions);
ok(Number(t.income) === 900, "dashboard: income nets returns (1000 - 100)", t.income);
ok(Number(t.expenses) === 230, "dashboard: expenses net refunds (200 - 50 + 80)", t.expenses);
ok(Number(t.net_profit) === 670, "dashboard: net profit = income - expenses", t.net_profit);
ok(t.needs_review === 1, "dashboard: needs-review count");
ok(JSON.stringify(dash.available_years) === "[2025,2024]", "dashboard: available years", JSON.stringify(dash.available_years));
ok(dash.expense_breakdown[0].category === "Office expense" && Number(dash.expense_breakdown[0].amount) === 150, "dashboard: expense breakdown by category", JSON.stringify(dash.expense_breakdown));
ok(dash.recent.length === 6 && dash.recent[0].client_name === "Beta Co", "dashboard: recent lines with client names");
ok(dash.review_queue.length === 1 && dash.review_queue[0].client_name === "Beta Co" && dash.review_queue[0].assigned_staff_name === "PRM3 Support", "dashboard: review queue with assignee", JSON.stringify(dash.review_queue));
const alpha = dash.clients.find((c) => c.client_name === "Alpha LLC");
ok(alpha.assigned_staff_name === "Staff One" && Number(alpha.net_profit) === 750, "dashboard: per-client rows carry assignee and totals", JSON.stringify(alpha));
ok(Number(dash.own_books.income) === 300 && Number(dash.own_books.expenses) === 120, "dashboard: firm's own books shown separately");
const mine = (await as(S1, () => q(`SELECT public.firm_dashboard(2025, true) AS d`)))[0].d;
ok(mine.totals.clients === 1 && mine.totals.transactions === 4, "dashboard 'my clients': only clients assigned to me", JSON.stringify(mine.totals));
const dflt = (await as(S1, () => q(`SELECT public.firm_dashboard() AS d`)))[0].d;
ok(dflt.tax_year === 2025, "dashboard: defaults to the latest year with activity");
const xDash = (await as(X, () => q(`SELECT public.firm_dashboard(2025) AS d`)))[0].d;
ok(xDash.totals.clients === 1 && Number(xDash.totals.income) === 9999, "dashboard: another firm sees only its own numbers");
const oDash = (await as(O, () => q(`SELECT public.firm_dashboard(2025) AS d`)))[0].d;
ok(JSON.stringify(oDash.totals) === JSON.stringify(t), "dashboard: main account and staff see the same live numbers");

// employee with CRM view removed → no access
await db.exec(`INSERT INTO public.module_access (team_member_id, module_name, can_view) VALUES ('${s1Member}', 'reports', true)`);
err = await as(S1, () => fails(() => q(`SELECT public.firm_dashboard(2025) AS d`)));
ok(/NO_ACCESS/.test(err ?? ""), "dashboard refuses staff without client-records access", err ?? "");
await db.exec(`INSERT INTO public.module_access (team_member_id, module_name, can_view) VALUES ('${s1Member}', 'crm', true)`);
const noBk = (await as(S1, () => q(`SELECT public.firm_dashboard(2025) AS d`)))[0].d;
ok(noBk.can_view_bookkeeping === false && noBk.totals.transactions === 0 && noBk.totals.clients === 5, "dashboard hides money figures from staff without bookkeeping view");
await db.exec(`DELETE FROM public.module_access WHERE team_member_id = '${s1Member}'`);

// ---- Leaving the firm
await db.exec(`UPDATE public.team_members SET is_active = false WHERE user_id = '${S1}'`);
const alphaAfter = (await q(`SELECT assigned_staff_id FROM public.clients WHERE id = '${U("c1")}'`))[0];
ok(alphaAfter.assigned_staff_id === null, "deactivating staff unassigns their clients");
const s1Gone = await as(S1, () => q(`SELECT * FROM public.clients`));
ok(s1Gone.length === 0, "deactivated staff lose access to firm clients");
const s1FirmGone = await as(S1, () => q(`SELECT * FROM public.my_firm()`));
ok(s1FirmGone[0].firm_owner_id === S1, "deactivated staff are no longer routed to the firm");

// owner policies unchanged
const oClients = await as(O, () => q(`SELECT * FROM public.clients`));
ok(oClients.length === 5, "main account still sees all its clients (incl. the 2 staff added)", oClients.length);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
