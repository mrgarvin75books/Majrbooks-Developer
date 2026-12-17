#!/usr/bin/env node
/**
 * Bank line review and posting (accounting step B) database checks, run
 * against an in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   npm i --no-save @electric-sql/pglite
 *   node scripts/db-sim/bank-lines.test.mjs
 *
 * Loads the Supabase stand-in, the migrations step B builds on, then
 * 20261218100000_bank_line_posting.sql twice. Two firms, staff in every role,
 * bank lines imported before and after the client's books exist.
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

// ---------------------------------------------------------------------------
// Schema and data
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
]) await db.exec(mig(f));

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
-- Lines imported before step B (and before the client has books), already categorized by the old importer.
INSERT INTO public.client_statement_transactions (id, client_id, user_id, txn_date, description, amount, direction, type, category, fingerprint) VALUES
 ('${U("11")}', '${C1}', '${O}', '2026-03-01', 'OFFICE DEPOT #123', 200, 'out', 'expense', 'Office expense', 'f1'),
 ('${U("12")}', '${C1}', '${O}', '2026-03-02', 'STRIPE PAYOUT', 1000, 'in', 'income', 'Sales / gross receipts', 'f2'),
 ('${U("13")}', '${C1}', '${O}', '2026-03-03', 'CHECK 1042', 50, 'out', 'needs_review', 'Needs review', 'f3'),
 ('${U("14")}', '${C1}', '${O}', '2026-03-04', 'ATM WITHDRAWAL', 300, 'out', 'personal', 'Owner draw or personal', 'f4'),
 ('${U("15")}', '${C1}', '${O}', '2026-03-05', 'ONLINE TRANSFER TO SAVINGS', 100, 'out', 'transfer', 'Transfer between accounts', 'f5');
`);

const stepB = mig("20261218100000_bank_line_posting.sql");
await db.exec(stepB);
await db.exec(stepB);
ok(true, "step B migration runs twice without error");

const notBefore = await fails(async () => {
  const fresh = new PGlite();
  await fresh.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
  await fresh.exec(stepB);
});
ok(has(notBefore, "install 20261217100000_client_books.sql first"), "step B refuses to install before step A", notBefore ?? "");

const tpl = await one(`SELECT count(*)::int AS n FROM public.coa_template_accounts WHERE template = 'standard'
  AND account_number IN ('6005','6045','6075','6085','6810','6820','6830','6840','7110')`);
ok(tpl.n === 9, "template gains accounts for every Schedule C category the importer uses");
const unmapped = await q(`SELECT m.category FROM public.bank_category_map m
  LEFT JOIN public.coa_template_accounts t ON t.template = 'standard' AND t.account_number = m.account_number AND t.name = m.account_name
  WHERE t.account_number IS NULL`);
ok(unmapped.length === 0, "every old category maps to a template account by number and name", JSON.stringify(unmapped));

// ---------------------------------------------------------------------------
// Books are opened: old lines join them and get suggestions (D1), nothing posts
// ---------------------------------------------------------------------------
const books1 = (await as(O, () => one(`SELECT public.ensure_client_books('${C1}') AS id`))).id;
const books2 = (await as(O, () => one(`SELECT public.ensure_client_books('${C2}') AS id`))).id;
const acct = async (biz, name) => (await one(`SELECT id FROM public.chart_of_accounts WHERE business_id = $1 AND name = $2`, [biz, name]))?.id;

const joined = await one(`SELECT count(*)::int AS n FROM public.client_statement_transactions WHERE client_id = '${C1}' AND business_id = '${books1}'`);
ok(joined.n === 5, "existing lines join the client's books when the books are created");
const nSuggested = await as(E1, () => one(`SELECT public.suggest_bank_lines('${books1}') AS n`));
ok(nSuggested.n === 3, "suggestions are filled for categorized lines (assigned employee may run it)", JSON.stringify(nSuggested));
const line = async (id) => one(`SELECT * FROM public.client_statement_transactions WHERE id = $1`, [id]);
const officeExp = await acct(books1, "Office Expenses"), sales = await acct(books1, "Sales Revenue");
const draws = await acct(books1, "Owner Draws"), supplies = await acct(books1, "Supplies");
const meals = await acct(books1, "Meals"), travel = await acct(books1, "Travel"), utilities = await acct(books1, "Utilities");
const otherIncome = await acct(books1, "Other Income");
let l11 = await line(U("11")), l13 = await line(U("13")), l14 = await line(U("14")), l15 = await line(U("15"));
ok(l11.suggested_account_id === officeExp && l11.suggestion_source === "category" && Number(l11.suggestion_confidence) === 0.6,
  "'Office expense' is suggested as Office Expenses (category, 60%)", JSON.stringify([l11.suggested_account_id, l11.suggestion_source]));
ok((await line(U("12"))).suggested_account_id === sales, "'Sales / gross receipts' is suggested as Sales Revenue");
ok(l14.suggested_account_id === draws, "an owner draw out is suggested as Owner Draws");
ok(l13.suggested_account_id === null && l15.suggested_account_id === null, "'Needs review' and transfers get no suggestion");
const posted0 = await one(`SELECT count(*)::int AS n FROM public.journal_entries WHERE business_id = '${books1}'`);
ok(posted0.n === 0 && l11.status === "for_review", "nothing is posted until someone approves");

// ---------------------------------------------------------------------------
// Bank accounts and direct-write guards
// ---------------------------------------------------------------------------
const checking = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Chase Checking', 'checking', 'Chase', '1234', 1000.00, '2026-01-01') AS id`))).id;
const savings = (await as(AC, () => one(`SELECT public.add_bank_account('${books1}', 'Chase Savings', 'savings') AS id`))).id;
const c2bank = (await as(AC, () => one(`SELECT public.add_bank_account('${books2}', 'Bob Checking', 'checking') AS id`))).id;
const c2office = await acct(books2, "Office Expenses");

const insLine = (uid, id, extra = {}) => as(uid, () => q(
  `INSERT INTO public.client_statement_transactions (id, client_id, txn_date, description, amount, direction, type, category, fingerprint, bank_account_id, payee, status, account_id, suggested_account_id)
   VALUES ($1, $2, $3, $4, $5, $6, 'needs_review', 'Needs review', $7, $8, $9, $10, $11, $12) RETURNING *`,
  [id, extra.client ?? C1, extra.date ?? "2026-03-10", extra.desc ?? "Line " + id.slice(-2), extra.amount ?? 10, extra.dir ?? "out",
   "fp-" + id, extra.bank ?? checking, extra.payee ?? null, extra.status ?? "for_review", extra.account ?? null, extra.suggested ?? null]));

const forced = (await insLine(AC, U("21"), { status: "approved", account: officeExp, amount: 25 }))[0];
ok(forced.status === "for_review" && forced.account_id === null && forced.journal_entry_id === null,
  "a line inserted from the browser starts under review, whatever status or category it claims");
ok(forced.business_id === books1, "a new line is put in its client's books by the database");
await as(AC, () => q(`UPDATE public.client_statement_transactions SET status = 'approved', account_id = '${officeExp}' WHERE id = '${U("21")}'`));
ok((await line(U("21"))).status === "for_review", "status and category can't be changed with a direct update");
let err = await insLine(AC, U("22"), { bank: c2bank }).then(() => null, (e) => e.message);
ok(has(err, "INVALID_ACCOUNT"), "a line can't use another client's bank account", err ?? "");
err = await insLine(AC, U("22"), { bank: officeExp }).then(() => null, (e) => e.message);
ok(has(err, "INVALID_ACCOUNT"), "a line's bank account must be a bank or card account", err ?? "");
err = await insLine(AC, U("22"), { suggested: c2office }).then(() => null, (e) => e.message);
ok(has(err, "INVALID_ACCOUNT"), "a suggestion can't use another client's account", err ?? "");
await as(E1, () => q(`UPDATE public.client_statement_transactions SET suggested_account_id = '${supplies}' WHERE id = '${U("21")}'`));
const picked = await line(U("21"));
ok(picked.suggested_account_id === supplies && picked.suggestion_source === "manual" && Number(picked.suggestion_confidence) === 1,
  "an assigned employee can pick a category for a line under review (recorded as a person's choice)");

// ---------------------------------------------------------------------------
// Who may approve
// ---------------------------------------------------------------------------
err = await as(E1, () => fails(() => q(`SELECT public.approve_bank_lines(ARRAY['${U("11")}']::uuid[], NULL, '${checking}')`)));
ok(has(err, "FORBIDDEN"), "an employee can view but not post", err ?? "");
err = await as(E2, () => fails(() => q(`SELECT public.approve_bank_lines(ARRAY['${U("11")}']::uuid[], NULL, '${checking}')`)));
ok(has(err, "NOT_FOUND"), "an employee not assigned to the client can't reach its lines", err ?? "");
ok((await as(E2, () => q(`SELECT id FROM public.client_statement_transactions WHERE client_id = '${C1}'`))).length === 0,
  "and doesn't see them");
err = await as(X, () => fails(() => q(`SELECT public.approve_bank_lines(ARRAY['${U("11")}']::uuid[], NULL, '${checking}')`)));
ok(has(err, "NOT_FOUND"), "another firm can't reach the lines", err ?? "");
ok((await as(X, () => q(`SELECT id FROM public.client_statement_transactions WHERE client_id = '${C1}'`))).length === 0, "or see them");
err = await as(X, () => fails(() => q(`SELECT public.bank_lines_summary('${books1}')`)));
ok(has(err, "NOT_FOUND"), "or read their summary");

// ---------------------------------------------------------------------------
// Approve (bulk), double entry, idempotency
// ---------------------------------------------------------------------------
const res = (await as(AC, () => one(`SELECT public.approve_bank_lines(ARRAY['${U("11")}','${U("12")}','${U("13")}']::uuid[], NULL, '${checking}') AS r`))).r;
ok(res.approved === 2 && res.skipped.length === 1 && res.skipped[0].reason === "no category",
  "bulk approve posts lines with a category and reports the one without", JSON.stringify(res));
const entryLines = async (entryId) => q(`SELECT a.name, l.debit::numeric AS debit, l.credit::numeric AS credit
  FROM public.journal_entry_lines l JOIN public.chart_of_accounts a ON a.id = l.account_id
  WHERE l.journal_entry_id = $1 ORDER BY l.line_no`, [entryId]);
l11 = await line(U("11"));
const e11 = await entryLines(l11.journal_entry_id);
ok(l11.status === "approved" && l11.account_id === officeExp && l11.reviewed_by === AC && l11.bank_account_id === checking,
  "the approved line records its category, entry, bank account and reviewer");
ok(e11.length === 2 && e11[0].name === "Office Expenses" && Number(e11[0].debit) === 200 && e11[1].name === "Chase Checking" && Number(e11[1].credit) === 200,
  "money out: debit the category, credit the bank ($200 office supplies)", JSON.stringify(e11));
const e12 = await entryLines((await line(U("12"))).journal_entry_id);
ok(e12[0].name === "Sales Revenue" && Number(e12[0].credit) === 1000 && e12[1].name === "Chase Checking" && Number(e12[1].debit) === 1000,
  "money in: debit the bank, credit the category ($1,000 sales)", JSON.stringify(e12));
const entry11 = await one(`SELECT source_type, source_id, entry_date::text AS d, status FROM public.journal_entries WHERE id = '${l11.journal_entry_id}'`);
ok(entry11.source_type === "bank_line" && entry11.source_id === U("11") && entry11.d === "2026-03-01" && entry11.status === "posted",
  "the entry is dated the bank date and points back at its line");

const bal = async (biz = books1, to = "2026-12-31") => Object.fromEntries(
  (await as(O, () => q(`SELECT name, balance FROM public.account_balances('${biz}', '${to}')`))).map((r) => [r.name, Number(r.balance)]));
let b = await bal();
ok(b["Chase Checking"] === 1800 && b["Office Expenses"] === 200 && b["Sales Revenue"] === 1000,
  "balances: checking $1,000 opening + $1,000 - $200 = $1,800", JSON.stringify(b));

const again = (await as(A1, () => one(`SELECT public.approve_bank_lines(ARRAY['${U("11")}','${U("12")}']::uuid[]) AS r`))).r;
ok(again.approved === 0 && again.skipped.every((s) => s.reason.startsWith("not under review")), "approving again posts nothing", JSON.stringify(again));
const perSource = await one(`SELECT count(*)::int AS n FROM public.journal_entries WHERE source_type = 'bank_line' AND source_id = '${U("11")}'`);
ok(perSource.n === 1, "one entry per approved line, never two");

// Posted lines are protected.
err = await as(AC, () => fails(() => q(`DELETE FROM public.client_statement_transactions WHERE id = '${U("11")}'`)));
ok(has(err, "LINE_POSTED"), "an approved line can't be deleted", err ?? "");
err = await as(AC, () => fails(() => q(`UPDATE public.client_statement_transactions SET amount = 999 WHERE id = '${U("11")}'`)));
ok(has(err, "LINE_POSTED"), "an approved line's amount can't be edited", err ?? "");
await as(AC, () => q(`UPDATE public.client_statement_transactions SET notes = 'receipt filed' WHERE id = '${U("11")}'`));
ok((await line(U("11"))).notes === "receipt filed", "notes on an approved line can still be edited");

// ---------------------------------------------------------------------------
// Recategorize, unapprove, split, exclude
// ---------------------------------------------------------------------------
err = await as(AC, () => fails(() => q(`SELECT public.recategorize_bank_line('${U("11")}', '${supplies}', '  ')`)));
ok(has(err, "REASON_REQUIRED"), "recategorizing needs a reason");
const newEntry = (await as(AC, () => one(`SELECT public.recategorize_bank_line('${U("11")}', '${supplies}', 'printer paper, not office rent') AS id`))).id;
const oldEntry = await one(`SELECT status FROM public.journal_entries WHERE id = '${l11.journal_entry_id}'`);
l11 = await line(U("11"));
ok(oldEntry.status === "voided" && l11.journal_entry_id === newEntry && l11.account_id === supplies && l11.status === "approved",
  "recategorizing voids the old entry and posts a new one; the line stays approved");
b = await bal();
ok(b["Office Expenses"] === 0 && b["Supplies"] === 200 && b["Chase Checking"] === 1800, "balances move from Office Expenses to Supplies", JSON.stringify(b));
const recatAudit = await one(`SELECT details FROM public.audit_logs WHERE entity_id = '${U("11")}' AND action = 'bank_line_category_changed'`);
ok(recatAudit?.details?.before?.account_id === officeExp && recatAudit.details.after.account_id === supplies && recatAudit.details.reason.includes("printer"),
  "the audit log keeps before, after and why", JSON.stringify(recatAudit));

err = await as(AC, () => fails(() => q(`SELECT public.unapprove_bank_line('${U("12")}', '')`)));
ok(has(err, "REASON_REQUIRED"), "unapproving needs a reason");
await as(AC, () => q(`SELECT public.unapprove_bank_line('${U("12")}', 'duplicate of a deposit')`));
const l12 = await line(U("12"));
ok(l12.status === "for_review" && l12.journal_entry_id === null && l12.suggested_account_id === sales && l12.suggestion_source === "manual",
  "unapproving returns the line to review and keeps its category as the suggestion");
b = await bal();
ok(b["Chase Checking"] === 800 && b["Sales Revenue"] === 0, "the unapproved line's entry is voided (checking back to $800)", JSON.stringify(b));

err = await as(AC, () => fails(() => q(`UPDATE public.client_statement_transactions SET split = $1::jsonb WHERE id = '${U("13")}'`,
  [JSON.stringify([{ account_id: meals, amount: 30 }, { account_id: travel, amount: 10 }])])));
ok(has(err, "INVALID_SPLIT"), "a split must add up to the line amount", err ?? "");
err = await as(AC, () => fails(() => q(`UPDATE public.client_statement_transactions SET split = $1::jsonb WHERE id = '${U("13")}'`,
  [JSON.stringify([{ account_id: meals, amount: 30 }, { account_id: c2office, amount: 20 }])])));
ok(has(err, "INVALID_ACCOUNT"), "a split can't use another client's account", err ?? "");
await as(AC, () => q(`UPDATE public.client_statement_transactions SET split = $1::jsonb WHERE id = '${U("13")}'`,
  [JSON.stringify([{ account_id: meals, amount: "30.00", memo: "lunch with client" }, { account_id: travel, amount: 20 }])]));
const r13 = (await as(AC, () => one(`SELECT public.approve_bank_lines(ARRAY['${U("13")}']::uuid[]) AS r`))).r;
const e13 = await entryLines((await line(U("13"))).journal_entry_id);
ok(r13.approved === 1 && e13.length === 3 && Number(e13[0].debit) === 30 && Number(e13[1].debit) === 20 && Number(e13[2].credit) === 50,
  "a split line posts one debit per part and one bank credit", JSON.stringify(e13));

const nEx = (await as(AC, () => one(`SELECT public.exclude_bank_lines(ARRAY['${U("14")}']::uuid[], 'personal, paid back') AS n`))).n;
ok(nEx === 1 && (await line(U("14"))).status === "excluded", "a line can be excluded (nothing posted)");
const exApprove = (await as(AC, () => one(`SELECT public.approve_bank_lines(ARRAY['${U("14")}']::uuid[], NULL, '${checking}') AS r`))).r;
ok(exApprove.approved === 0, "an excluded line can't be approved until it's included again");
await as(AC, () => q(`SELECT public.include_bank_lines(ARRAY['${U("14")}']::uuid[])`));
ok((await line(U("14"))).status === "for_review", "and can be put back under review");

// ---------------------------------------------------------------------------
// Transfers and matching
// ---------------------------------------------------------------------------
await as(AC, () => q(`UPDATE public.client_statement_transactions SET bank_account_id = '${checking}' WHERE id = '${U("15")}'`));
await as(AC, () => q(`SELECT public.approve_bank_lines(ARRAY['${U("15")}']::uuid[], '${savings}')`));
await insLine(AC, U("31"), { bank: savings, dir: "in", amount: 100, date: "2026-03-06", desc: "TRANSFER FROM CHECKING" });
const cands = await as(AC, () => q(`SELECT * FROM public.bank_line_match_candidates('${U("31")}')`));
const transferEntry = (await line(U("15"))).journal_entry_id;
ok(cands.length === 1 && cands[0].journal_entry_id === transferEntry,
  "the savings side of a transfer finds the entry already posted from checking", JSON.stringify(cands));
await as(AC, () => q(`SELECT public.match_bank_line('${U("31")}', '${transferEntry}')`));
const l31 = await line(U("31"));
ok(l31.status === "matched" && l31.journal_entry_id === transferEntry, "matching links the line without posting again");
b = await bal();
ok(b["Chase Savings"] === 100 && b["Chase Checking"] === 650, "the transfer moves $100 once ($750 - $100: checking $650, savings $100)", JSON.stringify(b));
await insLine(AC, U("32"), { bank: savings, dir: "in", amount: 100, date: "2026-03-06", desc: "TRANSFER FROM CHECKING (dup)" });
err = await as(AC, () => fails(() => q(`SELECT public.match_bank_line('${U("32")}', '${transferEntry}')`)));
ok(has(err, "NO_MATCH"), "an entry can be matched to one line only", err ?? "");
await insLine(AC, U("33"), { bank: savings, dir: "in", amount: 99, date: "2026-03-06" });
ok((await as(AC, () => q(`SELECT * FROM public.bank_line_match_candidates('${U("33")}')`))).length === 0, "a different amount is not a match candidate");

// A hand-made entry, matched, then voided: the line goes back to review.
const manual = (await as(AC, () => one(`SELECT public.post_journal_entry($1, '2026-03-12', 'Cash sale', NULL, $2::jsonb) AS id`,
  [books1, JSON.stringify([{ account_id: checking, debit: 75, credit: 0 }, { account_id: otherIncome, debit: 0, credit: 75 }])]))).id;
await insLine(AC, U("34"), { bank: checking, dir: "in", amount: 75, date: "2026-03-13", desc: "DEPOSIT" });
await as(AC, () => q(`SELECT public.match_bank_line('${U("34")}', '${manual}')`));
ok((await line(U("34"))).status === "matched", "a deposit can be matched to a journal entry entered by hand");
await as(AC, () => q(`SELECT public.void_journal_entry('${manual}', 'entered twice')`));
const l34 = await line(U("34"));
ok(l34.status === "for_review" && l34.journal_entry_id === null, "voiding the matched entry sends the line back to review");
err = await as(AC, () => fails(() => q(`SELECT public.void_journal_entry('${transferEntry}', 'try')`)));
ok(!!err, "an entry posted from a bank line can't be voided as a manual entry", err ?? "");

// ---------------------------------------------------------------------------
// Rules and learned suggestions
// ---------------------------------------------------------------------------
err = await as(E1, () => fails(() => q(`INSERT INTO public.bank_rules (business_id, name, match_text, account_id) VALUES ('${books1}', 'Comcast', 'comcast', '${utilities}')`)));
ok(!!err, "an employee can't create rules", err ?? "");
err = await as(AC, () => fails(() => q(`INSERT INTO public.bank_rules (business_id, name, match_text, account_id) VALUES ('${books1}', 'Bad', 'x', '${c2office}')`)));
ok(has(err, "INVALID_ACCOUNT"), "a rule can't point at another client's account", err ?? "");
await as(AC, () => q(`INSERT INTO public.bank_rules (business_id, name, match_text, direction, account_id, set_payee) VALUES ('${books1}', 'Comcast', 'comcast', 'out', '${utilities}', 'Comcast')`));
ok((await as(X, () => q(`SELECT id FROM public.bank_rules`))).length === 0, "another firm can't see the rules");
await insLine(AC, U("41"), { desc: "COMCAST CABLE 8774", amount: 120 });
await insLine(AC, U("42"), { desc: "COMCAST REFUND", amount: 20, dir: "in" });
await as(AC, () => q(`SELECT public.suggest_bank_lines('${books1}')`));
const l41 = await line(U("41")), l42 = await line(U("42"));
ok(l41.suggested_account_id === utilities && l41.suggestion_source === "rule" && Number(l41.suggestion_confidence) === 0.95 && l41.payee === "Comcast",
  "a vendor rule suggests its category and renames the payee", JSON.stringify([l41.suggestion_source, l41.payee]));
ok(l42.suggested_account_id === null, "a money-out rule doesn't touch money in");
ok(l41.status === "for_review", "a rule only suggests; it never posts");

await insLine(AC, U("43"), { desc: "STAPLES 0042", payee: "Staples", amount: 15, suggested: officeExp });
await as(AC, () => q(`SELECT public.approve_bank_lines(ARRAY['${U("43")}']::uuid[])`));
await insLine(AC, U("44"), { desc: "STAPLES 0077", payee: "STAPLES #77", amount: 18 });
await as(AC, () => q(`SELECT public.suggest_bank_lines('${books1}', ARRAY['${U("44")}']::uuid[])`));
const l44 = await line(U("44"));
ok(l44.suggested_account_id === officeExp && l44.suggestion_source === "history" && Number(l44.suggestion_confidence) === 0.8,
  "a payee approved before is suggested the same category next time (history, 80%)", JSON.stringify([l44.suggestion_source]));
await as(AC, () => q(`SELECT public.suggest_bank_lines('${books1}')`));
ok((await line(U("21"))).suggested_account_id === supplies, "re-running suggestions never overwrites a person's choice");

// ---------------------------------------------------------------------------
// Lock date: a batch is all or nothing
// ---------------------------------------------------------------------------
await insLine(AC, U("51"), { date: "2026-02-15", amount: 40, suggested: supplies });
await insLine(AC, U("52"), { date: "2026-04-15", amount: 60, suggested: supplies });
await as(O, () => q(`SELECT public.set_lock_date('${books1}', '2026-02-28')`));
err = await as(AC, () => fails(() => q(`SELECT public.approve_bank_lines(ARRAY['${U("52")}','${U("51")}']::uuid[])`)));
ok(has(err, "PERIOD_LOCKED"), "approving into a closed period is refused", err ?? "");
ok((await line(U("52"))).status === "for_review" && (await line(U("51"))).status === "for_review",
  "and the rest of the batch isn't half-posted");
err = await as(AC, () => fails(() => q(`SELECT public.unapprove_bank_line('${U("43")}', 'test')`)));
ok(err === null, "lines after the lock date can still be unapproved", err ?? "");

// ---------------------------------------------------------------------------
// Isolation between clients, summary, history
// ---------------------------------------------------------------------------
err = await as(AC, () => fails(() => q(`SELECT public.approve_bank_lines(ARRAY['${U("52")}']::uuid[], '${c2office}')`)));
ok(has(err, "INVALID_ACCOUNT"), "a line can't be approved to another client's account", err ?? "");
const c2before = await one(`SELECT count(*)::int AS n FROM public.journal_entries WHERE business_id = '${books2}'`);
ok(c2before.n === 0, "nothing from client 1 ever lands in client 2's books");

const sum = (await as(E1, () => one(`SELECT public.bank_lines_summary('${books1}') AS s`))).s;
ok(sum.by_status.approved === 3 && sum.by_status.matched === 1 && sum.by_status.for_review > 0 && sum.by_bank_account.length >= 2,
  "the summary counts lines by status and bank account", JSON.stringify(sum));
const hist = await as(E1, () => q(`SELECT action, user_name FROM public.bank_line_history('${U("11")}')`));
const actions = hist.map((h) => h.action);
ok(actions.includes("bank_line_approved") && actions.includes("bank_line_category_changed") && hist.some((h) => h.user_name === "Cal Accountant"),
  "a line's history shows each step and who did it", JSON.stringify(actions));
const editAudit = await one(`SELECT details FROM public.audit_logs WHERE entity_id = '${U("21")}' AND action = 'bank_line_edited'`);
ok(editAudit?.details?.after?.suggested_account_id === supplies, "direct edits of a line under review are audited too");
err = await as(E2, () => fails(() => q(`SELECT * FROM public.bank_line_history('${U("11")}')`)));
ok(has(err, "NOT_FOUND"), "history is private to people who can reach the client");

const integrity = await as(AC, () => q(`SELECT * FROM public.ledger_integrity('${books1}')`));
ok(integrity.every((r) => r.ok), "ledger integrity checks pass after all of the above", JSON.stringify(integrity));
b = await bal();
ok(b["Chase Checking"] === 650 && b["Supplies"] === 200 && b["Meals"] === 30 && b["Travel"] === 20 && b["Chase Savings"] === 100,
  "final balances are exactly what the approved lines say", JSON.stringify(b));

// ---------------------------------------------------------------------------
// Imports and deleting
// ---------------------------------------------------------------------------
const imp = (await as(AC, () => one(`INSERT INTO public.client_statement_imports (client_id, file_name) VALUES ('${C2}', 'bob.csv') RETURNING id`))).id;
await as(AC, () => q(`INSERT INTO public.client_statement_transactions (id, client_id, import_id, txn_date, description, amount, direction, type, category, fingerprint, bank_account_id)
  VALUES ('${U("61")}', '${C2}', '${imp}', '2026-05-01', 'OFFICE DEPOT', 80, 'out', 'expense', 'Office expense', 'bob1', '${c2bank}')`));
await as(AC, () => q(`SELECT public.suggest_bank_lines('${books2}')`));
await as(AC, () => q(`SELECT public.approve_bank_lines(ARRAY['${U("61")}']::uuid[])`));
err = await as(AC, () => fails(() => q(`DELETE FROM public.client_statement_imports WHERE id = '${imp}'`)));
ok(has(err, "LINE_POSTED"), "undoing an import that has approved lines is refused", err ?? "");
const c2entry = (await line(U("61"))).journal_entry_id;
await db.exec(`DELETE FROM public.clients WHERE id = '${C2}'`);
const kept = await one(`SELECT status FROM public.journal_entries WHERE id = '${c2entry}'`);
ok(kept?.status === "posted", "deleting a whole client is allowed; its books and entries are kept");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
