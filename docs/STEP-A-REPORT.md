# Accounting modules: Step A, client books

Branch: `claude/exciting-cori-rm9nap` · 2026-12-17 · **Database installed on production on 2026-12-17** by the owner via the SQL Editor, using `supabase/install/2026-12-17_ledger_and_client_books.sql` after a backup into `private_backup`. Result: 2 firm books, 0 accounts without books, 2 legacy entries, 18 system accounts, 43 report lines, 45 template accounts, all as expected. The installer was not recorded in Supabase's migration history; the migrations are idempotent, so `supabase db push` later is harmless. The frontend reaches majrbooks.com only when this branch is merged to `main`.

This is step A of the plan in `ACCOUNTING-MODULES-AUDIT-AND-PLAN.md`, built with the decisions you approved (D1–D5).

## What was built

### Database: `20261217100000_client_books.sql`
- **Each bookkeeping client gets its own set of books.** A book is a `business` owned by the firm and linked to the client through `businesses.client_id`.
  - Every ledger rule from Phase 2A applies inside a client's books: balanced entries, lock date, immutability and one posting per source.
  - An entry can never use another client's accounts. The posting engine refuses it.
- **`ensure_client_books(client)`** creates a client's books the first time anyone opens them, and seeds a standard chart.
  - **Standard chart:** 45 accounts numbered 1000–7100, with Schedule C lines.
  - **Brief coverage:** it covers every category in the brief, including cash, AR, inventory, fixed assets, AP, credit cards, loans, owner equity and draws, retained earnings, sales and service revenue, COGS, and the expense lines.
  - **Audit:** creating a client's books is written to the audit log.
  - **Existing data:** no existing data is copied or posted.
- **Report structure on accounts:**
  - `report_group` places each account on a line of the P&L or balance sheet. The lines are listed in the `coa_report_groups` table.
  - `cash_flow_activity` says where the account goes on the cash flow statement: operating, investing, financing or cash. It defaults from the account class.
  - `is_bank_account` and `tax_line` complete the new columns.
  - A trigger checks that the report line matches the account class.
  - **Existing accounts are backfilled:** only these descriptive columns are filled in. No balances or entries change.
- **`add_bank_account(...)`** creates a checking, savings, cash or credit-card account in the books.
  - It can link the account to the client's existing bank record.
  - It can post an opening balance against Opening Balance Equity through the posting engine.
- **`add_template_accounts(books)`** adds any standard accounts that are missing. It never renames or duplicates an account.
- **`list_my_books()`** returns the firm's books plus every client the user may reach, with the user's role in each.
- **Permissions (D3):**
  - **Rule:** the firm owner, admins and accountants reach every client's books, and an employee reaches only the clients assigned to them. This is `can_access_client_books`.
  - **Who can edit:** admins and accountants can edit a client's books. Employees can only view them.
  - **Where it is enforced:** it is enforced in the database through RLS and the SECURITY DEFINER functions, not by filtering on screen.
  - **Firm isolation:** one firm can never see another firm's books.

### Behavior changes to know about
1. **Employees see less than before:**
   - client bank-statement lines appear only for the clients assigned to them;
   - the firm dashboard figures count only those clients;
   - admins and accountants are unaffected.
2. **Chart of Accounts shows ledger balances.** It no longer shows the typed-in "QuickBooks balance". The CSV import brings in accounts only, not balances.
3. **Firm screens no longer mix in client books.** Client books share the firm's user id. So General Ledger, Balance Sheet, Trial Balance, Journal Entry report, Bank Reconciliation, Bank Transactions, Transactions and the dashboard now also filter by the firm's own books.
4. **"Sales" account name:** in new client books only, the system account is named "Sales Revenue". Existing books keep "Sales".

### Frontend
- **Books picker** (`BooksContext`, `BooksPicker`) chooses the firm's books or a client's. The choice is remembered per user.
  - **Where:** it appears on Chart of Accounts, Bank Accounts and Journal Entries.
  - **View-only users:** they see a "View only" badge, and the edit actions are hidden.
- **Chart of Accounts** has been rebuilt:
  - summary cards per account class, plus search and filters;
  - each account's report line, Schedule C line and ledger balance;
  - add, edit, deactivate, delete (only when unused) and batch actions;
  - CSV export with a formula-injection guard, CSV import, and "Add standard accounts".
- **Bank Accounts** is a new page:
  - each bank and card account with its ledger balance;
  - the client's bank records that aren't in the books yet, each with an "Add to books" button;
  - an add dialog with an opening balance.
