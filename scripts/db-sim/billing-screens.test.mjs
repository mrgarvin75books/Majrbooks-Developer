#!/usr/bin/env node
/**
 * Billing screens (accounting step E, part 2) database checks, run against an
 * in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/billing-screens.test.mjs
 *
 * Loads the Supabase stand-in, steps A to E1, then
 * 20261222100000_billing_screens.sql (twice). Covers the invoice dashboard
 * tiles, AR aging against the ledger, client statements (closing balance =
 * the client's aging), the recurring manager (save, pause, resume with and
 * without the missed periods, cancel, date rules) and billing arrangements,
 * with roles and isolation. Expected figures are worked out in the comments.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite({ parsers: { 1082: (v) => v } });  // dates as YYYY-MM-DD

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const O = U("0a"), X = U("0b"), A1 = U("01"), AC = U("02"), E1 = U("03"), S = U("0f");
const C1 = U("c1"), C2 = U("c2"), C3 = U("c3"), C9 = U("c9");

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
const one = async (sql, params) => (await q(sql, params))[0];
async function fails(fn) { try { await fn(); return null; } catch (e) { return e.message; } }
const has = (err, code) => typeof err === "string" && err.includes(code);
const n = (v) => Number(v);
const eq = (a, b) => Math.abs(n(a) - n(b)) < 0.005;

// ---------------------------------------------------------------------------
// Schema: the stand-ins plus the billing tables as the original migrations
// made them
// ---------------------------------------------------------------------------
await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
await db.exec(`
ALTER TABLE public.invoices ADD COLUMN template_id UUID, ADD COLUMN tax_rate_id UUID;
CREATE POLICY "own lines" ON public.invoice_line_items FOR ALL
  USING (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_id AND i.user_id = auth.uid()));
CREATE TABLE public.recurring_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, client_name TEXT NOT NULL, client_email TEXT,
  invoice_number_prefix TEXT NOT NULL DEFAULT 'INV',
  frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
  next_run_date DATE NOT NULL, start_date DATE NOT NULL DEFAULT CURRENT_DATE, end_date DATE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed')),
  notes TEXT, terms TEXT, template_id UUID, subtotal NUMERIC DEFAULT 0, tax NUMERIC DEFAULT 0, amount NUMERIC NOT NULL,
  auto_send BOOLEAN DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE public.recurring_invoices ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own recurring" ON public.recurring_invoices FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE TABLE public.recurring_invoice_line_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recurring_invoice_id UUID NOT NULL REFERENCES public.recurring_invoices(id) ON DELETE CASCADE,
  description TEXT NOT NULL, rate NUMERIC NOT NULL DEFAULT 0, quantity NUMERIC NOT NULL DEFAULT 1, created_at TIMESTAMPTZ DEFAULT now());
ALTER TABLE public.recurring_invoice_line_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own recurring lines" ON public.recurring_invoice_line_items FOR ALL
  USING (EXISTS (SELECT 1 FROM public.recurring_invoices r WHERE r.id = recurring_invoice_id AND r.user_id = auth.uid()));
CREATE TABLE public.client_subscriptions (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, user_id UUID NOT NULL,
  client_id UUID REFERENCES public.clients(id) ON DELETE CASCADE, plan_name TEXT NOT NULL,
  billing_cycle TEXT NOT NULL DEFAULT 'monthly', price NUMERIC NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
  next_billing_date DATE NOT NULL, start_date DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE public.client_subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own subscriptions" ON public.client_subscriptions FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
 ('${O}', 'owner@firm-a.test', now()), ('${X}', 'owner@firm-b.test', now()),
 ('${A1}', 'admin@firm-a.test', now()), ('${AC}', 'acct@firm-a.test', now()), ('${E1}', 'emp1@firm-a.test', now());
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES
 ('${O}', 'Owner A', 'owner@firm-a.test', 'Firm A Bookkeeping'),
 ('${X}', 'Owner B', 'owner@firm-b.test', 'Firm B Bookkeeping'),
 ('${AC}', 'Cal Accountant', 'acct@firm-a.test', NULL);
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user');
`);
for (const f of [
  "20261105100000_phase2_businesses.sql",
  "20261105110000_phase2_ledger_engine.sql",
  "20261106100000_phase1_dashboard_permissions.sql",
  "20261107100000_client_statement_transactions.sql",
  "20261110100000_fix_client_statement_owner_trigger.sql",
  "20261212100000_firm_workspace.sql",
  "20261217090000_firm_books_after_ledger.sql",
  "20261217100000_client_books.sql",
  "20261218100000_bank_line_posting.sql",
  "20261219100000_ledger_reports.sql",
  "20261220100000_bank_reconciliation.sql",
]) await db.exec(mig(f));

await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${A1}', 'admin@firm-a.test', 'Ada', 'Admin', 'admin', now()),
 ('${O}', '${AC}', 'acct@firm-a.test', 'Cal', 'Accountant', 'accountant', now()),
 ('${O}', '${E1}', 'emp1@firm-a.test', 'Eve', 'One', 'employee', now());
INSERT INTO public.clients (id, user_id, client_name, business_name, email, status) VALUES
 ('${C1}', '${O}', 'Alice Smith', 'Alpha Plumbing LLC', 'alice@alpha.test', 'active'),
 ('${C2}', '${O}', 'Bob Jones', NULL, 'bob@jones.test', 'active'),
 ('${C3}', '${O}', 'Bob Jones', 'Jones Bakery', NULL, 'active'),
 ('${C9}', '${X}', 'Other firm client', NULL, 'other@b.test', 'active');
`);

await db.exec(`INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ('${S}', 'stranger@nowhere.test', now());`);

// An invoice marked paid the old way, with no payment recorded (still in
// ledger AR, left out of aging and statements). Linked to C1 by business name
// when step E1 installs.
const LEGACY = U("d4");
await as(O, () => db.exec(`
INSERT INTO public.invoices (id, user_id, invoice_number, client_name, amount, tax, status, issue_date, due_date)
VALUES ('${LEGACY}', '${O}', 'INV-5', 'Alpha Plumbing LLC', 250, 0, 'paid', '2026-01-05', '2026-02-04');`));

await db.exec(mig("20261221100000_billing.sql"));

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------
const stepE2 = process.env.DB_SIM_INSTALLER
  ? readFileSync(`${repo}/supabase/install/2026-12-22_billing_screens.sql`, "utf8")
  : mig("20261222100000_billing_screens.sql");
const notBefore = await fails(async () => {
  const fresh = new PGlite();
  await fresh.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
  await fresh.exec(stepE2);
});
ok(has(notBefore, "install 20261221100000_billing.sql first"), "step E2 refuses to install before step E1", notBefore ?? "");
const entriesBefore = n((await one(`SELECT count(*) AS c FROM public.journal_entries`)).c);
await db.exec(stepE2);
await db.exec(stepE2);
ok(true, "step E2 migration runs twice without error");
ok(n((await one(`SELECT count(*) AS c FROM public.journal_entries`)).c) === entriesBefore, "install posts nothing");
ok((await one(`SELECT client_id FROM public.invoices WHERE id = $1`, [LEGACY])).client_id === C1, "fixture: the old paid invoice is linked to C1");

const firmBooks = (await one(`SELECT public.ensure_default_business('${O}') AS id`)).id;
const AR = (await one(`SELECT public._system_account($1, 'accounts_receivable') AS id`, [firmBooks])).id;
const SALES = (await one(`SELECT public._system_account($1, 'sales') AS id`, [firmBooks])).id;
const today = (await one(`SELECT CURRENT_DATE AS d`)).d;
const addDays = (iso, k) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + k); return d.toISOString().slice(0, 10); };

// ---------------------------------------------------------------------------
// Fixture invoices (amounts without tax)
//   I1 C1 Jan 10, due Feb 9, 1000: paid 400 (Feb 20) + 600 (Mar 5), refund 100 (Mar 10) -> balance 100
//   I2 C1 Feb 15, due Mar 17, 500: payment 200 (Mar 12) voided -> balance 500
//   I3 C2 Mar 1,  due Mar 31, 300 -> balance 300
//   D1 C1 draft 200
//   I4 C1 Apr 10 (after the period), 80
// ---------------------------------------------------------------------------
const save = (uid, data, lines) => as(uid, () => one(`SELECT public.save_invoice(NULL, $1::jsonb, $2::jsonb) AS id`,
  [JSON.stringify(data), JSON.stringify(lines)])).then((r) => r.id);
const line = (rate) => [{ description: "Bookkeeping", quantity: 1, rate }];
const I1 = await save(O, { client_id: C1, issue_date: "2026-01-10", due_date: "2026-02-09", status: "sent" }, line(1000));
const I2 = await save(O, { client_id: C1, issue_date: "2026-02-15", due_date: "2026-03-17", status: "sent" }, line(500));
const I3 = await save(AC, { client_id: C2, issue_date: "2026-03-01", due_date: "2026-03-31", status: "sent" }, line(300));
const D1 = await save(O, { client_id: C1, issue_date: "2026-03-20", due_date: "2026-04-19", status: "draft" }, line(200));
const I4 = await save(O, { client_id: C1, issue_date: "2026-04-10", due_date: "2026-05-10", status: "sent" }, line(80));
const pay = (inv, date, amount, ref) => as(O, () => one(`INSERT INTO public.invoice_payments (invoice_id, user_id, payment_date, amount, payment_method, reference)
  VALUES ($1, $2, $3, $4, 'check', $5) RETURNING id`, [inv, O, date, amount, ref])).then((r) => r.id);
await pay(I1, "2026-02-20", 400, "CHK 1");
const p1b = await pay(I1, "2026-03-05", 600, "CHK 2");
await as(O, () => q(`SELECT public.record_invoice_refund($1, '2026-03-10', 100, NULL, 'check', 'RF-1', NULL, $2)`, [I1, p1b]));
const p2 = await pay(I2, "2026-03-12", 200, "CHK 3");
await as(O, () => q(`SELECT public.void_invoice_payment($1, 'bounced')`, [p2]));
// A manual journal entry to AR (not an invoice): 50 on Mar 15.
await as(O, () => q(`SELECT public.post_journal_entry($1, '2026-03-15', 'Manual AR', NULL, $2::jsonb)`,
  [firmBooks, JSON.stringify([{ account_id: AR, debit: 50, credit: 0 }, { account_id: SALES, debit: 0, credit: 50 }])]));

// Firm B has its own invoice.
const XI = await save(X, { client_id: C9, issue_date: "2026-03-01", due_date: "2026-03-31", status: "sent" }, line(999));

// ---------------------------------------------------------------------------
// Recurring schedules for the recurring revenue tile
//   monthly 100 -> 100; weekly 120 -> 520; quarterly 300 -> 100; custom every 2 months 60 -> 30
//   a paused one (not counted). Total 750, 4 schedules.
// ---------------------------------------------------------------------------
const saveRec = (uid, id, data, lines) => as(uid, () => one(`SELECT public.save_recurring_invoice($1, $2::jsonb, $3::jsonb) AS id`,
  [id, JSON.stringify(data), JSON.stringify(lines)])).then((r) => r.id);
const future = addDays(today, 400);
const r100 = await saveRec(O, null, { client_id: C1, frequency: "monthly", start_date: future }, line(100));
await saveRec(O, null, { client_id: C1, frequency: "weekly", start_date: future }, line(120));
await saveRec(O, null, { client_id: C2, frequency: "quarterly", start_date: future }, line(300));
await saveRec(O, null, { client_id: C2, frequency: "custom", interval_count: 2, interval_unit: "month", start_date: future }, line(60));
const rPaused = await saveRec(O, null, { client_id: C2, frequency: "monthly", start_date: future }, line(999));
await as(O, () => q(`SELECT public.set_recurring_status($1, 'paused')`, [rPaused]));

// ---------------------------------------------------------------------------
// Invoice dashboard (Jan 1 to Mar 31, as of Mar 31)
//   invoiced: I1 + I2 + I3 = 1800 (3; the old paid one is in the period too: 250, 4 invoices)
//   paid: 400 + 600 - 100 = 900 (the voided 200 doesn't count)
//   outstanding: I1 100 + I2 500 + I3 300 = 900 (3); overdue: I1 (50 days) + I2 (14 days) = 600 (2)
//   draft: D1 200 (1); recurring 750 (4)
// ---------------------------------------------------------------------------
const dash = await as(O, () => one(`SELECT * FROM public.invoice_dashboard('2026-01-01', '2026-03-31', '2026-03-31')`));
ok(eq(dash.total_invoiced, 2050) && dash.invoiced_count === 4, "invoiced in the period: 1800 plus the old paid 250", JSON.stringify(dash));
ok(eq(dash.total_paid, 900), "paid in the period: 400 + 600 - 100 refund, voided payment left out", dash.total_paid);
ok(eq(dash.outstanding, 900) && dash.outstanding_count === 3, "outstanding 900 on 3 invoices", JSON.stringify(dash));
ok(eq(dash.overdue, 600) && dash.overdue_count === 2, "overdue 600 on 2 invoices", JSON.stringify(dash));
ok(eq(dash.draft_amount, 200) && dash.draft_count === 1, "drafts: 200 on 1 invoice");
ok(eq(dash.recurring_monthly, 750) && dash.recurring_count === 4, "recurring revenue 750 a month from 4 active schedules", JSON.stringify(dash));
const dashFeb = await as(O, () => one(`SELECT * FROM public.invoice_dashboard('2026-02-01', '2026-02-28', '2026-02-28')`));
ok(eq(dashFeb.total_invoiced, 500) && eq(dashFeb.total_paid, 400), "February: invoiced 500, paid 400", JSON.stringify(dashFeb));
// As of Feb 28: I1 1000 - 400 = 600 (overdue), I2 500 (current) -> 1100, overdue 600
ok(eq(dashFeb.outstanding, 1100) && eq(dashFeb.overdue, 600), "as of Feb 28: outstanding 1100, overdue 600", JSON.stringify(dashFeb));
const dashAll = await as(O, () => one(`SELECT * FROM public.invoice_dashboard(NULL, NULL)`));
ok(eq(dashAll.total_invoiced, 2130), "all time: every posted invoice (2050 + 80)", dashAll.total_invoiced);
const dashEmp = await as(E1, () => one(`SELECT * FROM public.invoice_dashboard('2026-01-01', '2026-03-31', '2026-03-31')`));
ok(eq(dashEmp.outstanding, 900), "an employee with view rights sees the firm's tiles");
const dashX = await as(X, () => one(`SELECT * FROM public.invoice_dashboard('2026-01-01', '2026-03-31', '2026-03-31')`));
ok(eq(dashX.total_invoiced, 999) && eq(dashX.outstanding, 999) && eq(dashX.draft_amount, 0), "another firm sees only its own figures", JSON.stringify(dashX));
const dashXonO = await fails(() => as(X, () => q(`SELECT * FROM public.invoice_dashboard(NULL, NULL, CURRENT_DATE, $1)`, [O])));
ok(has(dashXonO, "NOT_FOUND"), "another firm cannot ask for this firm's tiles", dashXonO ?? "");
const dashS = await as(S, () => one(`SELECT * FROM public.invoice_dashboard()`));
ok(eq(dashS.total_invoiced, 0) && eq(dashS.outstanding, 0) && dashS.recurring_count === 0, "a user outside the firm sees only their own (empty) figures", JSON.stringify(dashS));
const dashBad = await fails(() => as(O, () => q(`SELECT * FROM public.invoice_dashboard('2026-04-01', '2026-03-01')`)));
ok(has(dashBad, "INVALID_PERIOD"), "a period that ends before it starts is refused", dashBad ?? "");
const dashAnon = await fails(() => db.exec(`SET ROLE anon; SELECT * FROM public.invoice_dashboard(); RESET ROLE;`));
await db.exec("RESET ROLE");
ok(dashAnon !== null, "anonymous callers cannot run it");

// ---------------------------------------------------------------------------
// AR summary against the ledger (as of Mar 31)
//   aging 900; old paid invoice 250 (1); manual entry 50; ledger AR 1200
// ---------------------------------------------------------------------------
const ars = await as(O, () => one(`SELECT * FROM public.ar_summary('2026-03-31')`));
ok(eq(ars.aging_total, 900), "AR summary: aging total 900", JSON.stringify(ars));
ok(eq(ars.legacy_paid, 250) && ars.legacy_paid_count === 1, "AR summary: 250 from 1 invoice marked paid with no payment");
ok(eq(ars.other_difference, 50), "AR summary: 50 posted to AR some other way (the manual entry)", ars.other_difference);
const ledgerAR = (await one(`SELECT COALESCE(sum(debit - credit), 0) AS b FROM public.ledger_lines WHERE account_id = $1 AND entry_date <= '2026-03-31'`, [AR])).b;
ok(eq(ars.ledger_ar, ledgerAR) && eq(ars.ledger_ar, 1200), "AR summary: ledger AR matches the ledger (1200)", `${ars.ledger_ar} ${ledgerAR}`);
const arsJan = await as(O, () => one(`SELECT * FROM public.ar_summary('2026-01-31')`));
ok(eq(arsJan.aging_total, 1000) && eq(arsJan.ledger_ar, 1250) && eq(arsJan.other_difference, 0), "AR summary as of Jan 31: aging 1000, ledger 1250, nothing else", JSON.stringify(arsJan));
const arsX = await fails(() => as(X, () => q(`SELECT * FROM public.ar_summary(CURRENT_DATE, $1)`, [O])));
ok(has(arsX, "NOT_FOUND"), "another firm cannot read this firm's AR summary", arsX ?? "");

// ---------------------------------------------------------------------------
// Client statement: C1, Feb 1 to Mar 31
//   opening: I1 1000 (the old paid invoice and the draft are left out)
//   Feb 15 I2 +500 = 1500; Feb 20 payment -400 = 1100; Mar 5 payment -600 = 500;
//   Mar 10 refund +100 = 600 (voided payment left out). Closing 600 = C1's aging.
// ---------------------------------------------------------------------------
const st = await as(O, () => q(`SELECT * FROM public.client_statement($1, '2026-02-01', '2026-03-31')`, [C1]));
ok(st[0].kind === "opening" && eq(st[0].balance, 1000), "statement opens with the balance forward (1000)", JSON.stringify(st[0]));
ok(st.map((r) => r.kind).join(",") === "opening,invoice,payment,payment,refund", "statement lines in date order", st.map((r) => r.kind).join(","));
ok(st.map((r) => n(r.balance)).join(",") === "1000,1500,1100,500,600", "running balance 1000, 1500, 1100, 500, 600", st.map((r) => r.balance).join(","));
ok(st[2].reference === "CHK 1" && st[4].reference === "RF-1", "payments and refunds show their reference");
ok(!st.some((r) => r.invoice_id === D1 || r.invoice_id === LEGACY), "drafts and the old paid invoice are not on the statement");
const agingFor = async (client, asOf) => n((await as(O, () => one(`SELECT COALESCE(sum(balance), 0) AS b FROM public.ar_aging($1) WHERE client_id = $2`, [asOf, client]))).b);
let allMatch = true;
for (const d of ["2026-01-09", "2026-01-31", "2026-02-15", "2026-02-20", "2026-03-04", "2026-03-10", "2026-03-31", "2026-04-30"]) {
  for (const c of [C1, C2]) {
    const rows = await as(O, () => q(`SELECT * FROM public.client_statement($1, '2026-01-01', $2)`, [c, d]));
    if (!eq(rows[rows.length - 1].balance, await agingFor(c, d))) { allMatch = false; console.log("  mismatch", c, d); }
  }
}
ok(allMatch, "the statement's closing balance equals the client's aging total on 8 dates for 2 clients");
const stEmpty = await as(O, () => q(`SELECT * FROM public.client_statement($1, '2026-06-01', '2026-06-30')`, [C3]));
ok(stEmpty.length === 1 && eq(stEmpty[0].balance, 0), "a client with no invoices: one balance-forward line of 0");
const stEmp = await as(E1, () => q(`SELECT * FROM public.client_statement($1, '2026-02-01', '2026-03-31')`, [C1]));
ok(stEmp.length === st.length, "an employee with view rights can produce a statement");
const stX = await fails(() => as(X, () => q(`SELECT * FROM public.client_statement($1, '2026-02-01', '2026-03-31')`, [C1])));
ok(has(stX, "NOT_FOUND"), "another firm cannot produce a statement for this firm's client", stX ?? "");
const stS = await fails(() => as(S, () => q(`SELECT * FROM public.client_statement($1, '2026-02-01', '2026-03-31')`, [C1])));
ok(has(stS, "NOT_FOUND"), "a stranger cannot produce a statement", stS ?? "");
const stBad = await fails(() => as(O, () => q(`SELECT * FROM public.client_statement($1, '2026-04-01', '2026-03-01')`, [C1])));
ok(has(stBad, "INVALID_PERIOD"), "a statement period that ends before it starts is refused", stBad ?? "");
const stXown = await as(X, () => q(`SELECT * FROM public.client_statement($1, '2026-01-01', '2026-03-31')`, [C9]));
ok(eq(stXown[stXown.length - 1].balance, 999) && !stXown.some((r) => [I1, I2, I3].includes(r.invoice_id)), "firm B's statement shows only its own invoice");

// ---------------------------------------------------------------------------
// save_recurring_invoice
//   lines 2 x 150 + 1 x 100 = 400, discount 40, tax 10% of 360 = 36 -> 396
// ---------------------------------------------------------------------------
const recLines = [{ description: "Monthly bookkeeping", quantity: 2, rate: 150 }, { description: "Payroll", quantity: 1, rate: 100 }];
const start = addDays(today, -95);
const rec = await saveRec(AC, null, { client_id: C1, frequency: "monthly", start_date: start, discount: 40, tax_rate: 10, tax_name: "State",
  due_days: 15, invoice_number_prefix: "rec", next_run_date: "2020-01-01" }, recLines);
const recRow = await one(`SELECT * FROM public.recurring_invoices WHERE id = $1`, [rec]);
ok(eq(recRow.subtotal, 400) && eq(recRow.tax, 36) && eq(recRow.amount, 396), "schedule amounts: 400 - 40 + 10% tax = 396", JSON.stringify([recRow.subtotal, recRow.tax, recRow.amount]));
ok(recRow.client_name === "Alpha Plumbing LLC" && recRow.client_email === "alice@alpha.test", "client name and email filled from the client");
ok(recRow.next_run_date === start, "a new schedule starts on its start date (a next date sent along is ignored)", recRow.next_run_date);
ok(recRow.invoice_number_prefix === "REC" && recRow.due_days === 15, "prefix upper-cased; due days kept");
const recLineRows = await q(`SELECT * FROM public.recurring_invoice_line_items WHERE recurring_invoice_id = $1 ORDER BY position`, [rec]);
ok(recLineRows.length === 2 && recLineRows[0].description === "Monthly bookkeeping" && recLineRows[1].position === 2, "lines saved in order");
const audit = await one(`SELECT count(*) AS c FROM public.audit_logs WHERE entity_id = $1 AND action = 'recurring_invoice_created'`, [rec]);
ok(n(audit.c) === 1, "creating a schedule is audited");

const genFirst = await as(AC, () => q(`SELECT * FROM public.generate_due_recurring_invoices($1, $2)`, [start, rec]));
const genInv = genFirst.length === 1 ? await one(`SELECT * FROM public.invoices WHERE id = $1`, [genFirst[0].invoice_id]) : null;
ok(genInv && eq(genInv.amount, 396) && eq(genInv.discount, 40) && eq(genInv.tax, 36), "the generated invoice has the schedule's amounts", JSON.stringify(genInv && [genInv.amount, genInv.discount, genInv.tax]));
ok(genInv && genInv.invoice_number.startsWith("REC-") && genInv.due_date === addDays(start, 15), "generated with the prefix and due days", JSON.stringify(genInv && [genInv.invoice_number, genInv.due_date]));

await saveRec(AC, rec, { client_id: C1, frequency: "monthly", start_date: start, discount: 0, tax_rate: 0, due_days: 30 }, [{ description: "Bookkeeping only", quantity: 1, rate: 250 }]);
const recRow2 = await one(`SELECT * FROM public.recurring_invoices WHERE id = $1`, [rec]);
const recLines2 = await q(`SELECT * FROM public.recurring_invoice_line_items WHERE recurring_invoice_id = $1`, [rec]);
ok(eq(recRow2.amount, 250) && recLines2.length === 1, "editing replaces the lines and amounts", JSON.stringify([recRow2.amount, recLines2.length]));
ok(recRow2.next_run_date > start && recRow2.last_run_date === start, "editing keeps the schedule's place (next date after the one invoiced)", JSON.stringify([recRow2.next_run_date, recRow2.last_run_date]));

const recErr = async (uid, data, lines = line(10), id = null) => fails(() => saveRec(uid, id, data, lines));
const e1 = await recErr(E1, { client_id: C1, start_date: start });
ok(has(e1, "NOT_FOUND"), "an employee cannot create a schedule", e1 ?? "");
const e2 = await recErr(X, { client_id: C1, start_date: start, firm_id: O });
ok(has(e2, "NOT_FOUND"), "another firm cannot create a schedule for this firm", e2 ?? "");
const e3 = await recErr(O, { client_id: C9, start_date: start });
ok(has(e3, "CROSS_FIRM_REFERENCE"), "another firm's client is refused", e3 ?? "");
const e4 = await recErr(O, { client_id: C1, start_date: start, frequency: "custom" });
ok(has(e4, "INVALID_FREQUENCY"), "custom frequency needs a unit", e4 ?? "");
const e5 = await recErr(O, { client_id: C3, start_date: start, auto_send: true });
ok(has(e5, "INVALID_EMAIL"), "automatic sending needs an email address", e5 ?? "");
const e6 = await recErr(O, { client_id: C1, start_date: start, invoice_number_prefix: "IN V!" });
ok(has(e6, "INVALID_PREFIX"), "a bad number prefix is refused", e6 ?? "");
const e7 = await recErr(O, { client_id: C1, start_date: start, end_date: addDays(start, -1) });
ok(has(e7, "INVALID_DATE"), "an end date before the start is refused", e7 ?? "");
const e8 = await recErr(O, { client_id: C1, start_date: start, discount: 11 });
ok(has(e8, "INVALID_AMOUNT"), "a discount above the subtotal is refused", e8 ?? "");
const e9 = await recErr(O, { client_id: C1 });
ok(has(e9, "INVALID_DATE"), "a start date is required", e9 ?? "");
const e10 = await recErr(O, { client_id: C1, start_date: start }, []);
ok(has(e10, "INVALID_LINE"), "at least one line is required", e10 ?? "");
const xAcct = (await one(`SELECT public._system_account(public.ensure_default_business('${X}'), 'sales') AS id`)).id;
const e11 = await recErr(O, { client_id: C1, start_date: start }, [{ description: "x", quantity: 1, rate: 5, income_account_id: xAcct }]);
ok(has(e11, "INVALID_ACCOUNT"), "another firm's income account is refused", e11 ?? "");
const e12 = await recErr(O, { start_date: start });
ok(has(e12, "INVALID_CLIENT"), "a client is required", e12 ?? "");

// ---------------------------------------------------------------------------
// Pause and resume
//   rec started 95 days ago (monthly), first period invoiced. Paused, then
//   resumed skipping: the next date is the first billing date from today, so
//   catching up creates at most one invoice (today's, if it is a billing date).
//   A second schedule resumed without skipping bills the periods it missed.
// ---------------------------------------------------------------------------
await as(AC, () => q(`SELECT public.set_recurring_status($1, 'paused')`, [rec]));
ok((await one(`SELECT status FROM public.recurring_invoices WHERE id = $1`, [rec])).status === "paused", "a schedule can be paused");
const pausedGen = await as(AC, () => q(`SELECT * FROM public.generate_due_recurring_invoices(CURRENT_DATE, $1)`, [rec]));
ok(pausedGen.length === 0, "a paused schedule generates nothing");
const resumedNext = (await as(AC, () => one(`SELECT public.set_recurring_status($1, 'active', true) AS d`, [rec]))).d;
const afterResume = await one(`SELECT * FROM public.recurring_invoices WHERE id = $1`, [rec]);
ok(afterResume.status === "active" && resumedNext >= today && afterResume.next_run_date === resumedNext, "resumed, skipping: next invoice on or after today", JSON.stringify([resumedNext, today]));
const isScheduleDate = (await one(`SELECT public.recurring_next_date($1::date, 'monthly', 1, NULL, $2::date - 1) = $2::date AS ok`, [start, resumedNext])).ok;
ok(isScheduleDate, "the new next date is one of the schedule's billing dates");
const skipGen = await as(AC, () => q(`SELECT * FROM public.generate_due_recurring_invoices(CURRENT_DATE, $1)`, [rec]));
ok(skipGen.length <= 1, "after skipping, catching up creates at most one invoice", `${skipGen.length}`);
const skipAudit = await one(`SELECT details FROM public.audit_logs WHERE entity_id = $1 AND action = 'recurring_invoice_resumed'`, [rec]);
ok(skipAudit && skipAudit.details.skipped_from, "resuming records the date billing was skipped from", JSON.stringify(skipAudit));

const rec2 = await saveRec(O, null, { client_id: C2, frequency: "monthly", start_date: start }, line(70));
await as(O, () => q(`SELECT * FROM public.generate_due_recurring_invoices($1, $2)`, [start, rec2]));
await as(O, () => q(`SELECT public.set_recurring_status($1, 'paused')`, [rec2]));
await as(O, () => q(`SELECT public.set_recurring_status($1, 'active', false)`, [rec2]));
const missed = await as(O, () => q(`SELECT * FROM public.generate_due_recurring_invoices(CURRENT_DATE, $1)`, [rec2]));
// 95 days back, monthly: periods at start + 1, 2, 3 months are due (3 invoices).
ok(missed.length === 3, "resumed without skipping: the 3 missed months are billed", `${missed.length}`);
const missedAgain = await as(O, () => q(`SELECT * FROM public.generate_due_recurring_invoices(CURRENT_DATE, $1)`, [rec2]));
ok(missedAgain.length === 0, "running again bills nothing more");

// Next-date rules for direct edits.
const offDate = await fails(() => as(O, () => q(`UPDATE public.recurring_invoices SET next_run_date = next_run_date + 1 WHERE id = $1`, [rec2])));
ok(has(offDate, "INVALID_DATE"), "the next date cannot be moved off the schedule", offDate ?? "");
const backDate = await fails(() => as(O, () => q(`UPDATE public.recurring_invoices SET next_run_date = $2 WHERE id = $1`, [rec2, start])));
ok(has(backDate, "INVALID_DATE"), "the next date cannot go back to a period already invoiced", backDate ?? "");
const rec2Row = await one(`SELECT next_run_date FROM public.recurring_invoices WHERE id = $1`, [rec2]);
const skipOne = (await one(`SELECT public.recurring_next_date($1::date, 'monthly', 1, NULL, $2::date) AS d`, [start, rec2Row.next_run_date])).d;
await as(O, () => q(`UPDATE public.recurring_invoices SET next_run_date = $2 WHERE id = $1`, [rec2, skipOne]));
ok((await one(`SELECT next_run_date FROM public.recurring_invoices WHERE id = $1`, [rec2])).next_run_date === skipOne, "the next date can be moved to a later billing date (skipping one)");
const directIns = (await as(O, () => one(`INSERT INTO public.recurring_invoices (user_id, client_name, frequency, start_date, next_run_date, amount)
  VALUES ($1, 'Walk-in', 'monthly', $2, '2020-01-01', 10) RETURNING next_run_date`, [O, future]))).next_run_date;
ok(directIns === future, "a schedule inserted directly also starts on its start date", directIns);

// Cancel.
await as(O, () => q(`SELECT public.set_recurring_status($1, 'cancelled')`, [rec2]));
const resumeCancelled = await fails(() => as(O, () => q(`SELECT public.set_recurring_status($1, 'active')`, [rec2])));
ok(has(resumeCancelled, "SCHEDULE_ENDED"), "a cancelled schedule cannot be resumed", resumeCancelled ?? "");
const editCancelled = await fails(() => saveRec(O, rec2, { client_id: C2, start_date: start }, line(70)));
ok(has(editCancelled, "SCHEDULE_ENDED"), "a cancelled schedule cannot be edited", editCancelled ?? "");
ok((await as(O, () => q(`SELECT * FROM public.generate_due_recurring_invoices(CURRENT_DATE + 200, $1)`, [rec2]))).length === 0, "a cancelled schedule generates nothing");
const empStatus = await fails(() => as(E1, () => q(`SELECT public.set_recurring_status($1, 'paused')`, [rec])));
ok(has(empStatus, "NOT_FOUND"), "an employee cannot pause a schedule", empStatus ?? "");
const xStatus = await fails(() => as(X, () => q(`SELECT public.set_recurring_status($1, 'paused')`, [rec])));
ok(has(xStatus, "NOT_FOUND"), "another firm cannot pause this firm's schedule", xStatus ?? "");
const badStatus = await fails(() => as(O, () => q(`SELECT public.set_recurring_status($1, 'completed')`, [rec])));
ok(has(badStatus, "INVALID_STATUS"), "only active, paused or cancelled can be set", badStatus ?? "");

// Resuming past the end date completes the schedule.
const rec3 = await saveRec(O, null, { client_id: C2, frequency: "monthly", start_date: addDays(today, -60), end_date: addDays(today, -10) }, line(5));
await as(O, () => q(`SELECT public.set_recurring_status($1, 'paused')`, [rec3]));
await as(O, () => q(`SELECT public.set_recurring_status($1, 'active', true)`, [rec3]));
ok((await one(`SELECT status FROM public.recurring_invoices WHERE id = $1`, [rec3])).status === "completed", "resuming, skipping, past the end date completes the schedule");

// The paused schedule doesn't count toward recurring revenue; cancelled ones neither.
const dash2 = await as(O, () => one(`SELECT recurring_count FROM public.invoice_dashboard(NULL, NULL)`));
// Active: the 4 above, rec and the walk-in schedule; paused, cancelled and completed ones are not counted.
ok(dash2.recurring_count === 6, "recurring tile counts only active schedules (4 + rec + walk-in)", `${dash2.recurring_count}`);

// ---------------------------------------------------------------------------
// Billing arrangements
// ---------------------------------------------------------------------------
const pkg = (await as(O, () => one(`INSERT INTO public.service_packages (user_id, name, price, billing_cycle) VALUES ($1, 'Monthly books', 450, 'monthly') RETURNING id`, [O]))).id;
const xPkg = (await as(X, () => one(`INSERT INTO public.service_packages (user_id, name, price) VALUES ($1, 'B pkg', 10) RETURNING id`, [X]))).id;
const insSub = (uid, vals) => as(uid, () => one(`INSERT INTO public.client_subscriptions (user_id, client_id, plan_name, billing_cycle, price, next_billing_date, service_package_id, billing_type, hourly_rate)
  VALUES ($1, $2, $3, 'monthly', $4, $5, $6, $7, $8) RETURNING id`, [O, vals.client ?? C1, vals.name ?? "Plan", vals.price ?? 0, vals.date ?? future, vals.pkg ?? null, vals.type ?? "fixed", vals.rate ?? null])).then((r) => r.id);
const s1 = await fails(() => insSub(O, { client: C9 }));
ok(has(s1, "CROSS_FIRM_REFERENCE"), "an arrangement cannot use another firm's client", s1 ?? "");
const s2 = await fails(() => insSub(O, { pkg: xPkg }));
ok(has(s2, "CROSS_FIRM_REFERENCE"), "an arrangement cannot use another firm's package", s2 ?? "");
const s3 = await fails(() => insSub(O, { type: "hourly" }));
ok(has(s3, "INVALID_AMOUNT"), "an hourly arrangement needs a rate", s3 ?? "");
const s4 = await fails(() => insSub(O, { price: -5 }));
ok(has(s4, "INVALID_AMOUNT"), "a negative price is refused", s4 ?? "");
const arr = await insSub(AC, { pkg, type: "package", name: "Monthly books" });
const moveUser = await as(O, () => one(`UPDATE public.client_subscriptions SET user_id = $2 WHERE id = $1 RETURNING user_id`, [arr, X]));
ok(moveUser.user_id === O, "an arrangement cannot be moved to another firm");
const arrRec = (await as(AC, () => one(`SELECT public.start_arrangement_billing($1) AS id`, [arr]))).id;
await as(AC, () => q(`SELECT public.set_arrangement_status($1, 'paused')`, [arr]));
const st1 = await one(`SELECT s.status AS a, r.status AS r FROM public.client_subscriptions s JOIN public.recurring_invoices r ON r.id = s.recurring_invoice_id WHERE s.id = $1`, [arr]);
ok(st1.a === "paused" && st1.r === "paused", "pausing an arrangement pauses its schedule", JSON.stringify(st1));
await as(AC, () => q(`SELECT public.set_arrangement_status($1, 'active')`, [arr]));
const st2 = await one(`SELECT s.status AS a, r.status AS r FROM public.client_subscriptions s JOIN public.recurring_invoices r ON r.id = s.recurring_invoice_id WHERE s.id = $1`, [arr]);
ok(st2.a === "active" && st2.r === "active", "resuming an arrangement resumes its schedule", JSON.stringify(st2));
await as(AC, () => q(`SELECT public.set_arrangement_status($1, 'cancelled')`, [arr]));
const st3 = await one(`SELECT s.status AS a, r.status AS r FROM public.client_subscriptions s JOIN public.recurring_invoices r ON r.id = s.recurring_invoice_id WHERE s.id = $1`, [arr]);
ok(st3.a === "cancelled" && st3.r === "cancelled", "cancelling an arrangement cancels its schedule", JSON.stringify(st3));
const arrAgain = await fails(() => as(AC, () => q(`SELECT public.set_arrangement_status($1, 'active')`, [arr])));
ok(has(arrAgain, "ARRANGEMENT_ENDED"), "a cancelled arrangement cannot be resumed", arrAgain ?? "");
const arr2 = await insSub(O, { price: 120 });
const empArr = await fails(() => as(E1, () => q(`SELECT public.set_arrangement_status($1, 'paused')`, [arr2])));
ok(has(empArr, "NOT_FOUND"), "an employee cannot change an arrangement", empArr ?? "");
const xArr = await fails(() => as(X, () => q(`SELECT public.set_arrangement_status($1, 'paused')`, [arr2])));
ok(has(xArr, "NOT_FOUND"), "another firm cannot change this firm's arrangement", xArr ?? "");
await as(O, () => q(`SELECT public.set_arrangement_status($1, 'paused')`, [arr2]));
ok((await one(`SELECT status FROM public.client_subscriptions WHERE id = $1`, [arr2])).status === "paused", "an arrangement without a schedule can be paused");
const arrAudit = await one(`SELECT count(*) AS c FROM public.audit_logs WHERE entity_id = $1 AND action = 'arrangement_status_changed'`, [arr]);
ok(n(arrAudit.c) === 3, "arrangement status changes are audited");

// ---------------------------------------------------------------------------
// The books still balance
// ---------------------------------------------------------------------------
const unbalanced = await one(`SELECT count(*) AS c FROM (SELECT journal_entry_id FROM public.journal_entry_lines GROUP BY 1 HAVING sum(debit) <> sum(credit)) x`);
ok(n(unbalanced.c) === 0, "every journal entry balances");
const tb = await one(`SELECT sum(debit) - sum(credit) AS d FROM public.ledger_lines WHERE business_id = $1`, [firmBooks]);
ok(eq(tb.d, 0), "the firm's trial balance is zero");
void I4; void XI; void r100;

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
