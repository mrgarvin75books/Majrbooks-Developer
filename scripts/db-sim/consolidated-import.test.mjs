#!/usr/bin/env node
/**
 * Consolidated Excel import, end to end against an in-memory Postgres: a real
 * .xlsx is read by the app's own code (src/lib), saved the way the import
 * dialog saves it, and posted by 20270102110000_consolidated_import.sql.
 *
 *   node scripts/db-sim/consolidated-import.test.mjs
 */
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import * as XLSX from "xlsx";

const repo = new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}.sql`, "utf8");
const bundle = await build({
  stdin: { contents: `export * from "./statementImport"; export * from "./consolidatedImport"; export * from "./fileApproval"; export * from "./sheetCategories"; export * from "./categorizeRules"; export { accountFingerprint } from "./bankLines";`, resolveDir: `${repo}/src/lib`, loader: "ts" },
  bundle: true, write: false, format: "esm", platform: "neutral",
});
const lib = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

const db = new PGlite();
const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const O = U("0a"), X = U("0b"), AC = U("02"), E1 = U("03"), C1 = U("c1"), C2 = U("c2"), C3 = U("c3");
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => { if (cond) { pass++; console.log(`ok - ${name}`); } else { fail++; console.log(`NOT OK - ${name} ${typeof extra === "string" ? extra : JSON.stringify(extra)}`); } };
async function as(uid, fn) {
  await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${uid ?? ""}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}
const q = async (s, p) => (await db.query(s, p)).rows;
const one = async (s, p) => (await q(s, p))[0];
const fails = async (fn) => { try { await fn(); return "no error"; } catch (e) { return e.message; } };

await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./ledger-stub.sql", import.meta.url), "utf8"));
await db.exec(`DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ('${O}', 'o@a.test', now()), ('${X}', 'o@b.test', now()), ('${AC}', 'ac@a.test', now()), ('${E1}', 'e1@a.test', now());
INSERT INTO public.profiles (id, full_name, email, business_name) VALUES ('${O}', 'Owner A', 'o@a.test', 'Firm A'), ('${X}', 'Owner B', 'o@b.test', 'Firm B'), ('${AC}', 'Cal Accountant', 'ac@a.test', NULL);
INSERT INTO public.app_user_roles (user_id, role) VALUES ('${O}', 'user'), ('${X}', 'user');`);
for (const f of ["20261105100000_phase2_businesses", "20261105110000_phase2_ledger_engine", "20261106100000_phase1_dashboard_permissions", "20261107100000_client_statement_transactions",
  "20261110100000_fix_client_statement_owner_trigger", "20261212100000_firm_workspace", "20261217090000_firm_books_after_ledger", "20261217100000_client_books"]) await db.exec(mig(f));
ok((await fails(() => db.exec(mig("20270102110000_consolidated_import")))).includes("install 20261218100000"), "refuses to install before bank line posting");
await db.exec(mig("20261218100000_bank_line_posting"));
await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role, invite_accepted_at) VALUES
 ('${O}', '${AC}', 'ac@a.test', 'Cal', 'Accountant', 'accountant', now()), ('${O}', '${E1}', 'e1@a.test', 'Eve', 'One', 'employee', now());
INSERT INTO public.clients (id, user_id, client_name, status, assigned_staff_id) VALUES ('${C1}', '${O}', 'Alice', 'active', '${E1}'), ('${C2}', '${O}', 'Bob', 'active', NULL), ('${C3}', '${O}', 'Cat', 'active', NULL);`);
const books = async (c) => (await as(O, () => one(`SELECT public.ensure_client_books('${c}') AS id`))).id;
const B1 = await books(C1), B2 = await books(C2);
const bank = async (b, name) => (await as(AC, () => one(`SELECT public.add_bank_account($1, $2, 'checking', 'Bank', '1111', 0, NULL) AS id`, [b, name]))).id;
const chk = await bank(B1, "Chase Checking"), sav = await bank(B1, "Savings"), bobChk = await bank(B2, "Bob Checking");
const BANKS = { [C1]: [{ id: chk, name: "Chase Checking" }, { id: sav, name: "Savings" }], [C2]: [{ id: bobChk, name: "Bob Checking" }], [C3]: [] };
const acct = async (b, name) => (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = $1 AND name = $2`, [b, name])).id;

// Lines from before the update: one waiting, one approved while its type still said "needs review".
const raw = (id, client, date, desc, amount, dir, extra = {}) => as(AC, () => q(`INSERT INTO public.client_statement_transactions
  (id, client_id, txn_date, description, amount, direction, type, category, fingerprint, bank_account_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
  [id, client, date, desc, amount, dir, extra.type ?? "needs_review", extra.category ?? "Needs review", extra.fp ?? "fp-" + id, extra.bank === undefined ? chk : extra.bank]));
