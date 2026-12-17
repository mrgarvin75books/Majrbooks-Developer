#!/usr/bin/env node
/**
 * Bank reconciliation (accounting step D) database checks, run against an
 * in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/reconciliation.test.mjs
 *
 * Loads the Supabase stand-in, steps A, B and C, then
 * 20261220100000_bank_reconciliation.sql twice. A client's checking account
 * is reconciled for March and April (acceptance test 8: the difference must be
 * zero), a credit card for March, with locks, undo, adjustments, roles and
 * isolation checked along the way. Expected figures are worked out in the
 * comments.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite({ parsers: { 1082: (v) => v } });  // dates as YYYY-MM-DD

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
]) await db.exec(mig(f));

const notBefore = await fails(async () => {
  const fresh = new PGlite();
  await fresh.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
  await fresh.exec(mig("20261220100000_bank_reconciliation.sql"));
});
ok(has(notBefore, "install 20261217100000_client_books.sql first"), "step D refuses to install before step A", notBefore ?? "");

const stepD = mig("20261220100000_bank_reconciliation.sql");
await db.exec(stepD);
await db.exec(stepD);
ok(true, "step D migration runs twice without error");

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
// Client books with a checking account, savings and a credit card
// ---------------------------------------------------------------------------
const books1 = (await as(O, () => one(`SELECT public.ensure_client_books('${C1}') AS id`))).id;
const books2 = (await as(O, () => one(`SELECT public.ensure_client_books('${C2}') AS id`))).id;
const books9 = (await as(X, () => one(`SELECT public.ensure_client_books('${C9}') AS id`))).id;
const acct = async (biz, name) => (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = $1 AND name = $2`, [biz, name]))?.id;
const A = {};
for (const name of ["Office Expenses", "Sales Revenue", "Owner Draws", "Supplies", "Equipment", "Loans Payable", "Bank Fees"]) {
  A[name] = await acct(books1, name);
}
if (!A["Bank Fees"]) {
  A["Bank Fees"] = (await as(AC, () => one(`INSERT INTO public.chart_of_accounts (business_id, name, account_type, detail_type, account_class, action_type)
    VALUES ('${books1}', 'Bank Fees', 'Expense', 'Bank charges', 'expense', 'register') RETURNING id`))).id;
}
const checking = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Chase Checking', 'checking', 'Chase', '1234', 1000.00, '2026-01-01') AS id`))).id;
const savings = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Chase Savings', 'savings') AS id`))).id;
const card = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Amex', 'credit_card') AS id`))).id;
const checking2 = (await as(AC, () => one(`SELECT public.add_bank_account('${books2}', 'Bob Checking', 'checking') AS id`))).id;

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

// Checking: opening 1000 (Jan 1), then in March
//   office -200, sales +1000, draw -300, transfer -100 (bank lines)
//   truck -500 (cheque, clears in April), loan +2000 (deposited Mar 31, clears in April)
//   a duplicate -70 that is voided (not bank activity)
// Register at Mar 31: 1000 - 200 + 1000 - 300 - 100 - 500 + 2000 = 2900
// March statement: 1000 - 200 + 1000 - 300 - 100 = 1400
const lOffice = await bankLine("2026-03-01", "OFFICE DEPOT #123", 200, "out");
await approve(lOffice, A["Supplies"]);
const lSales = await bankLine("2026-03-02", "STRIPE PAYOUT", 1000, "in");
await approve(lSales, A["Sales Revenue"]);
const lDraw = await bankLine("2026-03-04", "ATM WITHDRAWAL", 300, "out");
await approve(lDraw, A["Owner Draws"]);
const lTransfer = await bankLine("2026-03-05", "TRANSFER TO SAVINGS", 100, "out");
await approve(lTransfer, savings);
const truck = await journal("2026-03-15", "Truck purchase (cheque 101)", [[A["Equipment"], 500, 0], [checking, 0, 500]]);
const loan = await journal("2026-03-31", "Bank loan", [[checking, 2000, 0], [A["Loans Payable"], 0, 2000]]);
const dup = await journal("2026-03-10", "Supplies entered twice", [[A["Supplies"], 70, 0], [checking, 0, 70]]);
await as(AC, () => q(`SELECT public.void_journal_entry('${dup}', 'duplicate')`));
// Card: a 50 charge in March.
await journal("2026-03-03", "Supplies on the card", [[A["Supplies"], 50, 0], [card, 0, 50]]);

const summary = (uid, id) => as(uid, () => one(`SELECT * FROM public.reconciliation_summary($1)`, [id]));
const lines = (uid, id) => as(uid, () => q(`SELECT * FROM public.reconciliation_lines($1)`, [id]));
const tick = (uid, id, ids, cleared = true) => as(uid, () => one(
  `SELECT public.set_reconciliation_lines($1, $2::uuid[], $3) AS n`, [id, ids, cleared]));
const start = (uid, biz, account, end, bal, begin = null) => as(uid, async () => (await one(
  `SELECT public.start_reconciliation($1, $2, $3, $4, $5) AS id`, [biz, account, end, bal, begin])).id);
const complete = (uid, id, reason = null, account = null) => as(uid, () => one(
  `SELECT public.complete_reconciliation($1, $2, $3) AS id`, [id, reason, account]));
const lineOf = (rows, entryId) => rows.find((r) => r.entry_id === entryId);
const entryOfBankLine = async (id) => (await one(`SELECT journal_entry_id FROM public.client_statement_transactions WHERE id = $1`, [id])).journal_entry_id;

// ---------------------------------------------------------------------------
// Accounts list
// ---------------------------------------------------------------------------
let accts = await as(E1, () => q(`SELECT * FROM public.reconciliation_accounts('${books1}')`));
const accChecking = accts.find((a) => a.account_id === checking);
ok(accts.length === 5 && [checking, savings, card].every((id) => accts.some((a) => a.account_id === id))
   && accts.some((a) => a.account_name === "Cash on Hand") && accts.some((a) => a.account_name === "Credit Cards Payable"),
  "reconcilable accounts are the bank, cash and credit card accounts", JSON.stringify(accts.map((a) => a.account_name)));
ok(eq(accChecking.register_balance, 2900) && accChecking.last_reconciled_date === null && accChecking.uncleared_count === 7,
  "checking shows a register balance of 2900, never reconciled, 7 transactions to clear (the voided pair is left out)",
  JSON.stringify(accChecking));
ok(eq(accts.find((a) => a.account_id === card).register_balance, 50), "the credit card shows 50 owed (credits add for a card)");

// ---------------------------------------------------------------------------
// March reconciliation of checking (acceptance test 8)
// ---------------------------------------------------------------------------
let e = await as(E1, () => fails(() => start(E1, books1, checking, "2026-03-31", 1400)));
ok(has(e, "NOT_FOUND"), "an employee with read-only access cannot start a reconciliation", e ?? "accepted");
e = await fails(() => start(AC, books1, A["Supplies"], "2026-03-31", 1400));
ok(has(e, "INVALID_ACCOUNT"), "an expense account cannot be reconciled", e ?? "accepted");
e = await fails(() => start(AC, books1, checking, "2026-03-31", 1400.005));
ok(has(e, "INVALID_AMOUNT"), "a statement balance with fractions of a cent is refused", e ?? "accepted");
e = await fails(() => start(AC, books1, checking2, "2026-03-31", 0));
ok(has(e, "NOT_FOUND"), "an account from other books cannot be reconciled in these books", e ?? "accepted");

const mar = await start(AC, books1, checking, "2026-03-31", 1400, "2026-03-01");
e = await fails(() => start(AC, books1, checking, "2026-04-30", 2900));
ok(has(e, "RECONCILIATION_OPEN"), "only one reconciliation per account can be open", e ?? "accepted");

let s = await summary(AC, mar);
ok(eq(s.statement_beginning_balance, 0) && eq(s.cleared_balance, 0) && eq(s.difference, 1400) && s.status === "in_progress",
  "first reconciliation starts at 0 with a difference of 1400", JSON.stringify(s));
let ls = await lines(AC, mar);
ok(ls.length === 7 && !ls.some((l) => l.entry_id === dup) && ls.every((l) => !l.cleared),
  "the worksheet lists the 7 transactions up to Mar 31, none ticked, without the voided duplicate", JSON.stringify(ls.map((l) => l.memo)));
const opening = ls.find((l) => l.source_type === "opening_balance");
ok(opening && eq(opening.amount, 1000), "the opening balance is a line to clear, +1000");
ok(eq(lineOf(ls, truck).amount, -500) && eq(lineOf(ls, loan).amount, 2000), "payments are negative and deposits positive");

// The duplicate's lines cannot be ticked.
const dupLine = (await one(`SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = '${dup}' AND account_id = '${checking}'`)).id;
const dupMirror = (await one(`SELECT l.id FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
  WHERE e.reverses_entry_id = '${dup}' AND l.account_id = '${checking}'`)).id;
e = await fails(() => tick(AC, mar, [dupLine]));
ok(has(e, "INVALID_LINE"), "a voided entry's line cannot be cleared", e ?? "accepted");
e = await fails(() => tick(AC, mar, [dupMirror]));
ok(has(e, "INVALID_LINE"), "the entry that voids it cannot be cleared either", e ?? "accepted");
const savingsLine = (await one(`SELECT id FROM public.journal_entry_lines WHERE account_id = '${savings}' LIMIT 1`)).id;
e = await fails(() => tick(AC, mar, [savingsLine]));
ok(has(e, "INVALID_LINE"), "a line from another account cannot be cleared", e ?? "accepted");
e = await fails(() => tick(E1, mar, [opening.line_id]));
ok(has(e, "NOT_FOUND"), "a read-only employee cannot tick lines", e ?? "accepted");

const byMemo = {};
for (const id of [lOffice, lSales, lDraw, lTransfer]) byMemo[id] = lineOf(ls, await entryOfBankLine(id)).line_id;
// Tick everything but the draw: 0 + 1000 - 200 + 1000 - 100 = 1700; difference 1400 - 1700 = -300
let r = await tick(AC, mar, [opening.line_id, byMemo[lOffice], byMemo[lSales], byMemo[lTransfer], byMemo[lTransfer]]);
ok(r.n === 4, "ticking 4 lines (one sent twice) clears 4", JSON.stringify(r));
s = await summary(AC, mar);
ok(eq(s.cleared_balance, 1700) && eq(s.difference, -300) && eq(s.cleared_increases, 2000) && eq(s.cleared_decreases, 300) && s.cleared_count === 4,
  "with the draw missing the cleared balance is 1700 and the difference -300", JSON.stringify(s));

e = await fails(() => complete(AC, mar));
ok(has(e, "DIFFERENCE_NOT_ZERO") && e.includes("-300.00"), "completing with a difference of -300 is refused", e ?? "accepted");
ok((await one(`SELECT status FROM public.bank_reconciliations WHERE id = '${mar}'`)).status === "in_progress",
  "the refused reconciliation stays in progress");

// The browser cannot write to the tables directly.
e = await as(AC, () => fails(() => q(`INSERT INTO public.reconciliation_cleared_lines (reconciliation_id, journal_line_id, business_id)
  VALUES ('${mar}', '${byMemo[lDraw]}', '${books1}')`)));
ok(e !== null, "inserting cleared lines directly is refused", e ?? "accepted");
e = await as(AC, () => fails(() => q(`UPDATE public.bank_reconciliations SET status = 'reconciled', completed_at = now() WHERE id = '${mar}'`)));
const st = (await one(`SELECT status FROM public.bank_reconciliations WHERE id = '${mar}'`)).status;
ok(e !== null && st === "in_progress", "marking a reconciliation complete directly is refused", e ?? st);

await tick(AC, mar, [byMemo[lDraw]]);
s = await summary(AC, mar);
ok(eq(s.cleared_balance, 1400) && eq(s.difference, 0), "after ticking the draw the difference is 0.00", JSON.stringify(s));
// Untick and tick again: same answer.
await tick(AC, mar, [byMemo[lDraw]], false);
ok(eq((await summary(AC, mar)).difference, -300), "unticking brings the difference back to -300");
await tick(AC, mar, [byMemo[lDraw]]);

r = await complete(AC, mar);
s = await summary(E1, mar);
ok(s.status === "reconciled" && eq(s.difference, 0) && s.adjustment_entry_id === null && s.completed_by === AC && s.completed_by_name === "Cal Accountant",
  "March reconciles with a difference of 0.00, no adjustment, completed by the accountant", JSON.stringify(s));
ok(eq(s.register_balance, 2900) && eq(s.uncleared_increases, 2000) && eq(s.uncleared_decreases, 500) && s.uncleared_count === 2
   && eq(n(s.cleared_balance) + n(s.uncleared_increases) - n(s.uncleared_decreases), s.register_balance),
  "register 2900 = cleared 1400 + deposit in transit 2000 - outstanding cheque 500", JSON.stringify(s));
let audit = await q(`SELECT action, details FROM public.audit_logs WHERE entity_id = '${mar}' ORDER BY created_at`);
ok(audit.map((a) => a.action).join() === "reconciliation_started,reconciliation_completed"
   && eq(audit[1].details.statement_ending_balance, 1400) && audit[1].details.cleared_lines === 5,
  "starting and completing are in the audit log", JSON.stringify(audit.map((a) => a.action)));

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------
e = await as(AC, () => fails(() => q(`SELECT public.unapprove_bank_line('${lOffice}', 'wrong')`)));
ok(has(e, "RECONCILED"), "a reconciled bank line cannot be unapproved", e ?? "accepted");
e = await as(AC, () => fails(() => q(`SELECT public.recategorize_bank_line('${lOffice}', '${A["Office Expenses"]}', 'office, not supplies')`)));
ok(has(e, "RECONCILED"), "a reconciled bank line cannot be recategorized", e ?? "accepted");
const openingEntry = opening.entry_id;
e = await fails(() => q(`SELECT public._void_entry('${openingEntry}', 'oops')`));
ok(has(e, "RECONCILED"), "a reconciled entry cannot be voided even by the engine itself", e ?? "accepted");
e = await as(AC, () => fails(() => q(`SELECT public.set_reconciliation_lines('${mar}', ARRAY['${truck}']::uuid[], true)`)));
ok(has(e, "RECONCILED"), "a completed reconciliation's lines cannot be changed", e ?? "accepted");
e = await as(AC, () => fails(() => q(`SELECT public.delete_reconciliation('${mar}')`)));
ok(has(e, "RECONCILED"), "a completed reconciliation cannot be deleted", e ?? "accepted");
e = await fails(() => start(AC, books1, checking, "2026-03-31", 1400));
ok(has(e, "INVALID_PERIOD"), "a new statement must end after Mar 31", e ?? "accepted");

// ---------------------------------------------------------------------------
// April: bank fee, documented adjustment, undo
// ---------------------------------------------------------------------------
// April statement: 1400 + 2000 (loan) - 500 (truck) - 15 (fee) = 2885
const fee = await journal("2026-04-10", "April bank fee", [[A["Bank Fees"], 15, 0], [checking, 0, 15]]);
const mayPay = await journal("2026-05-05", "Card payment", [[card, 30, 0], [checking, 0, 30]]);
const apr = await start(AC, books1, checking, "2026-04-30", 2885);
s = await summary(AC, apr);
ok(eq(s.statement_beginning_balance, 1400) && eq(s.difference, 1485) && s.period_start === "2026-04-01",
  "April starts from March's ending balance 1400 and the day after", JSON.stringify(s));
ls = await lines(AC, apr);
ok(ls.length === 3 && [truck, loan, fee].every((id) => lineOf(ls, id)) && !lineOf(ls, mayPay),
  "April lists the outstanding cheque, the deposit in transit and the fee, not May's payment", JSON.stringify(ls.map((l) => l.memo)));
const mayLine = (await one(`SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = '${mayPay}' AND account_id = '${checking}'`)).id;
e = await fails(() => tick(AC, apr, [mayLine]));
ok(has(e, "INVALID_LINE"), "a transaction dated after the statement cannot be cleared", e ?? "accepted");
e = await fails(() => tick(AC, apr, [opening.line_id]));
ok(has(e, "INVALID_LINE"), "a line reconciled in March cannot be cleared again", e ?? "accepted");

// Tick the truck, then void it while April is open: the tick goes away.
await tick(AC, apr, [lineOf(ls, truck).line_id]);
const truckDated = await journal("2026-04-02", "placeholder", [[A["Equipment"], 1, 0], [checking, 0, 1]]);
await as(AC, () => q(`SELECT public.void_journal_entry('${truckDated}', 'placeholder')`));
ok((await summary(AC, apr)).cleared_count === 1, "voiding an unrelated entry leaves the tick alone");
const tmp = await journal("2026-04-03", "Temp deposit", [[checking, 9, 0], [A["Sales Revenue"], 0, 9]]);
const tmpLine = lineOf(await lines(AC, apr), tmp).line_id;
await tick(AC, apr, [tmpLine]);
ok((await summary(AC, apr)).cleared_count === 2, "the temporary deposit is ticked");
await as(AC, () => q(`SELECT public.void_journal_entry('${tmp}', 'not real')`));
s = await summary(AC, apr);
ok(s.cleared_count === 1 && !lineOf(await lines(AC, apr), tmp), "voiding a ticked entry in an open reconciliation unticks it and drops it from the list",
  JSON.stringify(s));

await tick(AC, apr, [lineOf(ls, loan).line_id, lineOf(ls, fee).line_id]);
ok(eq((await summary(AC, apr)).difference, 0), "April ties at 2885 with all three ticked");

// The statement actually says 2880: a 5.00 difference nobody can find.
e = await as(E1, () => fails(() => q(`SELECT public.update_reconciliation('${apr}', '2026-04-30', 2880)`)));
ok(has(e, "NOT_FOUND"), "a read-only employee cannot change the statement", e ?? "accepted");
await as(AC, () => q(`SELECT public.update_reconciliation('${apr}', '2026-04-30', 2880, '2026-04-01')`));
s = await summary(AC, apr);
ok(eq(s.difference, -5), "with the statement at 2880 the difference is -5.00", JSON.stringify(s));
e = await fails(() => complete(AC, apr, "   "));
ok(has(e, "DIFFERENCE_NOT_ZERO"), "a blank reason does not allow an adjustment", e ?? "accepted");

// Locked period: posting the adjustment fails and nothing is left behind.
await as(AC, () => q(`SELECT public.set_lock_date('${books1}', '2026-04-30')`));
e = await fails(() => complete(AC, apr, "Unexplained bank difference"));
ok(has(e, "PERIOD_LOCKED"), "an adjustment cannot be posted into a closed period", e ?? "accepted");
ok((await one(`SELECT status FROM public.bank_reconciliations WHERE id = '${apr}'`)).status === "in_progress"
   && !(await acct(books1, "Reconciliation Discrepancies")),
  "the failed completion leaves the reconciliation open and creates no account");
await as(AC, () => q(`SELECT public.set_lock_date('${books1}', NULL, 'reopen for reconciliation test')`));

await complete(AC, apr, "Unexplained bank difference");
s = await summary(AC, apr);
const disc = await acct(books1, "Reconciliation Discrepancies");
const adj = await q(`SELECT account_id, debit, credit FROM public.journal_entry_lines WHERE journal_entry_id = '${s.adjustment_entry_id}' ORDER BY line_no`);
const adjEntry = await one(`SELECT entry_date, source_type, source_id, description FROM public.journal_entries WHERE id = '${s.adjustment_entry_id}'`);
ok(s.status === "reconciled" && eq(s.difference, 0) && s.adjustment_reason === "Unexplained bank difference",
  "April reconciles after a documented adjustment", JSON.stringify(s));
ok(disc && adj.length === 2 && adj[0].account_id === checking && eq(adj[0].credit, 5) && adj[1].account_id === disc && eq(adj[1].debit, 5)
   && adjEntry.entry_date === "2026-04-30" && adjEntry.source_type === "reconciliation" && adjEntry.source_id === apr,
  "the adjustment credits checking 5.00 and debits Reconciliation Discrepancies, dated the statement date", JSON.stringify({ adj, adjEntry }));
ok(eq(s.register_balance, 2880) && s.uncleared_count === 0, "the register now matches the statement: 2880");
audit = await one(`SELECT details FROM public.audit_logs WHERE entity_id = '${apr}' AND action = 'reconciliation_completed'`);
ok(eq(audit.details.adjustment, -5) && audit.details.adjustment_reason === "Unexplained bank difference",
  "the adjustment and its reason are in the audit log", JSON.stringify(audit));
const integrity = await as(AC, () => q(`SELECT * FROM public.report_trial_balance('${books1}', ARRAY['2026-04-30']::date[])`));
ok(integrity.length > 0, "reports still run after the adjustment");

// Undo
e = await as(AC, () => fails(() => q(`SELECT public.undo_reconciliation('${mar}', 'redo March')`)));
ok(has(e, "UNDO_ORDER"), "March cannot be undone while April is reconciled", e ?? "accepted");
e = await as(E1, () => fails(() => q(`SELECT public.undo_reconciliation('${apr}', 'mistake')`)));
ok(has(e, "NOT_FOUND"), "a read-only employee cannot undo a reconciliation", e ?? "accepted");
e = await as(AC, () => fails(() => q(`SELECT public.undo_reconciliation('${apr}', '')`)));
ok(has(e, "REASON_REQUIRED"), "undo needs a reason", e ?? "accepted");
ok((await summary(E1, apr)).can_undo === false && (await summary(AC, apr)).can_undo === true && (await summary(AC, mar)).can_undo === false,
  "can_undo is true only for the latest reconciliation and only for people who keep the books");

await as(A1, () => q(`SELECT public.undo_reconciliation('${apr}', 'Found the 5.00: statement balance was misread')`));
s = await summary(AC, apr);
const adjStatus = (await one(`SELECT status FROM public.journal_entries WHERE id = '${adj.length && (await one(`SELECT details->>'adjustment_entry_id' AS id FROM public.audit_logs WHERE entity_id = '${apr}' AND action = 'reconciliation_completed'`)).id}'`)).status;
ok(s.status === "in_progress" && s.adjustment_entry_id === null && adjStatus === "voided" && eq(s.register_balance, 2885),
  "undo reopens April and voids the adjustment, putting the register back to 2885", JSON.stringify({ s, adjStatus }));
ok(s.cleared_count === 3 && eq(s.difference, -5), "the ticks are kept; the difference is -5 again");
audit = await one(`SELECT user_id, details FROM public.audit_logs WHERE entity_id = '${apr}' AND action = 'reconciliation_undone'`);
ok(audit && audit.user_id === A1 && audit.details.reason.startsWith("Found the 5.00"), "the undo, who did it and why are in the audit log", JSON.stringify(audit));
await as(AC, () => q(`SELECT public.update_reconciliation('${apr}', '2026-04-30', 2885, '2026-04-01')`));
await complete(AC, apr);
s = await summary(AC, apr);
ok(s.status === "reconciled" && eq(s.difference, 0) && s.adjustment_entry_id === null, "April is completed again at 2885 with no adjustment");
accts = await as(AC, () => q(`SELECT * FROM public.reconciliation_accounts('${books1}')`));
const ca = accts.find((a) => a.account_id === checking);
ok(ca.last_reconciled_date === "2026-04-30" && eq(ca.last_statement_balance, 2885) && ca.reconciliations === 2 && ca.uncleared_count === 1
   && eq(ca.register_balance, 2855),
  "checking: reconciled through Apr 30 at 2885, 2 reconciliations, 1 transaction left (May), register 2855 after it", JSON.stringify(ca));

// March's report still shows what was outstanding at the time.
ls = await lines(AC, mar);
ok(ls.length === 7 && ls.filter((l) => l.cleared).length === 5 && !lineOf(ls, truck).cleared && !lineOf(ls, loan).cleared,
  "March's report still lists the cheque and deposit as outstanding at Mar 31", JSON.stringify(ls.map((l) => [l.memo, l.cleared])));

// ---------------------------------------------------------------------------
// Credit card (credits add)
// ---------------------------------------------------------------------------
const cc = await start(AC, books1, card, "2026-03-31", 50);
ls = await lines(AC, cc);
ok(ls.length === 1 && eq(ls[0].amount, 50), "the card charge is +50 on the card's worksheet");
await tick(AC, cc, [ls[0].line_id]);
await complete(AC, cc);
ok((await summary(AC, cc)).status === "reconciled", "the card reconciles at 50 owed");
// May statement says 25 owed; the 30 payment is the only activity: 50 - 30 = 20, so 5 short.
const cc2 = await start(AC, books1, card, "2026-05-31", 25);
ls = await lines(AC, cc2);
await tick(AC, cc2, ls.map((l) => l.line_id));
ok(eq((await summary(AC, cc2)).difference, 5), "May card: 50 - 30 = 20 against a statement of 25, difference 5");
await complete(AC, cc2, "Interest charge not yet entered", A["Bank Fees"]);
const cadj = await q(`SELECT account_id, debit, credit FROM public.journal_entry_lines WHERE journal_entry_id = (SELECT adjustment_entry_id FROM public.bank_reconciliations WHERE id = '${cc2}') ORDER BY line_no`);
ok(cadj[0].account_id === card && eq(cadj[0].credit, 5) && cadj[1].account_id === A["Bank Fees"] && eq(cadj[1].debit, 5),
  "a card adjustment that increases the balance owed credits the card and debits the chosen account", JSON.stringify(cadj));
const svRec = await start(AC, books1, savings, "2026-05-31", 50);  // nothing ticked: difference 50
e = await fails(() => complete(AC, svRec, "x", checking2));
ok(has(e, "INVALID_ACCOUNT"), "an adjustment account from other books is refused", e ?? "accepted");

// ---------------------------------------------------------------------------
// Delete an open reconciliation
// ---------------------------------------------------------------------------
const sv = (await one(`SELECT id FROM public.bank_reconciliations WHERE account_id = '${savings}' AND status = 'in_progress'`)).id;
await tick(AC, sv, (await lines(AC, sv)).map((l) => l.line_id));
await as(AC, () => q(`SELECT public.delete_reconciliation('${sv}')`));
ok(!(await one(`SELECT 1 AS x FROM public.bank_reconciliations WHERE id = '${sv}'`))
   && !(await one(`SELECT 1 AS x FROM public.reconciliation_cleared_lines WHERE reconciliation_id = '${sv}'`)),
  "deleting an open reconciliation removes it and its ticks");

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------
for (const [who, uid] of [["another firm's owner", X], ["an employee not assigned to the client", E2], ["a signed-out caller", null]]) {
  const e1 = await fails(() => summary(uid, mar));
  const e2 = await fails(() => lines(uid, mar));
  const e3 = await as(uid, () => fails(() => q(`SELECT * FROM public.reconciliation_accounts('${books1}')`)));
  const rows = await as(uid, () => q(`SELECT * FROM public.bank_reconciliations`)).catch(() => []);
  const cl = await as(uid, () => q(`SELECT * FROM public.reconciliation_cleared_lines`)).catch(() => []);
  ok(has(e1, "NOT_FOUND") && has(e2, "NOT_FOUND") && has(e3, "NOT_FOUND") && rows.length === 0 && cl.length === 0,
    `${who} cannot see the reconciliations`, JSON.stringify([e1, e2, e3, rows.length, cl.length]));
}
const e9 = await fails(() => start(X, books1, checking, "2026-06-30", 0));
ok(has(e9, "NOT_FOUND"), "another firm cannot start a reconciliation in these books", e9 ?? "accepted");
const e10 = await fails(() => start(O, books9, checking, "2026-06-30", 0));
ok(has(e10, "NOT_FOUND"), "a firm cannot reconcile another firm's client books", e10 ?? "accepted");
ok((await as(E1, () => q(`SELECT * FROM public.bank_reconciliations`))).length === 4,
  "the assigned employee sees the client's reconciliations");
const other = await as(X, () => q(`SELECT * FROM public.reconciliation_accounts('${books9}')`));
ok(other.length === 2 && other.every((a) => a.reconciliations === 0 && a.open_reconciliation_id === null)
   && (await as(X, () => q(`SELECT * FROM public.bank_reconciliations`))).length === 0,
  "another firm sees only its own books' accounts, none reconciled", JSON.stringify(other.map((a) => a.account_name)));

// ---------------------------------------------------------------------------
// Identity: every completed reconciliation ties out from the ledger
// ---------------------------------------------------------------------------
const tie = await q(`
  SELECT r.id, r.statement_ending_balance - r.statement_beginning_balance
         - COALESCE((SELECT sum(l.debit - l.credit) * public._recon_sign(r.account_id)
                     FROM public.reconciliation_cleared_lines c JOIN public.journal_entry_lines l ON l.id = c.journal_line_id
                     WHERE c.reconciliation_id = r.id), 0) AS diff,
         r.statement_beginning_balance - COALESCE((SELECT p.statement_ending_balance FROM public.bank_reconciliations p
            WHERE p.account_id = r.account_id AND p.status = 'reconciled' AND p.period_end < r.period_end
            ORDER BY p.period_end DESC LIMIT 1), 0) AS chain
  FROM public.bank_reconciliations r WHERE r.status = 'reconciled'`);
ok(tie.length === 4 && tie.every((t) => eq(t.diff, 0) && eq(t.chain, 0)),
  "every completed reconciliation ties to zero from its cleared lines and starts where the last one ended", JSON.stringify(tie));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
