# Accounting modules: Step D, bank reconciliation

Branch: `claude/exciting-cori-rm9nap` · 2026-12-17 · **Database installed on production on 2026-12-17** by the owner via the SQL Editor (`supabase/install/2026-12-20_bank_reconciliation.sql`). Result: 9 reconciliation functions; 2 tables with RLS; the lock trigger in place; 8 reconcilable accounts across all books; 0 reconciliations. The screen reaches majrbooks.com when this branch is merged to `main`.

This is step D of the plan in `ACCOUNTING-MODULES-AUDIT-AND-PLAN.md` (§5.5). It builds on steps A, B and C, which are installed on production. It covers acceptance test 8: "Reconcile a bank statement and verify that the difference is zero."

## What it does

Any bank, cash or credit card account in any books (a client's or the firm's own) can be reconciled against its statement:

1. Enter the statement ending date and ending balance.
2. Tick the transactions that appear on the statement. The cleared balance and the **difference** update as you tick.
3. **Finish** is allowed only when the difference is **$0.00**. If a difference can't be found, the user can post a documented adjustment: a reason is required, and the adjustment is posted through the ledger engine, dated the statement date.
4. A finished reconciliation **locks** its transactions: they can't be voided, unapproved, recategorized or deleted until the reconciliation is undone.
5. **Undo** (owner, admin or accountant only) needs a reason, works only on the account's most recent reconciliation, voids any adjustment it posted, and is written to the audit log.
6. Every reconciliation keeps a **report**: summary, cleared items, and items outstanding at the statement date. It exports to PDF, Excel and CSV, and prints.

The difference is always recomputed on the server: statement ending balance − (beginning balance + cleared lines). The beginning balance is the previous reconciliation's ending balance (0 for the first one, where the opening-balance entry is ticked like any other line). The browser's figures are only a preview, and they're replaced by the server's as soon as it answers.

### Database: `20261220100000_bank_reconciliation.sql`
Adds two empty tables, functions and one trigger. It changes no existing data.

**Tables:**
- `bank_reconciliations`: the books, account, statement period, beginning and ending balance, status (`in_progress` / `reconciled`), the adjustment entry and its reason, and who completed it and when. Only one reconciliation per account can be open at a time.
- `reconciliation_cleared_lines`: journal line ↔ reconciliation. A journal line can be cleared **once, ever** (UNIQUE), so nothing is counted twice.

**Access:** both tables have RLS. Anyone who can see the books can read them. They have no write policies, and insert, update and delete are revoked from the browser, so every change goes through a function.

| Function | Who | Does |
|---|---|---|
| `reconciliation_accounts(books)` | can see the books | Reconcilable accounts with balance in books, last reconciled date and balance, the open reconciliation, and how many transactions are not yet cleared |
| `reconciliation_summary(id)` | can see the books | Every figure, computed from the ledger: beginning, cleared deposits and payments, cleared balance, difference, outstanding items, register balance at the statement date, and whether the caller may undo |
| `reconciliation_lines(id)` | can see the books | The worksheet: lines up to the statement date that weren't cleared at that time, plus the ones this reconciliation cleared |
| `start_reconciliation(books, account, end, balance, start?)` | owner / admin / accountant | Checks the account type, that the period comes after the last reconciliation, and that no other reconciliation is open |
| `update_reconciliation(id, end, balance, start?)` | owner / admin / accountant | Corrects the statement. Ticks dated after a new, earlier end date are removed |
| `set_reconciliation_lines(id, lines[], cleared)` | owner / admin / accountant | Ticks or unticks lines, all or nothing. A line is refused if it belongs to another account or other books, is voided (or is the entry that voids one), is dated after the statement, or is already reconciled |
| `complete_reconciliation(id, reason?, account?)` | owner / admin / accountant | Recomputes the difference. It must be exactly 0.00, unless a reason is given: then the difference is posted against the chosen account, or "Reconciliation Discrepancies" (created if needed), and cleared automatically |
| `undo_reconciliation(id, reason)` | owner / admin / accountant | Latest reconciliation only. Reason required, adjustment voided, audited |
| `delete_reconciliation(id)` | owner / admin / accountant | Discards an open reconciliation; nothing in the books changes |

**Rules:**
- **Locks:** a trigger on `journal_entries` refuses to void any entry that has a line in a completed reconciliation (`RECONCILED: … undo that reconciliation first`). Every void path goes through it: `void_journal_entry`, bank-line unapprove and recategorize (step B), deleted invoice payments, and even the engine's own `_void_entry`. If a ticked entry in an *open* reconciliation is voided, its tick is removed.
- **Credit cards** work in the card's own terms: charges increase what's owed and payments reduce it. Adjustments post in the right direction.
- **Voided transactions** and the entries that void them are left off the worksheet, because the pair nets to zero.
- **Atomic:** every write runs in one transaction. A completion that fails, for example an adjustment dated in a closed period, leaves nothing behind (tested).
- **Audit log:** started, statement changed, completed (with figures, line count and any adjustment and reason), undone (with reason, who, and the voided adjustment) and deleted are all recorded.

