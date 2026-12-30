# Financial Intelligence, phase 6: client receivables and payables

Built before the Plaid phase, as agreed.

## What was implemented

- **Accounts receivable and Accounts payable** pages for every client's books: total open, past due, due in the next 14 days, how late each amount is, related alerts, a searchable list, and totals per customer or vendor with how late they usually pay.
- **Adding invoices and bills** by hand, or importing a client's open invoices or unpaid bills report (Excel or CSV). The file is checked first and shows exactly what will be added, updated and skipped. Importing a newer report later updates what is still open; nothing is deleted.
- **Payments**: recorded by hand, as a credit or write-off, or by picking the bank transaction that paid it. Likely matches are suggested; a person always confirms.
- **New alerts**, with the same review and approval steps as the others: past-due invoices, past-due bills, a customer who usually pays late, one customer owing most of the open invoices, bills due soon that exceed cash, and a list that has not been updated.
- **Overview**: Receivable and Payable show these lists with what is past due, and both areas have a status. Books without any entries show "Not enough data", never "Healthy".
- The firm's own invoices and bills appear on the same pages, read-only.

### These lists never post to the books

Client books are built from bank transactions, so a customer's payment is normally already recorded as income. Posting the invoice too would count that income twice. Marking an invoice paid doesn't change the bank transaction or its category. If a client's ledger has its own Accounts Receivable or Payable balance, the page shows it separately.

### Also fixed

Expense analysis over a long custom period could leave out rows past the first 1,000. It now reads all of them.

## Files

- Database: `supabase/migrations/20261231100000_client_receivables_payables.sql`; installer `supabase/install/2026-12-31_client_receivables_payables.sql`
- Pages: `Receivables.tsx`, `Payables.tsx`; components `ArapPage`, `DocumentForm`, `DocumentSheet`, `ArapImportDialog`, `Tile`; `src/hooks/useArap.ts`; `src/lib/arap.ts`
- Changed: overview, alert sheet, alert settings, tabs, menus, routes, database types
- Tests: `scripts/db-sim/client-arap.test.mjs`, `src/lib/arap.test.ts`

## Database changes

- New tables: `book_parties`, `book_documents`, `book_document_payments`
- Seven app functions named `arap_*`
- Two more alert categories, invoices and bills as supporting records, and three alert settings: customer pays late (15 days), one customer's share (50%), and days ahead for bills against cash (14)
- Five analysis functions replaced with the same content plus the new checks
- No existing record is changed

## API integrations

None. Files are read in the browser and only the invoice or bill rows are sent.

## Security

- Row-level security follows existing book access. Changes go only through functions that check bookkeeping rights; employees assigned to a client can look but not change; other firms and portal clients see nothing.
- A bank transaction from another set of books can't be linked, nor used for more than its amount.
- Every addition, change, payment, import and void is in the audit log. Voided items stay on record with a reason.

## Testing

| Check | Result |
|---|---|
| New database tests, migration and installer | 67 passed each |
| Existing analysis tests with this update installed | 101 passed |
| All 16 database suites | passed |
| App tests | 286 passed |
| Browser run against the real SQL, desktop and phone | 12 passed |
| Production build | passed |
| Type check | only the 5 errors that were there before |

Not run: the live database, and a real client's exported report. Column names are recognized for common report layouts and can be chosen by hand.

## Remaining

1. In Supabase, open the **SQL Editor** (not Logs), paste all of `supabase/install/2026-12-31_client_receivables_payables.sql` and run it once. Expected result: `new_tables` 3, `tables_without_rls` 0, `app_functions` 7, `open_to_signed_out` 0, `internal_open` 0. Until then the two pages say an update is needed and everything else keeps working.
2. Next phase: bank connections with Plaid's sandbox. It needs a Plaid account with sandbox keys and a separate Supabase project for testing.
