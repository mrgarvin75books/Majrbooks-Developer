# Financial Intelligence: audit, architecture and roadmap

Branch: `claude/hopeful-gauss-9ux2t0` · 2026-12-30 · **Phases 0 and 1 are built** ([report](FINANCIAL-INTELLIGENCE-PHASE-0-1-REPORT.md)). Sections 1 to 3 describe the platform before that work.

## 1. Summary

MAJR Books can support this, and most of the base already exists: double-entry books per client, reports calculated from the ledger, a bank-line review queue, firm permissions, an audit log and in-memory database tests.

Four gaps shape the plan:

1. **There is no real bank connection.** The "Link account" screen is a mock-up that asks for a bank username and password. It should be removed before anything else (§3.1).
2. **Client books have no customer invoices or vendor bills.** Invoices in MAJR Books are the *firm* billing *its clients*. Overdue-invoice, late-payer and upcoming-bill alerts for a client's own business need data that isn't recorded today (§3.2).
3. **Client records aren't linked to portal logins in the database.** Clients need that link to connect a bank or see approved insights (§3.3).
4. **Nothing is scheduled from this repo.** Automatic monitoring needs a scheduled job (§3.4).

The main design rule: **database rules calculate every finding and every number. AI only explains them, and staff approve before a client sees anything.** The first phase needs neither Plaid nor AI.

## 2. What exists and will be reused

| Area | What is there | Use |
|---|---|---|
| Stack | React + Vite + shadcn, Supabase (Postgres, row level security, edge functions). No separate API server | Same stack, no new app |
| Firms and staff | `team_members`, `module_access`, `firm_ids_with()` | Same access rules |
| Client books | `businesses.client_id`, `is_business_member()`, `can_keep_books()`, `list_my_books()` | `business_id` scopes every new record |
| Ledger | `journal_entries`, `journal_entry_lines`, `ledger_lines`; posted entries are locked | Source for every financial figure. Read only |
| Reports | `report_profit_loss`, `report_balance_sheet`, `report_cash_flow`, `report_trial_balance`, `report_general_ledger` | The engine reads the same internal functions, so an insight can't disagree with a report |
| Bank lines | `client_statement_transactions`: import, duplicate check, suggestions, approval | Plaid lines enter this same queue |
| Bank accounts | `add_bank_account()`, `client_bank_accounts.ledger_account_id` | Each Plaid account links to a ledger account |
| Firm receivables | `ar_aging()`, `ar_summary()`, `client_statement()` | Receivables page for the firm's books |
| Audit log | `_audit()`, `audit_logs` | Every review and approval |
| Screens | `BooksPicker`, `ReportShell`, `reportExport.ts` (PDF, Excel, CSV), Recharts | Client filter, charts, exports |
| Documents | `document_reminders` (client, due date, requested/received), client document storage | Extended for document requests |
| Edge function security | `_shared/security.ts` | All new functions |

**Test baseline on this commit:** 276 of 276 unit tests pass. All 13 database suites pass (1,042 checks). Type check shows the same 5 errors recorded in earlier reports. The database suites need `@electric-sql/pglite`, which `package.json` doesn't list yet.

The live Supabase database, its secrets and any schedules set in its dashboard were not inspected.

## 3. Findings that affect this project

### 3.1 The bank connection is a mock-up (fix first)

- `src/components/BankLinkingFlow.tsx` shows a "Login to Your Bank" form, then three hardcoded accounts with made-up balances.
- It opens from **Bank Transactions → Link account** and from the admin integrations screen.
- The credentials stay in browser memory; they are never sent or saved. But the form trains users to type bank passwords into MAJR Books, which conflicts with your security rules and with how Plaid works.
- From those two buttons, saving should fail: it stores a user id where a client id is required. The code is still written to save the made-up accounts as "connected".
- `AdminSystemSettings.tsx` lists a Plaid "Secret Key" setting. Its connect step is simulated and stores nothing. Plaid secrets belong only in Supabase secrets.
- `ConnectBankDialog.tsx` marks typed-in accounts as "connected". Nothing uses it.

### 3.2 Receivables and payables

| | Firm's own books | A client's books |
|---|---|---|
| Customer invoices | ✅ With aging, posted to the ledger | ❌ None. Only the Accounts Receivable balance, if someone posts to it |
| Vendor bills | 🟡 `bills` table; not posted to the ledger, no payments | ❌ None. Only the Accounts Payable balance |
| Vendor list | ❌ Names are free text | ❌ Bank-line payees only |

So the Receivables and Payables pages can work for the firm at first. For clients they can show balances and trends, but not overdue invoices, late payers or upcoming bills. Phase 6 adds that data.

### 3.3 Portal users

