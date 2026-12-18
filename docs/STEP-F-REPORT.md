# Accounting modules: Step F, navigation and hardening

Branch: `claude/exciting-cori-rm9nap` · 2026-12-17 · **No database install needed.** Step F changes no tables or functions and posts nothing. It adds a read-only health check to run in the SQL Editor (`supabase/install/2026-12-23_health_check.sql`).

**Health check run on production on 2026-12-18** by the owner: all nine must-be-0 columns are 0, and `invoices_not_in_ledger` = 0 and `paid_amounts_without_payments` = 0. Findings F-1 and F-2 therefore affect no production data, and no backfill is needed (D6 closed: option 1, leave it).

Step F is the last step of the plan (`docs/ACCOUNTING-MODULES-AUDIT-AND-PLAN.md` §5.8 and §7). It covers acceptance test 15: "existing MAJR Books data and features remain intact." It delivers:
- the brief's menu groups in the sidebar people actually see;
- a regression pass over existing data and screens;
- a production smoke-test checklist, which replaces the staging runbook (decision D5: no staging).

It also found two issues in data that predates the ledger (F-1, F-2 below). Fixing them would change production data, so they are **proposed, not done** (decision D6).

## 1. Navigation

The practice sidebar is built in `src/components/Layout.tsx`. `src/components/layout/navigation.ts` only feeds global search. Before step F, the sidebar showed none of the pages from steps A to E (client books, reconcile, the step C reports, recurring invoices, AR aging, statements, arrangements). They could only be reached through search or the Your Books bookmarks.

The sidebar now has the brief's three groups. Branding, colours, components and every route are unchanged, so no redirects were needed.