await raw(U("11"), C1, "2024-05-01", "OLD WAITING", 11, "out"); await raw(U("12"), C1, "2024-05-02", "OLD POSTED", 12, "out");
const supplies = await acct(B1, "Supplies");
await as(AC, () => q(`SELECT public.approve_bank_lines($1, $2)`, [[U("12")], supplies]));
const snapshot = async () => JSON.stringify(await q(`SELECT id, status, type, category, amount, journal_entry_id, updated_at FROM public.client_statement_transactions ORDER BY id`));
const dash = async (year, uid = O) => (await as(uid, () => one(`SELECT public.firm_dashboard($1) AS r`, [year]))).r;
ok((await dash(2024)).totals.needs_review === 2, "(the bug) before the update, a line already in the books still counts as needing review");
const installSql = (f) => readFileSync(`${repo}/supabase/install/${f}.sql`, "utf8");
const beforeTrial = await snapshot();
const trial = await fails(() => db.exec(installSql("2027-01-02_consolidated_import_TRIAL_RUN")));
await db.exec("ROLLBACK");
ok(/^TRIAL RUN PASSED/.test(trial), "the trial run passes", trial);
ok(beforeTrial === await snapshot() && (await one(`SELECT to_regprocedure('public.approve_imported_lines(uuid[], uuid)') IS NULL AS gone`)).gone
  && (await one(`SELECT count(*)::int AS n FROM information_schema.columns WHERE column_name IN ('import_approval', 'file_approval')`)).n === 0, "and leaves nothing behind");
{
  const between = (t, a, b) => t.slice(t.indexOf(a), t.indexOf(b)).trim();
  const start = "-- Approved lines from a consolidated Excel file are posted on import";
  ok(between(installSql("2027-01-02_consolidated_import_TRIAL_RUN"), start, "DO $trial$") === between(installSql("2027-01-02_consolidated_import"), start, "\nCOMMIT;"), "the trial run tries exactly what the installer installs");
}
const before = await snapshot(), entriesBefore = (await one(`SELECT count(*)::int AS n FROM public.journal_entries`)).n;
await db.exec(mig("20270102110000_consolidated_import")); await db.exec(mig("20270102110000_consolidated_import"));
ok(before === await snapshot() && entriesBefore === (await one(`SELECT count(*)::int AS n FROM public.journal_entries`)).n, "installs twice; no existing line is changed and nothing is posted");
ok((await dash(2024)).totals.needs_review === 1, "after it, only the line still waiting counts");

const cases = JSON.parse(readFileSync(new URL("./file-approval-cases.json", import.meta.url), "utf8"));
let same = 0;
for (const [cells, want] of cases) { const got = (await one(`SELECT public.file_approval_of($1::jsonb) AS r`, [JSON.stringify(cells)])).r; if (got === want) same++; else ok(false, `approval rule: ${JSON.stringify(cells)}`, String(got)); }
ok(same === cases.length, `the database reads all ${cases.length} approval cases as the preview does`);

