# Accounting modules: audit and implementation plan

Covers Transaction Management, Invoicing & Billing, and Financial Reports.

Branch: `claude/exciting-cori-rm9nap` · 2026-12-17 · **Phase 1 of the brief: audit and plan only. No code, schema or data has been changed.**

## 1. Summary

MAJR Books already has most of the accounting core the brief asks for. What's missing is the connection between it and the firm's **bookkeeping clients**.

**What already exists and is reused:**
- A double-entry posting engine (`_post_entry`, Phase 2A). It checks that debits equal credits, keeps posted entries locked, supports void and reverse, enforces a lock date and idempotency, and writes an audit log.
- Invoices and payments already post to it through database triggers.
- Firm workspaces, staff permissions and RLS.

**The core problem:** the engine keeps books per `business`, and today the only business is the **firm's own** ("Your Books").
- Bookkeeping clients' bank lines sit in `client_statement_transactions`. They are tagged with a free-text Schedule C category and never reach a ledger.
- The report pages (P&L, Balance Sheet, Cash Flow, GL) read the old single-entry `transactions` table or typed-in balances, not the ledger.

So "every transaction flows into the ledger and the reports" doesn't hold for clients yet.

**The plan in one line:** give each bookkeeping client its own set of books by reusing the existing `businesses` table, which already has a `client_id` column reserved for this. Then:
- feed client bank lines through approval into the existing posting engine
- rebuild the reports on the ledger
- add reconciliation
- tighten invoicing, which is the *firm's* own books billing its clients

## 2. What was inspected

| Area | Where | Finding |
|---|---|---|
| Stack | `package.json`, `src/`, `supabase/` | React + Vite + shadcn frontend; Supabase (Postgres + RLS + edge functions). 84 migrations. No separate API server: authorization lives in RLS and `SECURITY DEFINER` functions. |
| Prior work | `docs/*.md` | Audit (2026-11-04), blueprint gap analysis, Phase 0 security, Phase 1 navigation, Phase 2A ledger engine, firm workspace (2026-12-12). |
| Tests | `npm test`, `scripts/db-sim/*` | **Baseline today:** 181 unit tests pass; in-memory Postgres (PGlite) suites pass 54/54 (firm workspace) and 26/26 (partner enroll); typecheck shows the 5 errors that were already there. pgTAP suites in `supabase/tests/` need a staging DB. |

## 3. Existing architecture

### 3.1 Tenancy, auth and permissions ✅ reuse

- **A firm is its main account's user id.**
  - Staff are linked through `team_members (owner_id = firm, user_id = staff)`.
  - `my_firm()` and `claim_team_membership()` resolve a login to its firm.
  - In the frontend, `useAuth().firmId` gives the firm's id.
- **Module permissions** (`module_access`, with role defaults via `default_module_permission`) cover CRM, Bookkeeping, Invoices and Tax, each with view/add/edit/delete. They are enforced in RLS (`firm_ids_with(module, action)`).
- **Client access** goes through `can_access_client(client_id)`, which allows the firm owner and active staff. It does *not* restrict staff to their assigned clients; `clients.assigned_staff_id` is used only for filtering.
- **Ledger access** is by business membership (`business_members`, `is_business_member`, `can_keep_books`). Journal tables have **no write policies**: every write goes through posting functions.

### 3.2 Clients ✅ reuse

- `clients` is firm-owned via `user_id`. It holds name, business name, contact, client number, type, service type, tax id, assigned staff and status.
- `client_bank_accounts` holds per-client bank accounts. It is display-only and isn't connected to any ledger account.
- `client_subscriptions` holds per-client plan name, price, billing cycle and next billing date. It doesn't create invoices.

### 3.3 Ledger engine ✅ reuse, extend

- **Accounts:** `chart_of_accounts` has six classes (asset, liability, equity, income, **cogs**, expense) with normal balances, numbers, parents, 9 protected system accounts, and archive-not-delete.
- **Entries:** `journal_entries` / `journal_entry_lines` record status (draft/posted/voided), `source_type` + `source_id`, an idempotency key, and the reversal link.
- **Posting functions:** `_post_entry`, `_void_entry`, `post_journal_entry`, `void_journal_entry`, `reverse_journal_entry`, `set_lock_date`.
- **Read functions:** `account_balances`, `account_register`, `ledger_integrity`, and the `ledger_lines` view.
- **Rules enforced in the database:**
  - V1 balanced (deferred constraint)
  - V2 at least 2 lines, each one-sided
  - V3 same-business accounts
  - V4 posted entries are immutable
  - V5 lock date
  - V6 no inactive accounts
  - V7 each source posts once
  - V8 idempotency
  - V10 no over-payment
  - V15 cents
  - V16 system accounts protected