| Group | Items |
|---|---|
| Clients | Clients, Client Invitations, Messages, Multi-entity (unchanged) |
| **Accounting** | **Client books**: Transactions, Reconcile accounts, Chart of Accounts, Bank accounts, Journal Entries (all with the books/client picker)<br>**Firm bookkeeping**: Firm dashboard, Bank Transactions, Reconciliation (the firm's own screens, unchanged per D2)<br>Expenses<br>Payroll |
| **Sales & Billing** | **Invoices**: All invoices, New invoice, Outstanding, Paid, Invoice templates<br>**Billing**: Recurring invoices, Billing arrangements<br>**Receivables**: AR aging, Client statements |
| **Reports** | **Financial reports**: All reports, Profit and loss, Balance sheet, Cash flow, Trial balance, General ledger, Journal report (all with client and period filters)<br>**Sales reports**: Income by client, Sales tax, AR aging |
| Compliance | Tax Returns, Schedule C & P&L, Tax Majr AI, Deadlines (Reports moved out to its own group) |
| Operations | Workflow Automation, Work (unchanged) |
| Admin | Team, User Permissions, **Subscription** (the MAJR Books platform pages that used to sit under Finance → "Billing", next to client invoicing), Training, Settings |

Other changes:
- **Plan gating:** a group's own `module` now decides whether it is shown. Before, it was looked up from its first link's path, which hid nothing for the new pages. Every existing group gives the same result as before.
- **"New invoice" for view-only staff:** it is hidden in the sidebar, Your Books and the quick-add menu for staff without invoice edit permission (employees, by default). They used to land on a read-only editor whose save the server refuses.
- **Search:** global search (`navigation.ts`) lists the same new groups.
- **Test:** `src/components/layout/navigation.test.ts` reads `App.tsx` and fails if any sidebar, Your Books or search link points at a route that doesn't exist. It also checks the three groups and the role and plan filtering.

## 2. Regression pass (acceptance 15)

### Database: `scripts/db-sim/upgrade-regression.test.mjs` (117 checks)

The test runs entirely in memory and never touches production:
1. It builds the database as production had it **before** the accounting work.
2. It fills it with two firms' data in every table the old screens use (22 tables, 56 rows):
   - clients, staff and statement lines;
   - Work items, tax returns, Schedule C and documents;
   - the firm's own accounts, a hand-made journal entry and bank transactions;
   - invoices in every old status (open, partly paid, paid with a payment, paid with none, cancelled, draft, overdue) with lines and payments;
   - recurring invoices, subscriptions and an audit row.
3. It snapshots every row.
4. It installs every accounting migration in the order production received them, **each twice**.

It then checks:

| Check | Result |
|---|---|
| Every existing row in all 22 tables is still there, with every original value unchanged | ✅ The only change is the documented invoice status mapping of step E1 (pending/overdue → sent / partially paid / paid by amount paid; cancelled → void) |
| Running the migrations a second time adds no entries, books, accounts or invoices | ✅ |
| Every posted entry balances, belongs to a set of books, and uses only that set's accounts | ✅ |
| Both firms' `ledger_integrity` checks pass | ✅ |
| The firm's old bank and credit-card accounts are recognised for reports and reconciliation | ✅ |
| The owner still sees all their rows in the 10 tables the old screens read. Firm B sees none of firm A's, and the reverse | ✅ |
| Admin and accountant see the firm's clients, invoices and bank lines. The employee sees only their assigned client (D3) | ✅ |
| The old screens still write: add and reconcile a firm bank transaction (D2), add Work items, clients and statement lines | ✅ |
| Firm B cannot change firm A's invoices or bank transactions | ✅ |
| An old invoice can still be paid: the ledger posts it once, with its payment | ✅ |

`upgrade-regression-installers.test.mjs` runs the same 109 data checks against the **installer files you actually pasted into production** (`supabase/install/2026-12-17` … `2026-12-22`). The total is lower only because there are fewer files to install. Everything passes.

### Screens: every sidebar link, three roles

The browser check ran against the real app, backed by an in-memory copy of the real migrations. It opened every sidebar and Your Books link as the owner (52 links), an accountant (48) and an employee (47):
- **No page crashed**, showed "Page not found", or redirected.
- The accountant and employee see no Team, User Permissions or Subscription items. Non-admin owners see no platform-admin items.
- The only console noise came from the test setup itself: a `profiles.avatar_url` column missing from the in-memory schema, and the realtime socket on Messages, which the mock doesn't serve.
- Existing behaviour, unchanged: **1099 History** opens as a full page without the sidebar. It was built that way before this project.

### Other suites

| Suite | Result |
|---|---|
| `npm run test:db-sim` | All 11 suites pass |
| `npx vitest run` | 268 tests pass (16 files) |
| TypeScript | Only the 5 errors that were there before |
| ESLint (`Layout.tsx`) | Only the 5 issues that were there before |
| `npm run build` | Passes |

## 3. Health check and smoke test

- **`supabase/install/2026-12-23_health_check.sql`:** read only, one row. Nine columns must be 0:
  - unbalanced entries;
  - rows without books;
  - entry lines in another set of books;
  - links to another firm's client;
  - bank lines in the wrong books;
  - duplicate invoice numbers;
  - invoices posted twice;
  - accounting tables without row level security;
  - accounting functions open to signed-out users.

  The regression test plants each of these problems in turn and confirms the check flags it. Three of them (rows without books, duplicate invoice numbers, invoices posted twice) can't even be planted, because the database refuses them outright. The check also reports the F-1 and F-2 counts for information.
- **`docs/PRODUCTION-SMOKE-TEST.md`:** a 20-minute checklist for production after each release. It walks all 15 acceptance tests with a dedicated "ZZ Smoke Test (do not bill)" client, then voids what it created.

## 4. Findings in data that predates the ledger (D6: closed, production has none)

**F-1. Invoices created before the ledger engine have no ledger entry.**
- The engine posts an invoice when it is saved. Invoices saved before 2026-12-17, when the ledger was installed, were never posted.
- Their effect: the AR aging total is right, but Accounts Receivable in the ledger, and so the Balance Sheet, leaves them out. The AR aging page shows the gap as a "difference".
- An old invoice catches up by itself when a payment is recorded against it. The regression test shows this happening once and correctly.

**F-2. "Amount paid" typed in without payment records.**
- The old invoice screen let you enter an amount paid without creating a payment.
- Since step E1, the amount paid is the sum of recorded payments. So the next payment on such an invoice drops the typed-in amount, and the invoice shows as still owing it.
- Aging and statements already count only recorded payments.

**How big is it?** At the step E1 install your production database held 1 invoice (the check showed 0 linked, 1 not linked). So this is at most a handful of rows. Run the health check to see the exact numbers in `invoices_not_in_ledger` and `paid_amounts_without_payments`.

**Options:**
1. **Leave it:** if the health check shows 0 and 0, there is nothing to do.
2. **Fix by hand:** void and re-enter the affected invoices in the new editor, recording real payments. Best for one or two invoices.
3. **Backfill (I'd write it as a reviewed installer):**
   - post each missing invoice entry on its issue date, or the first open date after a lock date;
   - record each typed-in amount as a payment labelled "Recorded before payments were tracked";
   - do it all in one transaction, audited, and safe to run twice.

   This changes production books and past-period reports, so it needs your go-ahead first.

## Files

- `src/components/Layout.tsx`: the new sidebar groups, group-level plan gating, and "New invoice" hidden from view-only staff
- `src/components/layout/navigation.ts`: the same groups for search
- `src/components/layout/navigation.test.ts`: new; checks every link and the role and plan filtering
- `scripts/db-sim/upgrade-regression.test.mjs`, `scripts/db-sim/upgrade-regression-installers.test.mjs`: new
- `supabase/install/2026-12-23_health_check.sql`: new, read only
- `docs/PRODUCTION-SMOKE-TEST.md`: new
- `docs/STEP-F-REPORT.md`: this report