// ---- The import, as ImportStatementDialog does it ---------------------------------------------
const xlsx = (rows) => {
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Consolidated");
  const back = XLSX.read(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), { type: "buffer", cellDates: true });
  return XLSX.utils.sheet_to_json(back.Sheets.Consolidated, { header: 1, raw: true, defval: null, blankrows: false });
};
async function importFile(client, business, rows, { uid = AC, chosen = null, post = true, name = "consolidated.xlsx" } = {}) {
  const data = xlsx(rows), h = lib.findHeaderRow(data);
  const { lines, errors } = lib.parseLines(data, h, lib.detectColumns(data[h]));
  if (errors.length) throw new Error(JSON.stringify(errors));
  const placed = lib.placeLines(lines, BANKS[client], chosen);
  return as(uid, async () => {
    const imp = (await one(`INSERT INTO public.client_statement_imports (client_id, file_name) VALUES ($1, $2) RETURNING id`, [client, name])).id;
    const saved = await q(`SELECT id, fingerprint, bank_account_id, status FROM public.client_statement_transactions WHERE client_id = $1`, [client]);
    const m = lib.matchSavedLines(placed, saved);
    const file = { importId: imp, fileName: name, severalBanks: placed[0].severalBanks };
    const ev = lines.map((l) => lib.approvalEvidence(l, lib.sheetCategory(l.sheet), file));
    const known = [], ids = new Map();
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i], p = placed[i], c = lib.sheetCategory(l.sheet) ?? lib.categorize(l.description, l.direction);
      if (m[i]) { if (!m[i].otherBank && m[i].line.status === "for_review" && ev[i]) known.push({ id: m[i].line.id, evidence: ev[i] }); }
      else {
        const r = await one(`INSERT INTO public.client_statement_transactions (client_id, import_id, txn_date, description, amount, direction, type, category, notes, fingerprint, bank_account_id, import_approval)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`, [client, imp, l.date, l.description, l.cents / 100, l.direction, c.type, c.category, c.notes, lib.accountFingerprint(p.bankAccountId, p.fingerprint), p.bankAccountId, ev[i] && JSON.stringify(ev[i])]);
        ids.set(r.id, p.bankAccountId);
      }
      if (m[i] && !m[i].otherBank && m[i].line.status === "for_review") ids.set(m[i].line.id, p.bankAccountId);
    }
    if (known.length) await q(`SELECT public.save_import_approvals($1, $2)`, [imp, JSON.stringify(known)]);
    const total = { imp, added: lines.length - m.filter(Boolean).length, dup: m.filter(Boolean).length, approved: 0, skipped: [] };
    if (post) for (const b of new Set(ids.values())) {
      const list = [...ids].filter(([, x]) => x === b).map(([id]) => id);
      const wanted = (await q(`SELECT id FROM public.client_statement_transactions WHERE id = ANY($1::uuid[]) AND file_approval = 'approved'`, [list])).map((r) => r.id);
      const r = (await one(`SELECT public.approve_imported_lines($1, $2) AS r`, [wanted, b])).r;
      total.approved += r.approved; total.skipped.push(...r.skipped);
    }
    if (business) await q(`SELECT public.suggest_bank_lines($1)`, [business]);
    return total;
  });
}
const byDesc = async (client, d) => one(`SELECT *, txn_date::text AS d FROM public.client_statement_transactions WHERE client_id = $1 AND description = $2`, [client, d]);
const count = async (client) => (await one(`SELECT count(*)::int AS n FROM public.client_statement_transactions WHERE client_id = $1`, [client])).n;
const HEAD = ["Date", "Description", "Amount", "Category", "Approval Status", "Consolidation Status", "Approved By", "Reference"];

