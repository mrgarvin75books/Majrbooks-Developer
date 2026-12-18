# MAJR Pro "+ Add to MAJR Books": bookkeeping clients arrive with their books

Branch: `claude/exciting-cori-rm9nap` · 2026-12-18 · **Installed on production on 2026-12-18** by the owner via the SQL Editor (`supabase/install/2026-12-23_partner_bookkeeping_books.sql`). Result: `partner_books_functions` = 3, `bookkeeping_clients_without_books` = 0, `bookkeeping_clients_with_books` = 0 (no client had yet been sent from MAJR Pro for bookkeeping, so the one-time step created nothing), `unbalanced_entries` = 0.

## What was checked

The MAJR Books side of the MAJR Pro button (`partner-client-enroll` → `partner_enroll_client()`) was tested against the full accounting system (ledger and steps A to F).

**What worked:**
- Creating, linking and repeat clicks all worked.
- Duplicates were prevented.
- The firm came only from the signed token.
- A failure left nothing behind.

**One gap:** a client sent for bookkeeping arrived as a client record only.
- Its **books** (chart of accounts and ledger, from step A) appeared only the first time someone happened to open the client in the books picker.
- Until then, nothing was ready for bookkeeping: no chart of accounts, so no bank account to import statements into.
- The client's existing bank lines also waited outside any books.

MAJR Pro's own code (the button itself) isn't available in this session. Only the MAJR Books side and the kit we gave MAJR Pro were checked.

## What changed

`supabase/migrations/20261223100000_partner_bookkeeping_books.sql` (installer: `supabase/install/2026-12-23_partner_bookkeeping_books.sql`).

When MAJR Pro creates, links or re-sends a client that needs bookkeeping, the client's books are created **in the same transaction**. "Needs bookkeeping" means the service MAJR Pro sent, or the one already stored in MAJR Books, is Bookkeeping or Tax Prep + Bookkeeping. The books get:
- the standard chart of accounts;
- the client's business name;
- the firm as owner.

Existing bank lines move into them, and the creation is audited.

Rules:
- **Never twice.** A repeat click finds the existing books.
- **Tax preparation only:** no books.
- **Existing data still wins.** Suppose a client is stored as tax-only in MAJR Books and MAJR Pro asks for bookkeeping. Its books open, but the stored service value is kept.
- **One-time step at install:** MAJR Pro clients already sent for bookkeeping that have no books get them, empty. Nothing is posted and no existing row changes.
- **Server side only.** The function that creates books without a signed-in user can't be called from the browser. `ensure_client_books`, used by the app, keeps its permission checks.
- **No MAJR Pro change and no edge function redeploy.** The button's request and answer are unchanged.

## Tests

`scripts/db-sim/partner-books.test.mjs` passes 34 of 34 checks, also against the installer file. It installs the migrations in production order (partner integration and enrollment, then the ledger and steps A to E2), then this change twice. It covers:
- the gap before the change;
- the install refusing to run before its prerequisites;
- posting nothing;
- books for already-transferred clients and none for tax-only clients;
- create, repeat, Tax Prep + Bookkeeping, tax-only, link, link onto a stored tax-only client, a later switch to bookkeeping, and a call that sends no service;
- bank lines moving into the books;
- a refused add leaving no client or books;
- firm isolation;
- the books picker for the owner, the assigned employee and the other firm;
- ledger integrity, browser access to the functions, and the health check.

All four mutations of the new logic are caught.

The other database suites all pass, including `partner-enroll.test.mjs` (26 of 26).

## To install

1. Supabase SQL Editor → paste `supabase/install/2026-12-23_partner_bookkeeping_books.sql` → Run.
2. Expected: `partner_books_functions` = 3, `bookkeeping_clients_without_books` = 0, `unbalanced_entries` = 0. `bookkeeping_clients_with_books` is for information.

If the SQL Editor says to install `20261215100000_partner_client_enroll.sql` first, the "Add to MAJR Books" feature isn't on production yet. Its install steps are in `docs/PARTNER-ENROLL-REPORT.md` ("To go live").