### 3.4 Transactions: three separate stores ❌ the main gap

| Store | Owner | Used by | Posts to ledger? |
|---|---|---|---|
| `client_statement_transactions` + `client_statement_imports` | Bookkeeping client | Client page, import dialog, Schedule C, firm dashboard | **No.** `category` is free text (Schedule C names); `type` is income/expense/transfer/personal/needs_review |
| `transactions` | Firm's own books | P&L, Cash Flow, GL, Bank Transactions page | **No.** Single-entry |
| `bank_transactions` + `reconciliation_matches` | Firm's own books | Bank Reconciliation page | **No** |

**Already good in `client_statement_transactions`:**
- CSV/Excel import with column mapping (`statementImport.ts`)
- duplicate detection by fingerprint (`UNIQUE (client_id, fingerprint)`)
- rule- and workbook-based category suggestions (`categorizeRules.ts`, `sheetCategories.ts`)
- import history

**Missing there:**
- a bank account per line
- chart-of-accounts categories
- an approval status
- posting
- matching to existing records
- an audit trail of category changes

### 3.5 Invoicing (the firm billing its clients) 🟡 reuse, extend

**Tables:** `invoices`, `invoice_line_items`, `invoice_payments`, `recurring_invoices` (+ line items), `invoice_templates` and `tax_rates` exist, and staff can use them.

**Posting and payments:**
- An invoice posts Dr AR / Cr Sales / Cr Sales Tax Payable.
- A payment posts Dr Undeposited Funds / Cr AR, recalculates `amount_paid` and status, and refuses over-payment.
- Edits void and re-post. PDF export (`invoiceExport.ts`) and the `send-invoice` email function exist.

**Gaps:**
- **No link to the client.** Invoices and recurring invoices store `client_name`/`client_email` as text, so aging and statements by client are unreliable.
- **Invoice numbers aren't unique.** There is no constraint, and recurring invoices use `prefix-<timestamp>`.
- **Statuses** are draft / pending / paid / overdue / cancelled. There is no *Sent*, *Partially paid* or *Void*, and *Overdue* depends on a cron job.
- **No per-line income account.** Everything credits the system "Sales" account, and there's no discount field.
- **Recurring generation** (`generate-recurring-invoices` edge function) isn't atomic and has no per-period guard, so a retried or overlapping run can create duplicates. It has no biweekly or custom schedule and doesn't record the last run.
- **Payments** are hard-deleted, with no refund record. There is no payment reference field, and no deposit-to-bank step from Undeposited Funds.
- **Billing arrangements and AR:** no service packages, hourly billing arrangements or AR aging report. Customer statements are missing.

### 3.6 Reports ❌ rebuild on the ledger

| Page | Reads today | Problem |
|---|---|---|
| `ProfitAndLoss.tsx` | `transactions` | Ignores invoices, journal entries and client books |
| `BalanceSheet.tsx` | `chart_of_accounts` stored balances | Typed-in numbers; does not balance |
| `CashFlow.tsx` | `transactions` | Not derived from cash accounts |
| `GeneralLedger.tsx` | mix of `journal_entries` + `transactions` | Two sources |

The reports have no client selector, no cash/accrual basis and no period comparison. `jspdf` and `xlsx` are already installed and used for exports.

## 4. Gap list against the brief

