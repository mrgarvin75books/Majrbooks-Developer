# Accounting modules: Step C, financial reports

Branch: `claude/exciting-cori-rm9nap` · 2026-12-17 · **Database installed on production on 2026-12-17** by the owner via the SQL Editor (`supabase/install/2026-12-19_ledger_reports.sql`). Result: 7 report functions; 4 sets of books; 0 books unbalanced on either basis (the 2 legacy entries balance); 2 ledger entries. The screens reach majrbooks.com when this branch is merged to `main`.

This is step C of the plan in `ACCOUNTING-MODULES-AUDIT-AND-PLAN.md`. It builds on steps A and B, which are installed on production. It covers acceptance tests 2, 7, 9, 10 and 11.

## What it does

The Profit and Loss, Balance Sheet, Cash Flow, Trial Balance and General Ledger pages are rebuilt on the ledger: posted journal entries, including voided entries together with the entries that void them. They used to read the old single-entry `transactions` table and the typed-in balances on the chart of accounts (audit §3.6); those pages are replaced.

Every report:
- works on the books chosen in the books picker: the firm's own books, or one client's books;
- takes a period (this or last month, quarter, fiscal year, fiscal year to date, or custom dates);
- runs on a **cash or accrual basis**, defaulting to the books' own accounting method;
- compares with the previous period or the same period last year, or splits into **months or quarters** with a total column;
- exports to **PDF, Excel and CSV**, and prints. Exports carry the firm name, client name, report title, period, basis, generation date and "Page X of Y".

Nothing is stored: reports are calculated from the ledger each time they're opened, so they're always up to date and can't disagree with it.

### Database: `20261219100000_ledger_reports.sql`
Adds functions only and changes no data. Every function checks on the server that the caller can see the books (the step A rules: firm staff with bookkeeping access; employees only for their assigned clients). Other firms get "not found".

| Function | Returns |
|---|---|
| `report_profit_loss(books, from[], to[], basis)` | Account amounts per column, grouped by the brief's P&L lines (Sales Revenue, Service Revenue, Materials, Advertising, Car and Truck, …, Interest Expense) |
| `report_balance_sheet(books, as_of[], basis)` | Account balances per as-of date, plus calculated **Retained Earnings** (net income of earlier fiscal years) and **Current Year Earnings**, plus an **out-of-balance** row that must be 0 |
| `report_cash_flow(books, from[], to[], basis)` | Direct-method lines: cash from customers, payments to vendors, employee payments, other operating; equipment purchases, asset sales, other investing; loan proceeds and repayments, owner contributions and distributions. Also beginning cash, net change, ending cash, the ledger's cash balance and the **difference** (must be 0) |
| `report_trial_balance(books, as_of[], basis)` | Debit or credit balance per account. Income and expense accounts cover the fiscal year to date, and earlier years' net income is one line |
| `report_general_ledger(books, from, to, basis, accounts, search)` | Per account: the opening balance, then every line with its entry number, description, source transaction and running balance. Search narrows the lines; balances still count every line |
| `report_context(books)` | Firm, client and books names, basis and fiscal year for report headers |
| `report_basis_notes(books, from, to)` | What a cash-basis report has to footnote |

**How the numbers are worked out:**
- **Report lines** come from each account's `report_group` (step A). An account without one falls back on its class, so nothing is dropped.
- **Balance Sheet:** assets are debit minus credit; liabilities and equity are credit minus debit. An account with no type is listed separately and makes the sheet show as out of balance. It is never hidden.
- **Fiscal year:** uses the books' `fiscal_year_start_month`.
- **Cash Flow:** cash accounts are those marked `cash` in the chart (bank and cash accounts). For each entry that moves cash, every other line of the entry is the cash it explains. The line is classified by that account's cash-flow class and report line, and investing and financing lines also by direction. Transfers between cash accounts aren't cash flows. Because every entry balances, beginning + net change equals the ledger's ending cash. The check is there to catch legacy entries that don't balance.
- **Cash basis** is derived from the accrual ledger when the report runs:
  - invoices are left out;
  - each customer payment recognises the paid invoice's income and sales-tax lines in proportion to the amount paid, on the payment date, in place of the receivable;
  - rounding is settled so the lines always add up to the payment to the cent;
  - deleted payments and invoices are followed through their void entries and the invoice number;
  - bank-line postings are already cash;
  - manual entries that touch receivables or payables are reported as posted, with a footnote saying how many there are (standard practice).

### Frontend
- **Pages:** `/profit-and-loss`, `/balance-sheet`, `/cash-flow`, `/trial-balance` and `/general-ledger`. The routes and menu entries are unchanged.
- **On every page:**
  - books picker, period, compare and basis controls;
  - summary tiles;
  - a statement with the firm and client heading;
  - Print, plus an Export menu with PDF, Excel and CSV.
- **Checks shown on the page:** the Balance Sheet, Cash Flow and Trial Balance show a green confirmation when their check is 0. Otherwise they show an "Accounting validation error" with the amount. The figures stay visible so the problem can be found.
- **Drill-down:** account names on the P&L, Balance Sheet and Trial Balance open that account's General Ledger for the same period and basis.
- **General Ledger:**
  - filter by account, period and search;
  - click a line or its entry number to see the whole journal entry;
  - "Open the original transaction" goes to bank transactions, invoices, journal entries or bank accounts;
  - shows 500 lines at a time on screen, but exports include every line.
