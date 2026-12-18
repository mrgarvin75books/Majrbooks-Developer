#!/usr/bin/env node
/**
 * MAJR Pro "+ Add to MAJR Books" with the accounting system installed, run
 * against an in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/partner-books.test.mjs
 *
 * Installs the migrations in the order production received them (partner
 * integration and enrollment first, then the ledger and accounting steps A to
 * E2), then 20261223100000_partner_bookkeeping_books.sql twice, and checks
 * that a client MAJR Pro sends for bookkeeping arrives with its books
 * (standard chart of accounts) in the same transaction: on create, link and
 * repeat; never twice; never for tax-only clients; never in another firm; and
 * that clients already transferred get theirs once.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite({ parsers: { 1082: (v) => v } });

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const O = U("0a"), X = U("0b"), S1 = U("01"), S2 = U("02");
const C_OLD = U("c1"), C_TAX = U("c2"), C_PLAIN = U("c3"), C_TAXONLY = U("c4"), C_X = U("c9");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`ok - ${name}`); }
  else { fail++; console.log(`NOT OK - ${name} ${extra}`); }
};
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
async function fails(fn) { try { await fn(); return null; } catch (e) { return e.message; } }
async function as(uid, fn) {
  await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}
const enroll = async (owner, ref, linkTo, fields) =>
  one(`SELECT * FROM public.partner_enroll_client($1, $2, $3, $4::jsonb)`, [owner, ref, linkTo, JSON.stringify(fields)]);
const booksOf = async (clientId) => q(`SELECT * FROM public.businesses WHERE client_id = $1`, [clientId]);
const accountsIn = async (bookId) => n((await one(`SELECT count(*) AS c FROM public.chart_of_accounts WHERE business_id = $1`, [bookId])).c);
const n = (v) => Number(v);

// ---------------------------------------------------------------------------
// Production as it was before this change
// ---------------------------------------------------------------------------
await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
await db.exec(`
CREATE ROLE service_role NOLOGIN;
CREATE TABLE auth.sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID);
CREATE FUNCTION public.has_app_role(p_user UUID, p_role public.app_role) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER
  AS $$ SELECT EXISTS (SELECT 1 FROM public.app_user_roles WHERE user_id = p_user AND role = p_role) $$;
ALTER TABLE public.invoices ADD COLUMN template_id UUID, ADD COLUMN tax_rate_id UUID;
CREATE TABLE public.recurring_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, client_name TEXT NOT NULL, client_email TEXT,
  invoice_number_prefix TEXT NOT NULL DEFAULT 'INV',
  frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
  next_run_date DATE NOT NULL, start_date DATE NOT NULL DEFAULT CURRENT_DATE, end_date DATE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed')),
  notes TEXT, terms TEXT, template_id UUID, subtotal NUMERIC DEFAULT 0, tax NUMERIC DEFAULT 0, amount NUMERIC NOT NULL,
  auto_send BOOLEAN DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE public.recurring_invoices ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.recurring_invoice_line_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recurring_invoice_id UUID NOT NULL REFERENCES public.recurring_invoices(id) ON DELETE CASCADE,
  description TEXT NOT NULL, rate NUMERIC NOT NULL DEFAULT 0, quantity NUMERIC NOT NULL DEFAULT 1, created_at TIMESTAMPTZ DEFAULT now());
ALTER TABLE public.recurring_invoice_line_items ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.client_subscriptions (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, user_id UUID NOT NULL,
  client_id UUID REFERENCES public.clients(id) ON DELETE CASCADE, plan_name TEXT NOT NULL,
  billing_cycle TEXT NOT NULL DEFAULT 'monthly', price NUMERIC NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
  next_billing_date DATE NOT NULL, start_date DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE public.client_subscriptions ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
 ('${O}', 'owner@firm-a.test', now()), ('${X}', 'owner@firm-b.test', now()),
 ('${S1}', 'staff1@firm-a.test', now()), ('${S2}', 'staff@firm-b.test', now());
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES
 ('${O}', 'Owner A', 'owner@firm-a.test', 'Firm A'), ('${X}', 'Owner B', 'owner@firm-b.test', 'Firm B');
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user');
`);
for (const f of [
  "20261107100000_client_statement_transactions.sql",
  "20261110100000_fix_client_statement_owner_trigger.sql",
  "20261210100000_partner_integration.sql",
  "20261211100000_partner_auto_provision.sql",
  "20261212100000_firm_workspace.sql",
  "20261215100000_partner_client_enroll.sql",
]) await db.exec(mig(f));

// MAJR Pro clients already in production: one sent for bookkeeping, one for
// tax only; plus a firm client that never came from MAJR Pro.
await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${S1}', 'staff1@firm-a.test', 'Staff', 'One', 'employee', now()),
 ('${X}', '${S2}', 'staff@firm-b.test', 'Staff', 'B', 'employee', now());
INSERT INTO public.partner_links (partner_firm_id, books_user_id) VALUES ('firm_a', '${O}'), ('firm_b', '${X}');
INSERT INTO public.clients (id, user_id, client_name, business_name, email, status, external_ref, service_type, assigned_staff_id) VALUES
 ('${C_OLD}', '${O}', 'Olive Old', 'Olive Bakery LLC', 'olive@bakery.test', 'active', 'PRO-OLD', 'bookkeeping', '${S1}'),
 ('${C_TAXONLY}', '${O}', 'Tina Tax', NULL, 'tina@tax.test', 'active', 'PRO-TAXONLY', 'tax_preparation', NULL),
 ('${C_PLAIN}', '${O}', 'Paul Plain', 'Plain Co', 'paul@plain.test', 'active', NULL, NULL, NULL),
 ('${C_TAX}', '${O}', 'Terry Stored', 'Stored Tax Inc', 'terry@stored.test', 'active', NULL, 'tax_preparation', NULL),
 ('${C_X}', '${X}', 'Xavier', 'X Corp', 'x@x.test', 'active', NULL, NULL, NULL);
INSERT INTO public.client_statement_transactions (client_id, user_id, txn_date, description, amount, direction, type, category, fingerprint) VALUES
 ('${C_PLAIN}', '${O}', '2026-03-01', 'Deposit', 500, 'in', 'income', 'Sales / gross receipts', 'p1');
`);

for (const f of [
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
]) await db.exec(mig(f));
await db.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;`);

const template = n((await one(`SELECT count(*) AS c FROM public.coa_template_accounts WHERE template = 'standard'`)).c);

// Today, before the change: enrolling creates the client but no books.
let r = await enroll(O, "PRO-BEFORE", null, { client_name: "Before Co", service_type: "bookkeeping" });
ok(r.outcome === "created" && (await booksOf(r.client_id)).length === 0,
  "before the change: a bookkeeping client from MAJR Pro arrives without books", JSON.stringify(r));
const C_BEFORE = r.client_id;

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------
const stepG = process.env.DB_SIM_INSTALLER
  ? readFileSync(`${repo}/supabase/install/2026-12-23_partner_bookkeeping_books.sql`, "utf8")
  : mig("20261223100000_partner_bookkeeping_books.sql");
const notBefore = await fails(async () => {
  const fresh = new PGlite();
  await fresh.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
  await fresh.exec(stepG);
});
ok(notBefore?.includes("install 20261215100000_partner_client_enroll.sql"), "refuses to install before its prerequisites", notBefore ?? "");
const entriesBefore = n((await one(`SELECT count(*) AS c FROM public.journal_entries`)).c);
let err = await fails(() => db.exec(stepG));
ok(err === null, "installs", err ?? "");
err = await fails(() => db.exec(stepG));
ok(err === null, "installs a second time without error", err ?? "");
ok(n((await one(`SELECT count(*) AS c FROM public.journal_entries`)).c) === entriesBefore, "posts nothing");

// ---------------------------------------------------------------------------
// Clients already transferred
// ---------------------------------------------------------------------------
for (const [label, id] of [["the client already sent for bookkeeping", C_OLD], ["the client sent just before the change", C_BEFORE]]) {
  const b = await booksOf(id);
  ok(b.length === 1 && b[0].owner_user_id === O && !b[0].is_default && (await accountsIn(b[0].id)) === template,
    `${label} now has its books with the standard chart (${template} accounts)`, JSON.stringify(b));
}
ok((await booksOf(C_OLD))[0].name === "Olive Bakery LLC", "the books carry the business name");
ok((await booksOf(C_TAXONLY)).length === 0, "a tax-only MAJR Pro client gets no books");
ok((await booksOf(C_PLAIN)).length === 0 && (await booksOf(C_TAX)).length === 0, "firm clients that never came from MAJR Pro are left alone");
const audit = await one(`SELECT count(*)::int AS c FROM public.audit_logs WHERE action = 'client_books_created' AND details->>'client_id' = $1`, [C_OLD]);
ok(audit.c === 1, "creating them is audited once");

// ---------------------------------------------------------------------------
// The button, after the change
// ---------------------------------------------------------------------------
r = await enroll(O, "PRO-1", null, { client_name: "New Co", business_name: "New Co LLC", service_type: "bookkeeping", assigned_staff_id: S1 });
let b = await booksOf(r.client_id);
ok(r.outcome === "created" && b.length === 1 && (await accountsIn(b[0].id)) === template,
  "Bookkeeping: the client is created with its books in the same call", JSON.stringify(r));
const C_NEW = r.client_id;
r = await enroll(O, "PRO-1", null, { client_name: "New Co", service_type: "bookkeeping" });
ok(r.outcome === "already_linked" && (await booksOf(C_NEW)).length === 1 && (await accountsIn(b[0].id)) === template,
  "a second click makes no second client, books or accounts");

r = await enroll(O, "PRO-2", null, { client_name: "Both Co", service_type: "tax_and_bookkeeping" });
ok(r.outcome === "created" && (await booksOf(r.client_id)).length === 1, "Tax Prep + Bookkeeping: books are created too");

r = await enroll(O, "PRO-3", null, { client_name: "Tax Only Co", service_type: "tax_preparation" });
ok(r.outcome === "created" && (await booksOf(r.client_id)).length === 0, "Tax preparation only: no books");

// Linking an existing MAJR Books client (staff chose "link existing").
r = await enroll(O, "PRO-4", C_PLAIN, { client_name: "Paul Plain", service_type: "bookkeeping" });
b = await booksOf(C_PLAIN);
const plain = await one(`SELECT service_type, external_ref FROM public.clients WHERE id = $1`, [C_PLAIN]);
ok(r.outcome === "linked" && b.length === 1 && plain.service_type === "bookkeeping" && plain.external_ref === "PRO-4",
  "linking an existing client for bookkeeping opens its books", JSON.stringify({ r, plain }));
const lines = await one(`SELECT count(*)::int AS c FROM public.client_statement_transactions WHERE client_id = $1 AND business_id = $2`, [C_PLAIN, b[0].id]);
ok(lines.c === 1, "the client's existing bank lines move into the new books");

r = await enroll(O, "PRO-5", C_TAX, { client_name: "Terry Stored", service_type: "bookkeeping" });
const stored = await one(`SELECT service_type FROM public.clients WHERE id = $1`, [C_TAX]);
ok(r.outcome === "linked" && (await booksOf(C_TAX)).length === 1 && stored.service_type === "tax_preparation",
  "MAJR Pro asks for bookkeeping on a client stored as tax-only: books open, the stored value is kept", JSON.stringify(stored));

// A repeat click on the tax-only client after MAJR Pro switched it to bookkeeping.
r = await enroll(O, "PRO-TAXONLY", null, { client_name: "Tina Tax", service_type: "bookkeeping" });
ok(r.outcome === "already_linked" && (await booksOf(C_TAXONLY)).length === 1, "a client later switched to bookkeeping in MAJR Pro gets books on the next click");

// A call that sends no service still opens the books of a client stored as bookkeeping.
await db.exec(`INSERT INTO public.clients (id, user_id, client_name, status, external_ref, service_type)
  VALUES ('${U("c5")}', '${O}', 'Stored Books', 'active', 'PRO-STORED', 'bookkeeping')`);
r = await enroll(O, "PRO-STORED", null, { client_name: "Stored Books" });
ok(r.outcome === "already_linked" && (await booksOf(U("c5"))).length === 1, "a client stored as bookkeeping gets books even when the call sends no service");

// Failure writes nothing: an assignee from another firm is refused by the trigger.
const clientsBefore = n((await one(`SELECT count(*) AS c FROM public.clients`)).c);
const booksBefore = n((await one(`SELECT count(*) AS c FROM public.businesses`)).c);
err = await fails(() => enroll(O, "PRO-BAD", null, { client_name: "Bad Co", service_type: "bookkeeping", assigned_staff_id: S2 }));
ok(err !== null && n((await one(`SELECT count(*) AS c FROM public.clients`)).c) === clientsBefore
  && n((await one(`SELECT count(*) AS c FROM public.businesses`)).c) === booksBefore,
  "a refused add leaves no client and no books behind", err ?? "");

// Firms stay apart: the same MAJR Pro reference in firm B is firm B's own.
r = await enroll(X, "PRO-1", null, { client_name: "New Co", service_type: "bookkeeping" });
b = await booksOf(r.client_id);
ok(r.outcome === "created" && r.client_id !== C_NEW && b.length === 1 && b[0].owner_user_id === X,
  "firm B's client gets firm B's books");
r = await enroll(X, "PRO-X", C_NEW, { client_name: "Steal", service_type: "bookkeeping" });
ok(r.outcome === "not_found", "firm B cannot link firm A's client");

// ---------------------------------------------------------------------------
// In the app
// ---------------------------------------------------------------------------
const newBooks = (await booksOf(C_NEW))[0].id;
const ownerList = await as(O, () => q(`SELECT business_id, client_id FROM public.list_my_books()`));
ok(ownerList.some((e) => e.client_id === C_NEW && e.business_id === newBooks), "the firm sees the new client's books ready in the books picker");
const staffList = await as(S1, () => q(`SELECT client_id, business_id FROM public.list_my_books() WHERE client_id IS NOT NULL`));
ok(staffList.some((e) => e.client_id === C_NEW && e.business_id === newBooks) && staffList.every((e) => [C_NEW, C_OLD].includes(e.client_id)),
  "the assigned employee sees it too, and only their assigned clients", JSON.stringify(staffList));
const otherList = await as(X, () => q(`SELECT client_id FROM public.list_my_books() WHERE client_id IS NOT NULL`));
ok(!otherList.some((e) => [C_NEW, C_OLD, C_PLAIN].includes(e.client_id)), "firm B's picker shows none of firm A's clients");
const integ = await as(O, () => q(`SELECT * FROM public.ledger_integrity($1)`, [newBooks]));
ok(integ.length > 0 && integ.every((x) => x.ok), "the new books pass the ledger integrity checks");

// Opening books in the app still works and is still guarded.
const fromApp = await as(O, () => one(`SELECT public.ensure_client_books($1) AS id`, [C_TAX]));
ok(fromApp.id === (await booksOf(C_TAX))[0].id, "ensure_client_books returns the existing books");
err = await as(X, () => fails(() => one(`SELECT public.ensure_client_books($1)`, [C_TAX])));
ok(err?.includes("NOT_FOUND"), "another firm still can't open them", err ?? "");
err = await as(null, () => fails(() => one(`SELECT public.ensure_client_books($1)`, [C_TAX])));
ok(err !== null, "signed out still can't");
for (const fn of ["_create_client_books(uuid)", "_partner_client_books(uuid,text)", "partner_enroll_client(uuid,text,uuid,jsonb)"]) {
  const can = await one(`SELECT has_function_privilege('authenticated', 'public.${fn}', 'EXECUTE') AS a, has_function_privilege('anon', 'public.${fn}', 'EXECUTE') AS b`);
  ok(!can.a && !can.b, `${fn.split("(")[0]} can't be called from the browser`);
}

// The production health check still reads clean.
const h = await one(readFileSync(`${repo}/supabase/install/2026-12-23_health_check.sql`, "utf8"));
const mustBeZero = ["unbalanced_entries", "rows_without_books", "cross_books_lines", "cross_firm_links",
  "bank_lines_in_wrong_books", "duplicate_invoice_numbers", "invoices_posted_twice", "tables_without_rls", "functions_open_to_anon"];
ok(mustBeZero.every((c) => n(h[c]) === 0), "health check: every must-be-0 column is 0", JSON.stringify(h));

console.log(`\n# ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
