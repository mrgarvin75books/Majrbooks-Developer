# Consolidated Excel import: approved lines are posted on import

Migration: `supabase/migrations/20270102110000_consolidated_import.sql` · Installer: `supabase/install/2027-01-02_consolidated_import.sql` · **Not installed anywhere yet.**

## Why approved lines still said "Needs review"
1. **The importer never read approvals.** `statementImport.ts` knew dates, amounts and categories. An "Approval Status" column was ignored.
2. **The database puts every imported line under review.** `guard_bank_line` forces `status = for_review` on anything saved from the browser. That is right, but nothing afterwards acted on work already done in the file.
3. **The dashboard counted a different field.** It counted `type = 'needs_review'`, which approving a line never changed. A line already in the books could still count.

## One status, not five
`client_statement_transactions.status` stays the only workflow status. The other names are read from it, so they can't disagree.

| Shown as | Read from | Consolidated and approved line |
|---|---|---|
| Transaction | `status` + `file_approval` | Consolidated |
| Consolidation | `status` + `file_approval` | Completed |
| Approval | `status` | Approved |
| Review | `status` | Completed |
| Processing | `status` (has a posted entry) | Processed |

Two columns are added:
- `import_approval`: the file's own words (statuses, approver, date, reference, account, file name, row). Evidence, frozen once the line is in the books.
- `file_approval`: `approved`, `pending` or empty. Worked out by the database from the evidence; nobody can write it.

## When a line counts as approved
- The approval column says Approved (or Yes, a tick, "Consolidated & Approved"), **and** every other status column in the file agrees.
- Without an approval column, a "Status" / "Transaction Status" column must say Approved.
- Blank or unknown words in an approval column mean not approved.
- "Consolidated" or "Posted" alone is not an approval. Being in the file is not an approval.

The rule exists in SQL (decides) and TypeScript (preview). Both are tested against `scripts/db-sim/file-approval-cases.json`.

## What happens on import
`approve_imported_lines()` posts each approved line with the same engine, permission and lock date as the Approve button. It leaves a line under review, with the reason, when:
- the file has no usable category or ledger account (rules and past choices are never used to guess);
- it has no bank account, or the file names a bank that isn't in the books;
- it looks like a line from another file or bank feed, or an entry already in the books;
- a person unapproved it, put it back, split it or chose another category;
- the period is closed or the account is inactive.

Importing again adds nothing, and never takes an approved line back to review.

## Installing
1. **Trial run**, without a test project: run `supabase/install/2027-01-02_consolidated_import_TRIAL_RUN.sql` in the production SQL Editor. It tries the whole update, compares every bank line before and after, then undoes everything. It ends in an error on purpose: `TRIAL RUN PASSED. Nothing was saved.` Any other message: stop.
2. **Install**: run `supabase/install/2027-01-02_consolidated_import.sql`. Expected check: `new_columns 2, app_functions 2, internal_open 0, open_to_signed_out 0, lines_changed 0`.
3. **Practice**: on the Vercel preview of this branch, add a client called "Practice", open its books, add a bank account called "Practice Checking", and import `docs/templates/MAJR-Practice-Import.xlsx`. 3 lines should be approved and consolidated and 3 left for review. Importing it again should add 0. The preview normally uses the production database, so use only the practice client.
4. **Clean up**: unapprove the 3 lines, then Undo the import.
5. **Publish**: merge the branch.

The blank workbook to fill in is `docs/templates/MAJR-Consolidated-Import-Template.xlsx`.

It is one transaction and changes, approves and posts **no** existing line. There is deliberately no bulk status update: old lines hold no proof of approval. To finish them, import the same workbook again. Saved lines are recognised, take the file's approvals and are posted; nothing is added twice.

## Limits
- A client's books must be open and have a bank account before anything can be posted. Lines imported earlier wait, and **Check and post them** on the books' Transactions page finishes them.
- Undoing an import that has posted lines is refused, as before. Unapprove the lines first, one at a time.
