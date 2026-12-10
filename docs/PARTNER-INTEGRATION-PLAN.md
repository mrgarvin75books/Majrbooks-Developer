# MAJR Books × MAJR Pro integration: pre-implementation plan

Status: **approved 2026-12-10; Phase 1 implemented on this branch** (not applied to any live database). Decisions are recorded at the end.
Branch: `claude/great-fermi-uvjgah` · 2026-12-10

---

## 1. Assessment of the existing architecture

### Production environment (verified, not assumed)

| Item | Finding | How it was verified |
|---|---|---|
| Live frontend host | **Vercel** serves `majrbooks.com` and `www.majrbooks.com` | Response headers `server: Vercel`, `x-vercel-id` |
| Deploy trigger | Very likely Vercel's Git integration on `main`: the live `index.html` was last modified 2026-12-09 11:41 UTC, two minutes after the last push to `main` (11:39) | `last-modified` header vs. GitHub push time. **Please confirm in the Vercel dashboard** (Settings → Git) |
| Production Supabase | Project **`wtroounrwpbanemprwwp`** | The live JS bundle points at `wtroounrwpbanemprwwp.supabase.co`; same ref in `supabase/config.toml` and `.env.production` |
| Old Supabase project | `nwagunmqojlcxgmgyfdo` (switched away from on 2026-11-04, commit `cc5db50`). The November audit refers to it | `git log` |
| Lovable | Project originated in Lovable (README is still Lovable boilerplate; `src/integrations/supabase/client.ts` is marked "auto-generated"). Lovable does **not** serve the live site | Headers above |
| Edge-function deployment | Manual (`supabase functions deploy`); there is no CI (`.github/` does not exist) | Repo inspection |
| Staging | **None found.** Every phase report says DB tests are "not run — run on staging", and the audit asks whether staging exists. `scripts/run-db-tests.mjs` already refuses to run against the production ref | Repo inspection |
| Repository visibility | **Public** on GitHub. No secrets are in it (only the publishable key, which is public by design). This plan contains no secrets | `list_repos` |
| MAJR Pro code | Not accessible from this session. The MAJR Pro side (token minting, the Bookkeeping iframe, the *Send to MAJR Books* button) must be built by whoever owns that codebase, from the contract in §5 | — |

### Application