// ---- 1. Everything approved ---------------------------------------------------------------------
const f1 = [HEAD, ["1/5/2026", "WALMART 0042", -84.10, "Office expense", "Approved", "Completed", "Dana", "R-1"], ["1/6/2026", "ACME DEPOSIT", 1500, "Sales / gross receipts", "Approved", "Completed", "Dana", "R-2"]];
const r1 = await importFile(C1, B1, f1, { chosen: chk });
ok(r1.approved === 2 && r1.skipped.length === 0, "1. an approved file is posted on import", r1);
const w = await byDesc(C1, "WALMART 0042");
ok(w.status === "approved" && w.file_approval === "approved" && w.reviewed_by === AC && w.type === "expense" && w.account_id === await acct(B1, "Office Expenses"), "its line is approved, with the file's category (not the 'needs review' rule for retailers)", w);
ok(w.d === "2026-01-05" && Number(w.amount) === 84.1 && w.direction === "out" && w.category === "Office expense" && w.import_approval.approved_by === "Dana", "date, amount, description, category and approver are kept as in the file");
const je = await one(`SELECT e.status, e.reference, e.entry_date::text AS d, sum(l.debit) AS dr, sum(l.credit) AS cr FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id WHERE e.id = $1 GROUP BY e.id`, [w.journal_entry_id]);
ok(je.status === "posted" && je.reference === "R-1" && je.d === "2026-01-05" && Number(je.dr) === 84.1 && Number(je.cr) === 84.1, "a balanced entry is posted on the original date, with the reference", je);
const hist = await as(AC, () => q(`SELECT action, details, user_name FROM public.bank_line_history($1)`, [w.id]));
ok(hist.some((h) => h.action === "bank_line_consolidated" && h.details.file.file_name === "consolidated.xlsx" && h.details.file.row === 2 && h.user_name === "Cal Accountant") && hist.some((h) => h.action === "bank_line_approved"), "the history shows who posted it and what the file said", hist);

// ---- 2 and 3. Pending, and a mixture ----------------------------------------------------------------
const f2 = [HEAD, ["2/1/2026", "PENDING ONE", -10, "Supplies", "Pending", "Completed"], ["2/2/2026", "BLANK ONE", -11, "Supplies", null, null]];
const r2 = await importFile(C1, B1, f2, { chosen: chk });
ok(r2.approved === 0 && (await byDesc(C1, "PENDING ONE")).status === "for_review" && (await byDesc(C1, "BLANK ONE")).status === "for_review", "2. pending and blank lines stay under review", r2);
const f3 = [HEAD, ["3/1/2026", "MIX OK", -20, "Meals", "Approved", "Completed"], ["3/2/2026", "MIX PENDING", -21, "Meals", "Pending", "Completed"], ["3/3/2026", "MIX NOT CONSOLIDATED", -22, "Meals", "Approved", "In progress"], ["3/4/2026", "MIX NO CATEGORY", -23, null, "Approved", "Completed"]];
const r3 = await importFile(C1, B1, f3, { chosen: chk });
const st3 = await Promise.all(["MIX OK", "MIX PENDING", "MIX NOT CONSOLIDATED", "MIX NO CATEGORY"].map(async (d) => (await byDesc(C1, d)).status));
ok(r3.approved === 1 && st3.join() === "approved,for_review,for_review,for_review" && /chart of accounts/.test(r3.skipped[0].reason), "3. each line of a mixed file gets its own status; no category in the file means no guess", [r3, st3]);
const forced = (await as(AC, async () => one(`SELECT public.approve_imported_lines($1) AS r`, [[(await byDesc(C1, "MIX PENDING")).id]]))).r;
ok(forced.approved === 0 && forced.skipped[0].reason === "not approved in the file", "asking the database to post a pending line doesn't work");
const plain = await importFile(C1, B1, [["Date", "Description", "Amount", "Status"], ["3/9/2026", "STAPLES 1", -30, "Posted"]], { chosen: chk });
ok(plain.approved === 0 && (await byDesc(C1, "STAPLES 1")).file_approval === null, "an ordinary bank file ('Posted') is never treated as approved");

