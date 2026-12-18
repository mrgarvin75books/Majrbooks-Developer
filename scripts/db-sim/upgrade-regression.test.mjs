#!/usr/bin/env node
/**
 * Upgrade regression (accounting step F, acceptance test 15: "existing MAJR
 * Books data and features remain intact"), run against an in-memory Postgres
 * (PGlite). Nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/upgrade-regression.test.mjs
 *
 * Builds the database as production had it before the accounting work (the
 * Supabase stand-in, client statements, firm workspace), fills it with data
 * of two firms in every table the old screens use, takes a snapshot, then
 * installs every accounting migration in the order production received them
 * (ledger, steps A to E2), each one twice. Then checks that:
 *   - no existing row was lost and no existing value changed, except the
 *     documented invoice status mapping of step E1;
 *   - re-running the migrations adds nothing (no duplicate entries);
 *   - every set of books is balanced and passes the ledger integrity checks;
 *   - the old screens' reads and writes still work, for the right people only;
 *   - old invoices agree with Accounts Receivable.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite({ parsers: { 1082: (v) => v } });

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
// Firm A: owner O, admin A1, accountant AC, employee E1 (assigned to C1).
// Firm B: owner X.
const O = U("0a"), X = U("0b"), A1 = U("01"), AC = U("02"), E1 = U("03");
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
const n = (v) => Number(v);
const eq = (a, b) => Math.abs(n(a) - n(b)) < 0.005;

// ---------------------------------------------------------------------------
// The database before the accounting work
// ---------------------------------------------------------------------------
await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
await db.exec(`
ALTER TABLE public.invoices ADD COLUMN template_id UUID, ADD COLUMN tax_rate_id UUID;
CREATE POLICY "own lines" ON public.invoice_line_items FOR ALL
  USING (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_id AND i.user_id = auth.uid()));
CREATE POLICY "own accounts" ON public.chart_of_accounts FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "own entries" ON public.journal_entries FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "own bank tx" ON public.bank_transactions FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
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
 ('${X}', 'Owner B', 'owner@firm-b.test', 'Firm B Bookkeeping');
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user');
`);
for (const f of [
  "20261107100000_client_statement_transactions.sql",
  "20261110100000_fix_client_statement_owner_trigger.sql",
  "20261212100000_firm_workspace.sql",
]) await db.exec(mig(f));

// Data of two firms in every table the old screens read and write.
await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${A1}', 'admin@firm-a.test', 'Ada', 'Admin', 'admin', now()),
 ('${O}', '${AC}', 'acct@firm-a.test', 'Cal', 'Accountant', 'accountant', now()),
 ('${O}', '${E1}', 'emp1@firm-a.test', 'Eve', 'One', 'employee', now());
INSERT INTO public.clients (id, user_id, client_name, business_name, email, status, assigned_staff_id) VALUES
 ('${C1}', '${O}', 'Alice Smith', 'Alpha Plumbing LLC', 'alice@alpha.test', 'active', '${E1}'),
 ('${C2}', '${O}', 'Bob Jones', NULL, 'bob@jones.test', 'active', NULL),
 ('${C9}', '${X}', 'Carol Other', 'Other Co', 'carol@other.test', 'active', NULL);
INSERT INTO public.client_statement_transactions (client_id, user_id, txn_date, description, amount, direction, type, category, fingerprint) VALUES
 ('${C1}', '${O}', '2026-03-01', 'Customer payment', 1000, 'in', 'income', 'Sales / gross receipts', 'a'),
 ('${C1}', '${O}', '2026-03-04', 'Home Depot', 85.40, 'out', 'expense', 'Supplies', 'b'),
 ('${C2}', '${O}', '2026-03-02', 'Office Depot', 200, 'out', 'expense', 'Office expense', 'c'),
 ('${C9}', '${X}', '2026-03-03', 'Rent', 1500, 'out', 'expense', 'Rent', 'd');
INSERT INTO public.transactions (user_id, amount, type, date, description) VALUES
 ('${O}', 300, 'income', '2026-02-10', 'Work item A'), ('${X}', 50, 'expense', '2026-02-11', 'Work item B');
INSERT INTO public.categories (user_id, name, type) VALUES ('${O}', 'Consulting', 'income');
INSERT INTO public.tax_returns (user_id, client_id, tax_year) VALUES ('${O}', '${C1}', 2025), ('${X}', '${C9}', 2025);
INSERT INTO public.schedule_c_reports (user_id, client_id, tax_year) VALUES ('${O}', '${C2}', 2025);
INSERT INTO public.documents (user_id, client_id) VALUES ('${O}', '${C1}'), ('${X}', '${C9}');
INSERT INTO public.client_bank_accounts (client_id, user_id, institution_name, account_name, account_number_last4, account_type)
VALUES ('${C1}', '${O}', 'Chase', 'Alpha Checking', '1234', 'checking');
INSERT INTO public.transaction_rules (user_id, rule_name, conditions) VALUES ('${O}', 'Amazon is supplies', '{"contains":"AMAZON"}');

-- The firms' own books (QuickBooks-style account types) and a hand-made entry.
INSERT INTO public.chart_of_accounts (id, user_id, name, account_type, detail_type, quickbooks_balance) VALUES
 ('${U("a1")}', '${O}', 'Firm Operating Checking', 'Bank', 'Checking', 4200),
 ('${U("a2")}', '${O}', 'Old Consulting Income', 'Income', 'Service', 0),
 ('${U("a3")}', '${O}', 'Firm Amex', 'Credit Card', 'Credit Card', 0),
 ('${U("a9")}', '${X}', 'B Checking', 'Bank', 'Checking', 900);
INSERT INTO public.journal_entries (id, user_id, entry_number, entry_date, description, status)
VALUES ('${U("e1")}', '${O}', 'JE-0001', '2026-01-05', 'Old manual entry', 'posted');
INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, debit, credit) VALUES
 ('${U("e1")}', '${U("a1")}', 75, 0), ('${U("e1")}', '${U("a2")}', 0, 75);
INSERT INTO public.bank_transactions (user_id, account_id, transaction_date, description, amount, transaction_type, is_reconciled) VALUES
 ('${O}', '${U("a1")}', '2026-01-05', 'Deposit', 75, 'credit', true),
 ('${O}', '${U("a1")}', '2026-01-09', 'Bank fee', 12, 'debit', false),
 ('${X}', '${U("a9")}', '2026-01-07', 'B deposit', 40, 'credit', false);

-- Invoices from before the posting engine: open, partly paid (old way),
-- paid with a payment row, paid the old way with none, cancelled, draft.
INSERT INTO public.invoices (id, user_id, invoice_number, client_name, client_email, amount, subtotal, tax, amount_paid, status, issue_date, due_date) VALUES
 ('${U("f1")}', '${O}', 'INV-1', 'Alpha Plumbing LLC', 'alice@alpha.test', 500, 500, 0, 0, 'pending', '2026-01-10', '2026-02-09'),
 ('${U("f2")}', '${O}', 'INV-2', 'Bob Jones', 'bob@jones.test', 300, 300, 0, 100, 'pending', '2026-01-12', '2026-02-11'),
 ('${U("f3")}', '${O}', 'INV-3', 'Alpha Plumbing LLC', NULL, 200, 200, 0, 200, 'paid', '2026-01-15', '2026-02-14'),
 ('${U("f4")}', '${O}', 'INV-4', 'Walk-in customer', NULL, 250, 250, 0, 0, 'paid', '2026-01-20', '2026-02-19'),
 ('${U("f5")}', '${O}', 'INV-5', 'Bob Jones', NULL, 80, 80, 0, 0, 'cancelled', '2026-01-22', '2026-02-21'),
 ('${U("f6")}', '${O}', 'INV-6', 'Alpha Plumbing LLC', NULL, 90, 90, 0, 0, 'draft', '2026-01-25', '2026-02-24'),
 ('${U("f7")}', '${O}', 'INV-7', 'Bob Jones', NULL, 120, 120, 0, 0, 'overdue', '2025-12-01', '2025-12-31'),
 ('${U("f9")}', '${X}', 'INV-1', 'Carol Other', 'carol@other.test', 700, 700, 0, 0, 'pending', '2026-01-10', '2026-02-09');
INSERT INTO public.invoice_line_items (invoice_id, description, quantity, rate) VALUES
 ('${U("f1")}', 'Monthly bookkeeping', 1, 500), ('${U("f2")}', 'Payroll', 3, 100),
 ('${U("f3")}', 'Cleanup', 2, 100), ('${U("f4")}', 'Consult', 1, 250), ('${U("f5")}', 'Void me', 1, 80),
 ('${U("f6")}', 'Draft work', 1, 90), ('${U("f7")}', 'Late work', 1, 120), ('${U("f9")}', 'Firm B work', 1, 700);
INSERT INTO public.invoice_payments (invoice_id, user_id, payment_date, amount, payment_method) VALUES
 ('${U("f3")}', '${O}', '2026-01-30', 200, 'check');
INSERT INTO public.recurring_invoices (id, user_id, client_name, client_email, frequency, next_run_date, start_date, amount, subtotal, status) VALUES
 ('${U("b1")}', '${O}', 'Alpha Plumbing LLC', 'alice@alpha.test', 'monthly', '2026-02-01', '2026-01-01', 500, 500, 'active'),
 ('${U("b2")}', '${X}', 'Carol Other', NULL, 'quarterly', '2026-04-01', '2026-01-01', 900, 900, 'paused');
INSERT INTO public.recurring_invoice_line_items (recurring_invoice_id, description, rate, quantity) VALUES
 ('${U("b1")}', 'Monthly bookkeeping', 500, 1), ('${U("b2")}', 'Quarterly review', 900, 1);
INSERT INTO public.client_subscriptions (user_id, client_id, plan_name, billing_cycle, price, next_billing_date) VALUES
 ('${O}', '${C1}', 'Bookkeeping Basic', 'monthly', 500, '2026-02-01'),
 ('${X}', '${C9}', 'Tax only', 'yearly', 900, '2026-04-15');
INSERT INTO public.audit_logs (owner_id, user_id, action, entity_type) VALUES ('${O}', '${O}', 'client_created', 'client');
`);

// ---------------------------------------------------------------------------
// Snapshot of every existing row (the columns that exist now)
// ---------------------------------------------------------------------------
const TABLES = [
  "profiles", "team_members", "clients", "client_statement_transactions", "transactions", "categories",
  "tax_returns", "schedule_c_reports", "documents", "client_bank_accounts", "transaction_rules",
  "chart_of_accounts", "journal_entries", "journal_entry_lines", "bank_transactions",
  "invoices", "invoice_line_items", "invoice_payments", "recurring_invoices", "recurring_invoice_line_items",
  "client_subscriptions", "audit_logs",
];
const columnsOf = {};
for (const t of TABLES) {
  columnsOf[t] = (await q(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = $1 AND column_name <> 'updated_at' ORDER BY ordinal_position`, [t]))
    .map((r) => r.column_name);
}
async function snapshot() {
  const out = {};
  for (const t of TABLES) {
    const cols = columnsOf[t].map((c) => `"${c}"`).join(", ");
    const rows = await q(`SELECT ${cols} FROM public.${t}`);
    out[t] = new Map(rows.map((r) => [r.id, r]));
  }
  return out;
}
const before = await snapshot();
const rowsBefore = Object.values(before).reduce((s, m) => s + m.size, 0);
ok(rowsBefore > 50, `pre-upgrade data seeded (${rowsBefore} rows in ${TABLES.length} tables)`);

// ---------------------------------------------------------------------------
// Install every accounting migration in production order, each twice
// ---------------------------------------------------------------------------
// DB_SIM_INSTALLER=1 replays the installer files pasted into production
// (supabase/install) instead of the migrations they were generated from.
const INSTALLERS = process.env.DB_SIM_INSTALLER === "1";
const UPGRADE = INSTALLERS ? [
  "2026-12-17_ledger_and_client_books.sql",
  "2026-12-18_bank_line_posting.sql",
  "2026-12-19_ledger_reports.sql",
  "2026-12-20_bank_reconciliation.sql",
  "2026-12-21_billing.sql",
  "2026-12-22_billing_screens.sql",
] : [
  "20261105100000_phase2_businesses.sql",
  "20261105110000_phase2_ledger_engine.sql",
  "20261106100000_phase1_dashboard_permissions.sql",
  "20261217090000_firm_books_after_ledger.sql",
  "20261217100000_client_books.sql",
  "20261218100000_bank_line_posting.sql",
  "20261219100000_ledger_reports.sql",
  "20261220100000_bank_reconciliation.sql",
  "20261221100000_billing.sql",
  "20261222100000_billing_screens.sql",
];
const upgradeSql = (f) => readFileSync(`${repo}/supabase/${INSTALLERS ? "install" : "migrations"}/${f}`, "utf8");
console.log(`# upgrade from: ${INSTALLERS ? "production installer files" : "migrations"}`);
for (const f of UPGRADE) {
  const err = await fails(() => db.exec(upgradeSql(f)));
  ok(err === null, `installs ${f}`, err ?? "");
}
const counts = async () => one(`SELECT
  (SELECT count(*) FROM public.journal_entries)::int AS entries,
  (SELECT count(*) FROM public.journal_entry_lines)::int AS lines,
  (SELECT count(*) FROM public.businesses)::int AS books,
  (SELECT count(*) FROM public.chart_of_accounts)::int AS accounts,
  (SELECT count(*) FROM public.invoices)::int AS invoices`);
const afterFirst = await counts();
for (const f of UPGRADE) {
  const err = await fails(() => db.exec(upgradeSql(f)));
  ok(err === null, `re-running ${f} is safe`, err ?? "");
}
const afterSecond = await counts();
ok(JSON.stringify(afterFirst) === JSON.stringify(afterSecond),
  "re-running the migrations adds no entries, books, accounts or invoices", `${JSON.stringify(afterFirst)} vs ${JSON.stringify(afterSecond)}`);

// ---------------------------------------------------------------------------
// Existing rows: none lost, none changed (except the documented status mapping)
// ---------------------------------------------------------------------------
const after = await snapshot();
// Step E1 maps the old invoice statuses (plan §5.5): pending/overdue become
// sent, partially_paid or paid by amount paid; cancelled becomes void.
const mappedStatus = (inv) => {
  if (inv.status === "cancelled") return "void";
  if (inv.status === "pending" || inv.status === "overdue") {
    const paid = n(inv.amount_paid ?? 0), amt = n(inv.amount);
    if (paid > 0 && paid < amt) return "partially_paid";
    if (paid >= amt && amt > 0) return "paid";
    return "sent";
  }
  return inv.status;
};
const norm = (v) => (v instanceof Date ? v.toISOString() : v && typeof v === "object" ? JSON.stringify(v) : v === null || v === undefined ? null : String(v));
for (const t of TABLES) {
  const lost = [...before[t].keys()].filter((id) => !after[t].has(id));
  const changed = [];
  for (const [id, row] of before[t]) {
    const now = after[t].get(id);
    if (!now) continue;
    for (const c of columnsOf[t]) {
      const expected = t === "invoices" && c === "status" ? mappedStatus(row) : row[c];
      if (norm(expected) !== norm(now[c])) changed.push(`${id.slice(-2)}.${c}: ${norm(row[c])} -> ${norm(now[c])}`);
    }
  }
  ok(lost.length === 0 && changed.length === 0, `${t}: all ${before[t].size} existing rows kept unchanged`,
    [...lost.map((id) => `lost ${id}`), ...changed].join("; "));
}
const statuses = Object.fromEntries((await q(`SELECT invoice_number || '/' || user_id AS k, status FROM public.invoices`)).map((r) => [r.k, r.status]));
ok(statuses[`INV-1/${O}`] === "sent" && statuses[`INV-2/${O}`] === "partially_paid" && statuses[`INV-5/${O}`] === "void"
  && statuses[`INV-7/${O}`] === "sent" && statuses[`INV-6/${O}`] === "draft" && statuses[`INV-3/${O}`] === "paid",
  "old invoice statuses map as documented", JSON.stringify(statuses));

// ---------------------------------------------------------------------------
// Books after the upgrade
// ---------------------------------------------------------------------------
const firmA = (await one(`SELECT id FROM public.businesses WHERE owner_user_id = '${O}' AND is_default`))?.id;
const firmB = (await one(`SELECT id FROM public.businesses WHERE owner_user_id = '${X}' AND is_default`))?.id;
ok(!!firmA && !!firmB && firmA !== firmB, "each firm has its own books");
const strayBooks = await one(`SELECT count(*)::int AS n FROM public.businesses WHERE owner_user_id IN ('${A1}', '${AC}', '${E1}')`);
ok(strayBooks.n === 0, "no books were created for staff members");
const orphans = await one(`SELECT
  (SELECT count(*) FROM public.chart_of_accounts WHERE business_id IS NULL)::int AS accounts,
  (SELECT count(*) FROM public.journal_entries WHERE business_id IS NULL)::int AS entries,
  (SELECT count(*) FROM public.journal_entry_lines WHERE business_id IS NULL)::int AS lines`);
ok(orphans.accounts === 0 && orphans.entries === 0 && orphans.lines === 0, "every account, entry and line belongs to a set of books", JSON.stringify(orphans));
const crossBooks = await one(`SELECT count(*)::int AS n FROM public.journal_entry_lines l
  JOIN public.journal_entries e ON e.id = l.journal_entry_id JOIN public.chart_of_accounts a ON a.id = l.account_id
  WHERE l.business_id <> e.business_id OR a.business_id <> e.business_id`);
ok(crossBooks.n === 0, "no entry line points at another set of books' account");
const owners = await one(`SELECT count(*)::int AS n FROM public.chart_of_accounts a JOIN public.businesses b ON b.id = a.business_id WHERE a.user_id <> b.owner_user_id`);
ok(owners.n === 0, "every account belongs to the firm that owns its books");
const unbalanced = await q(`SELECT e.id, sum(l.debit) d, sum(l.credit) c FROM public.journal_entries e
  JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id WHERE e.status = 'posted'
  GROUP BY e.id HAVING round(sum(l.debit), 2) <> round(sum(l.credit), 2)`);
ok(unbalanced.length === 0, "every posted entry balances (debits = credits)", JSON.stringify(unbalanced));
for (const [who, uid, books] of [["firm A", O, firmA], ["firm B", X, firmB]]) {
  const integ = await as(uid, () => q(`SELECT * FROM public.ledger_integrity('${books}')`));
  ok(integ.length > 0 && integ.every((r) => r.ok), `${who}'s ledger integrity checks pass`, JSON.stringify(integ.filter((r) => !r.ok)));
}
const oldEntry = await one(`SELECT business_id, status FROM public.journal_entries WHERE id = '${U("e1")}'`);
ok(oldEntry.business_id === firmA && oldEntry.status === "posted", "the old manual entry stays posted in firm A's books");
const firmBank = await one(`SELECT is_bank_account, report_group FROM public.chart_of_accounts WHERE id = '${U("a1")}'`);
const firmCard = await one(`SELECT is_bank_account, report_group FROM public.chart_of_accounts WHERE id = '${U("a3")}'`);
ok(firmBank.is_bank_account && firmBank.report_group === "asset.cash" && firmCard.report_group === "liability.credit_card",
  "the firm's old bank and card accounts are recognised for reports and reconciliation");

// The read-only health check (supabase/install/2026-12-23_health_check.sql).
const health = async () => one(readFileSync(`${repo}/supabase/install/2026-12-23_health_check.sql`, "utf8"));
const h = await health();
const mustBeZero = ["unbalanced_entries", "rows_without_books", "cross_books_lines", "cross_firm_links",
  "bank_lines_in_wrong_books", "duplicate_invoice_numbers", "invoices_posted_twice", "tables_without_rls", "functions_open_to_anon"];
ok(mustBeZero.every((c) => n(h[c]) === 0), "health check: every must-be-0 column is 0 after the upgrade", JSON.stringify(h));
// Findings F-1 and F-2 (docs/STEP-F-REPORT.md), measured on the old data:
// INV-1, 2, 3, 4, 7 of firm A and INV-1 of firm B predate the ledger engine.
ok(n(h.invoices_not_in_ledger) === 6, "health check counts the 6 old invoices that have no ledger entry (F-1)", JSON.stringify(h));
ok(n(h.paid_amounts_without_payments) === 1, "health check counts INV-2, whose $100 paid has no payment record (F-2)");
ok(n(h.paid_without_any_payment) === 1, "health check counts INV-4, marked paid with no payment");

// Old invoices against Accounts Receivable. Aging counts recorded payments:
// INV-1 500 + INV-2 300 (its typed-in $100 is not a payment, F-2) + INV-7 120.
// None of them is in the ledger yet (F-1), so ledger AR is 0 and the whole
// aging shows as the difference. This characterises the old data until a
// backfill is approved (proposal D6); the figures change when it runs.
const arA = await as(O, () => one(`SELECT * FROM public.ar_summary('2026-03-31', NULL)`));
ok(eq(arA.aging_total, 920) && eq(arA.ledger_ar, 0) && eq(arA.other_difference, -920),
  "firm A: aging 920, ledger AR 0, difference = the old invoices not in the ledger", JSON.stringify(arA));
const arB = await as(X, () => one(`SELECT * FROM public.ar_summary('2026-03-31', NULL)`));
ok(eq(arB.aging_total, 700) && eq(arB.other_difference, -700), "firm B: its own invoice only", JSON.stringify(arB));

// ---------------------------------------------------------------------------
// The old screens still read their data, for the right people only
// ---------------------------------------------------------------------------
const visible = async (uid, table, firmOwner) =>
  n((await as(uid, () => one(`SELECT count(*) AS c FROM public.${table} WHERE user_id = '${firmOwner}'`))).c);
const firmTotal = async (table, firmOwner) => n((await one(`SELECT count(*) AS c FROM public.${table} WHERE user_id = '${firmOwner}'`)).c);
for (const t of ["clients", "invoices", "client_statement_transactions", "chart_of_accounts", "journal_entries",
  "bank_transactions", "transactions", "recurring_invoices", "client_subscriptions", "client_bank_accounts"]) {
  const total = await firmTotal(t, O);
  ok(await visible(O, t, O) === total, `firm A owner still sees all ${total} of their ${t}`);
  ok(await visible(X, t, O) === 0, `firm B sees none of firm A's ${t}`);
  ok(await visible(O, t, X) === 0, `firm A sees none of firm B's ${t}`);
}
for (const [who, uid] of [["admin", A1], ["accountant", AC]]) {
  for (const t of ["clients", "invoices", "client_statement_transactions"]) {
    const total = await firmTotal(t, O);
    ok(await visible(uid, t, O) === total, `firm A ${who} sees the firm's ${t} (${total})`);
  }
}
// Employees work only on the clients assigned to them (decision D3).
const empBooks = await as(E1, () => q(`SELECT client_id FROM public.list_my_books() WHERE client_id IS NOT NULL`));
ok(empBooks.every((b) => b.client_id === C1), "the employee's books list holds only their assigned client", JSON.stringify(empBooks));
const empLines = await as(E1, () => q(`SELECT DISTINCT client_id FROM public.client_statement_transactions`));
ok(empLines.every((r) => r.client_id === C1), "the employee sees bank lines of their assigned client only", JSON.stringify(empLines));

// ---------------------------------------------------------------------------
// The old screens still write (decision D2: firm bank screens unchanged)
// ---------------------------------------------------------------------------
const writeErr = await as(O, () => fails(() => db.exec(`
  INSERT INTO public.bank_transactions (user_id, account_id, transaction_date, description, amount, transaction_type)
  VALUES ('${O}', '${U("a1")}', '2026-03-10', 'New deposit', 60, 'credit');
  UPDATE public.bank_transactions SET is_reconciled = true, reconciled_at = now() WHERE description = 'Bank fee';
  INSERT INTO public.transactions (user_id, amount, type, date, description) VALUES ('${O}', 10, 'expense', '2026-03-10', 'New work item');
  INSERT INTO public.clients (user_id, client_name, status) VALUES ('${O}', 'New Client', 'active');
  INSERT INTO public.client_statement_transactions (client_id, user_id, txn_date, description, amount, direction, type, category, fingerprint)
  VALUES ('${C2}', '${O}', '2026-03-11', 'Staples', 15, 'out', 'expense', 'Office expense', 'z');
`)));
ok(writeErr === null, "owner can still add bank transactions, reconcile them, add work items, clients and statement lines", writeErr ?? "");
const crossWrite = await as(X, () => fails(() => db.exec(`
  UPDATE public.bank_transactions SET is_reconciled = true WHERE user_id = '${O}';
  UPDATE public.invoices SET notes = 'hacked' WHERE user_id = '${O}';`)));
const untouched = await one(`SELECT
  (SELECT count(*) FROM public.invoices WHERE notes = 'hacked')::int AS inv,
  (SELECT count(*) FROM public.bank_transactions WHERE user_id = '${O}' AND description = 'New deposit' AND is_reconciled)::int AS bt`);
ok(untouched.inv === 0 && untouched.bt === 0, "firm B cannot change firm A's invoices or bank transactions", crossWrite ?? "");
const legacyCats = await one(`SELECT count(*)::int AS n FROM public.client_statement_transactions WHERE fingerprint = 'z' AND business_id IS NOT NULL`);
const c2books = await one(`SELECT count(*)::int AS n FROM public.businesses WHERE client_id = '${C2}'`);
ok(c2books.n === 0 ? legacyCats.n === 0 : legacyCats.n === 1, "a new statement line joins the client's books only when the client has books");

// An old invoice can still be paid. The engine posts the invoice it had
// missed together with the payment, so this invoice catches up (F-1); the
// typed-in $100 is not carried over (F-2), so $100 still shows as owed.
const payErr = await as(O, () => fails(() => db.exec(`
  INSERT INTO public.invoice_payments (invoice_id, user_id, payment_date, amount, payment_method)
  VALUES ('${U("f2")}', '${O}', '2026-03-15', 200, 'check');`)));
const f2 = await one(`SELECT status, amount_paid FROM public.invoices WHERE id = '${U("f2")}'`);
ok(payErr === null && f2.status === "partially_paid" && eq(f2.amount_paid, 200),
  "paying an old invoice works; amount paid is the recorded payments (F-2)", `${payErr ?? ""} ${JSON.stringify(f2)}`);
const f2entries = await one(`SELECT count(*) FILTER (WHERE source_type = 'invoice')::int AS inv,
  count(*) FILTER (WHERE source_type = 'payment')::int AS pay
  FROM public.journal_entries WHERE status = 'posted' AND reverses_entry_id IS NULL
    AND (source_id = '${U("f2")}' OR source_id IN (SELECT id FROM public.invoice_payments WHERE invoice_id = '${U("f2")}'))`);
ok(f2entries.inv === 1 && f2entries.pay === 1, "the old invoice is posted once, with its payment", JSON.stringify(f2entries));
const arA2 = await as(O, () => one(`SELECT * FROM public.ar_summary('2026-03-31', NULL)`));
ok(eq(arA2.aging_total, 720) && eq(arA2.ledger_ar, 100) && eq(arA2.other_difference, -620),
  "INV-2 now agrees with the ledger; the difference is the other old invoices (500 + 120)", JSON.stringify(arA2));
const h2 = await health();
ok(n(h2.invoices_not_in_ledger) === 5 && mustBeZero.every((c) => n(h2[c]) === 0), "health check after the payment: 5 left, all must-be-0 still 0", JSON.stringify(h2));
// The health check notices real problems: plant each one (triggers off),
// read the check, roll back.
const planted = [
  ["unbalanced_entries", `UPDATE public.journal_entry_lines SET debit = debit + 1 WHERE id = (SELECT l.id FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id WHERE e.status = 'posted' AND l.debit > 0 LIMIT 1)`],
  ["rows_without_books", `UPDATE public.chart_of_accounts SET business_id = NULL WHERE id = '${U("a3")}'`],
  ["cross_books_lines", `UPDATE public.journal_entry_lines SET account_id = (SELECT id FROM public.chart_of_accounts WHERE business_id = '${firmB}' LIMIT 1) WHERE journal_entry_id = '${U("e1")}' AND credit > 0`],
  ["cross_firm_links", `UPDATE public.invoices SET client_id = '${C9}' WHERE id = '${U("f1")}'`],
  ["bank_lines_in_wrong_books", `UPDATE public.client_statement_transactions SET business_id = '${firmA}' WHERE fingerprint = 'a'`],
  ["duplicate_invoice_numbers", `UPDATE public.invoices SET invoice_number = 'INV-1' WHERE id = '${U("f6")}'`],
  ["invoices_posted_twice", `INSERT INTO public.journal_entries (user_id, business_id, entry_number, entry_date, status, source_type, source_id) SELECT user_id, business_id, entry_number || '-dup', entry_date, 'posted', source_type, source_id FROM public.journal_entries WHERE source_type = 'invoice' AND source_id = '${U("f2")}' AND status = 'posted'`],
  ["tables_without_rls", `ALTER TABLE public.invoice_refunds DISABLE ROW LEVEL SECURITY`],
  ["functions_open_to_anon", `GRANT EXECUTE ON FUNCTION public.ar_aging(DATE, UUID) TO anon`],
];
for (const [col, sql] of planted) {
  await db.exec(`BEGIN; SET LOCAL session_replication_role = replica;`);
  let got;
  try { await db.exec(sql); got = await health(); } catch (e) { got = { error: e.message }; }
  await db.exec(`ROLLBACK;`);
  const refused = got?.error && /violates (check|unique) constraint/.test(got.error);
  ok(refused || n(got[col]) > 0, refused ? `${col}: the database refuses it outright (${got.error.match(/"([^"]+)"$/)?.[1]})`
    : `health check flags ${col} when it happens`, JSON.stringify(got));
}
const h3 = await health();
ok(mustBeZero.every((c) => n(h3[c]) === 0), "and reads clean again after each rollback");

const finalUnbalanced = await one(`SELECT count(*)::int AS n FROM (SELECT e.id FROM public.journal_entries e
  JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id WHERE e.status = 'posted'
  GROUP BY e.id HAVING round(sum(l.debit), 2) <> round(sum(l.credit), 2)) x`);
ok(finalUnbalanced.n === 0, "the ledger is still balanced at the end");

console.log(`\n# ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
