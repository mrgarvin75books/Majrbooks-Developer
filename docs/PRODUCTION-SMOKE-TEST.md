# MAJR Books accounting: production smoke test

There is no staging environment (decision D5), so this is the checklist to run
on production after each accounting release, and whenever something looks
wrong. It takes about 20 minutes. Nothing here creates test data in a real
client's books: use a client you set up only for this, named
**"ZZ Smoke Test (do not bill)"**, and void what you create at the end.

Every accounting calculation is also covered by the automated suites, which
run on an in-memory copy of the database, never on production:

```bash
npm run test:db-sim
```

```bash
npx vitest run
```

## 0. Before you start

- [ ] Signed in as the firm owner.
- [ ] A second, signed-in browser (or private window) with a **staff
      account**: an employee assigned only to the smoke-test client.
- [ ] Optional, for the isolation check: an account of **another firm**.

## 1. Database health check (read only)

1. Supabase → SQL Editor → paste `supabase/install/2026-12-23_health_check.sql` → Run.
2. One row comes back.

| Column | Expected |
|---|---|
| unbalanced_entries, rows_without_books, cross_books_lines, cross_firm_links, bank_lines_in_wrong_books, duplicate_invoice_numbers, invoices_posted_twice, tables_without_rls, functions_open_to_anon | **0** each. Anything else: stop and report it. |
| invoices_not_in_ledger, paid_amounts_without_payments, paid_without_any_payment | Old data, for information (see `docs/STEP-F-REPORT.md`, findings F-1 and F-2). Note the numbers; they should not grow. |
| books, posted_entries, invoices | Compare with the last run: they only grow. |

## 2. Navigation

- [ ] The sidebar shows the groups **Clients, Accounting, Sales & Billing,
      Reports, Compliance, Operations, Admin**.
- [ ] Open every item of Accounting, Sales & Billing and Reports once. No page
      is blank or shows "Page not found".
- [ ] Staff account: no Team, User Permissions or Subscription items.

## 3. Transactions (acceptance 1, 2, 3)

1. Accounting → Client books → Transactions, pick the smoke-test client.
2. [ ] Import a small CSV (two lines: one deposit, one expense). Both appear
       under that client only.
3. [ ] Approve the expense with a category. Reports → Profit and loss (this
       client, this month) shows the expense.
4. [ ] Accounting → Journal Entries: post a $10.00 entry, debit one account,
       credit another. Debits = credits; Trial balance still balances.

## 4. Invoicing (acceptance 4, 5, 6, 12)

1. [ ] Sales & Billing → Invoices → New invoice for the smoke-test client,
       $100.00, send it. Receivables → AR aging shows $100.00 for the client;
       its difference to the ledger does not change.
2. [ ] Record a payment of $40.00: the invoice is Partially paid, balance $60.00.
3. [ ] Record $60.00: the invoice is Paid, balance $0.00.
4. [ ] Billing → Recurring invoices: make a monthly schedule starting today,
       press "Create due invoices": one draft is made. Press it again: "Nothing due".
5. [ ] Receivables → Client statements for the client: closing balance equals
       the client's AR aging.

## 5. Reports (acceptance 7, 9, 10, 11)

For the smoke-test client, this month:

- [ ] Profit and loss: accrual includes the invoice when sent; cash only when paid.
- [ ] Balance sheet: "Balanced" (assets = liabilities + equity).
- [ ] Cash flow: ending cash = the bank accounts' balance in the balance sheet.
- [ ] General ledger: every entry made above is listed.
- [ ] Export one report as PDF, Excel and CSV; each file opens.

## 6. Reconciliation (acceptance 8)

- [ ] Accounting → Client books → Reconcile accounts: start one for the
      smoke-test bank account with the statement balance, tick the lines,
      difference $0.00, finish. Then undo it, so nothing stays locked.

## 7. Isolation (acceptance 13, 14)

- [ ] Staff account: the books picker lists only the clients assigned to them;
      opening another client's URL (copy it from the owner's window) shows
      "not found", not the data.
- [ ] Other firm's account: none of the smoke-test client's invoices, books or
      reports are visible, even with the URL.

## 8. Existing features (acceptance 15)

- [ ] Clients list, a client's page, Messages, Firm bookkeeping (Firm
      dashboard, Bank Transactions, Reconciliation), Expenses, Payroll, Tax
      Returns, Schedule C, Team and Settings open and show their usual data.

## 9. Clean up

- [ ] Void the smoke-test invoices (and their payments); cancel the schedule.
- [ ] Void the $10.00 journal entry.
- [ ] Run the health check again: the must-be-0 columns are still 0.

If any box can't be ticked, note the step, take a screenshot, and don't void
anything else until it has been looked at.
