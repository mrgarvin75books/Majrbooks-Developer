# Accounting modules: Step B, transaction management

Branch: `claude/exciting-cori-rm9nap` · 2026-12-18 · **Database installed on production on 2026-12-18** by the owner via the SQL Editor (`supabase/install/2026-12-18_bank_line_posting.sql`). Result: 8,686 bank lines, all for review; 0 in client books (they join when a client's books are first opened); 0 posted; 32 category-map rows; 54 template accounts. The screens reach majrbooks.com when this branch is merged to `main`.

This is step B of the plan in `ACCOUNTING-MODULES-AUDIT-AND-PLAN.md`. It builds on step A, which is installed on production.

## What it does

A client's imported bank lines become the review queue of that client's books. **Nothing posts by itself.** Someone with bookkeeping edit rights approves each line, or a batch of lines. Approving posts a balanced journal entry in the same database transaction as the status change.

| Money | Posting |
|---|---|
| Money out | Debit the category, credit the bank account |
| Money in | Debit the bank account, credit the category |
| Transfer | Category = the other bank or card account; the other side is **matched**, not posted twice |
| Split | One debit (or credit) per part, one bank line; the parts must add up to the cent |

### Database: `20261218100000_bank_line_posting.sql`
- **New columns on the existing bank-line table:**

  | Column | Holds |
  |---|---|
  | `business_id` | The client's books |
  | `bank_account_id` | The ledger bank account |
  | `payee` | Who was paid or who paid |
  | `status` | For review, approved, excluded or matched |
  | `suggested_account_id` + source + confidence | The suggested category |
  | `account_id` | The approved category |
  | `split` | The parts of a split |
  | `journal_entry_id` | The entry the line posted, or was matched to |
  | `reviewed_by` / `reviewed_at` | Who approved it, and when |
  | `exclude_reason` | Why it was excluded |

  Existing lines keep all their data and start as *for review*. The import screen and Schedule C keep working.
- **Server functions.** Each one runs in one transaction, checks permissions on the server and writes an audit entry.
  - `approve_bank_lines` (bulk; skips and reports lines without a category or bank account)
  - `recategorize_bank_line` (voids the old entry, posts a new one, reason required)
  - `unapprove_bank_line` (voids, reason required)
  - `exclude_bank_lines` / `include_bank_lines`
  - `bank_line_match_candidates` + `match_bank_line`
  - `suggest_bank_lines`, `bank_lines_summary`, `bank_line_history`
- **Guards in the database:**
  - Status, category and entry can't be set from the browser.
  - An approved line's amount, date, bank account or split can't be edited, and the line can't be deleted. Undoing an import that has approved lines is refused.
  - A line can be posted once only, using the posting engine's one-posting-per-source rule.
  - If an entry a line was matched to is voided, the line goes back to review on its own.
  - Every account a line uses must be in that client's books.
  - The lock date is enforced. A batch that hits a closed period posts nothing.
  - Direct edits to lines under review are audited with before and after values.
- **Suggestions, never posted.** They are tried in this order:
  1. vendor rule: 95%;
  2. the category used last time for the same payee: 80%;
  3. the line's old Schedule C category, mapped to the standard chart: 60%. This is decision D1.

  A category chosen by a person is never overwritten.
- **Vendor rules** live in a new `bank_rules` table, one set per client's books. A rule can match the description or payee on contains, starts with or equals, with a direction, an amount range, a category and an optional payee rename. Admins and accountants can edit rules; employees can only view them. Rule changes are audited.
- **Chart template:** 9 new accounts, so every Schedule C category the importer uses has its own account. Examples are Software and Subscriptions, Telephone and Internet, and Commissions and Fees. They are added to any existing client books (missing accounts only).

### Who can do what
| Role | See lines | Pick categories and bank accounts | Approve, recategorize, match, exclude, rules |
|---|---|---|---|
| Firm owner, admin, accountant | All clients | Yes | Yes |
| Employee | Assigned clients only | Yes (an accountant approves) | No |
| Another firm | Nothing | — | — |

### Frontend
- **New Transactions page** under Accounting → Client books (`/books/transactions`):
  - summary cards, tabs (For review, In the books, Excluded, All) and filters: search, bank account, in/out, dates, category;
  - category picker with the suggestion's source and confidence, and approve per line or in bulk;
  - split, match, exclude, change category, unapprove, history, create rule from a line, vendor rules and CSV export.
- **Import tied to a bank account:**
  - The import dialog asks which bank account in the books the lines belong to.
  - It fills in payees and runs suggestions after the import.
  - Duplicate detection now covers the bank account. The same statement imported into two accounts isn't treated as a duplicate, and lines imported before this step aren't imported again.
- **Client page:** a "Review and post to books" button.
- **First visit:** opening the Transactions page for a client's books fills in suggestions once per session, so lines imported before the books existed get pre-filled categories without a click. Nothing is posted.

### Not in this step
- **Firm's own books:** their bank lines stay on the existing Bank Transactions page (decision D2). The new review queue is per client.
- **Schedule C page:** it still reads the imported category text. Reports from the ledger come in step C.
- **Not built yet:** receipts and attachments on lines, and an "AI suggestion" source. The column accepts `ai`, but nothing writes it yet.

## Verification

| Check | Result |
|---|---|
| `npm run test:db-sim` | bank-lines **77/77** (new), client-books 71/71, production order 76/76, firm-workspace 54/54, partner-enroll 26/26 |
| Both installers in production order on production-shaped data, plus a second run | Old lines join the books when they're opened, get suggestions, and nothing is posted |
| Mutation testing | Breaking each of these made tests fail: forced status on insert, view-only posting, debit/credit direction, split total, deleting posted lines |
| `npx vitest run` | 200 passed (11 new bank-line tests, including property tests) |
| `npm run build` | passes |
| Typecheck | the same 5 errors as before; none new |
| ESLint | 235 errors, the same as before; 2 new fast-refresh warnings |
| Browser check with a mocked backend | Review list, rule badge, approve blocked without a bank account, category picker saves, bulk approve sends the right ids, posted-line menu, history, balanced split dialog, rule form; 0 console errors |

**What the 77 database checks cover:**
- install refused before step A;
- old lines join the books and get mapped suggestions;
- browser writes can't set status or category;
- cross-client accounts are refused;
- employee, unassigned-employee and other-firm access;
- $200 office supplies and $1,000 sales post the right debits and credits, with balances;
- approving twice posts once;
- posted lines are protected;
- recategorizing voids and re-posts, with an audit of before, after and why;
- unapproving voids;
- a $50 split posts three lines;
- exclude and include;
- a transfer is matched on the savings side and moves $100 once;
- a matched entry, voided, releases its line;
- rules: permissions, direction, payee rename, and only suggesting;
- learning from history, and manual choices kept;
- the lock date keeps a batch all or nothing;
- summary, history and integrity checks;
- undoing an import with posted lines is refused;
- deleting a client keeps its entries.

## To install
1. Open `supabase/install/2026-12-18_bank_line_posting.sql` on GitHub (branch `claude/exciting-cori-rm9nap`).
2. Copy the raw file, paste it into a new SQL Editor query and run it. It runs as one transaction.
3. **Expected result:** `posted_from_bank_lines` = 0 and `template_accounts` = 54. Every existing line is `for_review`.
4. The screens reach majrbooks.com when this branch is merged to `main`.

## Next
Step C, reports: P&L, Balance Sheet, Cash Flow, General Ledger and Trial Balance read from the ledger. They get client, period, cash or accrual basis and comparison filters, plus PDF, Excel, CSV and print.
