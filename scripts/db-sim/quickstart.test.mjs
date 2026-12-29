#!/usr/bin/env node
/**
 * Quickstart Center database checks, run against an in-memory Postgres
 * (PGlite). No Docker, no Supabase project, nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/quickstart.test.mjs
 *
 * Loads the Supabase stand-in and the real migrations, then the Quickstart
 * migration twice (DB_SIM_INSTALLER=1 uses the production installer file).
 * Two firms, staff, a platform admin and a portal client.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const quickstartSql = process.env.DB_SIM_INSTALLER === "1"
  ? readFileSync(`${repo}/supabase/install/2026-12-24_quickstart_center.sql`, "utf8")
  : mig("20261224100000_quickstart_center.sql");
const db = new PGlite();

const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
// Firm A: owner O, accountant AC. Firm B: owner X. P: platform admin. K: portal client.
const O = U("0a"), X = U("0b"), AC = U("02"), P = U("0d"), K = U("0e");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`ok - ${name}`); }
  else { fail++; console.log(`NOT OK - ${name} ${extra}`); }
};
async function as(uid, fn, role = "authenticated") {
  await db.exec(`SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
async function fails(fn) { try { await fn(); return null; } catch (e) { return e.message; } }

// ---------------------------------------------------------------------------
// Schema and people
// ---------------------------------------------------------------------------
await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
// Columns, policy and helper the original migrations created on production.
await db.exec(`
ALTER TABLE public.profiles ADD COLUMN business_address TEXT, ADD COLUMN business_city TEXT, ADD COLUMN business_state TEXT,
  ADD COLUMN business_zip TEXT, ADD COLUMN business_phone TEXT;
CREATE POLICY "own profile update" ON public.profiles FOR UPDATE USING (auth.uid() = id);
CREATE OR REPLACE FUNCTION public.has_app_role(_user_id UUID, _role app_role) RETURNS BOOLEAN
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.app_user_roles WHERE user_id = _user_id AND role = _role) $$;
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
 ('${O}', 'owner@firm-a.test', now()), ('${X}', 'owner@firm-b.test', now()), ('${AC}', 'acct@firm-a.test', now()),
 ('${P}', 'admin@platform.test', now()), ('${K}', 'client@portal.test', now());
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES
 ('${O}', 'Owner A', 'owner@firm-a.test', 'Firm A'), ('${X}', 'Owner B', 'owner@firm-b.test', 'Firm B'),
 ('${AC}', 'Cal', 'acct@firm-a.test', NULL), ('${P}', 'Platform', 'admin@platform.test', 'MAJR Books');
INSERT INTO public.app_user_roles (user_id, role) VALUES
 ('${O}', 'user'), ('${X}', 'user'), ('${AC}', 'user'), ('${P}', 'admin'), ('${K}', 'client');
`);
const early = await fails(() => db.exec(quickstartSql));
await db.exec("ROLLBACK").catch(() => {});
ok(early?.includes("install the firm workspace"), "refuses to install before its prerequisites", early ?? "");
for (const f of [
  "20261105100000_phase2_businesses.sql", "20261105110000_phase2_ledger_engine.sql",
  "20261106100000_phase1_dashboard_permissions.sql", "20261107100000_client_statement_transactions.sql",
  "20261110100000_fix_client_statement_owner_trigger.sql", "20261212100000_firm_workspace.sql",
  "20261217090000_firm_books_after_ledger.sql", "20261217100000_client_books.sql", "20261218100000_bank_line_posting.sql",
]) await db.exec(mig(f));
await db.exec(`INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at)
  VALUES ('${O}', '${AC}', 'acct@firm-a.test', 'Cal', 'A', 'accountant', now())`);
for (const u of [O, X]) await as(u, () => q("SELECT * FROM public.current_business()"));
const booksBefore = JSON.stringify(await q("SELECT id, name, accounting_method, fiscal_year_start_month FROM public.businesses ORDER BY id"));

await db.exec(quickstartSql);
await db.exec("UPDATE public.onboarding_steps SET title = 'Edited by an admin' WHERE step_key = 'first-client'");
await db.exec(quickstartSql);
ok(true, "installs twice");
ok((await one("SELECT title FROM public.onboarding_steps WHERE step_key = 'first-client'")).title === "Edited by an admin",
  "installing again keeps content an administrator edited");
ok(JSON.stringify(await q("SELECT id, name, accounting_method, fiscal_year_start_month FROM public.businesses ORDER BY id")) === booksBefore,
  "existing books are unchanged");

const steps = Object.fromEntries((await q("SELECT id, step_key, checklist FROM public.onboarding_steps")).map((s) => [s.step_key, s]));
ok(Object.keys(steps).length === 6, "six steps");
const done = async (uid) => {
  const rows = await as(uid, () => q("SELECT * FROM public.quickstart_progress()"));
  return Object.keys(steps).filter((k) => rows.some((r) => r.step_id === steps[k].id && r.completed_at));
};

// ---------------------------------------------------------------------------
// Each step completes on its real requirement, and not before
// ---------------------------------------------------------------------------
ok((await done(O)).length === 0, "a new firm starts with nothing completed");

await as(O, () => q("SELECT public.quickstart_record_video(60)"));
ok(!(await done(O)).includes("watch-welcome-video"), "60% of the video is not watched");
await as(O, () => q("SELECT public.quickstart_record_video(20)"));
ok((await one(`SELECT video_percent AS p FROM public.onboarding_progress WHERE user_id = '${O}'`)).p === 60, "replaying never lowers the percentage");
await as(O, () => q("SELECT public.quickstart_record_video(95)"));
ok((await done(O)).includes("watch-welcome-video"), "watching the video completes step 1");
await db.exec("UPDATE public.quickstart_settings SET video_url = NULL");
ok((await fails(() => as(X, () => q("SELECT public.quickstart_record_video(100)"))))?.startsWith("NO_VIDEO"), "no video configured: nothing to watch");
await db.exec("UPDATE public.quickstart_settings SET video_url = '/videos/majr-books-welcome.mp4'");

await as(O, () => q(`SELECT public.save_company_profile(p_business_name => 'Firm A Ltd', p_fiscal_year_start_month => 7, p_accounting_method => 'cash')`));
ok(!(await done(O)).includes("company-profile"), "a half-filled company profile does not complete step 2");
await as(O, () => q(`SELECT public.save_company_profile(p_address => '1 Main St', p_city => 'Austin', p_state => 'TX', p_zip => '78701',
  p_phone => '555-0100', p_business_type => 'S corporation')`));
ok((await done(O)).includes("company-profile"), "a saved company profile completes step 2");
const biz = await one(`SELECT id, name, accounting_method, fiscal_year_start_month FROM public.businesses WHERE owner_user_id = '${O}' AND is_default`);
ok(biz.name === "Firm A Ltd" && biz.accounting_method === "cash" && biz.fiscal_year_start_month === 7,
  "saved to the existing books, and omitted fields were left alone", JSON.stringify(biz));
ok((await one(`SELECT name FROM public.businesses WHERE owner_user_id = '${X}'`)).name === "Firm B", "the other firm's books did not change");
await db.exec(`UPDATE public.businesses SET name = 'Chosen name' WHERE id = '${biz.id}'`);
await as(O, () => q("SELECT public.save_company_profile(p_business_name => 'Firm A Inc')"));
ok((await one(`SELECT name FROM public.businesses WHERE id = '${biz.id}'`)).name === "Chosen name", "a books name someone chose is kept");
ok((await fails(() => as(O, () => q("SELECT public.save_company_profile(p_business_name => '  ')"))))?.startsWith("INVALID"), "a blank business name is refused");
ok((await fails(() => as(O, () => q("SELECT public.save_company_profile(p_fiscal_year_start_month => 13)")))) !== null, "month 13 is refused");
ok((await fails(() => as(AC, () => q("SELECT public.save_company_profile(p_business_name => 'Mine now')"))))?.startsWith("NOT_ALLOWED"), "staff cannot change the company profile");

const client = (await as(O, () => one(`INSERT INTO public.clients (user_id, client_name) VALUES ('${O}', 'Alice') RETURNING id`))).id;
ok((await done(O)).includes("first-client"), "creating a client completes step 3");

const imp = (await as(O, () => one(`INSERT INTO public.client_statement_imports (client_id, user_id, file_name, row_count) VALUES ('${client}', '${O}', 'a.csv', 2) RETURNING id`))).id;
ok(!(await done(O)).includes("import-statements"), "an import that added no lines does not complete step 4");
const books = (await as(O, () => one(`SELECT public.ensure_client_books('${client}') AS id`))).id;
const bank = (await as(O, () => one(`SELECT public.add_bank_account('${books}', 'Checking', 'checking') AS id`))).id;
const line = (await as(O, () => one(`INSERT INTO public.client_statement_transactions
  (client_id, user_id, import_id, bank_account_id, txn_date, description, amount, direction, type, category, fingerprint)
  VALUES ('${client}', '${O}', '${imp}', '${bank}', '2026-03-01', 'Sale', 100, 'in', 'income', 'Sales', 'f1') RETURNING id`))).id;
await as(O, () => q(`UPDATE public.client_statement_imports SET imported_count = 1 WHERE id = '${imp}'`));
ok((await done(O)).includes("import-statements"), "importing a file completes step 4");
ok(!(await done(O)).includes("transaction-management"), "an imported line nobody approved does not complete step 5");

ok((await as(O, () => one(`SELECT public.quickstart_record_report('profit_and_loss', '${books}') AS r`))).r === false
  && !(await done(O)).includes("first-report"), "a report on books without posted entries does not complete step 6");

const income = (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = '${books}' AND account_class = 'income' LIMIT 1`)).id;
await as(O, () => q(`SELECT public.approve_bank_lines(ARRAY['${line}']::uuid[], '${income}')`));
ok((await one(`SELECT status FROM public.client_statement_transactions WHERE id = '${line}'`)).status === "approved", "(the line was approved)");
ok((await done(O)).includes("transaction-management"), "approving a categorized line completes step 5");

ok((await fails(() => as(O, () => q(`SELECT public.quickstart_record_report('anything', '${books}')`))))?.startsWith("INVALID"), "unknown reports are refused");
await as(O, () => q(`SELECT public.quickstart_record_report('balance_sheet', '${books}')`));
ok((await done(O)).length === 6, "viewing a report with posted data completes step 6: all six done");

await db.exec(`UPDATE public.client_statement_imports SET imported_count = 0; UPDATE public.businesses SET business_type = NULL WHERE id = '${biz.id}'`);
ok((await done(O)).length === 6, "completed steps stay completed");

// ---------------------------------------------------------------------------
// Tutorial and checklist
// ---------------------------------------------------------------------------
const tm = steps["transaction-management"];
const acStart = await done(AC);
ok(!acStart.includes("watch-welcome-video") && !acStart.includes("transaction-management") && !acStart.includes("first-report"),
  "staff do their own video, tutorial and report", acStart.join());
ok(acStart.includes("first-client"), "staff see the firm's finished set-up");
for (const [i, item] of tm.checklist.entries()) {
  const r = await as(AC, () => one("SELECT public.quickstart_check_item($1, $2, true) AS r", [tm.id, item.id]));
  if (i === tm.checklist.length - 2) ok(!r.r && !(await done(AC)).includes("transaction-management"), "four of five topics is not the tutorial");
}
ok((await done(AC)).includes("transaction-management"), "ticking every topic completes the tutorial");
await as(AC, () => q("SELECT public.quickstart_check_item($1, $2, false)", [tm.id, tm.checklist[0].id]));
ok((await done(AC)).includes("transaction-management"), "unticking later does not undo completion");
ok((await fails(() => as(AC, () => q("SELECT public.quickstart_check_item($1, 'invented', true)", [tm.id]))))?.startsWith("NOT_FOUND"), "invented items are refused");
for (const item of steps["first-client"].checklist) await as(X, () => q("SELECT public.quickstart_check_item($1, $2, true)", [steps["first-client"].id, item.id]));
ok(!(await done(X)).includes("first-client"), "ticking boxes does not stand in for creating a client");

// The alternative for step 4, and the firm's own categorized transactions.
await db.exec(`INSERT INTO public.transactions (user_id, amount, type, date) VALUES ('${X}', 5, 'income', '2026-01-01')`);
ok((await done(X)).includes("import-statements"), "a transaction recorded by hand also completes step 4");
ok(!(await done(X)).includes("transaction-management"), "an uncategorized transaction does not complete step 5");
await db.exec(`INSERT INTO public.categories (id, user_id, name) VALUES ('${U("ca")}', '${X}', 'Sales'); UPDATE public.transactions SET category_id = '${U("ca")}' WHERE user_id = '${X}'`);
ok((await done(X)).includes("transaction-management"), "categorizing it does");

// ---------------------------------------------------------------------------
// Isolation and permissions
// ---------------------------------------------------------------------------
ok((await as(X, () => one(`SELECT public.quickstart_record_report('profit_and_loss', '${books}') AS r`))).r === false,
  "another firm's books never count as your report");
for (const [who, uid] of [["owner A", O], ["owner B", X], ["staff", AC], ["platform admin", P]]) {
  const n = await as(uid, () => one(`SELECT count(*)::int AS n FROM public.onboarding_progress WHERE user_id <> '${uid}'`));
  ok(n.n === 0, `${who} cannot read anyone else's progress rows`);
}
ok(await fails(() => as(X, () => q(`INSERT INTO public.onboarding_progress (user_id, firm_id, step_id, completed_at) VALUES ('${X}', '${X}', '${steps["first-client"].id}', now())`))) !== null,
  "progress cannot be written directly");
ok(await fails(() => as(X, () => q(`UPDATE public.onboarding_progress SET completed_at = now()`))) !== null, "progress cannot be updated directly");
ok(await fails(() => as(O, () => q(`DELETE FROM public.onboarding_progress`))) !== null, "progress cannot be deleted directly");
ok(await fails(() => as(X, () => q(`SELECT public._quickstart_complete('${X}', '${X}', '${steps["first-client"].id}', 'x')`))) !== null, "the internal completion function is not callable");
ok((await fails(() => as(K, () => q("SELECT * FROM public.quickstart_progress()"))))?.startsWith("NOT_ALLOWED"), "portal clients have no Quickstart");
for (const t of ["quickstart_settings", "onboarding_steps", "quickstart_tutorials", "onboarding_progress"])
  ok(await fails(() => as(null, () => q(`SELECT * FROM public.${t}`), "anon")) !== null, `signed-out visitors cannot read ${t}`);
ok(await fails(() => as(null, () => q("SELECT * FROM public.quickstart_progress()"), "anon")) !== null, "signed-out visitors cannot call the functions");

// The preview visitors see before signing up (20261225100000).
const previewSql = process.env.DB_SIM_INSTALLER === "1"
  ? readFileSync(`${repo}/supabase/install/2026-12-25_quickstart_public_preview.sql`, "utf8")
  : mig("20261225100000_quickstart_public_preview.sql");
await db.exec(previewSql);
await db.exec(previewSql);
await db.exec(`INSERT INTO public.onboarding_steps (step_key, title, checklist, is_published) VALUES ('draft-step', 'Secret draft', '[{"id":"a","label":"b"}]', false)`);
const preview = (await as(null, () => one("SELECT public.public_quickstart_preview() AS p"), "anon")).p;
ok(preview.video_url === "/videos/majr-books-welcome.mp4" && preview.features.length === 5 && preview.steps.length === 5,
  "signed-out visitors get the video, what is inside and the steps", JSON.stringify(preview));
ok(!JSON.stringify(preview).includes("Secret draft"), "the preview leaves out drafts");
ok(!/firm-a|firm-b|Firm A|user_id|firm_id|completed/.test(JSON.stringify(preview)), "the preview holds no account data");
for (const t of ["quickstart_settings", "onboarding_steps", "quickstart_tutorials", "onboarding_progress"])
  ok(await fails(() => as(null, () => q(`SELECT * FROM public.${t}`), "anon")) !== null, `after the preview update visitors still cannot read ${t}`);
await db.exec("DELETE FROM public.onboarding_steps WHERE step_key = 'draft-step'");

// Leaving the firm: the old firm's rows are out of reach, a fresh start applies.
await db.exec(`UPDATE public.team_members SET is_active = false WHERE user_id = '${AC}'`);
ok((await as(AC, () => q("SELECT * FROM public.onboarding_progress"))).length === 0, "after leaving a firm its onboarding rows are out of reach");
ok((await done(AC)).length === 0, "and the new workspace starts from the beginning");
await db.exec(`UPDATE public.team_members SET is_active = true WHERE user_id = '${AC}'`);
ok((await done(AC)).includes("transaction-management"), "coming back restores the progress");

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------
const addTutorial = (uid, extra = "") => as(uid, () => one(`INSERT INTO public.quickstart_tutorials (title, category, video_url${extra ? ", is_published" : ""})
  VALUES ('T', 'getting-started', 'https://youtu.be/abcdefghijk'${extra}) RETURNING id`));
for (const [who, uid] of [["firm owner", O], ["staff", AC]]) {
  ok(await fails(() => addTutorial(uid)) !== null, `${who} cannot add a tutorial`);
  const upd = await as(uid, async () => [
    (await q("UPDATE public.quickstart_settings SET video_url = 'https://evil.test/x.mp4' RETURNING id")).length,
    (await q("UPDATE public.onboarding_steps SET title = 'x' RETURNING id")).length,
    (await q("DELETE FROM public.onboarding_steps RETURNING id")).length]);
  ok(upd.every((n) => n === 0), `${who} cannot change settings or steps`);
  ok((await fails(() => as(uid, () => q("SELECT public.quickstart_admin_stats()"))))?.startsWith("NOT_ALLOWED"), `${who} cannot see the statistics`);
  ok((await fails(() => as(uid, () => q("SELECT public.quickstart_reorder('steps', '{}')"))))?.startsWith("NOT_ALLOWED"), `${who} cannot reorder`);
}
const t1 = (await addTutorial(P)).id, t2 = (await addTutorial(P, ", true")).id;
ok((await as(O, () => q("SELECT id FROM public.quickstart_tutorials"))).map((r) => r.id).join() === t2, "users see published tutorials only");
ok((await as(P, () => q("SELECT id FROM public.quickstart_tutorials"))).length === 2, "admins see drafts too");
await as(P, () => q("SELECT public.quickstart_reorder('tutorials', $1)", [[t2, t1]]));
ok((await as(P, () => q("SELECT id FROM public.quickstart_tutorials ORDER BY display_order"))).map((r) => r.id).join() === [t2, t1].join(), "admins can reorder tutorials");
ok((await as(P, () => q("UPDATE public.quickstart_settings SET video_url = 'https://vimeo.com/123' RETURNING id"))).length === 1, "admins can change the video URL");
for (const bad of ["javascript:alert(1)", "http://insecure.test/v.mp4", "//evil.test/v.mp4", "/\\evil.test", "data:text/html,x"])
  ok(await fails(() => as(P, () => q("UPDATE public.quickstart_settings SET video_url = $1", [bad]))) !== null, `the address ${bad} is refused`);
ok((await fails(() => as(P, () => q("DELETE FROM public.onboarding_steps WHERE step_key = 'first-client'"))))?.startsWith("BUILTIN_STEP"), "built-in steps cannot be deleted");
await as(P, () => q("UPDATE public.onboarding_steps SET completion_rule = 'checklist', step_key = 'other', title = 'Renamed' WHERE step_key = 'first-client'"));
const renamed = await one(`SELECT step_key, completion_rule, title FROM public.onboarding_steps WHERE id = '${steps["first-client"].id}'`);
ok(renamed.step_key === "first-client" && renamed.completion_rule === "client_created" && renamed.title === "Renamed", "their text can change, their requirement cannot");
ok(await fails(() => as(P, () => q("INSERT INTO public.onboarding_steps (step_key, title) VALUES ('empty', 'Empty')"))) !== null, "a checklist step needs a checklist");

let stats = (await as(P, () => one("SELECT public.quickstart_admin_stats() AS s"))).s;
ok(stats.finished === 1 && stats.steps.length === 6 && stats.steps.find((s) => s.step_id === tm.id).completed === 3,
  "statistics count finished people and steps", JSON.stringify(stats));
ok(!/firm|@|alice/i.test(JSON.stringify(stats)), "statistics carry no names");
const custom = (await as(P, () => one(`INSERT INTO public.onboarding_steps (step_key, title, checklist, display_order, is_builtin)
  VALUES ('extra', 'Extra', '[{"id":"a","label":"A"}]', 7, true) RETURNING id, is_builtin`)));
ok(custom.is_builtin === false, "a step an admin adds is never marked built-in");
ok((await as(O, () => one("SELECT public.quickstart_check_item($1, 'a', true) AS r", [custom.id]))).r === true, "a custom step completes on its checklist");
await as(P, () => q("DELETE FROM public.onboarding_steps WHERE step_key = 'extra'"));
ok((await one("SELECT count(*)::int AS n FROM public.onboarding_steps")).n === 6, "custom steps can be deleted");
ok((await one("SELECT count(*)::int AS n FROM public.audit_logs WHERE action LIKE 'quickstart_%'")).n >= 5, "content changes are in the audit log");
await as(P, () => q("UPDATE public.onboarding_steps SET is_published = false WHERE step_key = 'first-client'"));
ok((await as(O, () => q("SELECT * FROM public.quickstart_progress()"))).length === 5, "an unpublished step leaves the guide");

const bad = await one("SELECT count(*)::int AS n FROM (SELECT journal_entry_id FROM public.journal_entry_lines GROUP BY 1 HAVING sum(debit) <> sum(credit)) x");
ok(bad.n === 0, "the ledger is still balanced");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