- **Client details** gets an **Open books** button.
- **Navigation:**
  - The firm menu gets an Accounting → Client books group: Chart of accounts, Bank accounts and Journal entries.
  - The business menu gets Bank accounts.

## Verification

| Check | Result |
|---|---|
| `npm run test:db-sim`: the real migrations on in-memory Postgres (PGlite) | client-books **71/71** (migrations by date) and **76/76** (production order, below), firm-workspace 54/54, partner-enroll 26/26 |
| `npx vitest run` | 189 passed |
| `npm run build` | passes |
| Typecheck (`tsc -p tsconfig.app.json`) | 5 errors, all of them there before this step; none from this step |
| ESLint | 235 errors / 68 warnings, down from 243 / 69; the only new finding is 1 fast-refresh warning |
| Browser check against a mocked Supabase | chart, bank accounts, add bank account, journal entries for a client and creating a client's books on first open all work; 0 console errors |

**What the 64 database checks cover:**
- running the migration twice;
- the backfill;
- template completeness;
- permissions for each role, including D3 assignment, reassignment, deactivation and the module-access override;
- isolation between two firms and between clients;
- bank-line RLS;
- opening balances;
- the brief's example: $2,000 service revenue and $500 office supplies, with balances and integrity checked;
- refusals for an unbalanced entry and for a cross-client account;
- protection of accounts that are in use;
- a deleted client's books are kept but can't be reached.

**Mutation testing:** I broke the employee assignment rule and the accountant role on purpose. The tests caught both.

## To deploy

**Production is missing the phase 2 ledger migrations.** The first attempt to install step A failed with `column "business_id" does not exist`, and nothing was saved. A read-only check on 2026-12-17 showed the firm workspace and client statements are live, but the books (`businesses`) and the posting engine are not.

Step A now checks for these first. If any is missing, it stops before changing anything and names the files to install.

**Install order** (staging first, then production; each file in its own SQL Editor run):

| # | File | What it does to existing data |
|---|---|---|
| 0 | Backup (SQL below) | Copies the ledger tables into `private_backup` |
| 1 | `20261105100000_phase2_businesses.sql` | Creates books for every account owner and tags existing accounts and journal entries with them. Journal tables become write-only through the posting functions. |
| 2 | `20261105110000_phase2_ledger_engine.sql` | Classifies existing accounts and adds the 9 system accounts, adopting same-named accounts. Existing journal entries are kept unchanged and flagged legacy. New invoices and payments post through the engine. |
| 3 | `20261106100000_phase1_dashboard_permissions.sql` | Functions only |
| 4 | `20261217090000_firm_books_after_ledger.sql` | **New.** Firm workspace ran before step 1 on production, so its "staff work in the firm's books" part was skipped. Step 1 would bring back an older rule that opens a staff member's *own* books if they ever had any. This puts the firm rule back. |
| 5 | `20261217100000_client_books.sql` | Step A |

```sql
-- 0. Backup (the project is on the Free plan: no automatic backups)
CREATE SCHEMA IF NOT EXISTS private_backup;
CREATE TABLE private_backup.chart_of_accounts_20261217   AS TABLE public.chart_of_accounts;
CREATE TABLE private_backup.journal_entries_20261217     AS TABLE public.journal_entries;
CREATE TABLE private_backup.journal_entry_lines_20261217 AS TABLE public.journal_entry_lines;
CREATE TABLE private_backup.invoices_20261217            AS TABLE public.invoices;
CREATE TABLE private_backup.invoice_payments_20261217    AS TABLE public.invoice_payments;
```

**How this order is tested:** `client-books-production-order.test.mjs` installs the migrations in this exact order, on top of data that exists before them: staff, clients, bank lines, accounts, a hand-made posted journal entry and a staff member with books of their own. It checks:
- step A refuses to install early and leaves nothing behind;
- the old entry is kept unchanged as legacy in the firm's books;
- every account gets books;
- every staff role, including a staff member with books of their own, works in the firm's books;
- a new invoice posts to the firm's books;
- the firm's integrity checks pass;
- then all the step A checks.

When I removed step 4, the test failed.

**After installing, check on staging:**
- an employee sees only their assigned clients;
- opening a client's books creates the standard chart;
- Journal Entries opens the firm's books for staff.

## Next
Step B: transaction management. The client's bank lines will move into the client's books:
- suggested categories that staff approve (nothing posts automatically);
- matching, splits and exclusions;
- vendor rules;
- audit of every change.
