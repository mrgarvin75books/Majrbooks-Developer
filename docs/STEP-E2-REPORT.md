# Accounting modules: Step E2, billing screens

Branch: `claude/exciting-cori-rm9nap` · 2026-12-17 · **Database installed on production on 2026-12-17** by the owner via the SQL Editor (`supabase/install/2026-12-22_billing_screens.sql`). Result: 7 billing screen functions; the arrangement and recurring checks in place; 0 odd schedule statuses; 0 unbalanced entries. The screens reach majrbooks.com when this branch is merged to `main`.

This finishes step E, invoicing and billing. Step E1 (installed and merged in [mrgarvin75books/Majrbooks-Developer#18](https://github.com/mrgarvin75books/Majrbooks-Developer/pull/18)) put invoices, payments, refunds and recurring billing on the ledger. E2 adds the screens the brief asks for on top of it:
- the invoice dashboard tiles;
- accounts receivable aging;
- client statements;
- a recurring invoice manager;
- billing arrangements and service packages.

## How to install

1. Open the Supabase SQL Editor for the production project.
2. Paste the whole of `supabase/install/2026-12-22_billing_screens.sql` and run it. It is one transaction, so if anything fails nothing changes.
3. The check query at the end should show:

| column | expected |
|---|---|
| billing_screen_functions | 7 |
| arrangement_check | 1 |
| recurring_check | 1 |
| odd_schedule_statuses | 0 |
| unbalanced_entries | 0 |

The installer changes no existing rows and posts nothing to the books. No edge function needs redeploying for E2.

## What it adds

### Database: `20261222100000_billing_screens.sql`

| Function | Who | Does |
|---|---|---|
| `invoice_dashboard(from, to, as_of)` | can view invoices | The six tiles. Invoiced and paid (payments less refunds) are for the period. Outstanding, overdue and drafts are as of a date. Recurring revenue is the monthly equivalent of active schedules |
| `ar_summary(as_of)` | can view invoices | AR aging total against Accounts Receivable in the ledger, with the difference split into old "paid without payment" invoices and anything else posted to AR (for example a journal entry) |
| `client_statement(client, from, to)` | can view invoices | A balance-forward statement: opening balance, then invoices, refunds and payments with a running balance |
| `save_recurring_invoice(id, data, lines)` | owner, admin, accountant | Creates or edits a schedule and its lines in one transaction, with the same checks and arithmetic as invoices |
| `set_recurring_status(id, status, skip_missed)` | owner, admin, accountant | Pause, resume or cancel. Resuming can skip the periods missed while paused, or bill them |
| `set_arrangement_status(id, status)` | owner, admin, accountant | Pauses, resumes or cancels an arrangement together with its recurring invoice |
| `recurring_monthly_factor(...)` | anyone | Monthly equivalent of a frequency (weekly × 52/12, quarterly ÷ 3, …) |

**Rules added or tightened:**
- **Next invoice date:** a schedule's next date can only be moved to one of its own billing dates, and only after the last period invoiced. A period can't be billed twice under a different date.
- **New schedules** always start on their start date.
- **Cancelling:** schedules can be cancelled, which is final. Cancelled and ended schedules can't be edited or resumed.
- **Billing arrangements:**
  - the client, service package and recurring invoice must belong to the firm;
  - amounts can't be negative;
  - an hourly arrangement needs a rate;
  - an arrangement can't be moved to another firm.
- **Statements and aging use the same set of invoices:** no drafts, no voids, no voided payments or refunds, and no old "marked paid with no payment" invoices. As a result, a client's statement closing balance always equals their total in the AR aging on that date. This is tested on 8 dates for 2 clients.
- **Audit log:** saving, pausing, resuming and cancelling schedules, and changing an arrangement's status, are all recorded.

### Screens
- **Invoices** (`/invoices`): six tiles above the list:
  - Total invoiced, Total paid, Outstanding, Overdue, Draft and Recurring revenue;
  - a period picker: this month, this quarter, this year, last year or all time;
  - clicking a tile opens the matching filter, the aging or the recurring list.
- **Recurring invoices** (`/recurring-invoices`), new:
  - **List:** every schedule with its frequency, amount per invoice and per month, next and last invoice, how invoices are sent, and status. Filter by Active, Paused, Ended or All, by client, or by search.
  - **New and edit:**
    - client and frequency (weekly, every 2 weeks, monthly, quarterly, yearly, or custom every N days, weeks, months or years);
    - first date, end date, payment terms and number prefix;
    - lines with an income account each, discount and tax, with live totals;
    - post-and-email automatically, or draft for review.
  - **Create due invoices** runs the generator for one schedule or all of them, then emails the invoices set to send automatically and links them to the client portal, exactly as the daily job does. Running it any number of times never bills a period twice.
  - **Pause, Resume, Cancel:** Resume asks whether to skip or bill the missed periods. Cancel asks for confirmation.
  - **Invoices created:** one row per billing period, linked to each invoice.
- **Billing arrangements** (`/billing-arrangements`), new:
  - **Client arrangements:**
    - fixed fee, hourly or package, for each client;
    - choosing a package fills in its name, price and cycle;
    - **Start billing** creates the recurring invoice, with a first date and auto-send choice;
    - Pause, Resume and Cancel change the schedule too;
    - hourly arrangements show "Billed from time entries".
  - **Service packages:** name, type, price or hourly rate, cycle, income account and active flag. Names are unique per firm.
- **AR aging** (`/ar-aging`), new:
  - pick an as-of date;
  - tiles: total receivable, overdue, over 90 days, and clients with a balance;
  - a per-client table with current, 1–30, 31–60, 61–90 and 90+ columns, which expands to the invoices behind each figure;
  - summary or detail view;
  - Print and Export (PDF, Excel, CSV).
  - **A check against the ledger:** a green "Agrees with Accounts Receivable in the ledger" line, or an explanation of the difference with what to do about it.
- **Client statements** (`/statements`), new:
  - pick a client and period;
  - balance forward, charges, payments and amount due;
  - every line, linked to its invoice;
  - aging of the amount due;
  - Print and Export (PDF, Excel, CSV).
- **Client details:**
  - "Recurring" opens the new schedule editor;
  - new Statement and Schedules buttons.
- **Menus:** the Sales group, and the Your Books Sales defaults, gain:
  - Recurring invoices
  - Billing arrangements
  - AR aging
  - Client statements

  "Templates and recurring" is now "Invoice templates".
- **Removed:** the old `RecurringInvoiceDialog`. Its only use, on the client page, now opens the new editor.

## Notes
- **Employees** with view-only invoice rights can see every screen and export, but get no buttons that change anything. The server refuses those changes anyway.
- **Statements list only invoices linked to the client.** An old invoice that wasn't linked when E1 installed still shows in the AR aging, under the client name on the invoice. Open it, choose the client and save, and it moves onto their statement.
- **Emailing:** statements can be printed or downloaded as PDF, but they aren't emailed from the app yet.
- **Deleted drafts stay billed:** if a generated draft is deleted, its billing period stays claimed and is not billed again. The run history shows it as "Deleted draft". To bill that period, create the invoice by hand.
- **The legacy subscriptions page is unchanged:** the platform admin's "Client subscriptions" page uses the same table and still works. Its rows appear as arrangements.

## Testing

- **Database: `scripts/db-sim/billing-screens.test.mjs`**, 94 checks on PGlite with the real migrations from step A to E2. Never run against production.
  - Dashboard tiles: worked figures for two periods and all time, with refunds, a voided payment, drafts, an old paid invoice and recurring frequencies.
  - AR summary against the ledger, with an old paid invoice and a manual journal entry to AR.
  - Statement lines, order and running balance; statement = aging on 8 dates for 2 clients.
  - Saving schedules: amounts, validation, generated invoice amounts, editing.
  - Pause and resume, with and without skipping (3 missed months billed, then nothing more).
  - Next-date rules, cancel, and resuming past the end date.
  - Arrangement checks and status changes carried through to the schedule.
  - Roles (employee read-only), isolation (another firm and a stranger) and anonymous callers.
  - Every entry balances, and the trial balance is zero.
  - It also passes against the installer file (`DB_SIM_INSTALLER=1`).
- **Mutation check:** 11 deliberate bugs were planted in the SQL, and every one was caught.
- **E1 suite with E2 installed on top:** 145 of 145. The only difference is that moving a schedule's next date back is now refused outright, where E1 merely didn't bill it twice.
- **All database suites:** billing-screens 94, billing 145, bank-lines 77, client-books 71, production order 76, firm-workspace 54, partner-enroll 26, reconciliation 77, reports 71.
- **Unit tests (vitest):** 262 pass, including 9 new for frequencies, monthly equivalents, the aging summary and the statement layout.
- **Type check, lint and build:**
  - Build passes.
  - TypeScript shows only the five errors that already existed.
  - Lint finds nothing new in the new files.
- **Browser check:** the real app ran against a mocked Supabase backed by the PGlite database, under the owner's permissions.
  - **Tiles:** $1,800 invoiced, $400 paid, $1,400 outstanding, $900 overdue, $90 draft.
  - **New schedule:** 2 × 150 less 20, plus 8.25% tax, previewed at $303.10 and saved at $303.10.
  - **Create due invoices:** 3 monthly drafts, then "Nothing due". The run history showed 3 rows.
  - **Pause and resume:** both work.
  - **Package and arrangement:** the package filled the arrangement's name and price; Start billing showed the next date; pausing the arrangement paused its schedule.
  - **AR aging:** $1,400, agreeing with the ledger. The detail view and the CSV export both work.
  - **Statement:** $1,100 for the client, equal to their aging.

  There were no console errors.

## What's next

Step E is complete once this is installed and merged. Step F (navigation and hardening) is next.
