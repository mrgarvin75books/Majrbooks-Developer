#!/usr/bin/env node
/**
 * "Add to MAJR Books" database checks, run against an in-memory Postgres
 * (PGlite). No Docker, no Supabase project, nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/partner-enroll.test.mjs
 *
 * Builds the stub schema, runs the real migrations this feature builds on
 * (partner integration, firm workspace), then
 * 20261215100000_partner_client_enroll.sql twice (idempotent), and checks
 * partner_enroll_client(): create, link, fill-blanks-only, duplicate
 * prevention, firm isolation, assignee rules, atomicity and log visibility.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const db = new PGlite();

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const O = U("0a"), X = U("0b"), S1 = U("01"), S2 = U("02");
const C_EXIST = U("c1"), C_LINKED = U("c2"), C_X = U("c9");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`ok - ${name}`); }
  else { fail++; console.log(`NOT OK - ${name} ${extra}`); }
};
const q = async (sql, params) => (await db.query(sql, params)).rows;
async function fails(fn) { try { await fn(); return null; } catch (e) { return e.message; } }
async function as(uid, fn) {
  await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}
const enroll = async (owner, ref, linkTo, fields) =>
  (await q(`SELECT * FROM public.partner_enroll_client($1, $2, $3, $4::jsonb)`, [owner, ref, linkTo, JSON.stringify(fields)]))[0];

await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
// Pieces of the real Supabase schema the partner migration references.
await db.exec(`
CREATE ROLE service_role NOLOGIN;
CREATE TABLE auth.sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID);
ALTER TABLE public.audit_logs ADD COLUMN user_id UUID, ADD COLUMN action TEXT, ADD COLUMN entity_type TEXT, ADD COLUMN details JSONB;
CREATE FUNCTION public.has_app_role(p_user UUID, p_role public.app_role) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER
  AS $$ SELECT EXISTS (SELECT 1 FROM public.app_user_roles WHERE user_id = p_user AND role = p_role) $$;
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
 ('${O}', 'support@prm3tax.com', now()), ('${X}', 'other@firm.com', now()),
 ('${S1}', 'staff1@company.com', now()), ('${S2}', 'outsider-staff@firm.com', now());
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user'), ('${S1}', 'user'), ('${S2}', 'user');
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${S1}', 'staff1@company.com', 'Staff', 'One', 'employee', now()),
 ('${X}', '${S2}', 'outsider-staff@firm.com', 'Out', 'Sider', 'employee', now());
`);
await db.exec(mig("20261105100000_phase2_businesses.sql"));
await db.exec(mig("20261107100000_client_statement_transactions.sql"));
await db.exec(mig("20261110100000_fix_client_statement_owner_trigger.sql"));
await db.exec(mig("20261210100000_partner_integration.sql"));
await db.exec(mig("20261212100000_firm_workspace.sql"));

const enrollSql = mig("20261215100000_partner_client_enroll.sql");
await db.exec(enrollSql);
await db.exec(enrollSql);
ok(true, "migration runs twice without error");

await db.exec(`
INSERT INTO public.partner_links (partner_firm_id, books_user_id) VALUES ('firm_o', '${O}'), ('firm_x', '${X}');
INSERT INTO public.clients (id, user_id, client_name, email, phone, address, notes, external_ref) VALUES
 ('${C_EXIST}', '${O}', 'Acme LLC', 'books@acme.test', NULL, '', 'keep me', NULL),
 ('${C_LINKED}', '${O}', 'Linked Co', NULL, NULL, NULL, NULL, 'PRO-OLD'),
 ('${C_X}', '${X}', 'Acme LLC', 'books@acme.test', NULL, NULL, NULL, NULL);
`);

// ---- Create
const full = {
  client_name: "  New Co  ", email: "new@co.test", phone: "555-0100", business_name: "New Co LLC",
  address: "1 Main St, Austin, TX 78701", client_type: "LLC", tax_id: "12-3456789",
  service_type: "bookkeeping", notes: "Monthly bookkeeping", assigned_staff_id: S1, unknown_key: "ignored",
};
let r = await enroll(O, "PRO-1", null, full);
ok(r.outcome === "created", "creates a client when none exists", JSON.stringify(r));
let row = (await q(`SELECT * FROM public.clients WHERE id = $1`, [r.client_id]))[0];
ok(row.user_id === O && row.client_name === "New Co" && row.tax_id === "12-3456789" && row.assigned_staff_id === S1
  && row.service_type === "bookkeeping" && row.external_ref === "PRO-1", "every synced field is stored on the new client", JSON.stringify(row));
ok(r.filled.includes("assigned_staff_id") && r.filled.includes("tax_id") && !r.filled.includes("unknown_key"), "reports the field names it wrote", JSON.stringify(r.filled));

r = await enroll(O, "PRO-1", null, { ...full, phone: "999" });
ok(r.outcome === "already_linked", "second call for the same reference does not create a duplicate");
const count = (await q(`SELECT count(*)::int AS n FROM public.clients WHERE external_ref = 'PRO-1'`))[0].n;
ok(count === 1, "exactly one client per reference");
row = (await q(`SELECT phone FROM public.clients WHERE external_ref = 'PRO-1'`))[0];
ok(row.phone === "555-0100" && r.filled.length === 0, "never overwrites a value already in MAJR Books", JSON.stringify(r));

// ---- Link + fill blanks
r = await enroll(O, "PRO-2", C_EXIST, { client_name: "Renamed", email: "other@x.test", phone: "555-0200", address: "2 Elm", notes: "new", service_type: "tax_and_bookkeeping" });
ok(r.outcome === "linked" && r.client_id === C_EXIST, "links the existing client staff chose", JSON.stringify(r));
row = (await q(`SELECT * FROM public.clients WHERE id = $1`, [C_EXIST]))[0];
ok(row.external_ref === "PRO-2" && row.client_name === "Acme LLC" && row.email === "books@acme.test" && row.notes === "keep me",
  "linking keeps the existing name, email and notes", JSON.stringify(row));
ok(row.phone === "555-0200" && row.address === "2 Elm" && row.service_type === "tax_and_bookkeeping",
  "linking fills blank (NULL or empty) fields only", JSON.stringify(row));
ok(JSON.stringify(r.filled) === JSON.stringify(["address", "phone", "service_type"]), "linked: reports exactly the filled fields", JSON.stringify(r.filled));

// ---- Conflicts & isolation
r = await enroll(O, "PRO-NEW", C_LINKED, {});
ok(r.outcome === "conflict", "a client already linked to another reference can't be relinked");
r = await enroll(O, "PRO-OLD", C_EXIST, {});
ok(r.outcome === "conflict", "a reference already linked to a different client can't be moved");
r = await enroll(O, "PRO-3", C_X, { client_name: "x" });
ok(r.outcome === "not_found", "another firm's client is 'not found'");
row = (await q(`SELECT external_ref FROM public.clients WHERE id = $1`, [C_X]))[0];
ok(row.external_ref === null, "another firm's client is untouched");
r = await enroll(X, "PRO-1", null, { client_name: "Same ref, other firm" });
ok(r.outcome === "created" && r.client_id !== (await q(`SELECT id FROM public.clients WHERE user_id = '${O}' AND external_ref = 'PRO-1'`))[0].id,
  "the same reference in two firms is two different clients");

// ---- Validation & atomicity
let err = await fails(() => enroll(O, "PRO-4", null, { email: "no-name@x.test" }));
ok(!!err, "creating needs a client name");
err = await fails(() => enroll(O, "PRO-5", null, { client_name: "Bad staff", assigned_staff_id: S2 }));
ok(!!err && /not part of this firm/.test(err), "assigned staff must belong to the firm", err ?? "");
ok((await q(`SELECT count(*)::int AS n FROM public.clients WHERE external_ref = 'PRO-5'`))[0].n === 0, "a failed call leaves no partial client");
err = await fails(() => enroll(O, "PRO-6", null, { client_name: "Bad EIN", tax_id: "123" }));
ok(!!err, "malformed tax IDs are refused by the database");
err = await fails(() => enroll(O, "PRO-7", null, { client_name: "Bad service", service_type: "gardening" }));
ok(!!err, "unknown service types are refused by the database");

// ---- Permissions
err = await as(O, () => fails(() => q(`SELECT * FROM public.partner_enroll_client('${O}', 'PRO-8', NULL, '{"client_name":"x"}')`)));
ok(!!err, "signed-in users cannot call partner_enroll_client directly (service role only)");
await db.exec(`
INSERT INTO public.partner_client_syncs (partner_firm_id, books_owner_id, external_ref, outcome) VALUES
 ('firm_o', '${O}', 'PRO-1', 'created'), ('firm_x', '${X}', 'PRO-1', 'created');`);
const ownerLogs = await as(O, () => q(`SELECT partner_firm_id FROM public.partner_client_syncs`));
ok(ownerLogs.length === 1 && ownerLogs[0].partner_firm_id === "firm_o", "firm owner sees only their firm's sync log");
const staffLogs = await as(S1, () => q(`SELECT partner_firm_id FROM public.partner_client_syncs`));
ok(staffLogs.length === 1 && staffLogs[0].partner_firm_id === "firm_o", "firm staff see their firm's sync log");
err = await as(O, () => fails(() => q(`INSERT INTO public.partner_client_syncs (partner_firm_id, books_owner_id, external_ref, outcome) VALUES ('firm_o', '${O}', 'x', 'created')`)));
ok(!!err, "users cannot write to the sync log");
const staffSees = await as(S1, () => q(`SELECT tax_id FROM public.clients WHERE external_ref = 'PRO-1'`));
ok(staffSees.length === 1, "firm staff see the enrolled client in the firm workspace");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
