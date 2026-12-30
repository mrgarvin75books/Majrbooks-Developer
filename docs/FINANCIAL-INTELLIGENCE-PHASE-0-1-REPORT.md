# Financial Intelligence: phases 0 and 1

2026-12-30 · branch `claude/hopeful-gauss-9ux2t0` · plan: [FINANCIAL-INTELLIGENCE-AUDIT-AND-PLAN.md](FINANCIAL-INTELLIGENCE-AUDIT-AND-PLAN.md)

The three database files were run on production on 2026-12-30 and their checks matched. The pages go live when the branch is merged.

## To put it live

Run these in the Supabase SQL Editor, in this order, before merging. Each ends with a read-only check, and its header says what the check should show.

1. `supabase/install/2026-12-29_client_portal_link.sql`
2. `supabase/install/2026-12-30_financial_intelligence.sql`
3. `supabase/install/2026-12-30_financial_intelligence_schedule.sql` (nightly analysis; optional, because staff can also run it by hand)

If the site is deployed first, the new pages only say that a database update is needed. Other pages are not affected.

## What was implemented

**Phase 0**
- The mock "Link account" window, which asked for a bank username and password, is gone. So is the simulated "Bank Feeds" switch in admin settings.
- Clients are linked to their portal login (`clients.portal_user_id`). This also fixes a bug: accepting a client invitation failed with a type error (`uuid = text`). The bug was reproduced with the column types in the repo's migrations; the live database was not inspected.

**Phase 1**
- **Analysis engine**, inside the database. It reads the books and never changes them. 16 checks over cash flow, revenue and profit, expenses, and books quality.
- Each alert says what was detected, why it matters, the possible impact and what to do, with the records behind it. Most also carry draft wording for the client.
- **Pages:** Overview (with a table of every client), Alerts, Cash flow, Expense analysis, Financial health.
- **Alert actions:** assign, change status, mark reviewed, add internal notes, edit and approve or reject the client wording, record the resolution. All of it is kept in a history that can't be edited.
- **Alert settings** for the owner and admins, for all clients or one set of books.

How it behaves:
- Trends compare whole months only. An unfinished month never looks like a drop.
- Without enough history an area says "Not enough data", never "Healthy".
- An alert that was resolved or dismissed is not raised again unless it gets clearly worse.
- Low-risk alerts don't change an area's status, so an area can be "Healthy" with a low-risk alert open.

| Role | Can do |
|---|---|
| Owner, admin | Everything, including alert settings |
| Accountant | All of the firm's clients: review, assign, approve or reject |
| Employee | View assigned clients only |
| Client | Nothing yet. No alert, note or recommendation is visible to clients |

## Files

- Pages: `src/pages/financial-intelligence/`; components: `src/components/financial-intelligence/`
- Data and calculations: `src/hooks/useFinancialIntelligence.ts`, `src/lib/financialIntelligence.ts`
- Wiring: `App.tsx`, `Layout.tsx`, `layout/navigation.ts`, `usePermissions.ts`, `subscriptionTiers.ts`, `index.css` (colors), `types.ts`
- Phase 0: `BankTransactions.tsx`, `AdminSystemSettings.tsx`; deleted `BankLinkingFlow.tsx` and `ConnectBankDialog.tsx`

## Database

- `20261229100000_client_portal_link.sql`: one column on `clients`, a trigger that protects it, and a corrected `mark_invitation_used()`.
- `20261230100000_financial_intelligence.sql`: tables `fi_settings`, `fi_runs`, `fi_findings`, `fi_finding_evidence`, `fi_finding_events`, `fi_recommendations`; 15 functions for the app; one for the scheduler. Staff with module-by-module access get the same access they have in Bookkeeping.

## API integrations

None. No Plaid, no AI and no outside service. The client wording comes from fixed templates filled with figures from the books.

## Security

- Every table has row-level security and is read-only to the app. Changes go through functions that check the person's role on those books.
- Firms can't see each other's alerts, even with a direct link.
- Internal functions and the scheduler can't be called from the app.
- Approving a recommendation sends nothing.

## Tests

| Check | Result |
|---|---|
| Engine, hand-computed figures and permissions (`financial-intelligence.test.mjs`) | 101 of 101, migration and installer |
| Client portal link (`client-portal-link.test.mjs`) | 15 of 15, migration and installer |
| The 13 earlier database suites | 1,042 of 1,042 |
| Unit tests | 281 of 281 |
| Production build | OK |
| Type check | The same 5 errors as before, none in new code |
| Lint | No new errors |
| Browser, real pages against the real SQL in an in-memory database | 12 of 12: full alert flow, settings, employee, other firm, phone |

Not run: pgTAP and Deno tests, a test on a real Supabase project, and the nightly schedule itself (pg_cron isn't available in the in-memory database).

## Remaining

- **Next: client receivables and payables**, so overdue invoices and upcoming bills can be tracked for a client's business. Until then client books show "Not recorded" unless a receivable or payable balance was posted.
- Then Plaid sandbox, transaction risk checks, AI explanations, and reports with the client view. Requesting documents from a client and client-friendly reports come with that last one.
- Decided: the module is in the trial, Professional and Enterprise plans, not Starter. The default alert settings stay as they are, to be reviewed after a few weeks of real alerts.
- Noticed, not changed: admin settings still have simulated payroll and other integration connections.
