# Accounting modules: Step E1, invoicing and billing (core)

Branch: `claude/exciting-cori-rm9nap` · 2026-12-17 · **Database installed on production on 2026-12-17** by the owner via the SQL Editor (`supabase/install/2026-12-21_billing.sql`). Result: 14 billing functions; 3 new tables with RLS; 0 old statuses; 0 duplicate invoice numbers; 1 existing invoice, not linked to a client (no unique match); 0 unbalanced entries. The screens reach majrbooks.com when this branch is merged to `main`.

This is the first half of step E in `ACCOUNTING-MODULES-AUDIT-AND-PLAN.md`. It puts invoices, payments, refunds and recurring billing on the ledger built in steps A to D. It also rewires the existing invoice screens to use it.

It covers these acceptance tests:
- **4.** Generate an invoice and confirm that Accounts Receivable updates.
- **5.** Record a partial payment and confirm the invoice balance is correct.
- **6.** Record a full payment and confirm the invoice is marked Paid.
- **12.** Recurring invoice generation, with duplicate prevention.
- **13/14.** Isolation between firms and between clients.
- **15.** Existing data and features stay intact.

Step E2, the remaining billing screens, comes next (see the end of this report).

## How to install

1. Open the Supabase SQL Editor for the production project.
2. Paste the whole of `supabase/install/2026-12-21_billing.sql` and run it. It is one transaction: if anything fails, nothing changes.
3. The check query at the end should show:

| column | expected |
|---|---|
| billing_functions | 14 |
| new_tables | 3 |
| old_statuses | 0 |
| duplicate_numbers | 0 |
| invoices_linked_to_clients / invoices_not_linked | informational: how many existing invoices were matched to a client record |
| unbalanced_entries | 0 |

**If it stops with `DUPLICATE_INVOICE_NUMBERS`**, two invoices in the same firm share a number. The error lists them. Nothing was changed. Rename one of each pair, then run the installer again. Invoice numbers are unique per firm from now on.

**After installing**, redeploy three edge functions, which were changed to match:
- `generate-recurring-invoices`
- `check-overdue-invoices`
- `send-invoice`

Then make sure `generate-recurring-invoices` runs on a schedule, for example once a day. It calls `generate_due_recurring_invoices`. Running it twice is harmless, because each billing period can only be invoiced once.

## What changes in existing data

- **Statuses** are mapped to the new set (`draft`, `sent`, `partially_paid`, `paid`, `void`):
  - `pending` and `overdue` become `sent`;
  - `cancelled` becomes `void`;
  - an invoice with some payment becomes `partially_paid`.
  - "Overdue" is no longer stored. It is worked out from the due date and balance, so it can never be stale.
- **Client links:** `client_id` is filled in where exactly one client matches, first by email, then by name or business name. Anything ambiguous is left unlinked, and the screens still show it by name.
- **Numbering:** the per-firm counter starts after the highest existing `INV-n`.
- **Ledger:** nothing already posted is reposted. The existing posted invoices and payments keep their entries.

### One reconciling item to know about

Some old invoices are marked **paid** but have no payment recorded (for example, they were paid outside the app and only the status was changed). Their original entry still sits in Accounts Receivable in the ledger, so the ledger's AR is higher than the AR aging by those amounts. They:
- stay "Paid" on screen;
- are left out of the aging;
- are not changed by the installer.

To clear one properly, record the payment that was actually received, or void the invoice. The test suite reproduces this case and checks that aging plus these invoices equals ledger AR.

## How it works

### Posting (all server-side, in one transaction)
| Event | Entry |
|---|---|
| Invoice posted (Save and post, Mark sent, or recurring with auto-send) | Dr Accounts Receivable (total). Cr each line's income account (default Sales), net of discount, split in proportion to line amounts to the cent. Cr Sales Tax Payable (tax). |
| Invoice edited after posting | The entry is voided and reposted only if the amounts actually changed |
| Payment | Dr the chosen bank account, or Undeposited Funds. Cr Accounts Receivable |
| Refund | Dr Accounts Receivable. Cr the bank account it was paid from |
| Void (invoice, payment or refund) | A reversing entry dated on the original date, unless that period is locked, in which case it is dated the first open day |

**Drafts** never touch the books.

**Cash-basis reports** treat payments and refunds as income and expense, as before.

### Rules enforced by the database (not only the screens)
- **Invoice numbers:**
  - unique per firm;
  - a blank number takes the next one (`INV-00001`, …).
- **Invoice amounts:**
  - discount ≤ subtotal, and the total must be above zero;
  - tax is computed by the server from the rate;
  - the browser's totals are only a preview, using the same arithmetic.
- **Status changes:**
  - paid and partially paid come only from recorded payments. Setting "paid" without a payment is refused (`PAYMENT_REQUIRED`).
  - a posted invoice can't go back to draft;
  - a void invoice can't be reopened;
  - an invoice with live payments can't be voided until they are voided.
- **Payments:**
  - can't exceed the balance (`OVERAPPLIED`);
  - are never deleted, only voided with a reason;
  - a payment that was refunded can't be voided first.
- **Deleting:** only drafts can be deleted.
- **Isolation:**
  - a client, income account or deposit account from another firm is refused;
  - every function checks the caller's firm and role;
  - row level security covers every table.