// ---- 4. Again ----------------------------------------------------------------------------------------
const n4 = await count(C1), e4 = (await one(`SELECT count(*)::int AS n FROM public.journal_entries`)).n;
const r4 = await importFile(C1, B1, f1, { chosen: chk });
ok(r4.added === 0 && r4.dup === 2 && r4.approved === 0 && await count(C1) === n4 && (await one(`SELECT count(*)::int AS n FROM public.journal_entries`)).n === e4, "4. importing it again adds and posts nothing", r4);
await importFile(C1, B1, f1.map((r, i) => i ? [...r.slice(0, 4), "Pending", "Pending", "", ""] : r), { chosen: chk });
const w2 = await byDesc(C1, "WALMART 0042");
ok(w2.status === "approved" && w2.journal_entry_id === w.journal_entry_id && w2.file_approval === "approved" && w2.import_approval.approved_by === "Dana", "a later file saying Pending doesn't take an approved line back");
await as(AC, () => q(`UPDATE public.client_statement_transactions SET import_approval = '{"approval":"Pending"}' WHERE id = $1`, [w.id]));
ok((await byDesc(C1, "WALMART 0042")).import_approval.approval === "Approved", "nor can a direct edit rewrite what it was approved on");
await importFile(C1, B1, [HEAD, ["2/1/2026", "PENDING ONE", -10, "Supplies", "Approved", "Completed"]], { chosen: chk });
ok((await byDesc(C1, "PENDING ONE")).status === "approved" && await count(C1) === n4, "a line approved in a later version of the file is posted, not added twice");
// Lines imported before this update, with no bank account: importing the workbook again finishes them.
await raw(U("21"), C1, "2026-04-01", "LEGACY LINE", 44, "out", { bank: null, fp: "2026-04-01|out|4400|legacy line|1" });
const r4b = await importFile(C1, B1, [HEAD, ["4/1/2026", "LEGACY LINE", -44, "Meals", "Approved", "Completed"]], { chosen: chk });
ok(r4b.added === 0 && r4b.approved === 1 && (await byDesc(C1, "LEGACY LINE")).bank_account_id === chk, "lines imported before the update are finished by importing the workbook again", r4b);

// ---- A person's decision wins ---------------------------------------------------------------------------
await as(AC, () => q(`SELECT public.unapprove_bank_line($1, 'wrong period')`, [w.id]));
const r5 = await importFile(C1, B1, f1, { chosen: chk });
ok(r5.approved === 0 && (await byDesc(C1, "WALMART 0042")).status === "for_review" && r5.skipped.some((s) => /person put it back/.test(s.reason)), "a line a person took back is not approved again by the file", r5);
await raw(U("22"), C1, "2026-04-02", "CHOSEN BY HAND", 45, "out", { fp: `${chk}:2026-04-02|out|4500|chosen by hand|1` });
await as(AC, () => q(`UPDATE public.client_statement_transactions SET suggested_account_id = $1 WHERE id = $2`, [supplies, U("22")]));
const r6 = await importFile(C1, B1, [HEAD, ["4/2/2026", "CHOSEN BY HAND", -45, "Meals", "Approved", "Completed"]], { chosen: chk });
ok(r6.approved === 0 && /person chose another/.test(r6.skipped[0].reason), "a category a person chose isn't overruled", r6);
await as(AC, () => q(`SELECT public.exclude_bank_lines($1, 'personal')`, [[U("22")]]));
ok((await importFile(C1, B1, [HEAD, ["4/2/2026", "CHOSEN BY HAND", -45, "Meals", "Approved", "Completed"]], { chosen: chk })).approved === 0 && (await byDesc(C1, "CHOSEN BY HAND")).status === "excluded", "an excluded line stays excluded");

// ---- Accounts: rules and history never decide; the file's ledger account does ------------------------------
await as(AC, async () => q(`INSERT INTO public.bank_rules (business_id, name, match_text, account_id) VALUES ($1, 'R', 'ruled', $2)`, [B1, supplies]));
const GL = ["Date", "Description", "Amount", "Category", "GL Account", "Approval Status"];
await importFile(C1, B1, [GL, ["5/1/2026", "RULED SHOP", -50, "Meals", null, "Approved"], ["5/2/2026", "GL NUMBER", -51, "Meals", "6130", "Approved"], ["5/3/2026", "GL LABEL", -52, null, "6130 · Travel", "Approved"], ["5/4/2026", "GL UNKNOWN", -53, "Meals", "9999", "Approved"]], { chosen: chk });
const mealsId = await acct(B1, "Meals"), travel = await acct(B1, "Travel");
ok((await byDesc(C1, "RULED SHOP")).account_id === mealsId, "the file's category is used even where a vendor rule says otherwise");
ok((await byDesc(C1, "GL NUMBER")).account_id === travel && (await byDesc(C1, "GL LABEL")).account_id === travel, "a ledger account in the file wins over its category");
ok((await byDesc(C1, "GL UNKNOWN")).status === "for_review", "an account that isn't in the chart leaves the line under review");