Invitations and invoices store the portal login (`client_user_id`). The `clients` record does not: the id is only written into its notes as text. A proper link column is needed, filled only where the match is certain.

### 3.4 Other points

- **Scheduling:** no schedule is defined in the repo. Existing jobs rely on something outside it calling them.
- **Firm books:** older screens (Expenses, Bank Transactions, Financial Planning) still use the single-entry `transactions` table, which isn't in the ledger. Firm-level insights will cover invoices and journal entries only, and will say so.
- **`alerts` table:** visible only to the firm owner, with a fixed list of types and no client, evidence, assignee or workflow. It stays as is; findings get their own tables.
- **`forecast-cashflow` function:** lets the AI model produce the numbers. No screen calls it. It won't be reused.
- **AI providers:** two are in use: Anthropic (support chat, client documents) and the Lovable gateway with Gemini (receipts, statements, tax, categorization).
- **Unreviewed bank lines** aren't in the ledger. Analysis of half-reviewed books would mislead, so every result carries a completeness check (§4.2).

## 4. Proposed architecture

```
Imports, manual entries        Plaid (phase 2)
          \                      /
           Bank-line review queue  --staff approve-->  Ledger
                    |                                    |
                    +------- Analysis engine (SQL) ------+
                                    |
                      Findings + linked evidence
                                    |
                 Explanation (template, or AI in phase 4)
                                    |
                    Staff review, assign, approve
                                    |
                 Frozen copy shared to the client portal
```

### 4.1 Analysis engine

- Postgres functions, like the existing report functions, so the in-memory test setup covers them.
- Runs nightly, after bank lines are approved or synced, and on demand ("Analyze now").
- Reads the books and writes only to its own tables. **It can't change a ledger entry, bank line or invoice.**
- Each finding has a stable key, so a repeat run updates it instead of duplicating it. A dismissed finding returns only if the facts change materially.
- Thresholds are set per firm and can be overridden per client.

### 4.2 Completeness check

Each run records months with activity, unreviewed bank lines, uncategorized amounts, last reconciliation and last sync. Checks without enough data are skipped and shown as **"Not enough data"**, never as "Healthy".

### 4.3 First set of checks

Thresholds are starting points for you to review.

| Area | Check | Default rule | Data ready? |
|---|---|---|---|
| Cash flow | Low cash reserve | Cash covers under 2 months of average outflow (critical under 2 weeks) | ✅ |
| Cash flow | Negative trend | Negative operating cash in 3 months running | ✅ |
| Cash flow | Unexpected outflow | Month over 1.5× its 6-month average | ✅ |
| Cash flow | Seasonal pattern | Same months compared across years | ✅ Needs 24 months |
| Revenue | Decline | 3-month average down 15% or more | ✅ |
| Expenses | Rising costs | 3-month rise of 15% or more | ✅ |
| Expenses | Unusual category | Well outside the category's normal range | ✅ |
| Expenses | Recurring and vendor trends | Same payee, regular interval; price increases | ✅ From payees |
| Profitability | Margin squeeze | Margin down 5 points or more while revenue changed less than the revenue-drop setting (15%) | ✅ |
| Books quality | Inconsistencies | Uncategorized amounts, negative cash, old undeposited funds, out-of-balance report | ✅ |
| Transactions | Possible duplicate | Same payee and amount within 3 days | ✅ |
| Transactions | Unusual amount | Far above the payee's or category's history (at least 8 past items) | ✅ |
| Transactions | Possible personal expense | Rules on payee and category; always worded as a question | ✅ |
| Transactions | Returned payment, overdraft fee | Bank description patterns | 🟡 Better with Plaid |
| Receivables | Overdue, late payers | Aging and payment history | Firm ✅ · Clients: phase 6 |
| Payables | Upcoming, overdue | Due dates against cash | Firm 🟡 · Clients: phase 6 |

### 4.4 Risk levels and wording

