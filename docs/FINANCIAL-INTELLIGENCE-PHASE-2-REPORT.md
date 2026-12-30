# Financial Intelligence, phase 2 (part 1): bank connections

Everything that can be built without Plaid keys. **It is switched off.** Until it is switched on, nobody sees a tab, a menu item or a request, and nothing can be connected.

It was tested with simulated Plaid answers. It has not yet talked to Plaid itself; that is the next step and needs sandbox keys.

## What was implemented

- **Request**: an owner or accountant asks a client to connect a bank, choosing 3, 12 or 24 months of past transactions. Only the client can connect it.
- **Consent**: the client reads what they agree to in their portal and must agree first. The exact wording, person and time are kept.
- **Connecting**: through Plaid's own window, including banks that send the client to their own site and back. The bank password never reaches MAJR Books.
- **Signing in again, changing the shared accounts, declining and disconnecting**, all from the client portal. Staff can also disconnect.
- **Bank connections page** for staff: status, balances, matching each bank account to an account in the books with a start date, "Update now", and possible duplicates.
- **Transactions go to the existing Bank transactions review list.** Nothing posts on its own.
  - One that looks like a transaction already there (an imported statement, for example) waits until someone decides.
  - Pending transactions are left out until they are final.
  - If the bank changes or removes a transaction already posted, the books stay as they are and staff are told.
- **Two alerts**: a connection that stopped updating, and a posted transaction the bank changed.

Bank connections are for client books. The firm's own books are not included. Requests are not emailed; the client sees them in the portal.

## Files

- Database: `supabase/migrations/20270101100000_bank_connections.sql`; installer `supabase/install/2027-01-01_bank_connections.sql`
- Server functions: `bank-connections`, `plaid-webhook`, `bank-sync-due`, shared code in `supabase/functions/_shared/plaid/`
- Client portal: `src/pages/ClientBanks.tsx`, a reminder on the portal home page, a menu item that appears with the first request
- Staff: `src/pages/financial-intelligence/BankConnections.tsx` and its tab
- Shared: `PlaidWindow`, `BankStatusBadge`, `useBankConnections`, `src/lib/bankConnections.ts`
- New package: `react-plaid-link` (Plaid's official one)

## Database changes

- Seven new tables: `bank_feed_settings`, `bank_connections`, `bank_connection_secrets`, `bank_consents`, `bank_connection_accounts`, `bank_feed_transactions`, `plaid_webhook_events`
- The nightly analysis also checks bank connections
- A client with a connected bank can't be deleted until it is disconnected
- No existing record is changed

## API integrations

Plaid's official SDK (`plaid` 53.0.0), used only in server functions: Link, Item, Accounts, Transactions and webhook verification. Only the Transactions product is requested. No product that moves money is used.

## Security

- The code accepts only Plaid's **sandbox**. Real banks need a deliberate code change after the go-live list below.
- Access tokens are encrypted (AES-256-GCM) with a key kept outside the database, and tied to their connection. They are never sent to the browser or written to a log.
- The browser can't read any of the new tables directly. Every read goes through a function that checks the firm, the client and the role.
- Plaid's messages are checked for signature, age and content before anything happens, and each is handled once.
- If a new connection can't be saved, access is ended at Plaid too. When disconnecting, access is ended at Plaid first; if that fails, the token is kept so it can be tried again.
- After disconnecting, the token and transactions never added to the books are deleted. Transactions in the books stay as accounting records.
- Requests, consent, connecting, matching, review and disconnecting are in the audit log.

## Testing

| Check | Result |
|---|---|
| Database: bank connections, also with the installer file | 62 of 62, both |
| Database: Financial Intelligence with this update on top | 101 of 101 |
| All other database suites | pass |
| Server functions with Plaid's official SDK against a simulated Plaid | 13 of 13 |
| App tests | 290 of 290 |
| Browser, using the real server function and database code with a simulated Plaid | 16 of 16 |
| Type check | no new errors (5 older ones remain) |

Server function tests: `DENO_NO_PACKAGE_JSON=1 deno test --allow-env --allow-net supabase/functions/_shared/plaid/`

One problem was found and fixed on the way: a transaction a few days away could be shown as the possible duplicate instead of the one with the exact date.

## Trying it with Plaid's test banks

Use a **separate Supabase test project**, never the live one: this adds made-up bank data.

1. Create a Plaid account and open its **sandbox** keys.
2. Create the test project and install the database there, ending with `2027-01-01_bank_connections.sql`. Expected check: 7, 0, 9, 0, 0, 0, false.
3. In the test project, add these under Edge Functions > Secrets. Don't send them by chat or email.

   | Name | Value |
   |---|---|
   | `PLAID_CLIENT_ID` | from Plaid |
   | `PLAID_SECRET` | Plaid's sandbox secret |
   | `PLAID_ENV` | `sandbox` |
   | `BANK_TOKEN_KEY` | 32 random bytes in base64 (`openssl rand -base64 32`). Keep a safe copy; without it every client must connect again |
   | `CRON_SECRET` | a long random text, if not there yet |
   | `PLAID_REDIRECT_URI` | optional: `<app address>/client-banks`, also added to the allowed addresses in Plaid |

4. Deploy `bank-connections`, `plaid-webhook` and `bank-sync-due`.
5. Schedule `bank-sync-due` once a night with the header `x-cron-secret`.
6. Switch it on, in the test project only: `UPDATE public.bank_feed_settings SET enabled = true;`
7. Plaid's test sign-in is `user_good` / `pass_good`.

## Before any real client bank

- Plaid approves production access and its price is accepted
- A lawyer reviews the consent wording (now a draft), the privacy policy and how long data is kept
- The sandbox test above passes, including sign-in problems and disconnecting
- A decision on emailing requests to clients
- Then the sandbox-only lock is changed in code and reviewed

## Remaining in phase 2

- The test with Plaid's sandbox
- Payments & Verification (confirming account ownership)