| Brief item | Status | Notes |
|---|---|---|
| 1.1 Transaction dashboard (columns, filters, sort, export, edit/delete with permissions) | 🟡 | Per-client list exists on the client page. No cross-client dashboard, bank-account column, payee or status. |
| 1.2 Categorization via Chart of Accounts, custom categories, vendor defaults, bulk, uncategorized queue, audit | 🟡 | Free-text categories only; rules exist in code (`categorizeRules.ts`) and an unused `transaction_rules` table. |
| 1.3 CSV import, mapping, dedupe, match, suggest, approve, history | 🟡 | Import, mapping, dedupe and history done. Match and approval are missing. AI suggestions (`categorize-transaction`) aren't auto-posted, which is correct. |
| 1.4 Double-entry, balanced, edit/void/reverse, audit | ✅ engine / ❌ for clients | Engine done; client lines don't use it. |
| 1.5 Reconciliation (statement balance, match, difference = 0, status) | ❌ | Matching UI for firm books only; no statement balance, status or lock. |
| 2.1–2.2 Invoice dashboard and creation | 🟡 | Exists; needs client link, statuses, discount, unique numbers, history. |
| 2.3 Billing arrangements (fixed, hourly, packages) | 🟡 | `client_subscriptions` (fixed only); time-to-invoice dialog exists. |
| 2.4 Recurring invoices with duplicate prevention | 🟡 | Exists; unsafe against duplicates. |
| 2.5 Payments (partial, multiple, refunds, reversals) | 🟡 | Partial and multiple done; refunds and reversals missing. |
| 2.6 AR dashboard and aging | ❌ | |
| 2.7 Ledger integration, no double revenue, basis | ✅ accrual posting / ❌ cash-basis reporting | |
| 3.1–3.4 P&L, Balance Sheet, Cash Flow with client, period, basis, compare | ❌ | Rebuild on `ledger_lines`. |
| 3.5 General Ledger with running balance, source link, export | 🟡 | `account_register` gives running balance; page needs rebuild. |
| 3.6 PDF/Excel/CSV/print with header and page numbers | 🟡 | Libraries present; a shared report exporter is needed. |
| 4 Multi-firm isolation, IDs on every record, DB transactions, audit | 🟡 | Firm isolation done; client books need `business_id` scoping. |

## 5. Proposed design

### 5.1 One set of books per bookkeeping client (the key decision)

- **One business per client.** Each client gets one `businesses` row with `client_id` set, owned by the firm owner (`owner_user_id = clients.user_id`). The firm's own books stay its default business.
  - "Client" in every filter means "that client's business".
  - Invoicing (Module 2) posts to the **firm's** business.
- **Created on demand** by `ensure_client_books(client_id)` when someone first opens a client's accounting screens. It creates no rows for clients nobody opens. It seeds the chart of accounts from a template (5.2).
- **Access:**
  - `is_business_member` / `can_keep_books` are extended so that, for a client business, firm staff get access through the existing firm permissions: `can_access_client` plus the **Bookkeeping** module permission. That avoids copying every staff × client pair into `business_members`.
  - One source of truth remains: `team_members` + `module_access`. Other firms get nothing.
  - Client portal users get no ledger access in this project, unless you want read-only reports for them.
- **Accounting basis:** `businesses.accounting_method` (already present) sets each client's default report basis. Reports can still switch basis.

### 5.2 Chart of accounts template

- **Columns added to `chart_of_accounts`:**
  - `report_group`: the P&L or Balance Sheet line it rolls into, e.g. `operating_expense.rent`, `current_asset.cash`.
  - `cash_flow_activity`: `cash`, `operating`, `investing` or `financing`.
  - `is_bank_account`
  - `tax_line`: the Schedule C line, reusing the `scheduleC.ts` mapping.
- **Seed data:** `coa_template_accounts` holds every account listed in the brief across Income, COGS (Materials, Direct Labor, Other Direct Costs), Expenses, Assets (incl. Accumulated Depreciation, Inventory), Liabilities and Equity (Owner Contributions, Owner Draws, Retained Earnings).
- **Editable per client:** accounts are copied into each client business, so firms can rename them, add custom ones or archive them. Nothing is hardcoded in the UI.
- **Old categories:** a mapping from the current free-text categories (Schedule C names) to template accounts converts existing categorized lines.

### 5.3 Bank accounts

- A client bank or credit-card account is a `chart_of_accounts` row with `is_bank_account = true`.
- `client_bank_accounts` gains `ledger_account_id`, linking the existing display record to it.

### 5.4 Bank lines → review → posting

`client_statement_transactions` is extended rather than replaced, so current imports and screens keep working. New columns:

| Column | Purpose |
|---|---|
| `business_id` | Client books (backfilled from `client_id`) |
| `bank_account_id` | Which ledger bank account the line belongs to |
| `payee` | Parsed or edited payee/vendor |
| `status` | `for_review` → `approved` (posted) / `excluded` / `matched` |
| `account_id` | Approved category (chart-of-accounts account) |
| `suggested_account_id`, `suggestion_source`, `suggestion_confidence` | Rule, workbook or AI suggestion; **never posted without approval** |
| `journal_entry_id` | The entry it posted, or the existing entry it was matched to |
| `split` (JSONB) | Optional multi-account split, validated to sum to the line amount |

**Server functions** (one database transaction each, permission-checked, idempotent through V7 `source_type = 'bank_line'`):
- `approve_bank_lines(ids[], account_id?)`, which also handles bulk approval:
  - money out: Dr category / Cr bank
  - money in: Dr bank / Cr category
  - transfer: Dr bank B / Cr bank A
