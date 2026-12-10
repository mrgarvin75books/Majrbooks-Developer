# Phase 3–4 report: client matching, document transfer, embedding rule

Status: **built and tested on branch `claude/great-fermi-uvjgah`. Nothing deployed.**
Production is unchanged until the three functions are deployed and the branch is merged.

## What was built

| Piece | Files | What it does |
|---|---|---|
| Client matching | `supabase/functions/partner-client-match/` | Finds the MAJR Books client for a MAJR Pro client id (`external_ref`). With no match it returns possible existing clients for staff to confirm, and creates a client only when MAJR Pro asks. Linking sets `external_ref` and nothing else. |
| Upload link | `supabase/functions/partner-upload-link/` | Checks the file (type, extension, 50 MB limit, safe name) and the client (must belong to this firm). Records a transfer and returns a one-time signed upload URL into `<owner>/<client>/From MAJR Pro/`. |
| Upload confirm | `supabase/functions/partner-upload-complete/` | Checks the file really arrived at the declared size, then marks the transfer **Successfully Transferred**. A wrong-size file is deleted and marked **Failed**. |
| Shared helpers | `_shared/partnerAuth.ts`, `_shared/partnerFiles.ts` | API token check (single use, active firm), JSON answers without CORS, input checks, storage lookup |
| Embedding rule | `vercel.json` | `Content-Security-Policy: frame-ancestors 'self' https://www.majrpro.com https://majrpro.com`. The existing page routing is unchanged. |
| Function settings | `supabase/config.toml` | The three functions check the partner token themselves (`verify_jwt = false`, as for `partner-sso`) |
| Contract for MAJR Pro | `docs/PARTNER-INTEGRATION.md` §4 | Exact requests, answers and error codes |

**Database: no new changes.** Everything uses the tables and functions from the migration already applied (`20261210100000_partner_integration.sql`).

## Security
- Only MAJR Pro's server can call these, with a fresh signed token each time. A replayed token is refused. A switched-off firm is refused at once.
- A firm can only see, link, create and upload for **its own** MAJR Books clients. Another firm's client or transfer answers "not found".
- Files go straight from MAJR Pro to storage. The upload URL writes one new file only and can't overwrite anything.
- No existing client details are changed. No security policies were changed. Everything is written to the audit log.
- Duplicates are prevented: one client per reference, one file per document (`idempotency_key`), and at most 5 upload attempts per document.
- Only www.majrpro.com, majrpro.com and MAJR Books itself can show MAJR Books in a frame.

## Tests
| Check | Result |
|---|---|
| Deno tests, all partner functions (`DENO_NO_PACKAGE_JSON=1 deno test --allow-env supabase/functions/`) | 68 passed, 0 failed: 51 partner tests (17 new) and 17 existing email tests |
| `deno check` and `deno lint` on all partner code | clean |
| Browser check of the embedding rule (Chromium) | www.majrpro.com and majrpro.com: embedded. evil.example and majrpro.com.evil.example: blocked. Direct visit: opens |
| `vite build` / `vitest` | build OK / 173 passed |

The new tests cover:
- Matched, candidates (case-insensitive; other firms' and already-linked clients excluded; `%`/`*` names match nothing extra), linking, relink conflicts, create once, the same reference in two firms.
- Upload path format, another firm's client, a wrong reference, bad files, retries reusing the destination, an upload that arrived without confirmation, wrong size, reported failure, key reuse, the attempt limit.
- Cross-firm isolation, switching a firm off, token replay, and a full flow from match to transferred.

Not yet tested against the real Supabase storage. That is the first thing to do after deploying, with the pilot firm.

## To go live (after your review)
1. Deploy the three functions, the same way as `partner-sso`:
   ```
   npx supabase@latest functions deploy partner-client-match --project-ref wtroounrwpbanemprwwp --no-verify-jwt --use-api
   npx supabase@latest functions deploy partner-upload-link --project-ref wtroounrwpbanemprwwp --no-verify-jwt --use-api
   npx supabase@latest functions deploy partner-upload-complete --project-ref wtroounrwpbanemprwwp --no-verify-jwt --use-api
   ```
2. Pilot test with `pilot_test`, using a test client.
3. Merge the branch, so Vercel adds the embedding rule to majrbooks.com.
   - This does **not** affect the old majrbooks.vercel.app copy that MAJR Pro embeds today.
   - Once MAJR Pro switches to majrbooks.com, the frame works only from their site.

## Outstanding
- MAJR Pro must change their frame to `https://majrbooks.com/...` (see the "Action needed now" note in `docs/PARTNER-INTEGRATION.md`).
- Link the real firm in `partner_links`, and give MAJR Pro the shared secret through a password manager.
- Real Safari and Firefox tests inside MAJR Pro.
- Pre-existing issue, not part of this work: the profile-change audit trigger writes a text id into a uuid column.
