#!/usr/bin/env node
/**
 * Client books (accounting step A) database checks, run against an in-memory
 * Postgres (PGlite). No Docker, no Supabase project, nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/client-books.test.mjs
 *
 * Loads the Supabase stand-in (supabase-stub.sql + ledger-stub.sql), the real
 * migrations this step builds on (businesses, ledger engine, permissions,
 * client statements, firm workspace), then 20261217100000_client_books.sql
 * twice. Two firms, three clients, staff in every role.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite();

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
// Firm A (O) with admin A1, accountant AC, employees E1 (assigned c1) and E2. Firm B (X).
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

// ---------------------------------------------------------------------------
// Schema: stand-in + the real migrations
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
// The data a live database already holds before these migrations: staff,
// clients, imported bank lines, an account, a hand-made journal entry and an
// invoice from before the posting engine.
async function seedProductionData() {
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
INSERT INTO public.client_statement_transactions (client_id, user_id, txn_date, description, amount, direction, type, category, fingerprint) VALUES
 ('${C1}', '${O}', '2026-03-01', 'Customer payment', 1000, 'in', 'income', 'Sales / gross receipts', 'a'),
 ('${C2}', '${O}', '2026-03-02', 'Office Depot', 200, 'out', 'expense', 'Office expense', 'b');
-- An existing firm-books bank account (QuickBooks-style type), before this migration.
INSERT INTO public.chart_of_accounts (user_id, name, account_type, detail_type)
VALUES ('${O}', 'Firm Operating Checking', 'Bank', 'Checking');
`);
  if (!PRODUCTION) return; // a hand-made posted entry can only exist from before the engine
  await db.exec(`
  INSERT INTO public.chart_of_accounts (user_id, name, account_type, detail_type) VALUES ('${O}', 'Old Consulting Income', 'Income', 'Service');
  -- A staff member who used the app on their own before joining the firm.
  INSERT INTO public.chart_of_accounts (user_id, name, account_type, detail_type) VALUES ('${E2}', 'My Old Checking', 'Bank', 'Checking');
  INSERT INTO public.journal_entries (id, user_id, entry_number, entry_date, description, status)
  VALUES ('${U("e1")}', '${O}', 'JE-0001', '2026-01-05', 'Old manual entry', 'posted');
  INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, debit, credit)
  SELECT '${U("e1")}', id, CASE WHEN name = 'Firm Operating Checking' THEN 75 ELSE 0 END,
         CASE WHEN name = 'Firm Operating Checking' THEN 0 ELSE 75 END
  FROM public.chart_of_accounts WHERE name IN ('Firm Operating Checking', 'Old Consulting Income');
  `);
}

// DB_SIM_ORDER=production installs the migrations in the order production
// actually received them: client statements and firm workspace first, the
// phase 2 ledger migrations afterwards (they were never applied there).
const dateOrder = [
  "20261105100000_phase2_businesses.sql",
  "20261105110000_phase2_ledger_engine.sql",
  "20261106100000_phase1_dashboard_permissions.sql",
  "20261107100000_client_statement_transactions.sql",
  "20261110100000_fix_client_statement_owner_trigger.sql",
  "20261212100000_firm_workspace.sql",
  "20261217090000_firm_books_after_ledger.sql",
];
const productionOrder = [
  "20261107100000_client_statement_transactions.sql",
  "20261110100000_fix_client_statement_owner_trigger.sql",
  "20261212100000_firm_workspace.sql",
  "PRODUCTION_DATA",
  "20261105100000_phase2_businesses.sql",
  "20261105110000_phase2_ledger_engine.sql",
  "20261106100000_phase1_dashboard_permissions.sql",
  "20261217090000_firm_books_after_ledger.sql",
];
const PRODUCTION = process.env.DB_SIM_ORDER === "production";
console.log(`# migration order: ${PRODUCTION ? "production" : "by date"}`);
if (PRODUCTION) {
  // Step A must refuse to install, changing nothing, before the ledger exists.
  for (const f of productionOrder.slice(0, 3)) await db.exec(mig(f));
  const err = await fails(() => db.exec(mig("20261217100000_client_books.sql")));
  ok(err?.includes("install these migrations first") && err.includes("phase2_businesses"),
     "client_books refuses to install without the ledger migrations", err ?? "");
  const leftover = await one(`SELECT to_regclass('public.coa_report_groups') AS t`);
  ok(leftover.t === null, "the refused install left nothing behind");
}
for (const f of PRODUCTION ? productionOrder.slice(3) : dateOrder) {
  if (f === "PRODUCTION_DATA") { await seedProductionData(); continue; }
  await db.exec(mig(f));
}

if (!PRODUCTION) await seedProductionData();

const stepA = mig("20261217100000_client_books.sql");
await db.exec(stepA);
await db.exec(stepA);
ok(true, "migration runs twice without error");

const firmBooksA = (await one(`SELECT id FROM public.businesses WHERE owner_user_id = '${O}' AND is_default`)).id;
const firmBooksB = (await one(`SELECT id FROM public.businesses WHERE owner_user_id = '${X}' AND is_default`)).id;

// ---------------------------------------------------------------------------
// Existing data after the ledger migrations (matters most in production order)
// ---------------------------------------------------------------------------
if (PRODUCTION) {
const oldEntry = await one(`SELECT business_id, is_legacy, status FROM public.journal_entries WHERE id = '${U("e1")}'`);
ok(oldEntry?.business_id === firmBooksA && oldEntry.is_legacy && oldEntry.status === "posted",
  "an existing journal entry is kept, flagged legacy, in the firm's books", JSON.stringify(oldEntry));
const oldLines = await one(`SELECT count(*)::int AS n, sum(debit)::numeric AS d, sum(credit)::numeric AS c
  FROM public.journal_entry_lines WHERE journal_entry_id = '${U("e1")}'`);
ok(oldLines.n === 2 && Number(oldLines.d) === 75 && Number(oldLines.c) === 75, "its lines are unchanged", JSON.stringify(oldLines));
const noOrphanAccounts = await one(`SELECT count(*)::int AS n FROM public.chart_of_accounts WHERE business_id IS NULL`);
ok(noOrphanAccounts.n === 0, "every existing account was given books");
}
for (const [who, uid] of [["admin", A1], ["accountant", AC], ["employee", E1], ["employee with old books of their own", E2]]) {
  const cur = await one(`SELECT public.default_business_id('${uid}') AS b`);
  ok(cur.b === firmBooksA, `${who} works in the firm's books, not an empty set of their own`, JSON.stringify(cur));
}
const strayBooks = await one(`SELECT count(*)::int AS n FROM public.businesses WHERE owner_user_id IN ('${A1}', '${AC}', '${E1}')`);
ok(strayBooks.n === 0, "no empty books were created for staff members");
await db.exec(`INSERT INTO public.invoices (id, user_id, invoice_number, client_name, amount, subtotal, status, issue_date, due_date)
  VALUES ('${U("f1")}', '${O}', 'INV-9001', 'Walk-in', 120, 120, 'pending', '2026-02-01', '2026-03-01')`);
const invEntry = await one(`SELECT business_id, status FROM public.journal_entries WHERE source_id = '${U("f1")}'`);
ok(invEntry?.business_id === firmBooksA && invEntry.status === "posted", "a new invoice posts to the firm's books", JSON.stringify(invEntry));
const firmInteg = await as(O, () => q(`SELECT * FROM public.ledger_integrity('${firmBooksA}')`));
ok(firmInteg.length > 0 && firmInteg.every((r) => r.ok), "the firm's ledger integrity checks pass", JSON.stringify(firmInteg));

// ---------------------------------------------------------------------------
// Backfill of existing accounts
// ---------------------------------------------------------------------------
const firmBank = await one(`SELECT is_bank_account, report_group, cash_flow_activity FROM public.chart_of_accounts WHERE name = 'Firm Operating Checking'`);
ok(firmBank.is_bank_account && firmBank.report_group === "asset.cash" && firmBank.cash_flow_activity === "cash",
  "existing firm bank account is recognised as a bank account (cash)", JSON.stringify(firmBank));
const firmAr = await one(`SELECT report_group FROM public.chart_of_accounts WHERE business_id = '${firmBooksA}' AND system_key = 'accounts_receivable'`);
ok(firmAr?.report_group === "asset.receivable", "existing system accounts get their report line");
const firmSales = await one(`SELECT name FROM public.chart_of_accounts WHERE business_id = '${firmBooksA}' AND system_key = 'sales'`);
ok(firmSales?.name === "Sales", "firm's own accounts are not renamed");

// ---------------------------------------------------------------------------
// Creating client books
// ---------------------------------------------------------------------------
const books1 = (await as(O, () => one(`SELECT public.ensure_client_books('${C1}') AS id`))).id;
const books1again = (await as(O, () => one(`SELECT public.ensure_client_books('${C1}') AS id`))).id;
ok(!!books1 && books1 === books1again, "ensure_client_books creates the books once and returns the same id after");
const b1 = await one(`SELECT * FROM public.businesses WHERE id = '${books1}'`);
ok(b1.owner_user_id === O && b1.client_id === C1 && !b1.is_default && b1.name === "Alpha Plumbing LLC",
  "client books belong to the firm, point at the client and use the business name", JSON.stringify(b1));

const templateCount = Number((await one(`SELECT count(*) AS n FROM public.coa_template_accounts WHERE template = 'standard'`)).n);
const coa1 = await q(`SELECT * FROM public.chart_of_accounts WHERE business_id = '${books1}'`);
ok(coa1.length === templateCount, `client books get the standard chart (${templateCount} accounts)`, `got ${coa1.length}`);
ok(coa1.every((a) => a.report_group && a.cash_flow_activity && a.account_class), "every client account has a report line, cash-flow class and type");
ok(coa1.every((a) => a.user_id === O), "every client account is owned by the firm");
const names = new Set(coa1.map((a) => a.name));
const required = ["Sales Revenue", "Service Revenue", "Other Income", "Advertising", "Bank Charges", "Car and Truck Expenses",
  "Contract Labor", "Insurance", "Interest Expense", "Legal and Professional Fees", "Office Expenses", "Rent",
  "Repairs and Maintenance", "Supplies", "Taxes and Licenses", "Travel", "Meals", "Utilities", "Depreciation",
  "Cash on Hand", "Accounts Receivable", "Equipment", "Furniture and Fixtures", "Other Assets", "Accounts Payable",
  "Credit Cards Payable", "Loans Payable", "Other Liabilities", "Owner's Equity", "Owner Contributions", "Owner Draws",
  "Retained Earnings", "Materials", "Direct Labor", "Other Direct Costs", "Accumulated Depreciation", "Inventory"];
const missing = required.filter((n) => !names.has(n));
ok(missing.length === 0, "chart includes every category in the brief", missing.join(", "));
const sys = coa1.filter((a) => a.is_system).map((a) => a.name).sort();
ok(sys.length === 9 && sys.includes("Sales Revenue"), "the 9 system accounts exist; Sales is named Sales Revenue", sys.join(", "));
const nums = coa1.map((a) => a.account_number).filter(Boolean);
ok(new Set(nums).size === nums.length && nums.length === coa1.length, "every client account has a unique number");
const audit = await one(`SELECT count(*) AS n FROM public.audit_logs WHERE business_id = '${books1}' AND action = 'client_books_created'`);
ok(Number(audit.n) === 1, "creating client books is written to the audit log once");

// ---------------------------------------------------------------------------
// Who can open which books (D3 and firm isolation)
// ---------------------------------------------------------------------------
let err = await as(E2, () => fails(() => q(`SELECT public.ensure_client_books('${C1}')`)));
ok(/NOT_FOUND/.test(err ?? ""), "unassigned employee cannot open a client's books", err ?? "");
err = await as(X, () => fails(() => q(`SELECT public.ensure_client_books('${C1}')`)));
ok(/NOT_FOUND/.test(err ?? ""), "another firm cannot open the client's books");
const e1books = await as(E1, () => one(`SELECT public.ensure_client_books('${C1}') AS id`));
ok(e1books.id === books1, "assigned employee can open the client's books");
const books2 = (await as(AC, () => one(`SELECT public.ensure_client_books('${C2}') AS id`))).id;
ok(!!books2 && books2 !== books1, "accountant can create books for an unassigned client");

const roles = {};
for (const [who, id] of [["O", O], ["A1", A1], ["AC", AC], ["E1", E1], ["E2", E2], ["X", X]]) {
  roles[who] = (await as(id, () => one(`SELECT public.business_role('${books1}') AS r`))).r;
}
ok(roles.O === "owner" && roles.A1 === "admin" && roles.AC === "accountant" && roles.E1 === "staff"
   && roles.E2 === null && roles.X === null, "roles in client books follow the firm's permissions", JSON.stringify(roles));

const coaAs = async (id, biz) => (await as(id, () => q(`SELECT id FROM public.chart_of_accounts WHERE business_id = '${biz}'`))).length;
ok(await coaAs(E1, books1) === templateCount, "assigned employee can read the client's chart of accounts");
ok(await coaAs(E2, books1) === 0, "unassigned employee sees none of the client's accounts");
ok(await coaAs(X, books1) === 0, "another firm sees none of the client's accounts");
const xBiz = await as(X, () => q(`SELECT id FROM public.businesses WHERE id IN ('${books1}', '${books2}', '${firmBooksA}')`));
ok(xBiz.length === 0, "another firm cannot even see that the books exist");

const listAs = async (id) => as(id, () => q(`SELECT * FROM public.list_my_books()`));
const lo = await listAs(O);
ok(lo.length === 3 && lo[0].kind === "firm" && lo[0].business_id === firmBooksA
   && lo.filter((r) => r.kind === "client").map((r) => r.client_id).sort().join() === [C1, C2].sort().join(),
  "owner's book list: firm books first, then both clients", JSON.stringify(lo.map((r) => [r.kind, r.name])));
const le1 = await listAs(E1);
ok(le1.length === 2 && le1[1].client_id === C1 && le1[1].role === "staff", "assigned employee lists firm books + their one client");
const le2 = await listAs(E2);
ok(le2.length === 1 && le2[0].kind === "firm", "unassigned employee lists only the firm books");
const lx = await listAs(X);
ok(lx.length === 2 && lx[0].business_id === firmBooksB && lx[1].client_id === C9 && lx[1].business_id === null,
  "other firm lists only its own books and client (no books yet)");

// Client bank lines follow the same rule
const linesAs = async (id) => (await as(id, () => q(`SELECT client_id FROM public.client_statement_transactions`))).map((r) => r.client_id);
ok((await linesAs(E1)).join() === C1, "employee sees bank lines of the assigned client only");
ok((await linesAs(E2)).length === 0, "unassigned employee sees no client bank lines");
ok((await linesAs(AC)).length === 2, "accountant sees every firm client's bank lines");
ok((await linesAs(X)).length === 0, "another firm sees none of them");
err = await as(E2, () => fails(() => q(`INSERT INTO public.client_statement_transactions (client_id, user_id, txn_date, description, amount, direction, type, category, fingerprint)
  VALUES ('${C1}', '${O}', '2026-03-05', 'x', 5, 'out', 'expense', 'Supplies', 'zz')`)));
ok(!!err, "unassigned employee cannot add bank lines to the client");

const dashE2 = await as(E2, () => one(`SELECT public.firm_dashboard(2026) AS d`));
const dashO = await as(O, () => one(`SELECT public.firm_dashboard(2026) AS d`));
ok(Number(dashE2.d.totals.transactions) === 0 && Number(dashO.d.totals.transactions) === 2,
  "firm dashboard figures for an employee only include their assigned clients", JSON.stringify([dashE2.d.totals.transactions, dashO.d.totals.transactions]));

const permsAs = async (id) => (await as(id, () => one(`SELECT public.my_permissions('${books1}') AS p`))).p;
const pAC = await permsAs(AC), pE1 = await permsAs(E1), pX = await permsAs(X);
ok(pAC.includes("journal.create") && pAC.includes("accounts.manage"), "accountant may post and manage accounts in client books");
ok(pE1.join() === "dashboard.view,reports.view", "assigned employee may only view client books", pE1.join());
ok(pX.length === 0, "another firm has no permissions on client books");

// ---------------------------------------------------------------------------
// Bank accounts and posting
// ---------------------------------------------------------------------------
err = await as(E1, () => fails(() => q(`SELECT public.add_bank_account('${books1}', 'Chase Checking', 'checking')`)));
ok(/FORBIDDEN/.test(err ?? ""), "view-only employee cannot add a bank account");

const checking = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Chase Checking', 'checking', 'Chase', '1234', 1500.00, '2026-01-01') AS id`))).id;
const card = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Amex Business', 'credit_card', 'Amex', '9876', 200.00, '2026-01-01') AS id`))).id;
const chk = await one(`SELECT * FROM public.chart_of_accounts WHERE id = '${checking}'`);
const crd = await one(`SELECT * FROM public.chart_of_accounts WHERE id = '${card}'`);
ok(chk.is_bank_account && chk.account_class === "asset" && chk.account_number === "1010" && chk.cash_flow_activity === "cash",
  "checking account is a cash asset numbered 1010", JSON.stringify([chk.account_class, chk.account_number]));
ok(crd.is_bank_account && crd.account_class === "liability" && crd.account_number === "2110" && crd.report_group === "liability.credit_card",
  "credit card is a liability numbered 2110");
const cba = await q(`SELECT * FROM public.client_bank_accounts WHERE client_id = '${C1}' ORDER BY account_name`);
ok(cba.length === 2 && cba.every((r) => r.ledger_account_id) && cba.find((r) => r.account_name === "Chase Checking").account_number_last4 === "1234",
  "client bank-account records are created and linked to the ledger accounts");

const bal = async (biz, to = "2026-12-31") => Object.fromEntries(
  (await as(O, () => q(`SELECT name, balance FROM public.account_balances('${biz}', '${to}')`))).map((r) => [r.name, Number(r.balance)]));
let b = await bal(books1);
ok(b["Chase Checking"] === 1500 && b["Amex Business"] === 200 && b["Opening Balance Equity"] === 1300,
  "opening balances post: checking 1,500 debit, card 200 owed, equity 1,300", JSON.stringify(b));

err = await as(AC, () => fails(() => q(`SELECT public.add_bank_account('${books1}', 'chase checking', 'savings')`)));
ok(/DUPLICATE_ACCOUNT/.test(err ?? ""), "account names are unique within the books");
err = await as(AC, () => fails(() => q(`SELECT public.add_bank_account('${books1}', 'Savings', 'savings', NULL, '12', 0)`)));
ok(/INVALID_INPUT/.test(err ?? ""), "last 4 digits are validated");
err = await as(AC, () => fails(() => q(`SELECT public.add_bank_account('${books1}', 'Savings', 'savings', NULL, NULL, 10.005, '2026-01-01')`)));
ok(/INVALID_AMOUNT/.test(err ?? ""), "opening balance must be whole cents");

const service = (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = '${books1}' AND name = 'Service Revenue'`)).id;
const supplies = (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = '${books1}' AND name = 'Office Expenses'`)).id;
const post = (who, biz, lines, key = null) => as(who, () => q(
  `SELECT public.post_journal_entry($1, '2026-02-01', 'Test', NULL, $2::jsonb, $3) AS id`, [biz, JSON.stringify(lines), key]));
await post(AC, books1, [{ account_id: checking, debit: 2000 }, { account_id: service, credit: 2000 }]);
await post(AC, books1, [{ account_id: supplies, debit: 500 }, { account_id: checking, credit: 500 }]);
b = await bal(books1);
ok(b["Chase Checking"] === 3000 && b["Service Revenue"] === 2000 && b["Office Expenses"] === 500,
  "brief example: $2,000 service revenue and $500 office supplies post as balanced entries", JSON.stringify(b));
err = await fails(() => post(AC, books1, [{ account_id: checking, debit: 100 }, { account_id: service, credit: 90 }]));
ok(/ENTRY_UNBALANCED/.test(err ?? ""), "an unbalanced entry is refused");
err = await fails(() => post(E1, books1, [{ account_id: checking, debit: 1 }, { account_id: service, credit: 1 }]));
ok(!!err, "view-only employee cannot post to client books");
err = await fails(() => post(X, books1, [{ account_id: checking, debit: 1 }, { account_id: service, credit: 1 }]));
ok(!!err, "another firm cannot post to client books");
const books2Cash = (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = '${books2}' AND name = 'Cash on Hand'`)).id;
err = await fails(() => post(AC, books1, [{ account_id: books2Cash, debit: 10 }, { account_id: service, credit: 10 }]));
ok(!!err, "an entry cannot use another client's account");

const integrity = await as(AC, () => q(`SELECT * FROM public.ledger_integrity('${books1}')`));
ok(integrity.every((r) => r.ok), "client ledger integrity checks all pass (trial balance nets to zero)", JSON.stringify(integrity));

// Isolation between sets of books
// The firm's books hold only their own invoice (and, in production order, the old entry).
const firmEntries = await q(`SELECT count(*) AS n FROM public.journal_entries WHERE business_id = '${firmBooksA}'
  AND source_id IS DISTINCT FROM '${U("f1")}' AND id <> '${U("e1")}'`);
const c2Entries = await q(`SELECT count(*) AS n FROM public.journal_entries WHERE business_id = '${books2}'`);
ok(Number(firmEntries[0].n) === 0 && Number(c2Entries[0].n) === 0, "client postings never land in the firm's books or another client's");
const firmCoa = await q(`SELECT count(*) AS n FROM public.chart_of_accounts WHERE business_id = '${firmBooksA}' AND name IN ('Chase Checking', 'Service Revenue')`);
ok(Number(firmCoa[0].n) === 0, "client accounts are not in the firm's chart of accounts");

// ---------------------------------------------------------------------------
// Chart of accounts editing
// ---------------------------------------------------------------------------
const custom = await as(AC, () => q(`INSERT INTO public.chart_of_accounts (user_id, business_id, name, account_type, detail_type, account_class, account_number, report_group)
  VALUES ('${AC}', '${books1}', 'Software Subscriptions', 'Expense', 'Software', 'expense', '6085', 'expense.office') RETURNING user_id, cash_flow_activity`));
ok(custom[0].user_id === O && custom[0].cash_flow_activity === "operating", "custom category: owner forced to the firm, cash-flow class defaulted");
err = await as(AC, () => fails(() => q(`INSERT INTO public.chart_of_accounts (business_id, user_id, name, account_type, detail_type, account_class, report_group)
  VALUES ('${books1}', '${O}', 'Bad', 'Expense', 'x', 'expense', 'income.sales')`)));
ok(/REPORT_GROUP_MISMATCH/.test(err ?? ""), "an expense account cannot roll into an income report line");
err = await as(E1, () => fails(() => q(`INSERT INTO public.chart_of_accounts (business_id, user_id, name, account_type, detail_type)
  VALUES ('${books1}', '${O}', 'From employee', 'Expense', 'x')`)));
ok(!!err, "view-only employee cannot add accounts");
err = await as(AC, () => fails(() => q(`DELETE FROM public.chart_of_accounts WHERE id = '${checking}'`)));
ok(/ACCOUNT_IN_USE/.test(err ?? ""), "an account with postings cannot be deleted");

const added = (await as(O, () => one(`SELECT public.add_template_accounts('${firmBooksA}') AS n`))).n;
const firmSales2 = await one(`SELECT name FROM public.chart_of_accounts WHERE business_id = '${firmBooksA}' AND system_key = 'sales'`);
ok(added > 30 && firmSales2.name === "Sales", "firm books can add the standard accounts without renaming existing ones", `added ${added}`);
const addedAgain = (await as(O, () => one(`SELECT public.add_template_accounts('${firmBooksA}') AS n`))).n;
ok(addedAgain === 0, "adding the standard accounts twice adds nothing the second time");
err = await as(E1, () => fails(() => q(`SELECT public.add_template_accounts('${firmBooksA}')`)));
ok(/FORBIDDEN/.test(err ?? ""), "view-only staff cannot add template accounts");

// ---------------------------------------------------------------------------
// Access follows changes to assignment and staff status
// ---------------------------------------------------------------------------
await db.exec(`UPDATE public.clients SET assigned_staff_id = '${E2}' WHERE id = '${C1}'`);
ok((await as(E1, () => one(`SELECT public.is_business_member('${books1}') AS m`))).m === false, "reassigning a client removes the old employee's access");
ok((await as(E2, () => one(`SELECT public.is_business_member('${books1}') AS m`))).m === true, "and gives it to the new one");
await db.exec(`UPDATE public.team_members SET is_active = false WHERE user_id = '${AC}'`);
ok((await as(AC, () => one(`SELECT public.can_keep_books('${books1}') AS k`))).k === false, "a deactivated accountant loses access to client books");
await db.exec(`UPDATE public.team_members SET is_active = true WHERE user_id = '${AC}'`);

// Custom module permissions (User Permissions screen) still decide
await db.exec(`INSERT INTO public.module_access (team_member_id, module_name, can_view, can_edit)
  SELECT id, 'bookkeeping', true, false FROM public.team_members WHERE user_id = '${AC}'`);
ok((await as(AC, () => one(`SELECT public.business_role('${books1}') AS r`))).r === "staff",
  "an accountant limited to Bookkeeping view on User Permissions is read-only in client books");

// Deleting the client keeps the books (posted history is never destroyed) but staff lose access
await db.exec(`DELETE FROM public.clients WHERE id = '${C2}'`);
ok((await one(`SELECT count(*) AS n FROM public.businesses WHERE id = '${books2}'`)).n == 1, "deleting a client keeps its books");
ok((await as(A1, () => one(`SELECT public.is_business_member('${books2}') AS m`))).m === false, "and firm staff can no longer open them");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
