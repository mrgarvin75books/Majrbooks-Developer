#!/usr/bin/env node
/**
 * Financial reports (accounting step C) database checks, run against an
 * in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/reports.test.mjs
 *
 * Loads the Supabase stand-in, the migrations step C builds on (A and B), then
 * 20261219100000_ledger_reports.sql twice. Two firms, staff in every role, a
 * client's books filled through bank-line approval and journal entries, and
 * the firm's own books filled by invoices and payments. Every expected figure
 * below is worked out by hand in the comments.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite();

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const O = U("0a"), X = U("0b"), A1 = U("01"), AC = U("02"), E1 = U("03"), E2 = U("04");
const C1 = U("c1"), C2 = U("c2"), C9 = U("c9");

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
// Schema
// ---------------------------------------------------------------------------
await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
await db.exec(`
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
 ('${O}', 'owner@firm-a.test', now()), ('${X}', 'owner@firm-b.test', now()),
 ('${A1}', 'admin@firm-a.test', now()), ('${AC}', 'acct@firm-a.test', now()),
 ('${E1}', 'emp1@firm-a.test', now()), ('${E2}', 'emp2@firm-a.test', now());
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES
 ('${O}', 'Owner A', 'owner@firm-a.test', 'Firm A Bookkeeping'),
 ('${X}', 'Owner B', 'owner@firm-b.test', 'Firm B Bookkeeping');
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
]) await db.exec(mig(f));

const notBefore = await fails(async () => {
  const fresh = new PGlite();
  await fresh.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
  await fresh.exec(mig("20261219100000_ledger_reports.sql"));
});
ok(has(notBefore, "install 20261217100000_client_books.sql first"), "step C refuses to install before step A", notBefore ?? "");

const stepC = mig("20261219100000_ledger_reports.sql");
await db.exec(stepC);
await db.exec(stepC);
ok(true, "step C migration runs twice without error");

await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${A1}', 'admin@firm-a.test', 'Ada', 'Admin', 'admin', now()),
 ('${O}', '${AC}', 'acct@firm-a.test', 'Cal', 'Accountant', 'accountant', now()),
 ('${O}', '${E1}', 'emp1@firm-a.test', 'Eve', 'One', 'employee', now()),
 ('${O}', '${E2}', 'emp2@firm-a.test', 'Eli', 'Two', 'employee', now());
INSERT INTO public.clients (id, user_id, client_name, business_name, status, assigned_staff_id) VALUES
 ('${C1}', '${O}', 'Alice Smith', 'Alpha Plumbing LLC', 'active', '${E1}'),
 ('${C2}', '${O}', 'Bob Jones', NULL, 'active', NULL),
 ('${C9}', '${X}', 'Other firm client', NULL, 'active', NULL);
`);

// ---------------------------------------------------------------------------
// Client books (Alpha Plumbing), fiscal year starting January
// ---------------------------------------------------------------------------
const books1 = (await as(O, () => one(`SELECT public.ensure_client_books('${C1}') AS id`))).id;
const books2 = (await as(O, () => one(`SELECT public.ensure_client_books('${C2}') AS id`))).id;
const books9 = (await as(X, () => one(`SELECT public.ensure_client_books('${C9}') AS id`))).id;
const acct = async (biz, name) => (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = $1 AND name = $2`, [biz, name]))?.id;
const A = {};
for (const name of ["Office Expenses", "Sales Revenue", "Service Revenue", "Owner Draws", "Supplies", "Equipment",
  "Accumulated Depreciation", "Depreciation", "Loans Payable", "Rent", "Accounts Receivable", "Opening Balance Equity"]) {
  A[name] = await acct(books1, name);
}
const checking = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Chase Checking', 'checking', 'Chase', '1234', 1000.00, '2026-01-01') AS id`))).id;
const savings = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Chase Savings', 'savings') AS id`))).id;

let seq = 0;
const bankLine = async (date, desc, amount, dir) => {
  const id = U("5" + (seq++).toString(16));
  await as(AC, () => q(`INSERT INTO public.client_statement_transactions (id, client_id, txn_date, description, amount, direction, type, category, fingerprint, bank_account_id)
    VALUES ($1, '${C1}', $2, $3, $4, $5, 'needs_review', 'Needs review', $6, '${checking}')`, [id, date, desc, amount, dir, "fp" + id]));
  return id;
};
const approve = (id, account) => as(AC, () => q(`SELECT public.approve_bank_lines(ARRAY['${id}']::uuid[], '${account}')`));
const journal = (date, memo, lines, biz = books1) => as(AC, async () => (await one(
  `SELECT public.post_journal_entry($1, $2, $3, NULL, $4::jsonb) AS id`,
  [biz, date, memo, JSON.stringify(lines.map(([account_id, debit, credit]) => ({ account_id, debit, credit })))])).id);

// Bank lines, categorized and approved (acceptance test 2).
const lOffice = await bankLine("2026-03-01", "OFFICE DEPOT #123", 200, "out");
await approve(lOffice, A["Supplies"]);                 // first categorized as Supplies...
const lSales = await bankLine("2026-03-02", "STRIPE PAYOUT", 1000, "in");
await approve(lSales, A["Sales Revenue"]);
const lDraw = await bankLine("2026-03-04", "ATM WITHDRAWAL", 300, "out");
await approve(lDraw, A["Owner Draws"]);
const lTransfer = await bankLine("2026-03-05", "TRANSFER TO SAVINGS", 100, "out");
await approve(lTransfer, savings);

// Journal entries.
await journal("2025-12-15", "December rent (last fiscal year)", [[A["Rent"], 100, 0], [checking, 0, 100]]);
await journal("2026-03-15", "Truck purchase", [[A["Equipment"], 500, 0], [checking, 0, 500]]);
await journal("2026-03-20", "Bank loan", [[checking, 2000, 0], [A["Loans Payable"], 0, 2000]]);
await journal("2026-03-25", "Service invoice entered by hand", [[A["Accounts Receivable"], 400, 0], [A["Service Revenue"], 0, 400]]);
await journal("2026-03-31", "March depreciation", [[A["Depreciation"], 50, 0], [A["Accumulated Depreciation"], 0, 50]]);
const wrong = await journal("2026-03-10", "Supplies entered twice", [[A["Supplies"], 70, 0], [checking, 0, 70]]);
await as(AC, () => q(`SELECT public.void_journal_entry('${wrong}', 'duplicate')`));

const pl = (uid, biz, from, to, basis = null) => as(uid, () => q(
  `SELECT * FROM public.report_profit_loss($1, $2::date[], $3::date[], $4)`, [biz, from, to, basis]));
const sumBy = (rows, col, pred) => rows.filter((r) => r.col === col && pred(r)).reduce((s, r) => s + n(r.amount), 0);
const netIncome = (rows, col = 1) =>
  sumBy(rows, col, (r) => ["income", "other_income"].includes(r.section))
  - sumBy(rows, col, (r) => ["cogs", "expense", "other_expense"].includes(r.section));
const amt = (rows, name, col = 1) => n(rows.find((r) => r.col === col && r.account_name === name)?.amount ?? 0);

// P&L picks up the categorized expense, then follows a recategorization.
let r = await pl(AC, books1, ["2026-03-01"], ["2026-03-31"]);
ok(amt(r, "Supplies") === 200 && amt(r, "Office Expenses") === 0, "an approved expense shows on the P&L under its category", JSON.stringify(r));
await as(AC, () => q(`SELECT public.recategorize_bank_line('${lOffice}', '${A["Office Expenses"]}', 'it was office supplies')`));
r = await pl(AC, books1, ["2026-03-01"], ["2026-03-31"]);
// March: income 1000 sales + 400 service = 1400; expenses 200 office + 50 depreciation = 250; net 1150.
// The voided $70 supplies entry and its void net to 0, so Supplies drops off.
ok(amt(r, "Office Expenses") === 200 && !r.some((x) => x.account_name === "Supplies"),
  "recategorizing moves the expense on the P&L; the voided duplicate nets to nothing", JSON.stringify(r.map((x) => [x.account_name, x.amount])));
ok(netIncome(r) === 1150, "March net income is 1,400 income - 250 expenses = 1,150", String(netIncome(r)));
const sec = Object.fromEntries(r.map((x) => [x.account_name, [x.section, x.report_group, x.group_label]]));
ok(sec["Sales Revenue"][1] === "income.sales" && sec["Service Revenue"][1] === "income.service" && sec["Depreciation"][0] === "expense"
  && sec["Office Expenses"][2] === "Office Expenses", "rows carry the brief's P&L lines", JSON.stringify(sec));

// Comparison and monthly columns.
r = await pl(AC, books1, ["2026-03-01", "2026-02-01"], ["2026-03-31", "2026-02-28"]);
ok(r.filter((x) => x.col === 2).every((x) => n(x.amount) === 0) && r.filter((x) => x.col === 2).length === r.filter((x) => x.col === 1).length,
  "a comparison column has a row for every account, 0 when nothing happened");
r = await pl(AC, books1, ["2026-01-01", "2026-02-01", "2026-03-01"], ["2026-01-31", "2026-02-28", "2026-03-31"]);
ok(netIncome(r, 1) === 0 && netIncome(r, 2) === 0 && netIncome(r, 3) === 1150, "monthly columns split the year by month");
r = await pl(AC, books1, ["2025-01-01", "2026-01-01"], ["2025-12-31", "2026-12-31"]);
ok(netIncome(r, 1) === -100 && netIncome(r, 2) === 1150, "previous year column: last year's rent only");

// Balance Sheet as of 31 March.
const bs = (uid, biz, asOf, basis = null) => as(uid, () => q(
  `SELECT * FROM public.report_balance_sheet($1, $2::date[], $3)`, [biz, asOf, basis]));
r = await bs(AC, books1, ["2026-03-31"]);
const bsAmt = (rows, name, col = 1) => n(rows.find((x) => x.col === col && x.account_name === name)?.amount ?? 0);
const oob = (rows, col = 1) => n(rows.find((x) => x.col === col && x.kind === "check").amount);
const total = (rows, section, col = 1) => rows.filter((x) => x.col === col && x.section === section).reduce((s, x) => s + n(x.amount), 0);
// Checking: 1000 opening - 100 rent - 200 office + 1000 sales - 300 draw - 100 transfer - 500 truck + 2000 loan = 2800.
ok(bsAmt(r, "Chase Checking") === 2800 && bsAmt(r, "Chase Savings") === 100, "bank balances: checking 2,800, savings 100",
  JSON.stringify([bsAmt(r, "Chase Checking"), bsAmt(r, "Chase Savings")]));
ok(bsAmt(r, "Accumulated Depreciation") === -50 && bsAmt(r, "Equipment") === 500 && bsAmt(r, "Accounts Receivable") === 400,
  "equipment 500, accumulated depreciation -50, receivable 400");
ok(total(r, "asset") === 3750 && total(r, "liability") === 2000, "assets 3,750; liabilities 2,000");
ok(bsAmt(r, "Net income from prior years") === -100 && bsAmt(r, "Current year earnings") === 1150 && bsAmt(r, "Owner Draws") === -300
  && bsAmt(r, "Opening Balance Equity") === 1000, "equity: opening 1,000, draws -300, prior years -100, current year 1,150");
ok(total(r, "equity") === 1750 && oob(r) === 0, "assets = liabilities + equity (3,750 = 2,000 + 1,750), out of balance 0 (acceptance 9)");

// Fiscal year starting April: December's rent becomes this fiscal year's.
await db.exec(`UPDATE public.businesses SET fiscal_year_start_month = 4 WHERE id = '${books1}'`);
r = await bs(AC, books1, ["2026-03-31"]);
ok(bsAmt(r, "Net income from prior years") === 0 && bsAmt(r, "Current year earnings") === 1050 && oob(r) === 0,
  "with an April fiscal year, prior-year earnings are 0 and current year 1,050; still balances");
await db.exec(`UPDATE public.businesses SET fiscal_year_start_month = 1 WHERE id = '${books1}'`);

// Several as-of dates.
r = await bs(AC, books1, ["2026-03-31", "2025-12-31"]);
ok(bsAmt(r, "Chase Checking", 2) === -100 && oob(r, 2) === 0 && bsAmt(r, "Current year earnings", 2) === -100,
  "a comparison as-of date has its own balances and balances too");

// Cash Flow, March.
const cf = (uid, biz, from, to, basis = null) => as(uid, () => q(
  `SELECT * FROM public.report_cash_flow($1, $2::date[], $3::date[], $4)`, [biz, from, to, basis]));
r = await cf(AC, books1, ["2026-03-01"], ["2026-03-31"]);
const cfv = (rows, key, col = 1) => n(rows.find((x) => x.col === col && x.line_key === key).amount);
ok(cfv(r, "operating.customers") === 1000 && cfv(r, "operating.vendors") === -200, "operating: 1,000 from customers, 200 to vendors (void nets out)",
  JSON.stringify(r.filter((x) => n(x.amount) !== 0).map((x) => [x.line_key, x.amount])));
ok(cfv(r, "investing.equipment_purchases") === -500 && cfv(r, "financing.loan_proceeds") === 2000 && cfv(r, "financing.owner_distributions") === -300,
  "investing: truck -500; financing: loan +2,000, draw -300");
ok(cfv(r, "summary.beginning") === 900 && cfv(r, "summary.net_change") === 2000 && cfv(r, "summary.ending") === 2900,
  "beginning cash 900 + net change 2,000 = ending 2,900 (transfer to savings is not a cash flow)");
ok(cfv(r, "summary.ledger_ending") === 2900 && cfv(r, "summary.difference") === 0, "the statement reconciles to the change in cash (acceptance 10)");
ok(r.filter((x) => x.col === 1 && x.section !== "summary").length === 12, "every line of the brief's cash flow statement is returned");
r = await cf(AC, books1, ["2026-01-01"], ["2026-01-31"]);
ok(cfv(r, "financing.owner_contributions") === 1000 && cfv(r, "summary.beginning") === -100 && cfv(r, "summary.difference") === 0,
  "January: the opening balance shows as an owner contribution");

// Trial balance.
const tb = (uid, biz, asOf, basis = null) => as(uid, () => q(
  `SELECT * FROM public.report_trial_balance($1, $2::date[], $3)`, [biz, asOf, basis]));
r = await tb(AC, books1, ["2026-03-31"]);
const tbD = r.reduce((s, x) => s + n(x.debit), 0), tbC = r.reduce((s, x) => s + n(x.credit), 0);
ok(eq(tbD, tbC) && tbD > 0, "trial balance: total debits = total credits", `${tbD} / ${tbC}`);
const rentRow = r.find((x) => x.account_name === "Rent"), prior = r.find((x) => x.kind === "computed");
ok(!rentRow && n(prior?.debit) === 100, "last year's rent rolls into a prior-years row, not this year's Rent", JSON.stringify(prior));

// General ledger.
const gl = (uid, biz, from, to, basis = null, accounts = null, search = null) => as(uid, () => q(
  `SELECT * FROM public.report_general_ledger($1, $2, $3, $4, $5::uuid[], $6)`, [biz, from, to, basis, accounts, search]));
r = await gl(AC, books1, "2026-03-01", "2026-03-31");
const chk = r.filter((x) => x.account_id === checking);
ok(chk[0].row_kind === "opening" && n(chk[0].balance) === 900, "checking opens March at 900");
ok(n(chk[chk.length - 1].balance) === 2800, "and its running balance ends at 2,800", JSON.stringify(chk.map((x) => x.balance)));
const ledgerCount = (await one(`SELECT count(*)::int AS c FROM public.ledger_lines WHERE business_id = '${books1}'
  AND entry_date BETWEEN '2026-03-01' AND '2026-03-31'`)).c;
ok(r.filter((x) => x.row_kind === "line").length === ledgerCount, "the general ledger lists every posted line of the period, voids included (acceptance 11)",
  `${r.filter((x) => x.row_kind === "line").length} vs ${ledgerCount}`);
const glD = r.reduce((s, x) => s + n(x.debit ?? 0), 0), glC = r.reduce((s, x) => s + n(x.credit ?? 0), 0);
ok(eq(glD, glC), "its debits equal its credits");
ok(r.some((x) => x.source_type === "bank_line" && x.source_id === lSales), "each line points at the transaction it came from");
r = await gl(AC, books1, "2026-03-01", "2026-03-31", null, [checking], "truck");
// Before the truck: 900 - 200 + 1000 - 300 - 100 - 70 + 70 = 1,300; after it 800.
ok(r.length === 2 && r[1].memo === "Truck purchase" && n(r[1].balance) === 800,
  "search narrows the lines; the running balance still counts the lines in between", JSON.stringify(r.map((x) => [x.memo, x.balance])));
const opex = await gl(AC, books1, "2026-03-01", "2026-03-31", null, [A["Rent"]]);
ok(opex.length === 0, "income and expense accounts open each fiscal year at zero (last year's rent is not carried in)");

// Cash basis on the client's books: only the hand-entered receivable differs from nothing; it is kept and footnoted.
r = await pl(AC, books1, ["2026-03-01"], ["2026-03-31"], "cash");
ok(netIncome(r) === 1150, "cash basis keeps manual receivable entries as posted");
const notes = await as(AC, () => one(`SELECT * FROM public.report_basis_notes('${books1}', '2026-03-01', '2026-03-31')`));
ok(notes.arap_entries_as_posted === 1 && notes.payments_without_invoice === 0, "and the footnote counts that one entry", JSON.stringify(notes));

// ---------------------------------------------------------------------------
// Firm books: invoices and payments, cash vs accrual (acceptance 7)
// ---------------------------------------------------------------------------
const firm = (await one(`SELECT id FROM public.businesses WHERE owner_user_id = '${O}' AND is_default`)).id;
const invoice = async (num, amount, tax, date) => (await one(`INSERT INTO public.invoices (user_id, invoice_number, client_name, amount, tax, status, issue_date, due_date)
  VALUES ('${O}', $1, 'Acme Co', $2, $3, 'pending', $4, $4::date + 30) RETURNING id`, [num, amount, tax, date])).id;
const payment = async (inv, amount, date) => (await one(`INSERT INTO public.invoice_payments (invoice_id, user_id, amount, payment_date)
  VALUES ($1, '${O}', $2, $3) RETURNING id`, [inv, amount, date])).id;

// INV-1: 1,100 (1,000 sales + 100 tax) on 10 Feb; paid 550 on 5 Mar and 330 on 10 Apr.
const inv1 = await invoice("INV-1", 1100, 100, "2026-02-10");
await payment(inv1, 550, "2026-03-05");
await payment(inv1, 330, "2026-04-10");

r = await pl(O, firm, ["2026-02-01", "2026-03-01", "2026-04-01"], ["2026-02-28", "2026-03-31", "2026-04-30"], "accrual");
ok(netIncome(r, 1) === 1000 && netIncome(r, 2) === 0 && netIncome(r, 3) === 0, "accrual: the invoice's 1,000 sales is income in February");
r = await pl(O, firm, ["2026-02-01", "2026-03-01", "2026-04-01"], ["2026-02-28", "2026-03-31", "2026-04-30"], "cash");
ok(netIncome(r, 1) === 0 && netIncome(r, 2) === 500 && netIncome(r, 3) === 300,
  "cash: income follows the payments (550 x 1000/1100 = 500 in March, 330 x 1000/1100 = 300 in April)",
  JSON.stringify([netIncome(r, 1), netIncome(r, 2), netIncome(r, 3)]));
r = await pl(O, firm, ["2026-01-01"], ["2026-12-31"]);
ok(netIncome(r) === 1000, "with no basis given the books' method (accrual) is used");
await db.exec(`UPDATE public.businesses SET accounting_method = 'cash' WHERE id = '${firm}'`);
r = await pl(O, firm, ["2026-01-01"], ["2026-12-31"]);
ok(netIncome(r) === 800, "books set to cash basis report cash by default");
await db.exec(`UPDATE public.businesses SET accounting_method = 'accrual' WHERE id = '${firm}'`);

let fb = await bs(O, firm, ["2026-04-30"], "accrual");
ok(bsAmt(fb, "Accounts Receivable") === 220 && bsAmt(fb, "Undeposited Funds") === 880 && bsAmt(fb, "Sales Tax Payable") === 100
  && bsAmt(fb, "Current year earnings") === 1000 && oob(fb) === 0, "accrual balance sheet: receivable 220, tax 100, earnings 1,000; balances",
  JSON.stringify(fb.map((x) => [x.account_name, x.amount])));
fb = await bs(O, firm, ["2026-04-30"], "cash");
ok(!fb.some((x) => x.account_name === "Accounts Receivable") && bsAmt(fb, "Undeposited Funds") === 880 && bsAmt(fb, "Sales Tax Payable") === 80
  && bsAmt(fb, "Current year earnings") === 800 && oob(fb) === 0, "cash balance sheet: no receivable, tax on what was paid (80), earnings 800; balances",
  JSON.stringify(fb.map((x) => [x.account_name, x.amount])));
let ftb = await tb(O, firm, ["2026-04-30"], "cash");
ok(eq(ftb.reduce((s, x) => s + n(x.debit), 0), ftb.reduce((s, x) => s + n(x.credit), 0)), "cash-basis trial balance balances");

// Rounding: INV-2 2.00 with 1.00 tax; a 0.01 payment splits 0.005 / 0.005 and must still total 0.01.
const inv2 = await invoice("INV-2", 2, 1, "2026-05-01");
const p2 = await payment(inv2, 0.01, "2026-05-02");
let lines = await as(O, () => q(`SELECT * FROM public.report_general_ledger($1, '2026-05-02', '2026-05-02', 'cash')`, [firm]));
let conv = lines.filter((x) => x.converted);
ok(conv.length >= 1 && eq(conv.reduce((s, x) => s + n(x.credit ?? 0) - n(x.debit ?? 0), 0), 0.01),
  "converted lines of a 0.01 payment add up to exactly 0.01", JSON.stringify(conv.map((x) => [x.account_name, x.debit, x.credit])));
ok(lines.every((x) => x.account_name !== "Accounts Receivable"), "the cash-basis ledger has no receivable line for the payment");

// Deleting a payment: its void mirror cancels the cash-basis income too.
await db.exec(`DELETE FROM public.invoice_payments WHERE id = '${p2}'`);
r = await pl(O, firm, ["2026-05-01"], ["2026-05-31"], "cash");
ok(r.every((x) => n(x.amount) === 0), "a deleted payment's income disappears on the cash basis", JSON.stringify(r));
fb = await bs(O, firm, ["2026-05-31"], "cash");
ok(oob(fb) === 0 && !fb.some((x) => x.account_name === "Accounts Receivable" && n(x.amount) !== 0), "and the cash balance sheet still balances");

// A deleted invoice (payments go with it) is still followed through its number.
const inv3 = await invoice("INV-3", 300, 0, "2026-06-01");
await payment(inv3, 300, "2026-06-05");
await db.exec(`DELETE FROM public.invoices WHERE id = '${inv3}'`);
// Payment and its void are both dated 5 June; each is converted through INV-3's (voided) entry.
lines = await as(O, () => q(`SELECT * FROM public.report_general_ledger($1, '2026-06-05', '2026-06-05', 'cash')`, [firm]));
conv = lines.filter((x) => x.row_kind === "line" && x.account_name === "Sales");
ok(conv.length === 2 && conv.every((x) => x.converted) && lines.every((x) => x.account_name !== "Accounts Receivable"),
  "a payment on a deleted invoice is still converted through the invoice's number", JSON.stringify(lines.map((x) => [x.account_name, x.debit, x.credit])));
r = await pl(O, firm, ["2026-06-01"], ["2026-06-30"], "cash");
ok(netIncome(r) === 0, "and the deletion's voids bring June back to zero");
const firmNotes = await as(O, () => one(`SELECT * FROM public.report_basis_notes('${firm}', '2026-01-01', '2026-12-31')`));
ok(firmNotes.payments_without_invoice === 0 && firmNotes.arap_entries_as_posted === 0, "no footnotes for the firm's invoices", JSON.stringify(firmNotes));
fb = await bs(O, firm, ["2026-12-31"], "accrual");
ok(oob(fb) === 0, "the firm's accrual balance sheet balances at year end");
const fcf = await cf(O, firm, ["2026-01-01"], ["2026-12-31"], "cash");
ok(cfv(fcf, "summary.difference") === 0 && cfv(fcf, "summary.net_change") === 0, "payments sitting in Undeposited Funds are not cash yet");

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------
const reportCalls = (biz) => [
  `SELECT * FROM public.report_profit_loss('${biz}', ARRAY['2026-01-01']::date[], ARRAY['2026-12-31']::date[])`,
  `SELECT * FROM public.report_balance_sheet('${biz}', ARRAY['2026-12-31']::date[])`,
  `SELECT * FROM public.report_cash_flow('${biz}', ARRAY['2026-01-01']::date[], ARRAY['2026-12-31']::date[])`,
  `SELECT * FROM public.report_trial_balance('${biz}', ARRAY['2026-12-31']::date[])`,
  `SELECT * FROM public.report_general_ledger('${biz}', '2026-01-01', '2026-12-31')`,
  `SELECT * FROM public.report_context('${biz}')`,
  `SELECT * FROM public.report_basis_notes('${biz}', '2026-01-01', '2026-12-31')`,
];
for (const [who, uid] of [["another firm's owner", X], ["an employee not assigned to the client", E2], ["a signed-out caller", null]]) {
  const errs = [];
  for (const sql of reportCalls(books1)) errs.push(await as(uid, () => fails(() => q(sql))));
  ok(errs.every((e) => has(e, "NOT_FOUND") || has(e, "permission denied")), `${who} can't run any report on the client's books`, JSON.stringify(errs));
}
const xFirm = [];
for (const sql of reportCalls(firm)) xFirm.push(await as(X, () => fails(() => q(sql))));
ok(xFirm.every((e) => has(e, "NOT_FOUND")), "another firm can't run reports on the firm's own books");
for (const [who, uid] of [["the assigned employee", E1], ["an admin", A1], ["the owner", O]]) {
  const errs = [];
  for (const sql of reportCalls(books1)) errs.push(await as(uid, () => fails(() => q(sql))));
  ok(errs.every((e) => e === null), `${who} can run every report on the client's books`, JSON.stringify(errs));
}
r = await pl(X, books9, ["2026-01-01"], ["2026-12-31"]);
ok(r.length === 0, "the other firm's own client books report nothing of ours");
r = await pl(AC, books2, ["2026-01-01"], ["2026-12-31"]);
ok(r.length === 0, "another client's books in the same firm report nothing of Alpha's (no mixing)");
for (const fn of ["_report_lines", "_report_accounts", "_report_basis"]) {
  const e = await as(AC, () => fails(() => q(`SELECT * FROM public.${fn}('${books1}'${fn === "_report_lines" ? ", NULL, '2026-12-31', 'accrual'" : fn === "_report_basis" ? ", NULL" : ""})`)));
  ok(has(e, "permission denied"), `internal ${fn} can't be called from the browser`, e ?? "");
}

const ctx = await as(E1, () => one(`SELECT * FROM public.report_context('${books1}')`));
ok(ctx.firm_name === "Firm A Bookkeeping" && ctx.client_name === "Alpha Plumbing LLC" && ctx.accounting_method === "accrual",
  "report headers get the firm and client names", JSON.stringify(ctx));
const fctx = await as(O, () => one(`SELECT * FROM public.report_context('${firm}')`));
ok(fctx.client_name === null && fctx.firm_name === "Firm A Bookkeeping", "the firm's own books have no client name");

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------
const bad = [
  [`SELECT * FROM public.report_profit_loss('${books1}', ARRAY['2026-03-31']::date[], ARRAY['2026-03-01']::date[])`, "INVALID_PERIOD"],
  [`SELECT * FROM public.report_profit_loss('${books1}', ARRAY['2026-03-01','2026-04-01']::date[], ARRAY['2026-03-31']::date[])`, "INVALID_PERIOD"],
  [`SELECT * FROM public.report_profit_loss('${books1}', NULL, ARRAY['2026-03-31']::date[])`, "INVALID_PERIOD"],
  [`SELECT * FROM public.report_balance_sheet('${books1}', ARRAY[]::date[])`, "INVALID_PERIOD"],
  [`SELECT * FROM public.report_balance_sheet('${books1}', ARRAY['2026-03-31']::date[], 'modified')`, "INVALID_BASIS"],
  [`SELECT * FROM public.report_general_ledger('${books1}', '2026-04-01', '2026-03-01')`, "INVALID_PERIOD"],
  [`SELECT * FROM public.report_balance_sheet('${books1}', (SELECT array_agg(d::date) FROM generate_series('2026-01-01'::date, '2026-02-15', '1 day') d))`, "INVALID_PERIOD"],
];
for (const [sql, code] of bad) {
  const e = await as(AC, () => fails(() => q(sql)));
  ok(has(e, code), `bad input is refused with ${code}`, e ?? "accepted");
}

// ---------------------------------------------------------------------------
// Unclassified account: shown as a validation error, not silently dropped
// ---------------------------------------------------------------------------
await db.exec(`ALTER TABLE public.chart_of_accounts DISABLE TRIGGER USER`);
await db.exec(`UPDATE public.chart_of_accounts SET account_class = NULL, report_group = NULL WHERE id = '${A["Equipment"]}'`);
await db.exec(`ALTER TABLE public.chart_of_accounts ENABLE TRIGGER USER`);
r = await bs(AC, books1, ["2026-03-31"]);
ok(oob(r) === -500 && r.some((x) => x.section === "unclassified" && x.account_name === "Equipment"),
  "an account without a type is listed as unclassified and the balance sheet reports it out of balance", JSON.stringify([oob(r)]));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