// ---- Duplicates the fingerprint can't see --------------------------------------------------------------------
await raw(U("31"), C1, "2026-06-01", "Netflix.com", 15, "out", { fp: "plaid:abc" });
await raw(U("32"), C1, "2026-06-10", "CHK 100 RENT", 900, "out");
const r7 = await importFile(C1, B1, [HEAD, ["6/3/2026", "NETFLIX", -15, "Meals", "Approved", "Completed"], ["6/10/2026", "RENT JUNE", -900, "Meals", "Approved", "Completed"], ["6/20/2026", "SAME A", -5, "Meals", "Approved", "Completed"], ["6/20/2026", "SAME B", -5, "Meals", "Approved", "Completed"]], { chosen: chk });
ok(r7.approved === 2 && r7.skipped.length === 2 && r7.skipped.every((s) => /possible duplicate/.test(s.reason)), "the same money from a bank feed or another file is held for review; two alike lines in one file are both real", r7);
await as(AC, () => q(`SELECT public.post_journal_entry($1, '2026-07-01', 'By hand', NULL, $2::jsonb)`, [B1, JSON.stringify([{ account_id: mealsId, debit: 77, credit: 0 }, { account_id: chk, debit: 0, credit: 77 }])]));
ok(/match it/.test((await importFile(C1, B1, [HEAD, ["7/2/2026", "ALREADY BY HAND", -77, "Meals", "Approved", "Completed"]], { chosen: chk })).skipped[0].reason), "money already entered by hand is not posted twice");

// ---- Several bank accounts in one file --------------------------------------------------------------------------
const SEV = ["Account", "Date", "Description", "Amount", "Category", "Approval Status"];
const sev = [SEV, ["Chase Checking", "8/1/2026", "FEE", -12, "Bank and merchant fees", "Approved"], ["Savings", "8/1/2026", "FEE", -12, "Bank and merchant fees", "Approved"], ["Amex 9", "8/2/2026", "UNKNOWN BANK", -13, "Meals", "Approved"]];
const r8 = await importFile(C1, B1, sev, { chosen: chk });
const fees = await q(`SELECT bank_account_id, status FROM public.client_statement_transactions WHERE client_id = $1 AND description = 'FEE'`, [C1]);
ok(fees.length === 2 && fees.every((f) => f.status === "approved") && new Set(fees.map((f) => f.bank_account_id)).size === 2, "each line of a several-bank file is posted to its own bank account", [fees, r8]);
ok((await byDesc(C1, "UNKNOWN BANK")).status === "for_review" && r8.skipped[0]?.reason === "no bank account", "a bank that isn't in the books is not posted to the wrong one");
ok((await importFile(C1, B1, sev, { chosen: chk })).added === 0, "and importing it again adds nothing");

