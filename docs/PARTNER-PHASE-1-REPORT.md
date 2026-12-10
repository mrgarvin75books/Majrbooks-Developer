# MAJR Pro integration, Phase 1 report: database + shared security modules

Branch: `claude/great-fermi-uvjgah` · 2026-12-10 · **Migration applied to production (`wtroounrwpbanemprwwp`) on 2026-12-10 by the owner via the SQL Editor**, after read-only pre-checks (all dependencies present, `postgres` may delete `auth.sessions`). The sign-out trigger was then verified on production with a self-cancelling test (`BEGIN … ROLLBACK`): 0 sessions left. The project is on the Free plan (no automatic backups); a snapshot of `clients` was suggested in `private_backup`. The migration was not recorded in Supabase's migration history; re-running it with `supabase db push` later is harmless (it is idempotent).

Plan and decisions: `docs/PARTNER-INTEGRATION-PLAN.md`.

## Files

| File | Status | What it is |
|---|---|---|
| `supabase/migrations/20261210100000_partner_integration.sql` | new | Tables, column, index, RLS, helpers, sign-out trigger |
| `supabase/functions/_shared/partnerAuth.ts` | new | Token verification, single-use check, partner-link lookup, audit, input validators |
| `supabase/functions/_shared/partnerFiles.ts` | new | File type/size/name validation and the storage path builder |
| `supabase/functions/_shared/partnerAuth_test.ts` | new | 19 Deno tests |
| `supabase/functions/_shared/partnerFiles_test.ts` | new | 5 Deno tests |
| `supabase/tests/partner_integration_test.sql` | new | 40 pgTAP tests |
| `supabase/functions/.env.example` | modified | Names of the new secrets (no values) |
| `docs/PARTNER-INTEGRATION-PLAN.md` | modified | Decisions recorded; folder path; migration filename |

No frontend file, existing edge function, or existing migration was changed.

## Database changes

All additive. Existing rows are not updated; no existing policy is touched.

* **`partner_links`** (`partner_firm_id` PK, `books_user_id`, `is_active`, + `partner`, timestamps, `created_by`). One MAJR Pro firm per MAJR Books firm (unique index). RLS: platform admins only; no access for anyone else, including anonymous callers.
* **`partner_token_uses`**: single-use ledger keyed by token `jti`. No grants to `anon` or `authenticated`; edge functions only.
* **`partner_document_transfers`**: transfer status (`pending` / `uploading` / `transferred` / `failed`), unique per `(firm, idempotency_key)` so a retry can't create a second file. The firm that owns the client (and platform admins) may read; only edge functions may write.
* **`clients.external_ref`**: nullable, no default, plus `clients_external_ref_uniq (user_id, external_ref) WHERE external_ref IS NOT NULL`. `client_number` is not used.
* **`partner_create_client()`** / **`partner_link_client()`**: callable only by the service role. Create-or-return is safe under concurrent calls; linking only fills an empty `external_ref` and never changes any other column.
* **Sign-out trigger** on `partner_links`: switching a link from active to inactive, or deleting an active link, deletes every `auth.sessions` row of the firm owner and the firm's active team members and writes an `audit_logs` row with the count.

Rollback statements are at the top of the migration.

## Security measures in this phase

* HS256 only; `alg: none` and other algorithms rejected; signature checked (constant time) before any claim is trusted.
* Separate audiences: an SSO token can't call the document API, and vice versa.
* Maximum token life 120 s, 30 s clock-skew allowance, future-dated tokens rejected.
* Single use enforced by the database primary key on `jti`.
* Missing and inactive firms get the same error, so callers can't discover which firms exist.
* Secret rotation via `kid` (`current` / `previous`). An unset or short (< 32 characters) secret turns every partner endpoint off.
* Error responses carry a code only (`invalid_token`, `expired_token`, `token_already_used`, `integration_disabled`, …), never internals.
* File names sanitized with exactly the rule `ClientDetails.tsx` uses; paths, control characters, leading dots (`.keep` is the folder marker) refused; content type must be on an allowlist and agree with the extension (no HTML, SVG or executables); 50 MB cap.
* Storage path built only from server-side values: `{owner}/{client}/From MAJR Pro/{timestamp}_{name}`. The existing storage policy already lets the firm's owner and team open that path.

## Tests

| Test | Result |
|---|---|
| Deno unit tests (`partnerAuth_test.ts`, `partnerFiles_test.ts`) | ✅ **24 / 24 pass** |
| Existing Deno email tests (regression) | ✅ 17 / 17 pass |
| pgTAP `partner_integration_test.sql` | ✅ **40 / 40 pass** on a local PostgreSQL 16 database |
| Same pgTAP file without the migration | Fails as expected (proves the tests check something) |
| Migration applied twice | ✅ Second run is a no-op |
| All 285 pre-existing RLS policies before vs. after | ✅ Identical (name, command, roles, expressions) |
| Pre-existing functions and columns before vs. after | ✅ Unchanged; only the new objects are added |
| Staging Supabase | ⏳ **Not run: no staging project exists** |

**How the local database was built.** There is no staging project and no Docker here, so I installed PostgreSQL 16 + pgTAP in this session and added a small stand-in for the Supabase-managed schemas (`auth.users`, `auth.sessions`, `auth.uid()`, `storage.objects`, the `anon` / `authenticated` / `service_role` roles). All 80 repository migrations apply to it in order. This is good evidence, but it is **not** Supabase. Two things in particular must be confirmed on staging:

1. That the migration owner (`postgres`) may `DELETE FROM auth.sessions`. The sign-out trigger depends on it. If Supabase refuses, the fallback is to sign users out from an admin edge function with `auth.admin.signOut` instead.
2. That the live `clients` table matches the migrations (the audit noted it was originally created outside them). A schema dump comparison is still needed before production.

## Pre-existing problems found (not caused by this work, not fixed)

Running the repository's existing pgTAP suites for the first time (they had never been run) gives the **same results with or without this migration**:

| File | Result | Cause |
|---|---|---|
| `client_statement_import_test.sql` | 6 / 6 pass | — |
| `email_notifications_test.sql` | 15 / 15 pass | — |
| `phase0_security_test.sql` | stops after 10 (9 pass, 1 fail) | Test 3 fails ("invited client does not get a trial"). Then the `audit_profile_changes` trigger on `profiles` errors: it inserts `NEW.id::text` into `audit_logs.entity_id`, which is a `uuid` column. **If the live database matches the migrations, every profile update would fail.** Worth checking on production soon |
| `client_messages_inbox_test.sql` | errors at setup | Test inserts team role `'staff'`, which is not in the `permission_level` enum (`admin`, `accountant`, `employee`) |
| `phase2_ledger_engine_test.sql` | errors at setup | Uses `$ … $` instead of `$$ … $$` for a function body |

## Outstanding

* Staging Supabase project and access (blocks all live testing).
* MAJR Pro's production and staging origins (needed in Phase 2 for embedding and the `/sso` page).
* Confirm Vercel deploys `main` automatically and Lovable editing is frozen.
* Decide whether to fix the `audit_profile_changes` type mismatch (separate change).

## Next: Phase 2

`partner-sso` edge function, `/sso` page, safe session storage for Safari, and the `frame-ancestors` header.