- `recategorize_bank_line(id, account_id, reason)`: voids the old entry and posts a new one; history is kept.
- `exclude_bank_line` and `unapprove_bank_line`: unapproving voids the entry.
- `match_bank_line(id, journal_entry_id)`: matches a line to an entry already in the books, e.g. an invoice payment deposit, instead of posting it twice.

**Other changes:**
- **Duplicates:** the fingerprint stays, and its uniqueness moves to `(bank_account_id, fingerprint)`.
- **Vendor defaults:** the existing `transaction_rules` table gains `business_id` and a target `account_id`, e.g. "payee contains *Comcast* → Utilities". Rules fill in *suggestions* only.
- **Audit:** each category change writes `audit_logs` with before/after values, who made it and why.
- **Firm's own books:** the legacy `transactions` / `bank_transactions` stay as they are for now (decision D2).

### 5.5 Reconciliation

**New tables:**
- `bank_reconciliations`:
  - `business_id`, `bank_account_id`, `period_start`, `period_end`
  - `statement_beginning_balance`, `statement_ending_balance`
  - `status` (not_started / in_progress / reconciled)
  - `completed_by`, `completed_at`, `adjustment_entry_id`
- `reconciliation_cleared_lines (reconciliation_id, journal_line_id UNIQUE)`: a ledger line can be cleared once only.

**Behaviour:**
- `complete_reconciliation(id)` recomputes the difference on the server: statement ending balance − (beginning balance + cleared lines). It refuses unless the difference is $0.00.
  - An optional documented adjustment is posted through the engine with a reason.
- Once reconciled, its lines are locked. Undo is admin/accountant only and logged.
- The screen shows:
  - matched lines
  - unmatched deposits
  - outstanding checks and payments
  - possible duplicates (same amount and date ± 3 days)

### 5.6 Invoicing & billing (firm books)

- **Client link:** `invoices.client_id` and `recurring_invoices.client_id` (FK to `clients`, same firm).
  - Backfill only where name or email matches exactly one client.
  - The rest are listed for manual linking; nothing is guessed.
- **Numbering:**
  - `UNIQUE (user_id, invoice_number)` per firm, after a pre-check for existing duplicates. The migration stops and lists them if any exist.
  - New numbers come from `_next_sequence(business, 'invoice')`.
- **Statuses:**
  - add `sent`, `partially_paid` and `void`
  - map `pending` → `sent` and `cancelled` → `void`
  - derive *Overdue* from due date and balance at read time, so it no longer depends on a cron job
- **Lines and discounts:**
  - line items gain `income_account_id` (default Service Revenue) and `service_package_id`
  - invoices gain `discount`
  - posting becomes Dr AR / Cr each line's income account (less discount) / Cr Sales Tax Payable
- **Billing arrangements:**
  - `service_packages` holds each firm's own packages, with name, description, price, billing type (fixed / hourly / package) and cycle.
  - `client_subscriptions` is extended with `service_package_id`, `billing_type` and `hourly_rate`, and becomes each client's billing arrangement.
  - Hourly invoices reuse the time-to-invoice flow.
- **Recurring invoices:**
  - add frequencies `biweekly` and `custom` (interval + unit), plus `last_run_date`
  - `recurring_invoice_runs (recurring_invoice_id, period_start, invoice_id, UNIQUE (recurring_invoice_id, period_start))` blocks duplicates in the database
  - generation moves into `generate_due_recurring_invoices()`, which locks rows (`FOR UPDATE SKIP LOCKED`); the edge function only calls it and sends emails
- **Payments:**
  - add `reference` and `deposit_account_id` (a bank account, or Undeposited Funds)
  - payments are **voided, not deleted**
  - refunds go in `invoice_refunds`, which posts Dr AR / Cr bank and reopens the balance
- **AR:** `ar_aging(business, as_of)` produces current / 1–30 / 31–60 / 61–90 / 90+ by client, plus each client's open invoices and payment history, and customer statements.
- **Bank deposits:** a client payment that shows up in the firm's bank feed is matched to the payment (5.4), never posted as new income. That is how double revenue is avoided.

### 5.7 Reports (all read `ledger_lines`)

**Report functions:** `report_profit_loss`, `report_balance_sheet`, `report_cash_flow`, `report_general_ledger`, `report_trial_balance`. Each takes `(business_id, from, to, basis)` and is grouped by `report_group`.
- **Comparison:** each report returns comparison columns, either previous period or same period last year.
- **Balance Sheet:**
  - Retained earnings = income − expenses before the fiscal year start; current year earnings = this fiscal year.
  - It returns an `out_of_balance` amount. The UI shows a validation error if it isn't zero.
