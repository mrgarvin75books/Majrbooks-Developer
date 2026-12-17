#!/usr/bin/env node
/**
 * Invoicing and billing (accounting step E, part 1) database checks, run
 * against an in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/billing.test.mjs
 *
 * Loads the Supabase stand-in and steps A to D with some invoices written the
 * old way, then 20261221100000_billing.sql (twice). Covers acceptance tests 4
 * (an invoice updates Accounts Receivable), 5 (partial payment balance),
 * 6 (full payment marks it Paid) and 12 (recurring generation without
 * duplicates), plus refunds, voids, numbering, the old screens' writes,
 * arrangements, aging, roles and isolation. Expected figures are worked out
 * in the comments.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite({ parsers: { 1082: (v) => v } });  // dates as YYYY-MM-DD

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const O = U("0a"), X = U("0b"), A1 = U("01"), AC = U("02"), E1 = U("03");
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

// ---------------------------------------------------------------------------
// Invoices written the old way (before this step)
// ---------------------------------------------------------------------------
const L = { pending: U("d1"), cancelled: U("d2"), overdue: U("d3"), paidNoPay: U("d4"), byName: U("d5"), ambiguous: U("d6"), other: U("d7"), dupA: U("d8"), dupB: U("d9") };
await as(O, () => db.exec(`
INSERT INTO public.invoices (id, user_id, invoice_number, client_name, client_email, amount, tax, status, issue_date, due_date) VALUES
 ('${L.pending}',   '${O}', 'INV-7',   'Alice Smith', 'ALICE@alpha.test', 500, 0, 'pending',   '2026-02-01', '2026-03-03'),
 ('${L.cancelled}', '${O}', 'INV-3',   'Alice Smith', NULL,               100, 0, 'cancelled', '2026-02-01', '2026-03-03'),
 ('${L.overdue}',   '${O}', 'OLD-1',   'Alpha Plumbing LLC', NULL,        300, 0, 'overdue',   '2026-01-01', '2026-01-31'),
 ('${L.paidNoPay}', '${O}', 'INV-5',   'Someone Else', NULL,              200, 0, 'paid',      '2026-01-10', '2026-02-09'),
 ('${L.ambiguous}', '${O}', 'INV-6',   'Bob Jones', NULL,                 120, 0, 'draft',     '2026-02-10', '2026-03-12'),
 ('${L.dupA}',      '${O}', 'INV-9',   'Alice Smith', NULL,               10, 0, 'draft',      '2026-02-10', '2026-03-12'),
 ('${L.dupB}',      '${O}', 'INV-9',   'Alice Smith', NULL,               11, 0, 'draft',      '2026-02-10', '2026-03-12');
INSERT INTO public.invoice_payments (invoice_id, user_id, payment_date, amount, payment_method)
VALUES ('${L.overdue}', '${O}', '2026-02-05', 100, 'check');
`));
await as(X, () => db.exec(`
INSERT INTO public.invoices (id, user_id, invoice_number, client_name, amount, status, issue_date, due_date)
VALUES ('${L.other}', '${X}', 'INV-7', 'Other firm client', 900, 'pending', '2026-02-01', '2026-03-03');
`));
const entriesBefore = n((await one(`SELECT count(*) AS c FROM public.journal_entries`)).c);

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------
// DB_SIM_INSTALLER=1 installs the production installer file instead (same
// SQL in one transaction, plus a read-only check at the end).
const stepE = process.env.DB_SIM_INSTALLER
  ? readFileSync(`${repo}/supabase/install/2026-12-21_billing.sql`, "utf8")
  : mig("20261221100000_billing.sql");
const notBefore = await fails(async () => {
  const fresh = new PGlite();
  await fresh.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
  await fresh.exec(stepE);
});
ok(has(notBefore, "install 20261217100000_client_books.sql first"), "step E refuses to install before step A", notBefore ?? "");

const dupErr = await fails(() => db.exec(stepE));
if (process.env.DB_SIM_INSTALLER) await db.exec("ROLLBACK");  // the SQL Editor discards the failed transaction
ok(has(dupErr, "DUPLICATE_INVOICE_NUMBERS") && has(dupErr, "INV-9 (2 invoices)"), "install stops and lists invoice numbers used twice in one firm", dupErr ?? "");
ok(!(await one(`SELECT 1 AS x FROM information_schema.columns WHERE table_name = 'invoices' AND column_name = 'discount'`)), "nothing was changed by the refused install");
await db.exec(`UPDATE public.invoices SET invoice_number = 'INV-9B' WHERE id = '${L.dupB}'`);
await db.exec(stepE);
await db.exec(stepE);
ok(true, "step E migration runs twice without error");

// ---------------------------------------------------------------------------
// Existing invoices after the install
// ---------------------------------------------------------------------------
const inv = (id) => one(`SELECT * FROM public.invoices WHERE id = $1`, [id]);
ok((await inv(L.pending)).status === "sent", "pending becomes sent");
ok((await inv(L.cancelled)).status === "void" && (await inv(L.cancelled)).voided_at, "cancelled becomes void");
ok((await inv(L.overdue)).status === "partially_paid", "overdue with a payment becomes partially paid");
ok((await inv(L.paidNoPay)).status === "paid", "paid without recorded payments stays paid");
ok((await inv(L.other)).status === "sent", "other firm's pending invoice becomes sent");
ok((await inv(L.pending)).client_id === C1, "linked to its client by email (case ignored)");
ok((await inv(L.overdue)).client_id === C1, "linked to its client by business name");
ok((await inv(L.ambiguous)).client_id === null, "two clients called Bob Jones: left unlinked");
ok((await inv(L.paidNoPay)).client_id === null, "no matching client: left unlinked");
ok(n((await one(`SELECT count(*) AS c FROM public.journal_entries`)).c) === entriesBefore, "install posts or voids nothing", `${entriesBefore}`);
const statusRow = await one(`SELECT public.invoice_display_status(status, due_date, amount, amount_paid, '2026-02-15') AS s FROM public.invoices WHERE id = '${L.overdue}'`);
ok(statusRow.s === "overdue", "past due with a balance shows as overdue", statusRow.s);
ok((await one(`SELECT public.invoice_display_status('sent', '2026-03-03', 500, 0, '2026-02-15') AS s`)).s === "sent", "not yet due shows as sent");
ok((await one(`SELECT public.invoice_display_status('paid', '2026-01-01', 500, 500, '2026-02-15') AS s`)).s === "paid", "paid is never overdue");
ok((await one(`SELECT public.invoice_display_status('void', '2026-01-01', 500, 0, '2026-02-15') AS s`)).s === "void", "void is never overdue");

// ---------------------------------------------------------------------------
// Firm books, accounts
// ---------------------------------------------------------------------------
const firmBooks = (await one(`SELECT public.ensure_default_business('${O}') AS id`)).id;
const firmBooksX = (await one(`SELECT public.ensure_default_business('${X}') AS id`)).id;
const sys = async (biz, key) => (await one(`SELECT public._system_account($1, $2) AS id`, [biz, key])).id;
const AR = await sys(firmBooks, "accounts_receivable");
const SALES = await sys(firmBooks, "sales");
const TAX = await sys(firmBooks, "sales_tax_payable");
const UF = await sys(firmBooks, "undeposited_funds");
const consulting = (await as(O, () => one(`INSERT INTO public.chart_of_accounts (business_id, name, account_type, detail_type, account_class, action_type)
  VALUES ('${firmBooks}', 'Consulting Income', 'Income', 'Service income', 'income', 'report') RETURNING id`))).id;
const xIncome = (await as(X, () => one(`INSERT INTO public.chart_of_accounts (business_id, name, account_type, detail_type, account_class, action_type)
  VALUES ('${firmBooksX}', 'B Income', 'Income', 'Service income', 'income', 'report') RETURNING id`))).id;
const bank = (await as(O, () => one(`SELECT public.add_bank_account('${firmBooks}', 'Firm Checking', 'checking') AS id`))).id;
const bal = async (acct, upto = "2099-12-31") => n((await one(
  `SELECT COALESCE(sum(debit - credit), 0) AS b FROM public.ledger_lines WHERE account_id = $1 AND entry_date <= $2`, [acct, upto])).b);
const liveEntry = async (type, id) => (await one(`SELECT public._live_source_entry($1, $2) AS id`, [type, id])).id;
const entryLines = async (entry) => q(`SELECT account_id, debit, credit FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_id`, [entry]);

const nextNum = (await as(O, () => one(`SELECT public.save_invoice(NULL, $1, $2) AS id`, [
  JSON.stringify({ client_id: C2, issue_date: "2026-03-01", status: "draft" }),
  JSON.stringify([{ description: "Setup", quantity: 1, rate: 25 }])]))).id;
ok((await inv(nextNum)).invoice_number === "INV-00010", "numbering continues after the firm's highest INV-n (INV-9)", (await inv(nextNum)).invoice_number);

// ---------------------------------------------------------------------------
// Acceptance 4: an invoice updates Accounts Receivable
// ---------------------------------------------------------------------------
// Lines: 10 hours x $40 = 400 (Sales), monthly fee 350 (Consulting Income)
// subtotal 750, discount 50, taxable 700, tax 8.25% = 57.75, total 757.75
// Revenue 700 split 400:350 -> Consulting 326.67, Sales 373.33
const arBefore = await bal(AR);
const ufBefore = await bal(UF);
const lines4 = [
  { description: "Bookkeeping hours", quantity: 10, rate: 40 },
  { description: "Monthly fee", quantity: 1, rate: 350, income_account_id: consulting },
];
const draft = (await as(O, () => one(`SELECT public.save_invoice(NULL, $1, $2) AS id`, [
  JSON.stringify({ client_id: C1, issue_date: "2026-03-10", due_date: "2026-04-09", discount: 50, tax_rate: 8.25, tax_name: "State", status: "draft", terms: "Net 30" }),
  JSON.stringify(lines4)]))).id;
let d = await inv(draft);
ok(d.status === "draft" && eq(d.subtotal, 750) && eq(d.discount, 50) && eq(d.tax, 57.75) && eq(d.amount, 757.75),
  "totals are worked out by the server (750 - 50 + 57.75 = 757.75)", JSON.stringify([d.subtotal, d.discount, d.tax, d.amount]));
ok(d.client_name === "Alpha Plumbing LLC" && d.client_email === "alice@alpha.test", "client name and email filled from the client");
ok(!(await liveEntry("invoice", draft)) && eq(await bal(AR), arBefore), "a draft is not in the books");
ok(n((await one(`SELECT count(*) AS c FROM public.invoice_line_items WHERE invoice_id = $1`, [draft])).c) === 2, "two lines saved");

await as(O, () => q(`SELECT public.save_invoice($1, $2, $3)`, [draft,
  JSON.stringify({ client_id: C1, issue_date: "2026-03-10", due_date: "2026-04-09", discount: 50, tax_rate: 8.25, tax_name: "State", status: "draft", notes: "edited" }),
  JSON.stringify(lines4)]));
ok((await inv(draft)).notes === "edited" && !(await liveEntry("invoice", draft)), "a draft can be edited and stays out of the books");

await as(O, () => q(`SELECT public.mark_invoice_sent($1)`, [draft]));
d = await inv(draft);
ok(d.status === "sent" && d.sent_at, "sending posts the invoice");
ok(eq(await bal(AR) - arBefore, 757.75), "Accounts Receivable goes up by 757.75", `${await bal(AR) - arBefore}`);
const e4 = await liveEntry("invoice", draft);
const l4 = await entryLines(e4);
const lineOf = (lines, acct) => lines.find((l) => l.account_id === acct) ?? { debit: 0, credit: 0 };
ok(eq(lineOf(l4, AR).debit, 757.75) && eq(lineOf(l4, consulting).credit, 326.67) && eq(lineOf(l4, SALES).credit, 373.33) && eq(lineOf(l4, TAX).credit, 57.75),
  "Dr AR 757.75 / Cr Consulting 326.67 / Cr Sales 373.33 / Cr Sales Tax 57.75", JSON.stringify(l4));
ok((await one(`SELECT entry_date FROM public.journal_entries WHERE id = $1`, [e4])).entry_date === "2026-03-10", "posted on the invoice date");

// Saving again with nothing that affects the books keeps the same entry.
await as(O, () => q(`SELECT public.save_invoice($1, $2, $3)`, [draft,
  JSON.stringify({ client_id: C1, issue_date: "2026-03-10", due_date: "2026-04-15", discount: 50, tax_rate: 8.25, status: "sent", notes: "new due date" }),
  JSON.stringify(lines4)]));
ok((await liveEntry("invoice", draft)) === e4, "changing only the due date or notes does not re-post");
ok(n((await one(`SELECT count(*) AS c FROM public.journal_entries WHERE source_type = 'invoice' AND source_id = $1`, [draft])).c) === 1, "still exactly one entry for the invoice");

// ---------------------------------------------------------------------------
// Acceptance 5 and 6: partial and full payments
// ---------------------------------------------------------------------------
const pay = (invoiceId, amount, date, extra = {}, uid = O) => as(uid, async () => (await one(
  `INSERT INTO public.invoice_payments (invoice_id, user_id, payment_date, amount, payment_method, reference, deposit_account_id)
   VALUES ($1, '${O}', $2, $3, $4, $5, $6) RETURNING id`,
  [invoiceId, date, amount, extra.method ?? "check", extra.reference ?? null, extra.deposit ?? null])).id);

const p1 = await pay(draft, 300, "2026-03-20", { reference: "CHK 1001" });
d = await inv(draft);
ok(d.status === "partially_paid" && eq(d.amount_paid, 300), "partial payment: partially paid", d.status);
ok(eq(n(d.amount) - n(d.amount_paid), 457.75), "balance is 757.75 - 300 = 457.75");
ok(eq(await bal(AR) - arBefore, 457.75), "Accounts Receivable down by the 300 received");
ok(eq(await bal(UF) - ufBefore, 300), "money went to Undeposited Funds (no account chosen)");
ok((await one(`SELECT reference FROM public.journal_entries WHERE id = $1`, [await liveEntry("payment", p1)])).reference === "CHK 1001", "payment entry carries the reference");
ok((await liveEntry("invoice", draft)) === e4, "a payment does not re-post the invoice (no revenue counted twice)");

const over = await fails(() => pay(draft, 457.76, "2026-03-25"));
ok(has(over, "OVERAPPLIED"), "a payment above the balance is refused", over ?? "");
const otherBank = await fails(() => pay(draft, 10, "2026-03-25", { deposit: SALES }));
ok(has(otherBank, "INVALID_ACCOUNT"), "payments can only go to a bank account or Undeposited Funds", otherBank ?? "");

const p2 = await pay(draft, 457.75, "2026-03-28", { deposit: bank, method: "ach" }, AC);
d = await inv(draft);
ok(d.status === "paid" && eq(d.amount_paid, 757.75), "full payment: paid", d.status);
ok(eq(await bal(AR), arBefore), "Accounts Receivable back where it started");
ok(eq(await bal(bank), 457.75), "second payment went into the bank account");
ok(eq((await one(`SELECT sum(credit) AS c FROM public.ledger_lines WHERE account_id IN ($1, $2)`, [SALES, consulting])).c, 700 + 500 + 300 + 200 + 900 * 0),
  "revenue recorded once: the invoices' 700 plus the older invoices' (500 + 300 + 200)");

// Voiding a payment reopens the balance; payments are never deleted.
const delErr = await fails(() => as(O, () => q(`DELETE FROM public.invoice_payments WHERE id = $1`, [p2])));
ok(has(delErr, "PAYMENT_VOID_ONLY"), "payments cannot be deleted", delErr ?? "");
const noReason = await fails(() => as(O, () => q(`SELECT public.void_invoice_payment($1, '')`, [p2])));
ok(has(noReason, "REASON_REQUIRED"), "voiding a payment needs a reason", noReason ?? "");
await as(O, () => q(`SELECT public.void_invoice_payment($1, 'Bounced')`, [p2]));
d = await inv(draft);
ok(d.status === "partially_paid" && eq(d.amount_paid, 300), "voided payment: back to partially paid");
ok(eq(await bal(bank), 0) && eq(await bal(AR) - arBefore, 457.75), "the payment's entry is reversed");
ok((await one(`SELECT voided_at IS NOT NULL AS v, void_reason FROM public.invoice_payments WHERE id = $1`, [p2])).void_reason === "Bounced", "payment kept, marked void with the reason");
const changeVoid = await fails(() => as(O, () => q(`UPDATE public.invoice_payments SET amount = 1 WHERE id = $1`, [p2])));
ok(has(changeVoid, "PAYMENT_VOID"), "a voided payment cannot be changed", changeVoid ?? "");
const p3 = await pay(draft, 457.75, "2026-04-02", { deposit: bank });
ok((await inv(draft)).status === "paid", "paid again with a new payment");

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------
const overRefund = await fails(() => as(O, () => q(`SELECT public.record_invoice_refund($1, '2026-04-05', 800, $2)`, [draft, bank])));
ok(has(overRefund, "OVER_REFUND"), "cannot refund more than was paid", overRefund ?? "");
const refund = (await as(O, () => one(`SELECT public.record_invoice_refund($1, '2026-04-05', 100, NULL, 'check', 'RF-1', 'goodwill', $2) AS id`, [draft, p3]))).id;
d = await inv(draft);
ok(d.status === "partially_paid" && eq(d.amount_paid, 657.75), "refund of 100 reopens the balance: partially paid", `${d.status} ${d.amount_paid}`);
ok(eq(await bal(bank), 357.75), "refund paid from the payment's bank account");
ok(eq(await bal(AR) - arBefore, 100), "Accounts Receivable up 100 again");
const cashARLive = await one(`SELECT COALESCE(sum(debit - credit), 0) AS b FROM public._report_lines($1, NULL, '2099-12-31', 'cash') WHERE account_id = $2`, [firmBooks, AR]);
ok(eq(cashARLive.b, 0), "cash basis: a live refund is not left in Accounts Receivable", cashARLive.b);
const cashRefund = await one(`SELECT COALESCE(sum(debit - credit), 0) AS b FROM public._report_lines($1, '2026-04-05', '2026-04-05', 'cash') WHERE account_id IN ($2, $3, $4)`, [firmBooks, SALES, consulting, TAX]);
ok(eq(cashRefund.b, 100), "cash basis: the refund reduces income and tax that day by 100", cashRefund.b);
await as(O, () => q(`SELECT public.void_invoice_refund($1, 'entered by mistake')`, [refund]));
ok((await inv(draft)).status === "paid" && eq(await bal(bank), 457.75), "voiding the refund restores paid and the bank balance");
const refund2 = (await as(O, () => one(`SELECT public.record_invoice_refund($1, '2026-04-06', 57.75, $2) AS id`, [draft, bank]))).id;
const voidPayRefunded = await fails(() => as(O, () => q(`SELECT public.void_invoice_payment($1, 'x')`, [p1])));
ok(!voidPayRefunded, "a payment can be voided while what is left still covers the refunds", voidPayRefunded ?? "");
d = await inv(draft);
ok(eq(d.amount_paid, 457.75 - 57.75) && d.status === "partially_paid", "paid = 457.75 - 57.75 refunded", `${d.amount_paid}`);
const voidLast = await fails(() => as(O, () => q(`SELECT public.void_invoice_payment($1, 'x')`, [p3])));
ok(has(voidLast, "PAYMENT_REFUNDED"), "the last payment cannot be voided while a refund depends on it", voidLast ?? "");
await as(O, () => q(`SELECT public.void_invoice_refund($1, 'undo')`, [refund2]));

// Cash basis: no Accounts Receivable, refunds and payments become income.
const cashAR = await one(`SELECT COALESCE(sum(debit - credit), 0) AS b FROM public._report_lines($1, NULL, '2099-12-31', 'cash') WHERE account_id = $2`, [firmBooks, AR]);
ok(eq(cashAR.b, 0), "cash basis reports show no Accounts Receivable (refunds converted like payments)", cashAR.b);

// ---------------------------------------------------------------------------
// Voiding invoices, deleting drafts
// ---------------------------------------------------------------------------
const voidPaid = await fails(() => as(O, () => q(`SELECT public.void_invoice($1, 'wrong client')`, [draft])));
ok(has(voidPaid, "INVOICE_HAS_PAYMENTS"), "an invoice with payments cannot be voided", voidPaid ?? "");
const toVoid = (await as(O, () => one(`SELECT public.save_invoice(NULL, $1, $2) AS id`, [
  JSON.stringify({ client_id: C2, issue_date: "2026-03-15", status: "sent" }),
  JSON.stringify([{ description: "Tax prep", quantity: 1, rate: 600 }])]))).id;
const arMid = await bal(AR);
await as(O, () => q(`SELECT public.void_invoice($1, 'duplicate')`, [toVoid]));
ok((await inv(toVoid)).status === "void" && eq(await bal(AR), arMid - 600), "voiding takes it out of Accounts Receivable");
const reopen = await fails(() => as(O, () => q(`UPDATE public.invoices SET status = 'sent' WHERE id = $1`, [toVoid])));
ok(has(reopen, "INVOICE_VOID"), "a void invoice cannot be reopened", reopen ?? "");
const payVoid = await fails(() => pay(toVoid, 10, "2026-03-20"));
ok(has(payVoid, "INVOICE_VOID"), "no payments on a void invoice", payVoid ?? "");
const delPosted = await fails(() => as(O, () => q(`DELETE FROM public.invoices WHERE id = $1`, [draft])));
ok(has(delPosted, "INVOICE_POSTED"), "a sent invoice cannot be deleted", delPosted ?? "");
await as(O, () => q(`DELETE FROM public.invoices WHERE id = $1`, [nextNum]));
ok(!(await inv(nextNum)), "a draft can be deleted");

// Editing a sent invoice's amount re-posts it once.
const edit = (await as(O, () => one(`SELECT public.save_invoice(NULL, $1, $2) AS id`, [
  JSON.stringify({ client_id: C2, issue_date: "2026-03-16", status: "sent" }),
  JSON.stringify([{ description: "Payroll", quantity: 2, rate: 100 }])]))).id;
const eBefore = await liveEntry("invoice", edit);
await as(O, () => q(`SELECT public.save_invoice($1, $2, $3)`, [edit,
  JSON.stringify({ client_id: C2, issue_date: "2026-03-16", status: "draft" }),
  JSON.stringify([{ description: "Payroll", quantity: 3, rate: 100 }])]));
const eAfter = await liveEntry("invoice", edit);
ok(eAfter && eAfter !== eBefore && (await inv(edit)).status === "sent", "editing the amount voids and re-posts; a sent invoice is not taken back to draft");
ok(eq(lineOf(await entryLines(eAfter), AR).debit, 300), "re-posted for the new total, 300");
ok(n((await one(`SELECT count(*) AS c FROM public.journal_entries WHERE source_type = 'invoice' AND source_id = $1 AND status = 'posted' AND reverses_entry_id IS NULL`, [edit])).c) === 1,
  "only one live entry for the invoice");

// ---------------------------------------------------------------------------
// Numbers, duplicates and the old screens' writes
// ---------------------------------------------------------------------------
const dupNum = await fails(() => as(O, () => q(`SELECT public.save_invoice(NULL, $1, $2)`, [
  JSON.stringify({ client_id: C2, invoice_number: "INV-7", status: "draft" }), JSON.stringify([{ description: "x", rate: 1 }])])));
ok(has(dupNum, "DUPLICATE_NUMBER"), "a number already used in the firm is refused", dupNum ?? "");
ok((await inv(L.other)).invoice_number === "INV-7", "the same number in another firm is fine");
const copy = (await as(O, () => one(`SELECT public.duplicate_invoice($1) AS id`, [draft]))).id;
const cp = await inv(copy);
ok(cp.status === "draft" && cp.invoice_number !== d.invoice_number && eq(cp.amount, 757.75) && eq(cp.amount_paid, 0), "duplicate: a new draft with the same lines and totals");
ok(n((await one(`SELECT count(*) AS c FROM public.invoice_line_items WHERE invoice_id = $1 AND income_account_id = $2`, [copy, consulting])).c) === 1, "duplicate keeps each line's income account");

const legacy = (await as(O, () => one(`INSERT INTO public.invoices (user_id, invoice_number, client_name, amount, status, issue_date, due_date)
  VALUES ('${O}', '', 'Walk-in', 80, 'pending', '2026-03-18', '2026-04-17') RETURNING id, invoice_number, status`)));
ok(legacy.status === "sent" && /^INV-\d{5}$/.test(legacy.invoice_number), "old screens: pending is saved as sent with the next number", JSON.stringify(legacy));
ok(eq(lineOf(await entryLines(await liveEntry("invoice", legacy.id)), SALES).credit, 80), "and is posted to Sales");
await as(O, () => q(`INSERT INTO public.invoice_line_items (invoice_id, description, quantity, rate, income_account_id) VALUES ($1, 'Walk-in help', 1, 80, $2)`, [legacy.id, consulting]));
const legLines = await entryLines(await liveEntry("invoice", legacy.id));
ok(eq(lineOf(legLines, consulting).credit, 80) && eq(lineOf(legLines, SALES).credit, 0), "adding a line with an income account re-posts to that account");
const paidNoPay = await fails(() => as(O, () => q(`INSERT INTO public.invoices (user_id, invoice_number, client_name, amount, status, issue_date, due_date)
  VALUES ('${O}', 'X-1', 'Walk-in', 80, 'paid', '2026-03-18', '2026-04-17')`)));
ok(has(paidNoPay, "PAYMENT_REQUIRED"), "an invoice cannot be marked paid without a payment", paidNoPay ?? "");
await as(O, () => q(`UPDATE public.invoices SET notes = 'kept' WHERE id = $1`, [L.paidNoPay]));
ok((await inv(L.paidNoPay)).status === "paid", "older invoices marked paid stay paid when edited");
await as(O, () => q(`UPDATE public.invoices SET status = 'overdue' WHERE id = $1`, [legacy.id]));
ok((await inv(legacy.id)).status === "sent", "old screens writing overdue: stored as sent (overdue is worked out)");

// ---------------------------------------------------------------------------
// Roles and isolation
// ---------------------------------------------------------------------------
const xSees = await as(X, () => q(`SELECT id FROM public.invoices WHERE user_id = '${O}'`));
ok(xSees.length === 0, "another firm sees none of the firm's invoices");
const xSave = await fails(() => as(X, () => q(`SELECT public.save_invoice($1, '{}'::jsonb, '[{"description":"x","rate":1}]'::jsonb)`, [draft])));
ok(has(xSave, "NOT_FOUND"), "another firm cannot edit the firm's invoice", xSave ?? "");
const xClient = await fails(() => as(X, () => q(`SELECT public.save_invoice(NULL, $1, '[{"description":"x","rate":1}]'::jsonb)`, [JSON.stringify({ client_id: C1 })])));
ok(has(xClient, "CROSS_FIRM_REFERENCE"), "another firm cannot bill the firm's client", xClient ?? "");
const xAcct = await fails(() => as(O, () => q(`SELECT public.save_invoice(NULL, $1, $2)`, [JSON.stringify({ client_id: C1 }), JSON.stringify([{ description: "x", rate: 1, income_account_id: xIncome }])])));
ok(has(xAcct, "INVALID_ACCOUNT"), "an income account from another firm's books is refused", xAcct ?? "");
const xPay = await fails(() => as(X, () => q(`INSERT INTO public.invoice_payments (invoice_id, user_id, payment_date, amount) VALUES ($1, '${X}', '2026-03-30', 1)`, [draft])));
ok(xPay !== null, "another firm cannot record a payment on the firm's invoice", xPay ?? "");
const xVoid = await fails(() => as(X, () => q(`SELECT public.void_invoice_payment($1, 'x')`, [p3])));
ok(has(xVoid, "NOT_FOUND"), "another firm cannot void the firm's payment", xVoid ?? "");
const xRefund = await fails(() => as(X, () => q(`SELECT public.record_invoice_refund($1, '2026-04-05', 1)`, [draft])));
ok(has(xRefund, "NOT_FOUND"), "another firm cannot refund the firm's invoice", xRefund ?? "");
const xHist = await fails(() => as(X, () => q(`SELECT * FROM public.invoice_history($1)`, [draft])));
ok(has(xHist, "NOT_FOUND"), "another firm cannot read the invoice history", xHist ?? "");
const xAging = await fails(() => as(X, () => q(`SELECT * FROM public.ar_aging('2026-04-30', '${O}')`)));
ok(has(xAging, "NOT_FOUND"), "another firm cannot read the firm's aging", xAging ?? "");
const xRefunds = await as(X, () => q(`SELECT id FROM public.invoice_refunds`));
ok(xRefunds.length === 0, "another firm sees none of the firm's refunds");
const xNum = await fails(() => as(X, () => q(`SELECT public._next_invoice_number('${O}', NULL)`)));
ok(xNum !== null, "internal numbering cannot be called from the app", xNum ?? "");

// Client portal: linked invoices once sent, never drafts.
const P = U("e9");
await db.exec(`INSERT INTO auth.users (id, email) VALUES ('${P}', 'alice@alpha.test')`);
await db.exec(`UPDATE public.invoices SET client_user_id = '${P}' WHERE id IN ('${draft}', '${copy}')`);
const portal = await as(P, () => q(`SELECT id FROM public.invoices`));
ok(portal.length === 1 && portal[0].id === draft, "a portal client sees their sent invoice but not the draft", JSON.stringify(portal));

const acctSave = await fails(() => as(AC, () => q(`SELECT public.save_invoice(NULL, $1, $2)`, [JSON.stringify({ client_id: C2, status: "draft" }), JSON.stringify([{ description: "By Cal", rate: 50 }])])));
ok(!acctSave, "an accountant can create invoices for the firm", acctSave ?? "");
ok((await as(AC, () => q(`SELECT id FROM public.invoice_line_items WHERE invoice_id = $1`, [draft]))).length === 2, "staff can read invoice lines");
const empSave = await fails(() => as(E1, () => q(`SELECT public.save_invoice($1, $2, $3)`, [draft, JSON.stringify({ client_id: C1 }), JSON.stringify([{ description: "x", rate: 1 }])])));
ok(has(empSave, "NOT_FOUND"), "an employee (view only) cannot edit invoices", empSave ?? "");
const empVoid = await fails(() => as(E1, () => q(`SELECT public.void_invoice($1, 'x')`, [toVoid])));
ok(has(empVoid, "NOT_FOUND"), "an employee cannot void invoices", empVoid ?? "");
ok((await as(E1, () => q(`SELECT * FROM public.ar_aging('2026-04-30', '${O}')`))).length > 0, "an employee can read the aging");

// ---------------------------------------------------------------------------
// History and audit
// ---------------------------------------------------------------------------
const hist = await as(AC, () => q(`SELECT action FROM public.invoice_history($1)`, [draft]));
const acts = hist.map((h) => h.action);
for (const a of ["invoice_created", "invoice_status_changed", "invoice_updated", "payment_recorded", "payment_voided", "refund_recorded", "refund_voided"]) {
  ok(acts.includes(a), `history shows ${a}`, acts.join(","));
}

// ---------------------------------------------------------------------------
// Accounts receivable aging
// ---------------------------------------------------------------------------
// Open on 2026-04-30 (firm A):
//   INV-7 (500, due 03-03): 58 days late -> 31_60
//   OLD-1 (300 - 100, due 01-31): 89 days -> 61_90
//   main invoice (757.75 - (300 voided... ) see below
//   edit invoice 300 due 04-15 -> 15 days -> 1_30
//   legacy walk-in 80 due 04-17 -> 1_30
//   INV-5 "paid" without payments is not open; drafts and void are not open.
const aging = await as(O, () => q(`SELECT * FROM public.ar_aging('2026-04-30')`));
const ag = (num) => aging.find((r) => r.invoice_number === num);
ok(ag("INV-7")?.bucket === "31_60" && eq(ag("INV-7").balance, 500), "INV-7 is 31-60 days late", JSON.stringify(ag("INV-7")));
ok(ag("OLD-1")?.bucket === "61_90" && eq(ag("OLD-1").balance, 200), "OLD-1: 200 left, 61-90 days");
ok(eq(ag(d.invoice_number)?.balance, 300) && ag(d.invoice_number).bucket === "1_30",
  "main invoice: 757.75 - 457.75 (p1 voided) = 300 left, due 04-15", JSON.stringify(ag(d.invoice_number)));
ok(!ag("INV-5") && !ag((await inv(toVoid)).invoice_number) && !ag(cp.invoice_number), "paid-without-payments, void and draft invoices are not in the aging");
ok(!aging.some((r) => r.invoice_number === "INV-7" && r.client_name === "Other firm client"), "no other firm's invoices");
const agingMarch = await as(O, () => q(`SELECT * FROM public.ar_aging('2026-03-25')`));
const mainMarch = agingMarch.find((r) => r.invoice_id === draft);
ok(eq(mainMarch?.balance, 757.75) && mainMarch.bucket === "current", "as of March 25 nothing had been paid (p1 was voided), not yet due", JSON.stringify(mainMarch));
// INV-5 was marked paid before payments were recorded: its 200 is still in
// Accounts Receivable in the ledger, but not owed. It is the only difference.
const totalOpen = aging.reduce((s, r) => s + n(r.balance), 0);
ok(eq(totalOpen + 200, await bal(AR, "2026-04-30")), "aging total + INV-5 (marked paid without a payment) = Accounts Receivable", `${totalOpen} vs ${await bal(AR, "2026-04-30")}`);

// ---------------------------------------------------------------------------
// Acceptance 12: recurring invoices, no duplicates
// ---------------------------------------------------------------------------
const rec = (await as(O, () => one(`INSERT INTO public.recurring_invoices
  (user_id, client_id, client_name, frequency, start_date, next_run_date, amount, subtotal, tax, invoice_number_prefix, due_days)
  VALUES ('${O}', '${C1}', 'Alpha Plumbing LLC', 'monthly', '2026-01-31', '2026-01-31', 350, 350, 0, 'REC', 15) RETURNING id`))).id;
await as(O, () => q(`INSERT INTO public.recurring_invoice_line_items (recurring_invoice_id, description, quantity, rate, income_account_id) VALUES ($1, 'Monthly bookkeeping', 1, 350, $2)`, [rec, consulting]));

const gen1 = await as(O, () => q(`SELECT * FROM public.generate_due_recurring_invoices('2026-04-15', $1)`, [rec]));
ok(gen1.length === 3, "monthly from Jan 31, generated through Apr 15: 3 invoices", `${gen1.length}`);
ok(JSON.stringify(gen1.map((g) => g.period_start)) === JSON.stringify(["2026-01-31", "2026-02-28", "2026-03-31"]), "billing dates stay on the 31st (Feb 28)", JSON.stringify(gen1.map((g) => g.period_start)));
const r1 = await one(`SELECT * FROM public.recurring_invoices WHERE id = $1`, [rec]);
ok(r1.next_run_date === "2026-04-30" && r1.last_run_date === "2026-03-31", "next date Apr 30, last date Mar 31", `${r1.next_run_date} ${r1.last_run_date}`);
const g0 = await inv(gen1[0].invoice_id);
ok(g0.status === "draft" && g0.due_date === "2026-02-15" && /^REC-\d{5}$/.test(g0.invoice_number) && g0.recurring_invoice_id === rec, "generated as a draft (no auto-send), due in 15 days, REC number", JSON.stringify([g0.status, g0.due_date, g0.invoice_number]));
ok(!(await liveEntry("invoice", g0.id)), "draft generated invoices are not posted");

const gen2 = await as(O, () => q(`SELECT * FROM public.generate_due_recurring_invoices('2026-04-15', $1)`, [rec]));
ok(gen2.length === 0, "running again creates nothing");
await as(O, () => q(`UPDATE public.recurring_invoices SET next_run_date = '2026-01-31' WHERE id = $1`, [rec]));
const gen3 = await as(O, () => q(`SELECT * FROM public.generate_due_recurring_invoices('2026-04-15', $1)`, [rec]));
ok(gen3.length === 0, "even with the next date moved back, periods already billed are not billed again");
ok(n((await one(`SELECT count(*) AS c FROM public.invoices WHERE recurring_invoice_id = $1`, [rec])).c) === 3, "still 3 invoices for the schedule");
const runIns = await fails(() => as(O, () => q(`INSERT INTO public.recurring_invoice_runs (recurring_invoice_id, user_id, period_start) VALUES ($1, '${O}', '2026-05-31')`, [rec])));
ok(runIns !== null, "the run log cannot be written from the app", runIns ?? "");
const dupRun = await fails(() => q(`INSERT INTO public.recurring_invoice_runs (recurring_invoice_id, user_id, period_start) VALUES ($1, '${O}', '2026-02-28')`, [rec]));
ok(has(dupRun, "recurring_invoice_runs_period_key"), "the database refuses a second invoice for the same period", dupRun ?? "");

// Auto-send with an end date; the scheduler (no user) runs every firm.
await as(O, () => q(`UPDATE public.recurring_invoices SET auto_send = true, end_date = '2026-05-31' WHERE id = $1`, [rec]));
const sched = await q(`SELECT * FROM public.generate_due_recurring_invoices('2026-06-30', NULL)`);
const mine = sched.filter((g) => g.recurring_invoice_id === rec);
ok(mine.length === 2 && mine.every((g) => g.auto_send), "scheduler: Apr 30 and May 31, flagged to email", JSON.stringify(mine.map((g) => g.period_start)));
ok((await inv(mine[0].invoice_id)).status === "sent" && await liveEntry("invoice", mine[0].invoice_id), "auto-send invoices are sent and posted");
ok(eq(lineOf(await entryLines(await liveEntry("invoice", mine[0].invoice_id)), consulting).credit, 350), "posted to the schedule's income account");
ok((await one(`SELECT status FROM public.recurring_invoices WHERE id = $1`, [rec])).status === "completed", "past the end date the schedule is completed");

// Other frequencies
const dates = async (freq, count, unit, start = "2026-01-15") => (await q(
  `SELECT public.recurring_period_date($1, $2, $3, $4, k) AS d FROM generate_series(0, 3) k`, [start, freq, count, unit])).map((r) => r.d).join(",");
ok(await dates("weekly", 1, null) === "2026-01-15,2026-01-22,2026-01-29,2026-02-05", "weekly dates");
ok(await dates("biweekly", 1, null) === "2026-01-15,2026-01-29,2026-02-12,2026-02-26", "biweekly dates");
ok(await dates("quarterly", 1, null) === "2026-01-15,2026-04-15,2026-07-15,2026-10-15", "quarterly dates");
ok(await dates("yearly", 1, null) === "2026-01-15,2027-01-15,2028-01-15,2029-01-15", "annual dates");
ok(await dates("custom", 10, "day") === "2026-01-15,2026-01-25,2026-02-04,2026-02-14", "custom: every 10 days");
ok(await dates("custom", 2, "month") === "2026-01-15,2026-03-15,2026-05-15,2026-07-15", "custom: every 2 months");
ok((await one(`SELECT public.recurring_next_date('2026-01-31', 'monthly', 1, NULL, '2026-02-28') AS d`)).d === "2026-03-31", "next date after Feb 28 is Mar 31");
const badCustom = await fails(() => as(O, () => q(`INSERT INTO public.recurring_invoices (user_id, client_name, frequency, start_date, next_run_date, amount) VALUES ('${O}', 'x', 'custom', '2026-01-01', '2026-01-01', 1)`)));
ok(badCustom !== null, "custom frequency needs a unit", badCustom ?? "");
const xRec = await fails(() => as(X, () => q(`SELECT * FROM public.generate_due_recurring_invoices('2026-04-15', $1)`, [rec])));
ok(!xRec && (await as(X, () => q(`SELECT * FROM public.generate_due_recurring_invoices('2026-12-31', $1)`, [rec]))).length === 0, "another firm cannot generate the firm's schedule");
const xRecClient = await fails(() => as(X, () => q(`INSERT INTO public.recurring_invoices (user_id, client_id, client_name, frequency, start_date, next_run_date, amount) VALUES ('${X}', '${C1}', 'x', 'monthly', '2026-01-01', '2026-01-01', 1)`)));
ok(has(xRecClient, "CROSS_FIRM_REFERENCE"), "a schedule cannot bill another firm's client", xRecClient ?? "");

// ---------------------------------------------------------------------------
// Service packages and billing arrangements
// ---------------------------------------------------------------------------
const basic = (await as(A1, () => one(`INSERT INTO public.service_packages (user_id, name, description, billing_type, price, billing_cycle, income_account_id)
  VALUES ('${O}', 'Basic', 'Monthly bookkeeping, up to 50 transactions', 'package', 350, 'monthly', '${consulting}') RETURNING id`))).id;
const dupPkg = await fails(() => as(O, () => q(`INSERT INTO public.service_packages (user_id, name, price) VALUES ('${O}', ' basic ', 1)`)));
ok(dupPkg !== null, "package names are unique in the firm", dupPkg ?? "");
const xPkgAcct = await fails(() => as(X, () => q(`INSERT INTO public.service_packages (user_id, name, price, income_account_id) VALUES ('${X}', 'Mine', 1, '${consulting}')`)));
ok(has(xPkgAcct, "INVALID_ACCOUNT"), "a package cannot use another firm's income account", xPkgAcct ?? "");
ok((await as(X, () => q(`SELECT id FROM public.service_packages`))).length === 0, "another firm sees none of the firm's packages");
ok((await as(E1, () => q(`SELECT id FROM public.service_packages`))).length === 1, "staff can see the firm's packages");
const empPkg = await fails(() => as(E1, () => q(`INSERT INTO public.service_packages (user_id, name, price) VALUES ('${O}', 'Emp', 1)`)));
ok(empPkg !== null, "an employee cannot add packages", empPkg ?? "");

const sub = (await as(AC, () => one(`INSERT INTO public.client_subscriptions (user_id, client_id, plan_name, billing_cycle, price, next_billing_date, service_package_id, billing_type)
  VALUES ('${O}', '${C2}', 'Basic', 'monthly', 0, '2026-05-01', '${basic}', 'package') RETURNING id`))).id;
const recFromSub = (await as(AC, () => one(`SELECT public.start_arrangement_billing($1) AS id`, [sub]))).id;
const again = await fails(() => as(AC, () => q(`SELECT public.start_arrangement_billing($1)`, [sub])));
ok(has(again, "ALREADY_BILLING"), "an arrangement is put on a schedule only once", again ?? "");
const genSub = await as(AC, () => q(`SELECT * FROM public.generate_due_recurring_invoices('2026-05-01', $1)`, [recFromSub]));
const subInv = genSub.length === 1 ? await inv(genSub[0].invoice_id) : null;
ok(subInv && eq(subInv.amount, 350) && subInv.client_id === C2, "package price (350/month) billed to the client", JSON.stringify(subInv && [subInv.amount, subInv.client_id]));
const hourly = (await as(O, () => one(`INSERT INTO public.client_subscriptions (user_id, client_id, plan_name, price, next_billing_date, billing_type, hourly_rate)
  VALUES ('${O}', '${C1}', 'Hourly', 0, '2026-05-01', 'hourly', 40) RETURNING id`))).id;
const hourlyErr = await fails(() => as(O, () => q(`SELECT public.start_arrangement_billing($1)`, [hourly])));
ok(has(hourlyErr, "HOURLY_ARRANGEMENT"), "hourly arrangements are billed from time, not a schedule", hourlyErr ?? "");
ok((await as(X, () => q(`SELECT id FROM public.client_subscriptions`))).length === 0, "another firm sees none of the firm's arrangements");

// ---------------------------------------------------------------------------
// The books still balance
// ---------------------------------------------------------------------------
const unbalanced = await one(`SELECT count(*) AS c FROM (SELECT journal_entry_id FROM public.journal_entry_lines GROUP BY 1 HAVING sum(debit) <> sum(credit)) x`);
ok(n(unbalanced.c) === 0, "every journal entry balances");
const tb = await one(`SELECT sum(debit) - sum(credit) AS d FROM public.ledger_lines WHERE business_id = $1`, [firmBooks]);
ok(eq(tb.d, 0), "the firm's trial balance is zero");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