One scale is used everywhere: Low, Moderate, High, Critical. The score combines amount (relative to the client's size), how unusual the item is, recency and repetition. The reasons behind the score are shown.

Every flag is a **potential risk indicator**. The words "fraud" and "fraudulent" never appear in a finding or in client text. The menu name "Fraud & Risk Monitoring" is staff-only.

### 4.5 AI Financial Analyst (phase 4)

- **Input:** the finding's facts as structured data. No tax IDs, account numbers, contact details or client name.
- **Output:** text with placeholders such as `{{expense_change}}`. **The server fills in the numbers.** Text with any other number, or an unknown placeholder, is rejected and the standard template is used.
- Bank descriptions are treated as untrusted text, so wording inside a transaction can't instruct the model.
- Output is always a draft. Model, prompt version and facts used are stored with it.
- If AI is off or fails, findings still work with the templates.

### 4.6 New tables

| Table | Holds |
|---|---|
| `fi_settings` | Checks and thresholds, per firm and per client |
| `fi_runs` | Each analysis run, its completeness result and errors |
| `fi_findings` | Client, category, risk level, facts, the five answers (what, why, impact, staff action, client action), assignee, status |
| `fi_finding_evidence` | Links to the ledger entries, bank lines or invoices behind a finding |
| `fi_finding_events` | Append-only history: notes, assignments, status changes, resolution |
| `fi_recommendations` | Draft, approved or rejected text; who decided and when |
| `fi_client_shares` | Frozen copy of what was approved for a client; the only insight table the portal reads |
| `bank_connections`, `bank_connection_accounts` | Institution, status, masked number, balances, last sync, linked ledger account |
| `bank_connection_secrets` | Encrypted Plaid token. No browser access at all |
| `bank_consents` | Who agreed, to what wording and data, when, and when withdrawn |
| `bank_balance_snapshots`, `plaid_webhook_events` | Balance history; received webhooks, so repeats are ignored |

**Changes to existing tables (columns only):** `clients.portal_user_id`; Plaid source fields on `client_statement_transactions`; `finding_id` on `document_reminders`.

Status flow: New → Under Review → Action Required / Waiting for Client → Resolved or Dismissed (a reason is required for both). Status, approval and sharing change only through checked database functions, not direct edits.

### 4.7 Permissions

A new `financial_intelligence` module joins the existing permission screen. The database enforces it; hiding a menu isn't the protection.

| | Firm owner / admin | Accountant | Employee | Client |
|---|---|---|---|---|
| View findings | All firm clients | See decision 3 | Assigned clients | No |
| Investigate, add notes | ✅ | ✅ | View only | No |
| Approve, reject, share | ✅ | ✅ | No | No |
| Settings, assignment | ✅ | Assignment only | No | No |
| Connect a bank | Send the request | Send the request | No | ✅ Own accounts |
| Approved insights and reports | ✅ | ✅ | ✅ Assigned | ✅ Own only |

"Admin" means the firm's admin. The MAJR Books platform admin gets no automatic access to firms' financial data.

### 4.8 Screens

New sidebar group **Financial Intelligence** with your 12 pages, all under `/financial-intelligence/...` and using the existing client picker. Pages appear as their phase ships, so there are no empty placeholders.

The current look is midnight navy, white and MAJR green. I'd keep it and add lime for highlights on navy, royal blue for charts and silver for borders. Lime text on white is hard to read, so it won't be used there. Status colors follow your list (green, yellow, orange, red), always with a text label.

## 5. Plaid

Checked against Plaid's documentation on 2026-12-30. Confirm pricing and eligibility with Plaid before signing.

| Product | Billing | Plan |
|---|---|---|
| Link | The connection window, used by all products | Phase 2 |
| Transactions | Monthly per connection | **Phase 2, core** |
| Auth, Identity | One-time per connection | Phase 2, optional. Show the verification result only |
| Balance | Per request; often takes 3–11 seconds | On demand. Free cached balances for dashboards |
| Liabilities | Monthly per connection | Phase 5 option. Business loans still come from the ledger |
| Statements, Assets | Per request or per connection | Phase 5 option for financing documents |
| Enrich | Per transaction volume | Not needed at first |
| Investments, Investments Move | Monthly / per request | Later, if clients need it |
| Signal scores | Per request; Custom plan | Later. It scores payments you collect, and MAJR Books collects none by bank transfer |
| Transfer | Custom plan with a 12-month minimum, plus an application | **Not included.** Needs its own approval design |
| Database Auth | Verifies without a live connection, so no balances | Not included |
| Guarantee | I found no public developer documentation | Ask Plaid |

New US and Canada Plaid teams can get a free Trial with 10 production connections. Sandbox is free.

**How it will work**
- **Connection:** the client opens a request in the portal, reads and accepts the consent text, then signs in inside Plaid's window. MAJR Books never sees the password.
- **Transactions:** they enter the existing review queue. Nothing posts automatically. Pending items are skipped until final.
- **Bank changes a posted line:** the books stay as they are and a finding is raised.
- **Overlap with file imports:** possible matches are flagged for staff, not deleted.
- **Webhooks:** signature, age (5 minutes) and body are verified, and repeats ignored. A nightly sync covers missed ones.
- **Tokens:** encrypted with a key kept outside the database; only server functions can read them.
- **Account and routing numbers:** full numbers are not stored, only the last four digits.
- **Disconnect:** the token is revoked at Plaid and removed here. Retention of posted accounting records needs legal advice (§8).

## 6. Security summary

- Row level security on every new table, with tests for another firm, an unassigned employee, another client and a signed-out visitor.
- No tokens, account numbers or transaction text in logs or error messages.
- Consent recorded before any connection. Withdrawal stops syncing.
- Audit entries for connections, disconnections, assignments, approvals, shares and setting changes.
- Sandbox only until the go-live list is complete: Plaid production approval, consent wording, privacy policy, retention policy and a security review.

## 7. Roadmap

**Status:** 0, 1, 3 and 6 are live. Phase 4 is built and switched off (`FINANCIAL-INTELLIGENCE-PHASE-4-REPORT.md`). Phase 2, part 1 is built, switched off and set aside: the owner decided on 2026-12-30 to go on without Plaid.

**Order (decided 2026-12-30): 0, 1, 6, 2, 3, 4, 5.** Client receivables and payables (6) come before bank connections (2), because they need nothing from outside, while phase 2 waits for a Plaid account, sandbox keys and a staging project.

Each phase ships separately with a migration, a pasteable installer, tests and the report you asked for (files, database, APIs, security, tests, remaining work).

| Phase | Delivers | Needs from you |
|---|---|---|
| **0. Clean up** ✅ | Remove the mock bank login and the simulated bank setting; link clients to portal users; make the database tests run from a fresh install | Approval |
| **1. Core engine** ✅ | Checks for cash flow, expenses, profitability and books quality; findings with evidence; Overview, Cash Flow, Expense Analysis, Financial Health; alerts center with assign, notes and statuses; nightly run | Threshold review |
| **2. Bank connections** | Plaid Link, consent, sync, webhooks, reconnect, disconnect; Bank Connections and Payments & Verification pages (sandbox) | Plaid account and sandbox keys |
| **3. Risk monitoring** | Transaction checks, risk scores, Fraud & Risk page, firm rules | — |
| **4. AI insights** | AI explanations, approval flow, AI Financial Insights page | AI provider decision |
| **5. Reports and client view** | Monthly, quarterly and annual reports; Financing Readiness Report; document requests; approved insights in the portal | Disclaimer wording |
| **6. Client receivables and payables** | Customers, invoices, vendors and bills in client books, first by import; full Receivables and Payables pages | **Built.** See FINANCIAL-INTELLIGENCE-PHASE-6-REPORT.md |

The Financing Readiness Report will state that it is not a lender's decision or a guarantee of approval.

**Main risks**

| Risk | Handling |
|---|---|
| Too many false alerts | Minimum history, minimum amounts, per-client settings, dismissals remembered |
| Books not up to date | Completeness check shown on every page |
| Existing workflows break | New tables, read-only engine, existing regression suites run every phase |
| Plaid cost grows with clients | Monthly products only where a client needs them |

## 8. Decisions needed

| # | Question | Recommendation |
|---|---|---|
| 1 | Remove the mock bank login now? | **Decided: yes.** Removed in phase 0 |
| 2 | Is there, or can there be, a separate staging Supabase project? | **Yes, before phase 2.** Plaid sandbox data must not go into production. Phases 0 and 1 can be tested in memory, as earlier work was |
| 3 | Should accountants see all firm clients (today's rule) or only assigned ones, as your brief says? | **Decided: keep today's rule.** Accountants see all of the firm's clients, employees only assigned ones |
| 4 | Which AI provider may receive client financial facts? | **Anthropic**, already in use here. Check its data terms first |
| 5 | Which subscription plans include this? | **Decided: Professional and Enterprise**, plus the trial. Not Starter |
| 6 | Does phase 6 come before or after bank connections? | **Decided: before.** See the order in §7 |

For your attorney, before real accounts are connected: consent wording, data retention after a client disconnects, and safeguards that apply to tax and accounting firms holding client financial data.

## 9. Sources

Plaid: [billing](https://plaid.com/docs/account/billing/) · [Balance](https://plaid.com/docs/balance/) · [Transactions webhooks](https://plaid.com/docs/transactions/webhooks/) · [webhook verification](https://plaid.com/docs/api/webhooks/webhook-verification/) · [Items](https://plaid.com/docs/api/items/) · [OAuth](https://plaid.com/docs/link/oauth/) · [Transfer application](https://plaid.com/docs/transfer/application/) · [Transfer and Signal](https://plaid.com/docs/transfer/signal-rules/) · [plans](https://support.plaid.com/hc/en-us/articles/16110502116887-What-are-Plaid-s-prices-and-pricing-plans-and-how-do-they-differ) · [Trial plan](https://support.plaid.com/hc/en-us/articles/39917307426967-How-do-I-upgrade-from-the-Trial-plan-to-a-paid-Production-plan)

Repository: `docs/ACCOUNTING-MODULES-AUDIT-AND-PLAN.md`, `docs/STEP-A` to `STEP-F` reports, the migrations and `src/`, read on commit `a9ccb1a`.