- **Cash Flow:** direct method from movements on `cash_flow_activity = 'cash'` accounts, classified by the other side of each entry. Beginning + net change = ending is checked against the ledger.
- **Cash basis**, derived from the accrual ledger at report time:
  - invoice income is recognized on payment dates, in proportion to amounts paid
  - AR, AP and Undeposited-Funds-only movements are excluded
  - bank-line postings are already cash
  - manual journals touching AR/AP are reported as-is, with a footnote (standard practice)
- **Exports:**
  - one shared exporter (`src/lib/reportExport.ts`) for PDF (jspdf-autotable, with firm, client, title, period, basis, generated date and page X of Y), Excel and CSV
  - CSV cells are protected against formula injection
  - a print stylesheet

### 5.8 Navigation

The brief's ACCOUNTING / SALES & BILLING / REPORTS groups go into the existing `navigation.ts`, with a client picker at the top of accounting pages. The existing branding, sidebar and components are kept, and existing routes are kept as redirects.

## 6. Migrations to be added (none applied yet)

All are idempotent (`IF NOT EXISTS`), additive, and keep existing rows. Each is tested twice against the PGlite simulation.

1. `client_books.sql`: COA columns, template, `ensure_client_books`, access helpers, `client_bank_accounts.ledger_account_id`.
2. `bank_line_posting.sql`: new columns on `client_statement_transactions`, posting/approve/match functions, rules on `transaction_rules`, audit.
3. `ledger_reports.sql`: report functions, cash-basis conversion.
4. `bank_reconciliation.sql`: the reconciliation tables and functions.
5. `billing.sql`: invoice client link, numbering, statuses, discount, line accounts, packages, arrangements, recurring runs, refunds, deposits, AR aging.

**Existing production data:** nothing is moved or re-posted automatically.
- Existing categorized client lines become `for_review`, with their mapped account pre-filled as a suggestion. A person approves them, per client and in bulk, which posts them (decision D1).
- Historical firm invoices already posted by Phase 2A stay as they are.

## 7. Implementation order

| Step | Delivers | Acceptance tests covered |
|---|---|---|
| A. Client books | Per-client business, COA template and editor, bank accounts as ledger accounts, access rules | 13, 14 (isolation) |
| B. Transaction management | Transactions dashboard (all columns and filters, export), review queue, approve/bulk/recategorize/exclude/match, vendor rules, audit history, import tied to bank account | 1, 2, 3, 11 |
| C. Reports | P&L, Balance Sheet, Cash Flow, GL, Trial Balance with client, period, basis and compare; PDF/Excel/CSV/print | 2, 7, 9, 10, 11 |
| D. Reconciliation | Reconciliation workflow and status | 8 |
| E. Invoicing & billing | Client link, numbering, statuses, discount, line accounts, packages and arrangements, safe recurring generation, payments/refunds/deposits, AR dashboard and aging, statements | 4, 5, 6, 12 |
| F. Navigation and hardening | New menu groups, regression pass of existing screens, staging runbook | 15 |

**How each step is checked:**
- database tests in the existing PGlite harness, covering two firms, several clients, every permission role and the accounting assertions
- unit tests for money, cash-basis and export logic
- typecheck and lint with no new errors
- a browser check against a mocked backend

**Test data:** only in test fixtures, never in the live app.

**Still owed on staging:** I have no access to your Supabase project from here. Each step comes with its migration and a pgTAP file to run on **staging** before production, as in earlier phases.

## 8. Decisions needed before step A

| # | Question | My recommendation |
|---|---|---|
| D1 | Existing categorized client lines: post them into the new client ledgers, or start each client fresh from a date with opening balances? | **Pre-fill as suggestions and let staff approve in bulk** per client; offer an opening-balance entry for the start date. Nothing posts without a person approving it. |
| D2 | Firm's own legacy `transactions` / `bank_transactions` (single-entry): migrate into the firm's ledger now, or leave them for later? | **Leave for now** (read-only history); the firm's bank lines use the new review queue from here on. |
| D3 | Brief 1.1 says staff see "their assigned clients". Today any staff with Bookkeeping permission sees every firm client. Restrict to assigned clients? | **Yes for the `staff`/employee role, no for admins and accountants.** Enforced in `can_access_client`. |
| D4 | Do clients (portal users) get read-only access to their own reports? | **Not in this project**, unless you want it. |
| D5 | Is there a **staging** Supabase project I can target for the database tests? | Needed before anything is deployed. |
