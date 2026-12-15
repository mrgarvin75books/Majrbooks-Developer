# "Add to MAJR Books": one-click client enrollment from MAJR Pro

Branch: `claude/amazing-euler-ohyprj` · 2026-12-15 · **Built and tested. Nothing deployed.**

## Scope

This repository is MAJR Books. MAJR Pro's code was not available in this session, so the work has two parts:

1. **MAJR Books side, built and tested.** This is what the button calls: create-or-link, firm assignment, duplicate prevention, status for the client list, sync log, and the "View in MAJR Books" link.
2. **MAJR Pro side, delivered as a drop-in kit** in [`majr-pro-kit/`](majr-pro-kit/README.md). It contains the button with its four states, the "already registered — link?" dialog, the status column, the filters, and the server helper. It is written against the contract and type-checked, but it has not been run inside MAJR Pro.

## What was inspected first, and reused

| Existing piece | Reused for |
|---|---|
| `partner_links` (MAJR Pro firm → MAJR Books firm owner) | Choosing the firm. It comes **only** from the signed token, never from the request |
| `clients.external_ref` + its unique index (`user_id, external_ref`) | The link between the two client records. Duplicates are impossible at the database level |
| `partnerAuth.ts`: HS256 tokens, single use, firm switch-off, audit log | Authentication for both new endpoints. No new secret and no new auth flow |
| `partner-client-match` candidate search | Duplicate detection, now shared in `_shared/partnerClients.ts`. Behaviour is unchanged |
| Firm workspace: `team_members`, `assigned_staff_id`, the `check_client_assignee` trigger, `client_type` | Staff assignment; the entity type is stored in `client_type` |
| `/sso` (Option A and Option B) | "View in MAJR Books". It gained an optional `to` page; sign-in is unchanged |

No new database, no copy of client data, and no change to existing policies.

## What was built

| Piece | Files |
|---|---|
| Migration (additive, idempotent) | `supabase/migrations/20261215100000_partner_client_enroll.sql`: <br>• `clients.service_type`, `clients.tax_id` (format-checked) <br>• `partner_links.sync_tax_id` (opt-in, off by default) <br>• `partner_client_syncs` (sync log, firm-readable) <br>• `partner_enroll_client()` (atomic create-or-link-and-fill, service role only) |
| Enroll endpoint | `supabase/functions/partner-client-enroll/`: the button's single call |
| Status endpoint | `supabase/functions/partner-client-status/`: status for up to 500 clients at once |
| Deep link | `src/pages/PartnerSso.tsx` and `src/lib/partnerDeepLink.ts`: `/sso#t=…&to=/client/<id>`. `to` must match an allowlist |
| MAJR Books client page | `src/pages/ClientDetails.tsx`: a "Connected to MAJR Pro" badge, Services, the EIN masked to its last 4 digits, and the MAJR Pro client ID |
| Contract | `docs/PARTNER-INTEGRATION.md` §4.5–4.7 |
| MAJR Pro kit | `docs/majr-pro-kit/` |

## How the brief maps

| Brief | Where |
|---|---|
| §1–2 Button only for Bookkeeping / Tax Prep + Bookkeeping | Kit: `needsBookkeeping()` / `buttonState()`. Server: any other service is refused with `not_eligible` (422) |
| §3 Sync name, email, phone, business, address, entity type, EIN, staff, client ID, service info | Enroll request fields. EIN only for firms that opt in. Staff matched by email within the firm |
| §4 Check, create or link, keep the reference | `partner_enroll_client()` + `external_ref` |
| §5 Correct firm; staff permissions | Firm from the token only. The assignee must belong to that firm (database trigger). Access in MAJR Books stays under the existing firm RLS and module permissions |
| §6 States and notification | Kit button: *+ Add / Adding... / Added ✓ / View*, and the toast *"Client successfully added to MAJR Books!"* with **View in MAJR Books** |
| §7 Duplicates; the "already registered" prompt; no partial records; retry | A `needs_confirmation` answer carries that exact message and creates nothing. One atomic statement, so a failure writes nothing. Retries are idempotent per `external_ref` |
| §8 Status column and filters | `partner-client-status` + the kit's `statusLabel()` / `matchesFilter()` |
| §9 Reuse auth and SSO; secure; isolation; logs and timestamps | Same token scheme. Server-to-server only (no CORS). Every lookup is scoped to the firm. `partner_client_syncs` + `audit_logs` record field **names**, never values |

## Decisions to confirm

1. **Existing data wins.** When linking, or on a repeat click, only blank MAJR Books fields are filled in. A bookkeeper's edits are never overwritten by MAJR Pro.
2. **Tax IDs are opt-in per firm.** Enable with `UPDATE partner_links SET sync_tax_id = true WHERE partner_firm_id = '<firm>';`.
   - The full value is stored in `clients.tax_id` and the client page masks it.
   - Staff with CRM view permission can still read the column through the API. Tell us if it should be restricted further.
3. **An unknown assigned staff email doesn't block the add.** The client is created unassigned, with a warning.
4. **"Failed" means the latest attempt failed** and the client isn't in MAJR Books. Validation errors (a missing name, a bad EIN format) answer 400 and are not logged as failed syncs.

## Tests

| Check | Result |
|---|---|
| Database: `scripts/db-sim/partner-enroll.test.mjs` (PGlite running the real prior migrations, then this one twice) | ✅ 26/26. Covers create, no duplicate on repeat, fill blanks only, link, relink conflicts, cross-firm `not_found`, the same reference in two firms, the assignee trigger, no partial row on failure, EIN and service-type checks, service-role-only function, sync-log RLS |
| Firm workspace regression (`firm-workspace.test.mjs`) | ✅ 54/54 |
| Deno, all edge functions | ✅ 98 passed (16 new; the 82 existing are unchanged, including `partner-client-match` after the refactor) |
| `deno check` / `deno lint` on the partner functions | ✅ clean |
| `vitest` | ✅ 181 passed (5 new: deep-link allowlist, kit button states and filters) |
| Kit type-check (`tsc --strict` against this repo's shadcn/sonner) | ✅ |
| `tsc` app / `eslint` / `vite build` | ✅ no new errors (5 type errors and 243 lint errors, the same counts as `main`) / build OK |
| Browser (Chromium, mocked backend) | ✅ `/sso#t=…&to=/client/<id>` lands on the client page and clears the hash. Badge, Services, masked EIN and MAJR Pro ID shown; the full EIN is absent. A `//evil.example` target goes to `/dashboard`. Already signed in with no token goes straight to the client. No page errors |
| Against the live Supabase project | ⏳ **Not run.** There is no database access from here |

## To go live

1. Apply `supabase/migrations/20261215100000_partner_client_enroll.sql` (SQL editor or `supabase db push`). It requires the partner-integration and firm-workspace migrations.
2. Deploy the two functions, the same way as the other partner functions:
   ```
   npx supabase@latest functions deploy partner-client-enroll --project-ref wtroounrwpbanemprwwp --no-verify-jwt --use-api
   npx supabase@latest functions deploy partner-client-status --project-ref wtroounrwpbanemprwwp --no-verify-jwt --use-api
   ```
3. Merge, so Vercel ships the `/sso#to=` deep link and the client-page badges.
4. Optional, per firm: enable tax ID transfer (decision 2 above).
5. MAJR Pro builds their side with the kit and pilots with one test client.