### Frontend
- **New page** `/books/reconcile`, for the books chosen in the books picker:
  - **Accounts:** every bank, cash and card account with the date and balance of its last reconciliation, its balance in the books, and how many transactions aren't cleared yet. Actions: Reconcile, Continue, History.
  - **Worksheet:**
    - tiles for the statement ending balance, the cleared balance and the **difference** (green at $0.00), plus how the cleared balance is worked out;
    - All / Payments / Deposits (Charges for cards) tabs, search by description, entry number or amount, and Not ticked / Ticked filters;
    - tick a row or tick all rows shown;
    - Edit statement info, Discard, and **Finish now** (difference 0) or **Finish with adjustment…** (otherwise; asks for a reason and an optional account);
    - a hint on the first reconciliation to tick the opening balance.
  - **Report:** reconciled badge with date and who; summary; cleared and outstanding lists; Print and Export (PDF, Excel, CSV) using the step C exporter with the header "Bank reconciliation" instead of a basis; Undo with a reason.
  - **History:** every reconciliation of an account, with a link to its report.
- People with read-only access (employees with view rights) see accounts, history and reports but no buttons that change anything. The server refuses those changes anyway.
- **Menu:** "Reconcile accounts" under Books → Accounting, and "Reconcile" under Client books. The firm's old `/bank-reconciliation` page is unchanged (decision D2).
- **General Ledger:** adjustment entries show as "Reconciliation adjustment" and link to the reconcile page.
- **Shared code:** `src/lib/reconciliation.ts` holds the totals (the same formula as the database), labels, search, statement checks and the report layout.

### Not in this step
- **Statement matching:** bank statement lines are not matched one by one against the ledger here. Imported lines are already posted, and ticked, through step B's review queue. Automatic matching suggestions are a candidate for step F.
- **Old page:** the firm's old `/bank-reconciliation` page (legacy `bank_transactions`) stays as it is (D2).

## Verification

| Check | Result |
|---|---|
| `npm run test:db-sim` | reconciliation **77/77** (new), reports 71/71, bank-lines 77/77, client-books 71/71, production order 76/76, firm-workspace 54/54, partner-enroll 26/26 |
| Mutation testing (8 mutations) | 7 made tests fail: no lock on void, completing with a difference, listing voided pairs, ticking lines after the statement date, read-only users writing, the wrong sign for cards, and undoing out of order. The 8th (storing 0 as the beginning balance at start) changes nothing, because the beginning balance is recomputed when the reconciliation is completed |
| Installer, in production order on production-shaped data, plus a second run | 9 functions, 2 tables with RLS, 1 trigger; both runs succeed. Installing before step A is refused and leaves nothing behind |
| `npx vitest run` | 240 passed, 12 of them new (totals including a property test, labels, search, statement checks, report and export) |
| `npm run build` | passes |
| Typecheck | the same 5 errors as before; none new |
| ESLint | 220 errors, the same as before; the new and changed files are clean |
| Browser check (real SQL behind a mocked API) | The page ran against the real functions on an in-memory database: accounts listed → start March with a $1,400 statement → difference $1,400.00 → tick 4 lines → ($300.00), and "Finish with adjustment…" explains the difference → tick the ATM withdrawal → **$0.00** → Finish now → report "The difference is $0.00", register $2,680 → CSV and PDF downloads → Undo with a reason (audited) → finish again → history shows the reconciliation → unapproving a reconciled bank line is refused. 0 console errors |

**What the 77 database checks cover:**
- **Install:** refused before step A; running it twice is fine.
- **Accounts:** bank, savings, cash and card accounts are listed (expense accounts aren't). Balances and not-yet-cleared counts exclude voided pairs.
- **Acceptance 8:** March starts at 0 with a difference of 1,400. With the draw missing, the difference is −300 and completing is refused. Ticking the draw brings it to 0.00 and the reconciliation completes. Register 2,900 = cleared 1,400 + deposit in transit 2,000 − outstanding cheque 500.
- **Worksheet rules:** voided lines and the entries that void them, other accounts' lines, lines dated after the statement and lines already reconciled can't be ticked. Ticking is idempotent.
- **Locks:** a reconciled bank line can't be unapproved or recategorized, and a reconciled entry can't be voided even by the engine. A completed reconciliation can't be edited or deleted. Direct table writes from the browser are refused.
- **April:** starts from March's 1,400. Voiding a ticked entry in an open reconciliation unticks it.
- **Adjustment:**
  - a −5.00 difference with a blank reason is refused;
  - in a closed period it fails and leaves nothing behind;
  - with a reason it posts Cr checking / Dr Reconciliation Discrepancies 5.00, dated the statement date, and is audited.
- **Undo:**
  - out of order is refused;
  - read-only users can't undo, and a reason is required;
  - the admin undoes: the adjustment is voided, ticks are kept and the action is audited;
  - the reconciliation then completes again with no adjustment.
- **March's report** still shows the items outstanding at March 31 after April clears them.
- **Credit card:** reconciles at 50 owed; a card adjustment credits the card and debits the chosen account. An adjustment account from other books is refused.
- **Isolation:** another firm, an unassigned employee and a signed-out caller see nothing, through the functions or the tables. They can't start a reconciliation in another firm's books.
- **Identity:** every completed reconciliation ties to zero from its cleared lines and starts where the last one ended.

## To install
1. Open `supabase/install/2026-12-20_bank_reconciliation.sql` on GitHub (branch `claude/exciting-cori-rm9nap`).
2. Copy the raw file, paste it into a new SQL Editor query and run it. It runs as one transaction and changes no existing data.
3. **Expected result:**
   - `reconciliation_functions` = 9, `tables` = 2, `guard_trigger` = 1;
   - `reconcilable_accounts` = the number of bank, cash and card accounts across all books;
   - `reconciliations` = 0.
4. The screen reaches majrbooks.com when this branch is merged to `main`.

## Next
Step E, invoicing and billing.
