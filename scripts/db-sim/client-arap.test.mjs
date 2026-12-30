#!/usr/bin/env node
/**
 * Customer invoices and vendor bills in client books, run against an
 * in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   node scripts/db-sim/client-arap.test.mjs
 *
 * Expected figures are worked out by hand in the comments. Dates are relative
 * to today. DB_SIM_INSTALLER=1 tests the installer file.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}.sql`, "utf8");
const sql = process.env.DB_SIM_INSTALLER === "1"
  ? readFileSync(`${repo}/supabase/install/2026-12-31_client_receivables_payables.sql`, "utf8") : mig("20261231100000_client_receivables_payables");
const db = new PGlite({ parsers: { 1082: (v) => v } });
const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
// Firm A: owner O, accountant AC, employees E1 (assigned to C1) and E2. Firm B: X. K: a portal client.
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
const eq = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
await db.exec(`
CREATE TABLE IF NOT EXISTS public.bills (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, vendor_name TEXT NOT NULL, bill_number TEXT,
  amount NUMERIC NOT NULL, due_date DATE NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
INSERT INTO auth.users (id, email, email_confirmed_at) SELECT id::uuid, e, now() FROM (VALUES ('${O}', 'o@a.test'), ('${X}', 'o@b.test'), ('${AC}', 'ac@a.test'), ('${E1}', 'e1@a.test'), ('${E2}', 'e2@a.test'), ('${K}', 'k@c.test')) v(id, e);
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES ('${O}', 'Owner A', 'o@a.test', 'Firm A'), ('${X}', 'Owner B', 'o@b.test', 'Firm B');
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user'), ('${K}', 'client');`);
for (const f of ["20261105100000_phase2_businesses", "20261105110000_phase2_ledger_engine", "20261106100000_phase1_dashboard_permissions", "20261107100000_client_statement_transactions",
  "20261110100000_fix_client_statement_owner_trigger", "20261212100000_firm_workspace", "20261217090000_firm_books_after_ledger", "20261217100000_client_books",
  "20261218100000_bank_line_posting", "20261219100000_ledger_reports", "20261220100000_bank_reconciliation"]) await db.exec(mig(f));
await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${AC}', 'ac@a.test', 'Cal', 'A', 'accountant', now()), ('${O}', '${E1}', 'e1@a.test', 'Eve', 'One', 'employee', now()), ('${O}', '${E2}', 'e2@a.test', 'Eli', 'Two', 'employee', now());
INSERT INTO public.clients (id, user_id, client_name, business_name, status, assigned_staff_id) VALUES
 ('${C1}', '${O}', 'Alice', 'Alpha Plumbing', 'active', '${E1}'), ('${C2}', '${O}', 'Bob', NULL, 'active', NULL), ('${C9}', '${X}', 'Other', NULL, 'active', NULL);`);
ok((await fails(() => db.exec(mig("20261231100000_client_receivables_payables")))).includes("install 20261230100000"), "refuses to install before the analysis engine");
await db.exec(mig("20261230100000_financial_intelligence"));
await db.exec(sql); await db.exec(sql);
ok(true, "installs twice");

const books = async (u, c) => (await as(u, () => one(`SELECT public.ensure_client_books('${c}') AS id`))).id;
const B1 = await books(O, C1), B2 = await books(O, C2), B9 = await books(X, C9);
const FIRM = (await one(`SELECT public.default_business_id('${O}') AS id`)).id;
const call = async (uid, f, args) => as(uid, async () => { const k = Object.keys(args); return (await one(`SELECT public.${f}(${k.map((x, i) => `${x} => $${i + 1}`).join(", ")}) AS r`, k.map((x) => (args[x] !== null && typeof args[x] === "object" ? JSON.stringify(args[x]) : args[x])))).r; });
const save = (party, number, doc, due, amount, kind = "invoice", uid = AC, b = B1, id = null) => call(uid, "arap_save", { p_business_id: b, p_kind: kind, p_party: party, p_number: number, p_doc_date: doc, p_due_date: due, p_amount: amount, p_memo: null, p_document_id: id });
const pay = (id, amount, on, extra = {}, uid = AC) => call(uid, "arap_add_payment", { p_document_id: id, p_amount: amount, p_paid_on: on, ...extra });
const list = (uid, b, kind, closed = false) => call(uid, "arap_list", { p_business_id: b, p_kind: kind, p_closed: closed });
const doc = (id, uid = AC) => call(uid, "arap_document", { p_document_id: id });
const analyze = async (b) => { const id = (await one(`SELECT public._fi_analyze($1, current_date, 'manual', NULL) AS id`, [b])).id; return { run: await one(`SELECT * FROM public.fi_runs WHERE id = $1`, [id]), f: Object.fromEntries((await q(`SELECT * FROM public.fi_findings WHERE business_id = $1 AND cleared_at IS NULL`, [b])).map((x) => [x.check_key, x])) }; };
const snapshot = async () => JSON.stringify(await one(`SELECT (SELECT count(*) FROM public.journal_entries) j, (SELECT count(*) FROM public.journal_entry_lines) l, (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM public.client_statement_transactions t) t`));

// Nothing entered: no checks, no "healthy"
let a = await analyze(B1);
ok(!a.run.checks_done.includes("ar_overdue") && !a.run.checks_done.includes("ap_overdue"), "no invoices or bills: nothing is checked");
let ov = await call(AC, "fi_overview", { p_business_id: B1 });
ok(ov.arap.invoice === null && ov.areas.find((x) => x.key === "receivables").status === "not_enough_data", "and the overview says not enough data", ov.arap);

// ---- Entering and correcting ------------------------------------------------
const i1 = await save(" Acme   Homes ", "1001", day(-130), day(-100), 1200);
ok((await doc(i1)).party === "Acme Homes", "names are tidied");
ok((await fails(() => save("acme homes", "1001", day(-3), day(3), 50))).includes("DUPLICATE"), "refuses the same number twice for one customer");
await save("Birch Cafe", "1001", day(-10), day(20), 300);
ok(true, "another customer may use the same number");
ok((await one(`SELECT count(*)::int AS n FROM public.book_parties WHERE business_id = $1`, [B1])).n === 2, "one record per customer, whatever the capitals");
for (const [args, name] of [[["A", "9", day(-1), day(-5), 10], "due before date"], [["A", "9", day(-1), null, 0], "zero"], [["A", "9", day(-1), null, 1.005], "half cents"], [["", "9", day(-1), null, 5], "no name"], [["A", "9", null, null, 5], "no date"]])
  ok(/INVALID/.test(await fails(() => save(...args))), `refuses ${name}`);
await save("Acme Homes", "1001-A", day(-130), day(-100), 1200, "invoice", AC, B1, i1);
ok((await doc(i1)).number === "1001-A", "an invoice can be corrected");

// ---- Payments ----------------------------------------------------------------
const p1 = await pay(i1, 200, day(-90));
ok(eq((await doc(i1)).open, 1000), "1,200 less 200 leaves 1,000 open");
ok((await fails(() => pay(i1, 1000.01, day(-1)))).includes("OVERAPPLIED"), "can't pay more than is open");
ok((await fails(() => save("Acme Homes", "1001-A", day(-130), day(-100), 199, "invoice", AC, B1, i1))).includes("INVALID_DOCUMENT"), "amount can't go below what was paid");
ok((await fails(() => call(AC, "arap_void", { p_document_id: i1, p_reason: "mistake" }))).includes("HAS_PAYMENTS"), "can't void with payments");
ok((await fails(() => pay(i1, 5, day(30)))).includes("INVALID_DATE"), "refuses a payment in the future");

// ---- Bank lines ----------------------------------------------------------------
const bank = (await as(AC, () => one(`SELECT public.add_bank_account($1, 'Checking', 'checking', 'Bank', '1234', 500, $2) AS id`, [B1, day(-120)]))).id;
const line = async (date, desc, amount, dir) => { const id = crypto.randomUUID(); await as(AC, () => q(`INSERT INTO public.client_statement_transactions (id, client_id, txn_date, description, amount, direction, type, category, fingerprint, bank_account_id) VALUES ($1, '${C1}', $2, $3, $4, $5, 'needs_review', 'Needs review', $6, $7)`, [id, date, desc, amount, dir, "f" + id, bank])); return id; };
const dep = await line(day(-20), "DEPOSIT ACME HOMES CHECK 77", 1000, "in");
await line(day(-20), "SOMETHING ELSE", 1000, "in"); await line(day(-20), "ACME HOMES REFUND", 1000, "out"); await line(day(-140), "ACME HOMES", 1000, "in");
const sales = (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = $1 AND name = 'Sales Revenue'`, [B1])).id;
await as(AC, () => q(`SELECT public.approve_bank_lines(ARRAY['${dep}']::uuid[], '${sales}')`));
const before = await snapshot();
let d = await doc(i1);
ok(d.matches.length === 2 && d.matches[0].bank_line_id === dep && d.matches[0].same_name && !d.matches[1].same_name, "possible payments: right direction, after the invoice, best first", d.matches);
let l = await list(AC, B1, "invoice");
ok(l.documents.find((x) => x.id === i1).maybe_paid === true && l.documents.filter((x) => x.maybe_paid).length === 1, "the list marks an invoice that may already be paid");
const i2 = await save("Acme Homes", "1002", day(-60), day(-30), 700);
await pay(i1, 600, null, { p_bank_line_id: dep });
ok((await doc(i1)).payments[1].paid_on === day(-20), "a linked payment takes the bank line's date");
ok((await fails(() => pay(i2, 500, null, { p_bank_line_id: dep }))).includes("OVERAPPLIED"), "a deposit can't be used for more than its amount");
await pay(i2, 400, null, { p_bank_line_id: dep });
ok(eq((await doc(i2)).open, 300), "one deposit can pay two invoices");
ok((await fails(() => pay(i2, 10, null, { p_bank_line_id: "00000000-0000-0000-0000-0000000000ff" }))).includes("NO_MATCH"), "refuses an unknown bank line");
const credit = await pay(i2, 300, day(-1), { p_kind: "credit", p_note: "Written off" });
ok(eq((await doc(i2)).open, 0) && !(await list(AC, B1, "invoice")).documents.some((x) => x.id === i2), "a write-off closes the invoice");
await call(AC, "arap_remove_payment", { p_payment_id: credit });
ok(eq((await doc(i2)).open, 300), "a payment can be removed");
ok((await snapshot()) === before, "nothing was posted and no bank line changed");

// ---- Import -------------------------------------------------------------------
const row = (n, party, number, dd, due, amount, open) => ({ row: n, party, number, doc_date: dd, due_date: due, amount, ...(open === undefined ? {} : { open }) });
const file = [row(2, "Cedar Dental", "C-1", day(-40), day(-10), "500.00"), row(3, "Cedar Dental", "C-2", day(-5), day(25), "800", "300"), row(4, "Cedar Dental", "c-1", day(-40), day(-10), "500"),
  row(5, "Acme Homes", "1002", day(-60), day(-30), "700", "100"), row(6, "Birch Cafe", "1001", day(-10), day(20), "999"), row(7, "Dune", "D1", "2026-13-45", null, "5"), row(8, "", "D2", day(-1), null, "5"),
  row(9, "Dune", "D3", day(-1), null, "50", "60"), row(10, "Elm", null, day(-2), null, "75")];
const imp = (rows, dry, uid = AC, b = B1) => call(uid, "arap_import", { p_business_id: b, p_kind: "invoice", p_rows: rows, p_dry_run: dry });
const count = async () => (await one(`SELECT (SELECT count(*) FROM public.book_documents) + (SELECT count(*) FROM public.book_parties) + (SELECT count(*) FROM public.book_document_payments) AS n`)).n;
const c0 = await count(), dry = await imp(file, true);
ok((await count()) === c0, "a dry run saves nothing");
// New: C-1, C-2, Elm (500 + 300 + 75 = 875 open). 1002 goes from 300 to 100 open. Five rows are skipped. 1001-A isn't in the file.
ok(dry.added === 3 && eq(dry.added_open, 875) && dry.updated === 1 && dry.unchanged === 0 && dry.skipped.length === 5 && dry.not_in_file === 1, "the dry run says what will happen", dry);
ok(dry.skipped.map((x) => x.row).join() === "4,6,7,8,9", "and which rows are skipped", dry.skipped);
const real = await imp(file, false);
ok(JSON.stringify({ ...real }) === JSON.stringify({ ...dry }), "importing does exactly what the dry run said", real);
ok(eq((await doc(i2)).open, 100), "a lower balance in the file updates the invoice");
const again = await imp(file, false);
ok(again.added === 0 && again.updated === 0 && again.unchanged === 4, "importing the same file again changes nothing", again);
l = await list(AC, B1, "invoice", true);
ok(l.documents.find((x) => x.number === "C-2").paid_on === null, "settled before the import: no payment day is claimed");
ok((await fails(() => imp([], false))).includes("INVALID_FILE"), "refuses an empty file");

// ---- Alerts ---------------------------------------------------------------------
// Overdue: 1001-A 400 (100 days), 1002 100 (30 days), C-1 500 (10 days) = 1,000. Not overdue: Birch 300, C-2 300, Elm 75 (no due date).
a = await analyze(B1);
let f = a.f.ar_overdue;
ok(f && eq(f.measure, 1000) && f.severity === "high" && f.what_detected.startsWith("3 invoice(s) from 2 customer(s) are past due, $1,000.00 in total. The oldest is 100 days late. Largest: Acme Homes ($500.00), Cedar Dental ($500.00)"), "overdue invoices: 3, $1,000, oldest 100 days, high", f?.what_detected);
const ev = await q(`SELECT * FROM public.fi_finding_evidence WHERE finding_id = $1 ORDER BY sort`, [f.id]);
ok(ev.length === 3 && ev[0].kind === "document" && ev[0].document_id === i1 && eq(ev[0].amount, 400), "with the invoices behind it, oldest first");
// Open: Cedar 800 of 1,675 = 48%: below 50
ok(!a.f.ar_concentration, "no customer owes half yet");
await save("Cedar Dental", "C-3", day(-1), day(29), 325);  // 1,125 of 2,000 = 56%
a = await analyze(B1);
ok(a.f.ar_concentration?.what_detected === "Cedar Dental owes $1,125.00, 56% of the $2,000.00 customers owe in total." && a.f.ar_concentration.severity === "moderate", "one customer owes most of it", a.f.ar_concentration?.what_detected);
// Late payer: 10, 20 and 30 days late = 20 on average; Birch pays early
for (const [i, late] of [10, 20, 30].entries()) { await pay(await save("Fern Yoga", `F${i}`, day(-100), day(-80), 100), 100, day(-80 + late)); await pay(await save("Birch Cafe", `B${i}`, day(-100), day(-80), 100), 100, day(-90)); }
a = await analyze(B1);
ok(a.f.ar_slow_payer?.title === "Fern Yoga usually pays late" && a.f.ar_slow_payer.what_detected.includes("were 20 days late on average") && a.f.ar_slow_payer.severity === "low", "a customer who pays 20 days late on average", a.f.ar_slow_payer?.what_detected);
const parties = (await list(AC, B1, "invoice")).parties;
ok(parties.find((x) => x.party === "Birch Cafe").days_late === 0 && parties.find((x) => x.party === "Cedar Dental").days_late === null, "early payers are 0 days late; unknown stays unknown");
ov = await call(AC, "fi_overview", { p_business_id: B1 });
ok(eq(ov.arap.invoice.open, 2000) && eq(ov.arap.invoice.overdue, 1000) && ov.areas.find((x) => x.key === "receivables").status === "warning" && ov.areas.find((x) => x.key === "payables").status === "not_enough_data" && ov.areas.length === 6, "the overview shows open and overdue", ov.arap);

// Bills: cash is 500 + 1,000 deposit = 1,500. Due within 14 days: 900 + 700 = 1,600. A later bill doesn't count.
await save("Pipe Supply", "P1", day(-20), day(-2), 900, "bill"); await save("City Water", null, day(-3), day(10), 700, "bill"); await save("Landlord", null, day(-3), day(40), 5000, "bill");
a = await analyze(B1);
ok(a.f.ap_cash_short?.severity === "high" && eq(a.f.ap_cash_short.measure, 100) && a.f.ap_cash_short.possible_impact.startsWith("Short by $100.00"), "bills due soon are $100 more than cash", a.f.ap_cash_short?.what_detected);
ok(a.f.ap_overdue?.severity === "low" && eq(a.f.ap_overdue.measure, 900), "one past-due bill, 2 days late: low");
ok((await q(`SELECT 1 FROM public.fi_recommendations WHERE finding_id = $1 AND status = 'draft'`, [a.f.ap_overdue.id])).length === 1, "with a draft for the client, not sent");
await pay((await list(AC, B1, "bill")).documents.find((x) => x.number === "P1").id, 900, day(-1));
a = await analyze(B1);
ok(!a.f.ap_overdue && !a.f.ap_cash_short, "both clear once the bill is paid");
await db.exec(`UPDATE public.book_documents SET updated_at = now() - interval '60 days' WHERE business_id = '${B1}' AND kind = 'invoice'`);
a = await analyze(B1);
ok(a.f.ar_list_old?.category === "books_quality" && !a.f.ap_list_old, "says when the invoice list has not been updated");
// Books with invoices only: analyzed at night, no ledger needed
await save("Solo", "S1", day(-60), day(-40), 400, "invoice", AC, B2);
await q(`SELECT * FROM public.fi_run_due(200)`);
ok((await q(`SELECT 1 FROM public.fi_findings WHERE business_id = $1 AND check_key = 'ar_overdue' AND severity = 'moderate'`, [B2])).length === 1, "books with nothing but invoices are analyzed at night");
ov = await call(AC, "fi_overview", { p_business_id: B2 });
ok(ov.areas.find((x) => x.key === "receivables").status === "attention", "and show a status without a ledger");
await call(O, "fi_save_settings", { p_business_id: B2, p_scope: "books", p_settings: { min_amount: 401, late_payer_days: 20 } });
ok(!(await analyze(B2)).f.ar_overdue, "settings apply");

// ---- The firm's own books ------------------------------------------------------
await db.exec(`INSERT INTO public.invoices (user_id, invoice_number, client_name, amount, amount_paid, status, issue_date, due_date) VALUES
 ('${O}', 'INV-1', 'Alpha Plumbing', 900, 100, 'overdue', current_date - 60, current_date - 30), ('${O}', 'INV-2', 'Draft', 50, 0, 'draft', current_date, current_date);
 INSERT INTO public.bills (user_id, vendor_name, amount, due_date, status) VALUES ('${O}', 'Software Co', 80, current_date + 5, 'pending'), ('${O}', 'Old', 10, current_date - 5, 'paid');`);
l = await list(O, FIRM, "invoice");
ok(l.documents.length === 1 && eq(l.documents[0].open, 800) && l.can_edit === false && l.firm, "firm books show the firm's own invoices, without drafts, read-only", l.documents);
ok((await list(O, FIRM, "bill")).documents.length === 1, "and its open bills");
ok((await fails(() => save("A", "1", day(-1), null, 5, "invoice", O, FIRM))).includes("FIRM_BOOKS"), "nothing can be added there");
ok((await analyze(FIRM)).f.ar_overdue?.what_detected.includes("$800.00"), "and are checked too");

// ---- Who can do what -------------------------------------------------------------
ok((await list(E1, B1, "invoice")).can_edit === false && (await fails(() => save("A", "1", day(-1), null, 5, "invoice", E1))).includes("FORBIDDEN"), "an assigned employee can look, not change");
for (const [who, uid] of [["an unassigned employee", E2], ["another firm", X], ["a portal client", K], ["someone signed out", null]]) {
  ok(/NOT_FOUND/.test(await fails(() => list(uid, B1, "invoice"))) && /NOT_FOUND/.test(await fails(() => doc(i1, uid))) && /NOT_FOUND|FORBIDDEN/.test(await fails(() => pay(i1, 1, day(-1), {}, uid)))
    && /NOT_FOUND/.test(await fails(() => call(uid, "arap_remove_payment", { p_payment_id: p1 }))) && /NOT_FOUND/.test(await fails(() => imp(file, false, uid)))
    && (await as(uid, () => q(`SELECT 1 FROM public.book_documents UNION ALL SELECT 1 FROM public.book_parties UNION ALL SELECT 1 FROM public.book_document_payments`))).length === 0, `${who} gets nothing`);
}
ok(/permission denied/.test(await fails(() => as(AC, () => q(`INSERT INTO public.book_parties (business_id, kind, name) VALUES ('${B1}', 'customer', 'x')`)))) && /permission denied/.test(await fails(() => as(AC, () => q(`DELETE FROM public.book_documents`)))), "tables can't be written directly");
const xl = await line(day(-1), "FERN YOGA", 100, "in");
const other = await save("Zed", "1", day(-3), day(3), 100, "invoice", X, B9);
ok((await fails(() => pay(other, 100, null, { p_bank_line_id: xl }, X))).includes("NO_MATCH"), "another firm's bank line can't be linked");
ok((await fails(() => as(null, () => q(`SELECT public.arap_list('${B1}', 'invoice')`), "anon"))).includes("permission denied"), "signed-out visitors can't call the functions");
ok((await fails(() => as(AC, () => q(`SELECT * FROM public._arap_docs('${B9}', 'invoice')`)))).includes("permission denied"), "internal functions are closed");
await call(AC, "arap_remove_payment", { p_payment_id: p1 });
const v = await save("Mistake", "M1", day(-1), null, 5);
await call(AC, "arap_void", { p_document_id: v, p_reason: "Entered twice" });
l = await list(AC, B1, "invoice", true);
ok(l.documents.find((x) => x.id === v).void && !(await list(AC, B1, "invoice")).documents.some((x) => x.id === v), "a void document is only in the closed list");
await save("Mistake", "M1", day(-1), null, 6);
ok(true, "and its number can be used again");
const audit = (await q(`SELECT DISTINCT action FROM public.audit_logs WHERE action LIKE 'arap%'`)).map((x) => x.action).sort().join();
ok(audit === "arap_added,arap_changed,arap_imported,arap_payment_added,arap_payment_removed,arap_voided", "every change is in the audit log", audit);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
