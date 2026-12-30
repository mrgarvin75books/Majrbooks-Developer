# Financial Intelligence, phase 3: fraud and risk monitoring

Works on the bank transactions already imported into client books, reviewed or not. It needs no Plaid account and no bank connection.

## What was implemented

A **Fraud and risk** page per client, and a matching category on the Overview and Alerts pages.

| Check | Raised when (default) |
|---|---|
| Possible duplicate | Same payee and amount within 3 days. Not when it was refunded, or is normal for that payee |
| Unusual payment | 3 times the payee's usual amount and above its highest, with at least 5 earlier payments |
| Large withdrawal or deposit | 1.5 times the largest in the year before |
| New payee | First payment in a year, $1,000 or more |
| Paid more often | 5 or more payments in 30 days and 3 times the usual number |
| Cash taken out | $1,000 or more in 90 days |
| Overdrafts and returned payments | Any |
| Round amounts | 3 or more different round payments to one payee |
| Possibly personal | Kinds of purchases that are often personal but recorded, or waiting to be recorded, as business spending |

- Each alert shows the transactions, the reason, the possible impact, what to do, a draft question for the client, and **why it has its risk level**.
- The level (Low, Moderate, High, Critical) combines the amount next to a usual month, how unusual it is, and how recent it is.
- Limits can be changed for the whole firm or one client in Alert settings.
- Existing spending-change alerts are shown on the same page.
- Transfers and excluded transactions are left out. Checks that compare with the past wait until there is enough history.

These are risk indicators, not conclusions. The wording never mentions wrongdoing, and clients see nothing: client wording stays a draft until staff approve it.

## Files

- Database: `supabase/migrations/20270102100000_risk_monitoring.sql`; installer `supabase/install/2027-01-02_risk_monitoring.sql`
- Page: `src/pages/financial-intelligence/Risk.tsx`; changes to the tabs, menu, alert sheet and alert settings
- The bank connections files got a small change so both updates can be installed in either order, or only one of them
- Tests: `scripts/db-sim/risk-monitoring.test.mjs`

## Database changes

No new tables, and no record in the books is changed. One alert category, six settings and four internal functions are added; the analysis, overview and settings functions are replaced with the same content plus these checks.

## API integrations

None.

## Security

Same access rules as the rest of the module: owners, admins and accountants for the firm's clients, employees for assigned clients (view only), clients nothing, other firms nothing. The new functions can't be called from the browser.

## Testing

| Check | Result |
|---|---|
| Risk monitoring, also with the installer file | 32 of 32, both |
| Financial Intelligence with all later updates | 101 of 101 |
| All 18 database suites | pass |
| App tests | 290 of 290 |
| Browser, starting without the database update | 9 of 9 |
| Type check | no new errors (5 older ones remain) |

## Installing

After merging, paste `2027-01-02_risk_monitoring.sql` into a Supabase SQL query and run it once. Expected check: **4, 6, 0, 0**. The bank connections file is not needed. Alerts appear the next time the analysis runs.

## Limits to know about

- The firm's own books are not covered; the checks read client bank transactions.
- Payees are recognized from the bank's text. The same business under two names counts as two payees.
- Each check lists its 25 largest results per client.
- Expect some alerts that turn out to be fine. Dismissing one keeps it closed unless it gets clearly worse.

## Remaining

Phase 4 (AI Financial Insights) and phase 5 (reports, financing readiness, client view).
