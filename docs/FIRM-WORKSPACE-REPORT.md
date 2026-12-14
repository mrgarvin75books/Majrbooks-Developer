# Firm workspace: one firm account, many staff logins

Branch: `claude/firm-workspace` · 2026-12-12

## What changed for people

- **Staff sign in with their own email and password** and land in the firm's existing workspace, Prolific Tax & Multi Services (main account `support@prm3tax.com`).
  - They see the firm's clients, bank-statement lines, transactions, invoices, tax returns and reports.
  - A login never creates a new firm, a new set of books, an empty dashboard or a subscription prompt.
- **Staff who already had a login** are connected automatically on their next sign-in. This applies once the main account has added their email on User Permissions → Invite.
  - Their email address must be verified.
  - Anyone who opens an emailed invite with an existing account is sent to sign in.
- **Firm dashboard** (`/bookkeeping`, labelled "Firm dashboard" under Bookkeeping) replaces the old Bookkeeping overview, which showed made-up numbers such as "pending review = 30% of clients". It contains:
  - total clients, total transactions, total income, total expenses and net profit
  - transactions needing review, grouped by client
  - an expense breakdown by category
  - recent transactions
  - client records showing assigned staff, client ID, client type, tax status, transaction count, lines to review, net profit and last statement
  - links to the financial reports
  - a tax-year selector, and an **All clients / My clients** switch
- **Every figure comes from the database.** `firm_dashboard()` computes the numbers from the firm's real client records. If there is no data, the dashboard shows empty states, never sample data.
- **Assigned staff:** each client can be assigned to the main account or a staff member. The assignment can be changed from the dashboard table or the client page.
  - Owners, firm admins and accountants can change it.
  - Everyone else sees the name.
- **Client type** has a new field on Edit Client.
- **Staff banner:** staff see a banner with the firm name, their role and the main account on the Clients dashboard and the firm dashboard. The account menu also shows the firm name.

## How it works

- **A firm is its main account's user id.**
  - Every firm-owned row already has `user_id` = that id, so **no data moved**.
  - Staff are linked through the existing `team_members` table (`owner_id` = firm, `user_id` = staff login).
- **At sign-in** (`AuthContext`):
  1. The app calls `claim_team_membership()`, which links a verified login to the firm that added that email.
  2. It then calls `my_firm()`, which returns the firm id, firm name, main-account email and the user's role.
  3. `useAuth().firmId` is the firm's id for staff and the user's own id for everyone else.
- **Pages:** about 45 screens and dialogs now query and insert with `firmId` instead of `user.id` on firm-owned tables. Those tables are:
  - clients, transactions, categories, bank lines, bills, receipts and rules
  - invoices, recurring invoices, templates, tax rates and payments
  - tax returns, Schedule C reports, chart of accounts, journal reports, balance sheet, trial balance, cash flow and sales tax
- **Unchanged on purpose:** per-person data stays on `user.id`. That covers timers, timesheets, PTO, notifications, payroll runs, and storage folders keyed to the uploader.

### Permissions (enforced by the database)

New row-level-security policies are **added alongside** the existing `auth.uid() = user_id` policies. The main account and single-user accounts therefore behave exactly as before.

Staff rights come from the existing **User Permissions** screen:
- If a staff member has module rows in `module_access`, those rows decide what they can do.
- Otherwise their role decides, using the same defaults as `usePermissions.ts`:

| Module | Tables | Admin | Accountant | Employee (default) |
|---|---|---|---|---|
| CRM | clients, documents, client bank accounts, client invitations (view) | all | view, add, edit | view |
| Bookkeeping | transactions, categories, bank transactions, bills, receipts, rules, recurring, reconciliation | all | view, add, edit | view |
| Invoices | invoices, recurring invoices, templates, tax rates, payments | all | view, add, edit | view |
| Tax | tax returns, Schedule C reports | all | view, add, edit | none |

- **Deleting** a record needs the module's *delete* permission, which only admins have by default.
- **Client bank-statement lines** keep their existing rule: any active staff member of the firm can import and categorise them.
- **Firm profile:** staff can read the firm's profile (name, address).
- **Team list:** staff can't read the team table, so invite tokens stay private. Names come from `firm_staff()`.
- **Assignments** must point at the main account or an active staff member. Deactivating a staff member unassigns their clients and removes their access.

## Install

1. **Apply the database update** `supabase/migrations/20261212100000_firm_workspace.sql`. Either:
   - paste it into the Supabase SQL editor, or
   - run `supabase db push`.

   The update can safely be run more than once, and it skips any table that doesn't exist.
2. **Deploy the frontend.**
   - Until step 1 is done, the app falls back to the old team lookup.
   - The firm dashboard shows a "database update not installed" message until then.
3. **Add staff** on User Permissions → Invite while signed in as `support@prm3tax.com`.
   - Each person signs in with their own email.
   - Do not share the main account's password.

## Verification

| Check | Result |
|---|---|
| Database checks (`scripts/db-sim/firm-workspace.test.mjs`, in-memory Postgres running the real prior migrations, then this one, twice) | ✅ 54/54. Covers staff vs. another firm, per-module rights, module_access overrides, verified-email claim, unverified claim refused, staff never creating a business, assignment rules, dashboard sums (returns and refunds netted), "My clients", and removal of access after deactivation |
| Unit tests (`npm test`) | ✅ 176 passed |
| Typecheck | ✅ No new errors (the same 5 errors as on `main`) |
| Lint | ✅ No new errors (243 on `main`, 243 here) |
| Build | ✅ |
| Firm dashboard rendered in a browser against a mocked backend, as staff and as the main account | ✅ No console errors |
| Against the live Supabase project | ⏳ **Not run**: no database access from here. Apply to staging first if you have one |

## Known limits and decisions

- **One firm per login.** If a login was added by two firms, the first accepted membership wins.
- **Data a staff member created in their own empty account** before being linked stays in that account. It is not merged into the firm.
- **Assignment doesn't restrict access.** "Assigned staff" is for ownership and filtering ("My clients"). Any staff member with the module permission can still open every firm client.
  - Restricting staff to assigned clients only is a small follow-up if you want it.
- **Activity log:** changes don't yet record which staff member made them, except bank-statement imports, which already store `imported_by`.
- **The brief was cut off** part-way through section 4 ("Suggested client information … Tax"). This branch covers sections 1–4. Any later sections weren't received.