// ---- Accounting rules and permissions ----------------------------------------------------------------------------
await as(O, () => q(`SELECT public.set_lock_date($1, '2025-12-31')`, [B1]));
const r9 = await importFile(C1, B1, [HEAD, ["12/30/2025", "CLOSED PERIOD", -60, "Meals", "Approved", "Completed"], ["9/1/2026", "OPEN PERIOD", -61, "Meals", "Approved", "Completed"]], { chosen: chk });
ok(r9.approved === 1 && /closed through/.test(r9.skipped[0].reason) && (await byDesc(C1, "CLOSED PERIOD")).status === "for_review", "a closed period is respected; the other lines still post", r9);
const emp = await importFile(C1, B1, [HEAD, ["9/5/2026", "BY EMPLOYEE", -62, "Meals", "Approved", "Completed"]], { uid: E1, chosen: chk, post: false });
const be = await byDesc(C1, "BY EMPLOYEE");
ok(emp.added === 1 && be.status === "for_review" && /FORBIDDEN/.test(await fails(() => as(E1, () => q(`SELECT public.approve_imported_lines($1)`, [[be.id]])))), "an employee can import but not post");
ok(/NOT_FOUND/.test(await fails(() => as(X, () => q(`SELECT public.approve_imported_lines($1)`, [[be.id]])))), "another firm can't reach the lines");
ok((await as(X, () => one(`SELECT public.save_import_approvals($1, $2) AS n`, [emp.imp, JSON.stringify([{ id: be.id, evidence: { approval: "Pending" } }])]))).n === 0, "or change what the file said");
ok(/Not authenticated/.test(await fails(() => as(null, () => q(`SELECT public.approve_imported_lines($1)`, [[be.id]])))), "nobody signed out can post");
ok(/permission denied/.test(await fails(() => as(AC, () => q(`SELECT public._post_bank_line(t, NULL, NULL, 'x') FROM public.client_statement_transactions t LIMIT 1`)))), "the posting engine still can't be called directly");
ok(/generated column|cannot insert|can only be updated/.test(await fails(() => as(AC, () => q(`UPDATE public.client_statement_transactions SET file_approval = 'approved' WHERE id = $1`, [be.id])))), "file_approval can't be written");
const s10 = (await as(AC, () => one(`SELECT public.bank_lines_summary($1) AS s`, [B1]))).s;
const waiting = (await q(`SELECT id FROM public.client_statement_transactions WHERE business_id = $1 AND status = 'for_review' AND file_approval = 'approved'`, [B1])).map((r) => r.id);
ok(s10.file_approved_waiting === waiting.length && waiting.includes(be.id), "approved lines still waiting are counted");
await as(AC, () => q(`SELECT public.approve_imported_lines($1)`, [waiting]));
ok((await byDesc(C1, "BY EMPLOYEE")).status === "approved", "an accountant can finish them later");

// ---- Imported before the books exist --------------------------------------------------------------------------------
await importFile(C3, null, [HEAD, ["1/5/2026", "NO BOOKS YET", -70, "Meals", "Approved", "Completed"]], { post: false });
const B3 = await books(C3), catChk = await bank(B3, "Cat Checking"), nb = await byDesc(C3, "NO BOOKS YET");
const r11 = (await as(AC, () => one(`SELECT public.approve_imported_lines($1, $2) AS r`, [[nb.id], catChk]))).r;
ok(nb.status === "for_review" && nb.business_id === B3 && r11.approved === 1, "approvals imported before the books were opened can be finished once they are", r11);

// ---- 5 and 6. What the screens read ------------------------------------------------------------------------------------
const all = await q(`SELECT client_id, status, type, file_approval, extract(year FROM txn_date)::int AS y FROM public.client_statement_transactions`);
const y26 = all.filter((l) => l.y === 2026), need = y26.filter((l) => l.status === "for_review" && (l.type === "needs_review" || l.file_approval === "pending"));
const cons = y26.filter((l) => ["approved", "matched"].includes(l.status) && l.file_approval === "approved");
const d = await dash(2026);
ok(need.length > 0 && d.totals.needs_review === need.length && d.review_queue.reduce((n, r) => n + r.needs_review, 0) === need.length && d.clients.reduce((n, c) => n + c.needs_review, 0) === need.length, "5/6. dashboard total, queue and client table all count the same lines as needing review", [d.totals, need.length]);
ok(d.totals.consolidated === cons.length && d.totals.transactions === y26.length, "and the consolidated count is right", [d.totals.consolidated, cons.length]);
ok(d.recent.every((r) => r.status) && !all.some((l) => l.status === "approved" && l.type === "needs_review" && l.y === 2026), "recent lines carry their status; a posted line never keeps the 'needs review' type");
const s = (await as(AC, () => one(`SELECT public.bank_lines_summary($1) AS s`, [B1]))).s;
const c1 = (await q(`SELECT status, file_approval FROM public.client_statement_transactions WHERE business_id = $1`, [B1]));
ok(s.consolidated === c1.filter((l) => l.status === "approved" && l.file_approval === "approved").length && s.by_status.for_review === c1.filter((l) => l.status === "for_review").length, "the books page counts agree");
await raw(U("41"), C1, "2026-10-01", "HAND APPROVED", 9, "out");
await as(AC, () => q(`SELECT public.approve_bank_lines($1, $2)`, [[U("41")], travel]));
const h = await byDesc(C1, "HAND APPROVED");
ok(h.type === "expense" && h.category === "Travel" && h.file_approval === null, "approving by hand also clears the 'needs review' type");
for (const b of [B1, B2, B3]) { const i = await as(O, () => q(`SELECT * FROM public.ledger_integrity($1)`, [b])); ok(i.every((r) => r.ok), "ledger integrity holds", i.filter((r) => !r.ok)); }
ok(/LINE_POSTED/.test(await fails(() => as(AC, () => q(`DELETE FROM public.client_statement_imports WHERE id = $1`, [r3.imp])))), "undoing an import with posted lines is still refused");