* **Frontend:** Vite + React + shadcn, React Router. Supabase JS client with `storage: localStorage`, `persistSession`, `autoRefreshToken` (`src/integrations/supabase/client.ts`).
* **Auth:** Supabase email + password (`AuthContext.tsx`). Roles come from `app_user_roles` (`admin` / `client` / `user`) plus `team_members` (staff working inside a firm owner's books). Route guards in `ClientRouteGuard`. Staff land on `/dashboard`.
* **Firm model:** a *firm* is an owner `auth.users` row. Team members are linked via `team_members(owner_id, user_id, is_active)`. `getScopeOwnerId()` (frontend and `_shared/security.ts`) resolves which owner's books a user works in.
* **Clients:** `public.clients(user_id = firm owner, …, client_number)`. `client_number` is already used by the bulk-numbering workflow, so it must not be reused. RLS: `auth.uid() = user_id`, plus `can_access_client()` for team members.
* **Client documents (`ClientDetails.tsx`):** listed **directly from Storage** (`storage.list()`), not from the `documents` table. Path layout:

  ```
  client-documents/{firm_owner_id}/{client_id}/[sub/folders/]{Date.now()}_{safe_name}
  ```

  `safe_name` = original name with `[^a-zA-Z0-9._-]` → `_`. Folders are emulated with `.keep` objects. Storage RLS (`can_access_client_document()`) checks that the client belongs to the owner in the path and that the caller can access the client.
* **Edge functions:** Deno, shared helpers in `_shared/security.ts` (`serviceClient`, `HttpError`, `jsonResponse`, constant-time compare, UUID validation, `getScopeOwnerId`). Functions that don't take a Supabase JWT set `verify_jwt = false` in `config.toml` and authenticate themselves.
* **Audit:** `public.audit_logs(owner_id, user_id, action, entity_type, entity_id, details, ip_address)` already exists.
* **Framing:** `vercel.json` sets no headers, so any site can currently frame majrbooks.com (clickjacking exposure today).

### Live-database drift caveat

`clients`, `documents` and the buckets were originally created outside the migration history. Before the migration in §3 is applied anywhere, a schema dump of the live project (`supabase db dump --schema public`) should be compared with the migrations, so that `ALTER TABLE clients` is not surprised by a live-only column, trigger or policy.

---

## 2. Files and components to create or modify

All changes are additive. Nothing existing is renamed or removed.

| File | Change |
|---|---|
| `supabase/migrations/20261210100000_partner_integration.sql` | **New.** Tables, column, index, RLS (§3) |
| `supabase/functions/_shared/partnerAuth.ts` | **New.** HS256 token verification, claim checks, replay guard, partner-link lookup, audit helper |
| `supabase/functions/_shared/partnerFiles.ts` | **New.** Filename/MIME/size validation and the storage-path builder (mirrors `ClientDetails.tsx`) |
| `supabase/functions/partner-sso/index.ts` | **New** (§4) |
| `supabase/functions/partner-client-match/index.ts` | **New** (§4) |
| `supabase/functions/partner-upload-link/index.ts` | **New** (§4) |
| `supabase/functions/partner-upload-complete/index.ts` | **New** (§4). Needed so MAJR Pro gets a verified *Successfully Transferred* status |
| `supabase/functions/_shared/*_test.ts` | **New.** Deno unit tests |
| `supabase/config.toml` | Add four `[functions.partner-*] verify_jwt = false` blocks |
| `supabase/functions/.env.example` | Document `PARTNER_SHARED_SECRET`, `PARTNER_SHARED_SECRET_PREVIOUS`, `PARTNER_ALLOWED_ORIGINS` (names only, no values) |
| `src/pages/PartnerSso.tsx` | **New.** `/sso` landing page: reads the token, calls `partner-sso`, completes sign-in, redirects. Uses the existing loading/branding components |
| `src/App.tsx` | Add one public route: `/sso` |
| `src/integrations/supabase/client.ts` | Replace `storage: localStorage` with a safe wrapper that falls back to in-memory storage when the browser blocks storage (Safari, §6). Behaviour is identical when storage works. *This file is marked Lovable-generated; if Lovable is still used for edits it could overwrite this. Please confirm Lovable editing is frozen* |
| `vercel.json` | Add `Content-Security-Policy: frame-ancestors 'self' <MAJR Pro origin(s)>` so only MAJR Pro can embed MAJR Books |
| `supabase/tests/partner_integration_test.sql` | **New.** pgTAP tests (§7) |
| `docs/PARTNER-INTEGRATION.md` | **New.** Contract for the MAJR Pro team + runbook (secret rotation, disabling a firm) |
| Optional, later: `src/components/admin/PartnerLinksPanel.tsx` | Admin-only UI to add/disable partner mappings. Until then, mappings are managed with SQL by a platform admin |

**Not touched:** `AuthContext.tsx` sign-in/sign-up logic, `Auth.tsx`, `ClientDetails.tsx` / `ClientDocuments.tsx` listing UI, any existing RLS policy, any existing function, `documents` table, `client_number`.

---

## 3. Proposed database migration

One migration, additive only. No existing data is updated. No existing policy is created, dropped or altered.

```sql
-- 1. Partner firm → MAJR Books firm owner
CREATE TABLE IF NOT EXISTS public.partner_links (
  partner_firm_id TEXT PRIMARY KEY CHECK (partner_firm_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  books_user_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  -- added beyond the brief:
  partner         TEXT NOT NULL DEFAULT 'majr_pro',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      UUID REFERENCES auth.users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS partner_links_books_user_uniq
  ON public.partner_links (books_user_id);          -- one MAJR Pro firm per MAJR Books firm
ALTER TABLE public.partner_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY "partner_links admin all" ON public.partner_links
  FOR ALL TO authenticated
  USING (public.has_app_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_app_role(auth.uid(), 'admin'));
-- No other policy: firms, staff and clients cannot read or change mappings.
-- Edge functions read it with the service role.

-- 2. Single-use token ledger (replay protection)
CREATE TABLE IF NOT EXISTS public.partner_token_uses (
  jti             TEXT PRIMARY KEY,
  partner_firm_id TEXT NOT NULL,
  purpose         TEXT NOT NULL,           -- 'sso' | 'api'
  used_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS partner_token_uses_expires_idx ON public.partner_token_uses (expires_at);
ALTER TABLE public.partner_token_uses ENABLE ROW LEVEL SECURITY;   -- no policies: service role only

-- 3. Document transfers (status + idempotency)
CREATE TABLE IF NOT EXISTS public.partner_document_transfers (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_firm_id  TEXT NOT NULL REFERENCES public.partner_links(partner_firm_id),
  books_owner_id   UUID NOT NULL,
  client_id        UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  idempotency_key  TEXT NOT NULL,          -- MAJR Pro's document id (+ version)
  original_name    TEXT NOT NULL,
  content_type     TEXT NOT NULL,
  size_bytes       BIGINT NOT NULL,
  sha256           TEXT,
  storage_path     TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','uploading','transferred','failed')),
  error            TEXT,
  attempts         INT NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (partner_firm_id, idempotency_key)
);
ALTER TABLE public.partner_document_transfers ENABLE ROW LEVEL SECURITY;
CREATE POLICY "partner transfers firm read" ON public.partner_document_transfers
  FOR SELECT TO authenticated
  USING (public.can_access_client(client_id) OR public.has_app_role(auth.uid(), 'admin'));
-- Writes: service role only.

-- 4. External client reference (the only change to an existing table)
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS external_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS clients_external_ref_uniq
  ON public.clients (user_id, external_ref)
  WHERE external_ref IS NOT NULL;
```

Why each piece exists:

* `partner_links` is the brief's table. The unique index on `books_user_id` prevents two MAJR Pro firms from mapping onto the same books. `ON DELETE CASCADE` means deleting a Books account removes its mapping.
* `partner_token_uses` makes every token single-use. Inserting the token's `jti` is the check: a second insert fails on the primary key. Rows are pruned by the functions once a day after expiry.
* `partner_document_transfers` provides the Pending / Uploading / Successfully Transferred / Failed statuses and makes retries idempotent.
* `clients.external_ref` is nullable with no default, so every existing row is unchanged. Existing inserts and updates in the app don't mention it, so they keep working.

**Rollback:** `DROP TABLE` the three new tables, `DROP INDEX clients_external_ref_uniq`, `ALTER TABLE clients DROP COLUMN external_ref`. Uploaded files stay in their client folders as ordinary documents. **Emergency off-switch without a migration:** unset `PARTNER_SHARED_SECRET`. Every partner function then refuses all requests.

---

## 4. Proposed Supabase Edge Functions

All four: `verify_jwt = false` (they authenticate with a partner token, not a Supabase JWT), use only `_shared/security.ts` helpers plus the two new shared modules, never return stack traces, and write an `audit_logs` row (owner = the mapped books owner, `action` = `partner_sso` / `partner_client_match` / `partner_upload_link` / `partner_upload_complete` / `…_denied`) for every success and every denial that names a known firm.

### Partner token (common to all four)

Minted **only on MAJR Pro's server** and signed with the shared secret (HS256). Compact JWT:

| Claim | Value | Check in MAJR Books |
|---|---|---|
| header `alg` | `HS256` | Exactly `HS256`, anything else (including `none`) rejected |
| header `kid` | `current` / `previous` | Selects `PARTNER_SHARED_SECRET` or `…_PREVIOUS` (rotation without downtime) |
| `iss` | `majr-pro` | Exact match |
| `aud` | `majr-books-sso` **or** `majr-books-api` | Must match the endpoint. An SSO token can't call the API and vice versa |
| `firm` | MAJR Pro firm id | Must have an active `partner_links` row |
| `sub` | Staff member's email (SSO only) | See identity rules below |
| `iat`, `exp` | `exp − iat ≤ 120 s` | Rejected if expired, issued in the future (30 s clock skew allowed) or lifetime > 120 s |
| `jti` | Random ≥ 128-bit | Inserted into `partner_token_uses`. A duplicate means replay → 401 |

Signature is compared in constant time. Errors are generic to the caller (`invalid_token`, `expired_token`, `token_already_used`, `integration_disabled`, `not_authorized`) and detailed only in the server log.

### 4.1 `POST /functions/v1/partner-sso`

Called by the MAJR Books `/sso` page (browser), body `{ "token": "<sso JWT>" }`. CORS restricted to MAJR Books' own origins.

1. Verify the token (aud `majr-books-sso`), consume `jti`.
2. Load `partner_links` for `firm`; reject if missing or `is_active = false`.
3. Resolve **which MAJR Books user** to sign in (decision needed, see below; recommended rule):
   * `sub` equals the email of `books_user_id` → the firm owner, **or**
   * `sub` equals the email of an *active* `team_members` row whose `owner_id = books_user_id` and whose `user_id` is set → that team member.
   * Otherwise → 403 `not_authorized` ("Ask your firm owner to invite you to MAJR Books"). **No account is ever created.**
4. Confirm that user is not banned/deleted, and that its scope owner (`getScopeOwnerId`) is exactly `books_user_id`, so the session can only open the mapped firm's books.
5. `auth.admin.generateLink({ type: 'magiclink', email })` → take `properties.hashed_token`. (`generateLink` does not send any email.)
6. Return `{ token_hash, type: "magiclink", redirect_to: "/dashboard" }`.

The `/sso` page then calls `supabase.auth.verifyOtp({ token_hash, type: 'magiclink' })`. That is Supabase's normal verification flow: it creates an ordinary session (same refresh/expiry rules as a password login, same RLS), and the hashed token is itself single-use. Then `navigate('/dashboard')`.

### 4.2 `POST /functions/v1/partner-client-match`

Server-to-server from MAJR Pro. Header `Authorization: Bearer <api JWT>`. Body:
`{ "external_ref": "...", "client_name": "...", "email"?: "...", "business_name"?: "...", "create_if_missing"?: false }`

1. Verify token (aud `majr-books-api`), consume `jti`, check active link → `owner = books_user_id`.
2. Validate `external_ref` (`^[A-Za-z0-9_.:-]{1,128}$`), `client_name` (1–200 chars).
3. `SELECT id FROM clients WHERE user_id = owner AND external_ref = $ref` → if found, return `{ status: "matched", client_id }`.
4. Not found (recommended behaviour, decision needed):
   * Find candidates in **this owner's** clients with `external_ref IS NULL` and an exact, case-insensitive match on email, else on `client_name`/`business_name`.
   * If `create_if_missing` is false: return `{ status: "needs_confirmation", candidates: [{client_id, client_name, email}] }` (≤ 5). MAJR Pro shows "Link to existing client / Create new".
   * If MAJR Pro sends `{ link_to_client_id }`: verify it belongs to `owner` and has no `external_ref`, then set `external_ref` **only** (no other column is touched) → `matched`.
   * If `create_if_missing` is true: `INSERT … (user_id, client_name, email, business_name, external_ref) ON CONFLICT (user_id, external_ref) WHERE external_ref IS NOT NULL DO NOTHING`, re-select, return `{ status: "created", client_id }`. The conflict clause makes concurrent calls safe: never two clients for one reference.
5. Existing client fields are **never** overwritten.

MAJR Pro stores the returned `client_id` and calls this only once per client.

### 4.3 `POST /functions/v1/partner-upload-link`

Server-to-server. Body:
`{ "client_id": "<uuid>", "external_ref": "...", "idempotency_key": "...", "file_name": "W2-2026.pdf", "content_type": "application/pdf", "size_bytes": 123456, "sha256"?: "..." }`

1. Verify token, consume `jti`, check active link → `owner`.
2. Load client by `id = client_id AND user_id = owner`. If `external_ref` is given it must also match. **Both conditions failing → 404**, so a firm can't probe other firms' client ids.
3. Validate the file: name ≤ 200 chars, no path separators or control characters; `content_type` on an allowlist (PDF, JPEG, PNG, HEIC, GIF, WebP, CSV, XLSX/XLS, DOCX/DOC, TXT); extension must agree with the type; `size_bytes` 1 B – 50 MB (the bucket's limit).
4. Idempotency: look up `(firm, idempotency_key)`.
   * `transferred` → return `{ status: "transferred", transfer_id }` without a new URL (duplicate prevented).
   * `pending`/`uploading`/`failed` → reuse the **same** `storage_path`, increment `attempts` (max 5).
   * none → insert a new row with path
     `{owner}/{client_id}/From MAJR Pro/{Date.now()}_{safe_name}` (the `ClientDetails.tsx` layout, inside a fixed "From MAJR Pro" subfolder, so the file appears in the client's existing Documents list with no UI change).
5. `storage.from('client-documents').createSignedUploadUrl(path)` with the service role; set status `uploading`.
6. Return `{ transfer_id, status: "uploading", upload_url, token, path }`.

MAJR Pro then `PUT`s the bytes directly to `upload_url`. The file never passes through the edge function. The signed URL can write only that one path, and since `upsert` is off, a second upload to it fails instead of overwriting.

### 4.4 `POST /functions/v1/partner-upload-complete`

Server-to-server. Body `{ "transfer_id": "...", "result"?: "failed", "error"?: "..." }`.

1. Verify token and firm, and that the transfer belongs to that firm.
2. If MAJR Pro reports a failure → `failed` (retry with the same `idempotency_key` later).
3. Otherwise check the object exists at `storage_path` and its size equals `size_bytes` (and the content type matches). If yes → `transferred`. If not → `failed` with a reason.
4. Return `{ transfer_id, status }`. Calling it twice is harmless.

MAJR Pro can also call it with no `result` just to poll status.

---

## 5. Authentication and document-transfer flows

### SSO (embedded)

```
Staff (MAJR Pro browser)      MAJR Pro server          majrbooks.com (/sso)        partner-sso fn            Supabase Auth
        | click Bookkeeping →        |                          |                          |                          |
        |                            | mint SSO JWT (60 s,      |                          |                          |
        |                            |  jti, firm, sub=email)   |                          |                          |
        | iframe src = https://majrbooks.com/sso#t=<JWT>        |                          |                          |
        |------------------------------------------------------>| strip #t from URL        |                          |
        |                                                       | POST {token} ----------->| verify sig/exp/aud/jti   |
        |                                                       |                          | partner_links active?    |
        |                                                       |                          | resolve user, scope      |
        |                                                       |                          | generateLink(magiclink) ->|
        |                                                       |<---- {token_hash} -------|                          |
        |                                                       | verifyOtp(token_hash) ---------------------------->|
        |                                                       |<-------------------- normal session ---------------|
        |                                                       | navigate('/dashboard')   |                          |
```

* The token travels in the URL **fragment** (`#t=`), which browsers never send to servers or put in `Referer`. The `/sso` page removes it from the address bar and history immediately (`history.replaceState`).
* Optional, more private variant: MAJR Pro loads `/sso` with no token, the page `postMessage`s `ready` to the parent, and the parent replies with the token. Both origins are checked strictly. Supported if the MAJR Pro team prefers it.
* Failure screens use MAJR Books' existing styling, never the login form: *"This link has expired. Close and reopen Bookkeeping in MAJR Pro"* (expired / reused), *"Your firm's MAJR Books connection is turned off"* (inactive), *"Your MAJR Pro login isn't linked to a MAJR Books user"* (no matching user). Each offers a "Sign in with email instead" link, so direct login always remains available.
* Direct email + password login is unchanged.

### Document transfer

```
MAJR Pro server                                   MAJR Books functions                   Supabase Storage
 (first time for this client) client-match  ---->  matched / needs_confirmation / created
 store books client_id
 Send to MAJR Books:  status = Pending
   upload-link (idempotency_key = doc id+version) ->  validate, record, signed URL  ----->  (path reserved)
   status = Uploading
   PUT bytes to upload_url  ------------------------------------------------------------>  object written
   upload-complete  ------------------------------->  verify object + size  →  transferred
   status = Successfully Transferred   (or Failed + message, with a Retry button that reuses the same key)
```

Statuses shown in MAJR Pro map 1:1 to `partner_document_transfers.status`. A retry with the same `idempotency_key` never creates a second file. A document already transferred returns `transferred` immediately.

---

## 6. Security risks and compatibility concerns

| # | Risk / concern | Mitigation in this design |
|---|---|---|
| 1 | **Shared identity.** If SSO always signs in as the firm owner, every MAJR Pro staff member acts as the owner: no per-person audit, and owner-only pages (Team, Billing) are open to all staff | Recommended: sign in as the matching owner **or team-member** account by email (§4.1 step 3). Decision needed |
| 2 | Token theft from the URL | 60–120 s lifetime, single use, fragment not query, removed from history, partner-only `aud` |
| 3 | Replay | `jti` ledger (DB primary key) **and** Supabase's own single-use magic-link token |
| 4 | Algorithm confusion / unsigned tokens | Only `HS256` accepted, constant-time compare, required claims |
| 5 | Cross-firm access | Every lookup is scoped by the `books_user_id` from `partner_links`, never by an id from the request alone. Client ids from another firm return 404. Storage path is built server-side from DB values only |
| 6 | Path traversal / wrong folder | Filename sanitized exactly as the app does; no caller-supplied folder (unless a fixed subfolder is approved); `client_id` must belong to the owner |
| 7 | **Signed upload URLs live 2 hours** (Supabase fixed value; not configurable in `createSignedUploadUrl`) | The URL is bound to one never-used path, can't overwrite (no upsert), is returned only to MAJR Pro's server, and the upload is verified by `upload-complete`. Acceptable, but please note "short-lived" here means ≤ 2 h, not seconds |
| 8 | Malicious file types | MIME + extension allowlist, 50 MB cap, files stored private; existing preview uses signed URLs only |
| 9 | Secret exposure | `PARTNER_SHARED_SECRET` only in Supabase function secrets and MAJR Pro's server env. Never in `VITE_*`, never in the public repo. Rotation via `kid` |
| 10 | Disabling a firm | `is_active = false` takes effect on the next request (no caching). Existing SSO sessions already open keep working until they expire or sign out; see open question 5 |
| 11 | Clickjacking (exists today) | `frame-ancestors 'self' <MAJR Pro origin>` header in `vercel.json` |
| 12 | Subscription gating | An SSO user is still subject to `check-subscription`. A firm with an expired trial sees the normal expiry modal inside MAJR Pro |
| 13 | Live schema drift | Schema dump + diff before applying the migration (§1) |
| 14 | `client.ts` is Lovable-generated | Confirm Lovable editing is frozen, or the safe-storage change may be overwritten |

### Safari / embedded-session compatibility (Phase 6)

* **All three major browsers partition third-party storage now** (Safari ITP, Firefox Total Cookie Protection, Chrome storage partitioning). An iframe on MAJR Pro's site gets its *own* `localStorage` for majrbooks.com, separate from the user's normal majrbooks.com tab. That is fine for this design because **every iframe load runs a fresh SSO**, so nothing has to persist between visits, and it can't overwrite a session the user has open directly on majrbooks.com.
* **Where it can break:** Safari with "Block All Cookies", Lockdown Mode, some private-browsing modes and some enterprise policies make `localStorage` *throw* in a third-party iframe. Today `client.ts` touches `localStorage` at module load, so that would be a **blank page**. Fix: the safe-storage wrapper (falls back to memory, so the session lives for the life of the iframe), plus detection on `/sso`.
* **Fallback:** if storage is unavailable, or `verifyOtp` succeeds but the session can't be read back, `/sso` shows *"Open MAJR Books in a new tab"*. The button `postMessage`s MAJR Pro (origin-checked) to mint a **new** single-use token and open `https://majrbooks.com/sso#t=…` top-level. No reusable credential is ever put in a URL. MAJR Pro may also choose to always open in a new tab on Safari.
* **Third-party cookies are not used** by Supabase JS here, so Chrome's cookie changes don't affect it.
* Real Safari (macOS + iOS) must be tested by hand on staging; this container has Chromium only. I'll run Chromium and Playwright-WebKit automated checks as a first pass, but WebKit-in-Linux does not reproduce Safari's ITP exactly.

---

## 7. Staging and testing plan

### Environments (nothing touches production until you approve)

1. **Staging Supabase:** a separate project or a Supabase branch. None exists today. I need you to create it (or authorise its creation) and provide access. Apply **all** migrations, deploy the functions, set a *staging-only* `PARTNER_SHARED_SECRET`.
2. **Staging frontend:** a Vercel Preview deployment of this branch with `VITE_SUPABASE_*` pointed at staging (`.env.production` already allows Vercel env vars to override it).
3. **MAJR Pro staging** (or a small test signer script I'll include, which mints tokens the same way MAJR Pro will) to drive end-to-end tests before MAJR Pro is ready.
4. Production order after sign-off: back up / confirm PITR → schema-diff → apply migration → deploy functions → set secrets → deploy frontend → create one pilot `partner_links` row → pilot → widen.

### Automated tests

* **Deno unit tests** (`_shared/*_test.ts`): valid token; bad signature; `alg: none`; wrong `aud` (SSO token on API and vice versa); expired; future `iat`; lifetime > 120 s; missing claims; `kid` rotation; filename sanitizer (traversal, unicode, control chars); MIME/extension mismatch; path builder matches `ClientDetails.tsx`.
* **pgTAP** (`supabase/tests/partner_integration_test.sql`, via the existing `npm run test:db`, staging only):
  * existing `clients` and `storage.objects` policy definitions are byte-identical before/after (snapshot of `pg_policies`);
  * row counts of `clients`, `transactions`, `invoices`, ledger tables unchanged by the migration;
  * non-admin users can't read or write `partner_links` / `partner_token_uses`;
  * `clients_external_ref_uniq` blocks a duplicate `(user_id, external_ref)` and allows many `NULL`s and the same ref in two firms;
  * firm A staff can't read firm B's `partner_document_transfers`.
* **Function integration tests against staging:** every acceptance criterion below, scripted.
* **Browser:** Playwright (Chromium; WebKit as a proxy) loading `/sso` inside a cross-site iframe harness; plus the storage-blocked fallback.
* **Regression:** existing `npm test`, `tsc`, `eslint`, `vite build`; manual smoke test of password login, client details documents (upload, folders, move, delete, preview), client portal.

### Acceptance checklist

| Area | Test | How |
|---|---|---|
| SSO | Opens Books from MAJR Pro without a second login | E2E (staging) |
| SSO | Reuses the existing owner / team-member account; no new `auth.users` row | DB count before/after |
| SSO | Direct email + password still works | Manual + E2E |
| SSO | Expired token → friendly error | Unit + E2E |
| SSO | Reused token → rejected | Unit + E2E |
| SSO | Inactive firm → denied | E2E |
| SSO | Firm A token can't open firm B | E2E |
| SSO | Chrome, Firefox, Safari macOS, Safari iOS embedded + new-tab fallback | Manual matrix |
| Docs | Transfer lands under the right client in the existing Documents list | E2E + visual |
| Docs | File bytes identical (SHA-256) | E2E |
| Docs | Existing documents untouched (listing before/after) | E2E |
| Docs | Same `idempotency_key` twice → one file | E2E |
| Docs | Failed upload → retry succeeds on same path | E2E |
| Docs | Other firm's client id / bad token / disabled firm → rejected | E2E |
| DB | Existing records and RLS unchanged; no duplicate clients; mappings work; disabling stops access | pgTAP + E2E |

---

## Decisions (answered 2026-12-10)

1. **SSO identity:** staff are signed in as **their own** MAJR Books user: the firm owner, or an active team member of the mapped firm, matched by the email in the token. Staff without a MAJR Books user are refused with a message to ask the owner for an invite. No accounts are created.
2. **Unmatched clients:** `partner-client-match` returns candidates for staff to confirm; a client is created only when MAJR Pro asks (`create_if_missing`). Existing client fields are never overwritten.
3. **Landing folder:** a fixed **`From MAJR Pro`** subfolder inside the client's Documents.
4. **Who can sign in:** automatic sign-in works only for people signed in to MAJR Pro, and only MAJR Pro may embed MAJR Books. **Normal email + password login stays available to everyone.**
5. **Turning a firm off:** blocks new SSO and transfers immediately **and signs the firm's owner and active team members out** (all their sessions, on every device, including direct logins). Implemented as a database trigger on `partner_links`, so it applies however the link is switched off (SQL or a future admin screen). Access tokens already issued stay valid until they expire (up to the project's JWT expiry, 1 hour by default); no new ones can be obtained.

Still needed from you: MAJR Pro's production and staging origins; a staging Supabase project; confirmation that Vercel's Git integration deploys `main` and that Lovable editing is frozen.

## Implementation phases (after approval)

1. Migration + shared token/file modules + unit tests.
2. `partner-sso` + `/sso` page + safe storage + `frame-ancestors` header.
3. `partner-client-match`.
4. `partner-upload-link` + `partner-upload-complete`.
5. Partner contract doc for MAJR Pro, test signer, staging E2E + browser matrix, optional admin panel.

Each phase ends with a report listing files, DB changes, functions, security measures, tests run (with results, including what could not be run here) and open issues.