- **Shared code:**
  - `src/lib/reports.ts` builds the statements and works out every subtotal (gross profit, net operating income, net income, totals) in integer cents;
  - `src/lib/reportExport.ts` is the one exporter for PDF, Excel and CSV.

  Exported text that a spreadsheet would treat as a formula, such as an account called `=HYPERLINK(…)`, gets an apostrophe in front.
- **Print** opens the report as a print-ready PDF and starts printing, so the printout has the same header and page numbers as the download.

### Who can see reports
| Role | Reports |
|---|---|
| Firm owner, admin, accountant | Every set of books |
| Employee | Firm books, and their assigned clients' books |
| Another firm | Nothing |

### Not in this step
- **Old report pages:** Journal Report, Schedule C and Revenue by Client still read their old sources. Schedule C moving to the ledger is a candidate for step F.
- **Clients:** there are no client-portal reports (decision D4).
- **Cash Flow basis:** it has no basis switch, because movements on cash accounts are the same on either basis.

## Verification

| Check | Result |
|---|---|
| `npm run test:db-sim` | reports **71/71** (new), bank-lines 77/77, client-books 71/71, production order 76/76, firm-workspace 54/54, partner-enroll 26/26 |
| Mutation testing (7 mutations) | Each made tests fail: keeping invoices on the cash basis, dropping prior-year earnings, misfiling customer receipts, counting cash lines as flows, no rounding fix, the GL ignoring the account filter, and no access check |
| Installer, in production order on production-shaped data, plus a second run | 7 functions; both runs succeed. A seeded unbalanced legacy entry is reported. Installing before step A is refused and leaves nothing behind |
| `npx vitest run` | 228 passed: 28 new, covering periods, statements, exports and property tests |
| `npm run build` | passes |
| Typecheck | the same 5 errors as before; none new |
| ESLint | 220 errors, down from 235 (the rewritten pages removed 15); no new warnings |
| Browser check (real SQL behind a mocked API) | The pages ran against the real report functions on an in-memory database. P&L for March: net income $1,150; the comparison column works. Firm books: accrual vs cash (cash shows only the paid share, with the footnote). Balance Sheet balances ($3,630). Cash Flow reconciles. Trial Balance totals match. GL running balance ends at $2,680; the entry dialog and search work. CSV, Excel and PDF downloads work. 0 console errors |

**What the 71 database checks cover:**
- **Install:** refused before step A; running it twice is fine.
- **Acceptance 2:** an approved expense shows on the P&L under its category, and moves when recategorized. A voided duplicate nets to nothing.
- **P&L:** March net income is 1,400 − 250 = 1,150. Comparison, monthly and previous-year columns all check out.
- **Acceptance 9:** the Balance Sheet balances, 3,750 = 2,000 + 1,750. Prior-year earnings are −100 and current year 1,150. With an April fiscal year they become 0 and 1,050. A comparison date has its own balances.
- **Acceptance 10:** the Cash Flow shows customers +1,000, vendors −200, truck −500, loan +2,000 and draw −300. Beginning 900 + 2,000 = ending 2,900, with a difference of 0. The opening balance shows as an owner contribution.
- **Trial balance:** debits equal credits, and last year's rent rolls into a prior-years line.
- **Acceptance 11:** the General Ledger lists every posted line of the period, voids included. Running balances are right; search keeps the balances right; income accounts reset each fiscal year; each line links to its source.
- **Acceptance 7 (cash vs accrual):** a $1,100 invoice (including $100 tax) paid 550 + 330:
  - accrual: 1,000 in February;
  - cash: 500 in March and 300 in April;
  - on the cash basis the balance sheet has no receivable and tax of 80; on both bases it balances, and the trial balance balances too;
  - a 0.01 payment splits exactly;
  - deleted payments and deleted invoices are handled;
  - the books' default method is used.
- **Access:** another firm, an unassigned employee and a signed-out caller can run no report. The assigned employee, the admin and the owner can run all of them. There is no mixing between clients or firms, and the internal functions can't be called from the browser.
- **Input checks and validation:** bad periods, too many columns and a bad basis are refused. An account without a type shows as out of balance.

## To install
1. Open `supabase/install/2026-12-19_ledger_reports.sql` on GitHub (branch `claude/exciting-cori-rm9nap`).
2. Copy the raw file, paste it into a new SQL Editor query and run it. It runs as one transaction and changes no data.
3. **Expected result:**
   - `report_functions` = 7.
   - `books_unbalanced_accrual` and `books_unbalanced_cash` are the number of books holding old entries that don't balance. Production has 2 legacy entries in the firm's books. If they don't balance, the firm's Balance Sheet will show a validation error until they are corrected with a journal entry.
4. The screens reach majrbooks.com when this branch is merged to `main`.

## Next
Step D, bank reconciliation: statement balance, matching, difference = 0, and reconciliation status.