- **Roles:** the owner, admins and accountants can bill. Employees can view only. Permissions follow the existing `invoices` module settings in User Permissions.
- **Client portal:** clients see their own invoices only, and never drafts.
- **Audit log:** each of these is recorded with who and when, and shown in the invoice's History panel:
  - created;
  - status changes;
  - edits that changed amounts;
  - payments recorded and voided;
  - refunds;
  - voids (with the reason);
  - recurring runs.

### Recurring invoices
- **Frequencies:** weekly, biweekly, monthly, quarterly, yearly, or custom (every N days, weeks, months or years).
- **Dates:** month ends are respected. A schedule starting Jan 31 bills Jan 31, Feb 28 and Mar 31.
- **No duplicates:** each schedule and period is claimed in `recurring_invoice_runs` with a unique key before the invoice is created. Two runs at the same moment, or a rerun, can't bill the same period twice.
- **Catching up:** a schedule that missed runs catches up, up to 36 periods per run.
- **Auto-send:** schedules with auto-send post and email the invoice. The others create drafts for review.

### Billing arrangements and packages (database only in E1)
- `service_packages`: named services with a price and income account per firm.
- `start_arrangement_billing` turns a fixed-fee client subscription into a recurring invoice schedule. Hourly arrangements are billed from time entries instead.
- `ar_aging(as_of)`: buckets current, 1–30, 31–60, 61–90 and 90+ per client.

The screens for these come in E2.

## Screens changed

- **Invoices list (`/invoices`):**
  - filters: All, Outstanding, Overdue, Paid, Draft, Void, and search;
  - columns: amount, paid and balance;
  - a Record payment action on each open invoice.
- **Invoice editor (`/invoice/new`, `/invoice/:id`), rewritten:**
  - choose a client, which fills the name and email;
  - payment terms set the due date;
  - line items with an income account each;
  - discount, and a tax rate (or a custom rate);
  - live totals;
  - Save draft or Save and post.
  - On a saved invoice: Record payment, Mark sent, PDF, Email, Duplicate, Void (with a reason) and Delete draft.
  - Panels for payments and refunds (void, refund) and history.
  - Read-only when the invoice is void or the user can't edit.
  - The old settings rows that did nothing were removed.
- **Record payment:**
  - reference number;
  - deposit account (Undeposited Funds by default);
  - exact-cent validation;
  - clear error messages.
- **Client details, client invoices and client portal:** use the new statuses, balances and client links.
- **Recurring invoice dialog:** biweekly, due days, and the client link.
- **Retainers:** link to the client.
- **Convert time to invoice:** now goes through the server. This fixes two old bugs: invoices were saved under the staff member instead of the firm, and the total didn't always match the lines.
- **Dashboard, Revenue by client, Sales tax summary:** drafts and voids are no longer counted as billed, and paid amounts come from recorded payments.
- **PDF export:** shows the discount, total, amount paid and amount due.
- **Removed dead code:** `CreateInvoiceDialog`, `EditInvoiceDialog` and `QuickAddInvoiceDialog`. They were not reachable from any screen.

Estimates and proposals are still stored as draft invoices numbered `EST-` and `PROP-`, as before. They stay drafts, so they never post.

## Testing

- **Database: `scripts/db-sim/billing.test.mjs`**, 145 checks on PGlite with the real migrations (decision D5: no staging; never run against production).
  - **Acceptance 4, 5, 6:** AR = 757.75 after posting; 457.75 after a 300 payment; 0 and Paid after the rest.
  - **Acceptance 12:** month-end dates; reruns and overlapping runs create no duplicates.
  - Refunds and voids at every step.
  - Numbering.
  - Legacy writes from the old screens and edge functions.
  - Firm and client isolation.
  - Every role.
  - Portal visibility.
  - Aging against the ledger.
  - Every entry balances.
  - It also passes when run against the installer file (`DB_SIM_INSTALLER=1`), including the duplicate-number refusal and rerun.
  - Mutation check: 10 deliberate bugs were planted in the SQL, and every one was caught.
- **All database suites:** billing 145, bank-lines 77, client-books 71, production-order 76, firm-workspace 54, partner-enroll 26, reconciliation 77, reports 71. All pass.
- **Unit tests (vitest):** 253 pass, including 13 new tests for the invoice totals and aging logic.
- **Type check, lint and build:**
  - Build passes.
  - TypeScript shows only the five errors that already existed.
  - Lint shows only warnings that already existed.
- **Browser check:** the real app ran against a mocked Supabase backed by the PGlite database, under the owner's permissions. The flow was:
  1. new invoice for a client, two lines on two income accounts, $50 discount and 8.25% tax: preview 757.75;
  2. saved as a draft: no entry posted;
  3. posted: Sent, AR 757.75, revenue split 373.33 Sales and 326.67 Consulting Income, tax 57.75;
  4. payment of 300 with reference: Partially paid, balance 457.75;
  5. the rest into the bank: Paid, AR 0, bank 457.75;
  6. that payment voided: Partially paid again, bank 0;
  7. history shows every step;
  8. the list filters and the duplicate (new draft INV-00002) work, and the duplicate draft was deleted.

  There were no console errors.

## Left for E2

- **Invoice dashboard tiles:** Total invoiced, Total paid, Outstanding, Overdue, Draft, Recurring revenue.
- **AR screens:** AR dashboard and aging report screen, with export.
- **Service packages and billing arrangements:** screens to manage them and to start billing.
- **Recurring schedules:** a full manager (list, pause, run now, run history, custom frequency).
- **Client statements.**

Step F, navigation and hardening, follows E2.