// ---- The workbooks given to the owner ------------------------------------------------------------------
const book = (f) => {
  const wb = XLSX.read(readFileSync(`${repo}/docs/templates/${f}.xlsx`), { type: "buffer", cellDates: true });
  const sheets = wb.SheetNames.map((name) => ({ name, rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null, blankrows: false }) }));
  return { sheets, best: lib.pickTransactionSheet(sheets)?.name };
};
const C5 = U("c5");
await db.exec(`INSERT INTO public.clients (id, user_id, client_name, status) VALUES ('${C5}', '${O}', 'Practice', 'active')`);
const B5 = await books(C5), p5 = await bank(B5, "Practice Checking");
BANKS[C5] = [{ id: p5, name: "Practice Checking" }];
const practice = book("MAJR-Practice-Import"), rows5 = practice.sheets.find((x) => x.name === "Transactions").rows;
const practice1 = await importFile(C5, B5, rows5, { chosen: p5 });
const st5 = (await q(`SELECT status FROM public.client_statement_transactions WHERE client_id = $1 ORDER BY txn_date`, [C5])).map((r) => r.status);
ok(practice.best === "Transactions" && practice1.added === 6 && practice1.approved === 3 && st5.join() === "approved,approved,approved,for_review,for_review,for_review", "the practice workbook does what its last column says", [practice.best, practice1, st5]);
const practice1b = await importFile(C5, B5, rows5, { chosen: p5 });
ok(practice1b.added === 0 && practice1b.approved === 0, "and adds nothing the second time", practice1b);
for (const l of await q(`SELECT id FROM public.client_statement_transactions WHERE client_id = $1 AND status = 'approved'`, [C5])) await as(AC, () => q(`SELECT public.unapprove_bank_line($1, 'practice')`, [l.id]));
await as(AC, () => q(`DELETE FROM public.client_statement_imports WHERE id = $1`, [practice1.imp]));
ok(await count(C5) === 0, "it can be cleaned up: unapprove the three lines, then undo the import");
const template = book("MAJR-Consolidated-Import-Template");
const tHead = template.sheets.find((x) => x.name === "Transactions").rows[0], tCats = template.sheets.find((x) => x.name === "Categories").rows.slice(1).map((r) => r[0]);
ok(tHead.join() === rows5[0].slice(0, tHead.length).join(), "the blank template has the same headings");
const everyCategory = [tHead, ...tCats.map((c, i) => ["4/1/2026", `EVERY CATEGORY ${i}`, i < 2 ? 700 + i : null, i < 2 ? null : 700 + i, c, "Practice Checking", "Approved", null, null, null])];
const practice1c = await importFile(C5, B5, everyCategory, { chosen: p5, name: "template.xlsx" });
ok(tCats.length === 30 && practice1c.approved === 30 && !practice1c.skipped.length, "every category in the template's list can be posted", practice1c);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
