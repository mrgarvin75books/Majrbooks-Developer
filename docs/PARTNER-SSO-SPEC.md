# MAJR Pro → MAJR Books partner SSO: integration specification

Written 2026-12-11 from the code on `main` (commit `b9ee5f7`) and from checks against production run that day.
Audience: the MAJR Pro engineers building the sending side.

**Conventions.**
- Citations such as `handler.ts:164` are relative to these files:
  - `supabase/functions/partner-sso/handler.ts` (the edge function; `index.ts` only calls `handle()`)
  - `supabase/functions/_shared/partnerAuth.ts`
  - `supabase/functions/_shared/proSession.ts`
  - `supabase/functions/_shared/security.ts`
  - `src/pages/PartnerSso.tsx` (the `/sso` route, registered at `src/App.tsx:129`)
  - `supabase/migrations/20261210100000_partner_integration.sql` (cited as `partner_integration.sql`)
- **[Verified in prod]** marks something checked against production on 2026-12-11.
- **[Not implemented]** marks something that is described somewhere but does not exist in code.

There are two sign-in methods. Both go through the same edge function and the same `/sso` page:

| | **Option A: signed pass** (recommended) | **Option B: existing MAJR Pro login** |
|---|---|---|
| Credential | HS256 JWT minted by MAJR Pro's server | The user's current MAJR Pro Supabase access token |
| Delivery | `#t=` / `?t=` in the URL, or postMessage | postMessage only |
| Carries a firm id | Yes (`firm`) | No. The firm is inferred from the email |
| Replay protection | Single-use `jti` | **None** |
| Shared secret | Yes | No. Needs MAJR Pro's URL and publishable key instead |

Most of this document covers Option A. Option B is covered wherever it behaves differently, and fully in §8.

---

## 0. Corrections to the brief, and findings you should know about first

1. **The production postMessage origin list is not empty.** I downloaded the live bundle (`https://majrbooks.com/assets/index-ZQSoE9oW.js`) on 2026-12-11. It contains:
   ```js
   lDt="https://www.majrpro.com,https://majrpro.com",oT=String(lDt).split(",")...
   ```
   So the allowed parent origins are exactly `https://www.majrpro.com` and `https://majrpro.com` **[Verified in prod]**. The empty-looking value probably came from one of two places:
   - `.env.example:8`, which has `VITE_PARTNER_ORIGINS=""`. An empty value falls back to the default because the code uses `||` (`PartnerSso.tsx:29-33`).
   - The Phase 2 version of the page, which used `?? ""` and really was empty. Commit `db62f26` replaced it.

   **Trap:** if `VITE_PARTNER_ORIGINS` is ever set to whitespace or `","` in Vercel, the list really does become empty. The value is truthy, so the default is not used, and the filter then removes every entry. That switches off postMessage entirely (`PartnerSso.tsx:117`).
2. **`PARTNER_ALLOWED_ORIGINS` does nothing.** `supabase/functions/.env.example:44` and the integration plan both document it, but no code reads it. The settings that are actually used are:
   - `VITE_PARTNER_ORIGINS` (browser, postMessage)
   - the `frame-ancestors` header in `vercel.json`
   - `APP_URL` / `ALLOWED_APP_ORIGINS` (edge function CORS)
3. **Option A is deployed in production, but the deployed function predates Option B.** `docs/PARTNER-INTEGRATION.md:4` and `docs/PARTNER-OPTION-B-REPORT.md:3` say SSO is "not deployed". But `POST /functions/v1/partner-sso` answered as follows **[Verified in prod]**:
   - `{}` → `401 invalid_token`. Without a usable `PARTNER_SHARED_SECRET` the answer would be `503 integration_not_configured`. So the function is deployed and the shared secret is set.
   - `{"pro_access_token":"aaa.bbb.ccc"}` → `401 invalid_token`. The current code would answer `503 integration_not_configured` if the `PARTNER_PRO_*` secrets were missing (`proSession.ts:51`), or `401 expired_token` once MAJR Pro's auth rejected the dummy token (`proSession.ts:65-68`). `invalid_token` is what the Phase 2 code says: it ignores `pro_access_token` and finds no `token`.

   **Conclusion:** the deployed `partner-sso` does not include Option B, and the `PARTNER_PRO_*` secrets are not set (the dashboard confirms this). To enable Option B:
   - set both secrets;
   - redeploy with `supabase functions deploy partner-sso --project-ref wtroounrwpbanemprwwp --no-verify-jwt`.

   (An earlier draft of this spec wrongly concluded that Option B was live.)
4. **"All of our staff will arrive through this flow" is not how it works.** SSO never creates accounts and never grants access (§5, §9). It succeeds only for two kinds of people:
   - the MAJR Books firm owner;
   - a team member whom that owner has invited in MAJR Books **and** who has accepted the invite, with the same email address.

   Everyone else gets `not_authorized`. MAJR Pro's "every staff role has bookkeeping access" grants nothing in MAJR Books.
5. **No bulk onboarding, no role mapping and no staging environment exist** **[Not implemented]**. See §5, §9 and §12. Just-in-time accounts were added later; see the §5 update.

---

## 1. Token format

**A compact JWS (JWT), HS256.** It is not an opaque value. Verification is in `partnerAuth.ts:151-209`.

### Header

| Field | Rule | Citation |
|---|---|---|
| `alg` | Must be exactly `"HS256"`. Anything else, including `none`, gives `invalid_token` | `partnerAuth.ts:179` |
| `kid` | `"current"` or `"previous"`. **Optional: if missing, it is treated as `"current"`.** Any other value, or a `kid` whose secret is unset or shorter than 32 characters, gives `invalid_token` | `partnerAuth.ts:180-182` |
| `typ` | `"JWT"` by convention. Not checked | — |

### Claims (audience `majr-books-sso`)

| Claim | Required | Type / format | Example | Rule (citation) |
|---|---|---|---|---|
| `iss` | yes | string | `"majr-pro"` | Exact match (`:190`) |
| `aud` | yes | string | `"majr-books-sso"` | Exact match. A string, not an array. `"majr-books-api"` tokens are refused here, and SSO tokens are refused by the API (`:191`) |
| `firm` | yes | string `^[A-Za-z0-9_-]{1,64}$` | `"acme-cpa"` | Must equal a `partner_links.partner_firm_id` (`:192`, `partner_integration.sql:27`) |
| `sub` | **yes for SSO** | string, 1–254 characters, must contain `@` | `"jane.doe@acmecpa.example"` | The staff member's email. It is trimmed and lower-cased before matching (`:195-197`, `handler.ts:166-167`) |
| `iat` | yes | integer, Unix seconds | `1797000000` | Must not be more than 30 s in the future (`:194`, `:205`) |
| `exp` | yes | integer, Unix seconds | `1797000060` | Must be `> iat` and `exp − iat ≤ 120` (`:202-204`) |
| `jti` | **yes** | string `^[A-Za-z0-9_-]{16,128}$` | `"k3J9vQ2mX7pL4sT8wY1zAb"` | Single use (§4). The reference signer uses 18 random bytes encoded as base64url, which gives 24 characters (`scripts/partner-sign-token.mjs:40`) |

- Other claims (`role`, `name`, `nbf` and so on) are **ignored**. Only the seven claims above are read (`partnerAuth.ts:189`).
- `nbf` is not supported.
- The token may be at most 4096 characters long (`:29`, `:158`).

### Expiry window

| Constant | Value | Citation |
|---|---|---|
| Maximum declared lifetime (`exp − iat`) | 120 s | `MAX_TOKEN_LIFETIME_S`, `partnerAuth.ts:26` |
| Clock skew allowed in both directions | 30 s | `CLOCK_SKEW_S`, `partnerAuth.ts:27` |

- The token is accepted while `now < exp + 30` (`:206`).
- It is refused if `iat > now + 30` (`:205`).
- The longest a token can ever be accepted after `iat` is therefore 150 s.
- **Mint with `exp = iat + 60`** (`scripts/partner-sign-token.mjs:39`).

### Replay protection
`jti` is required and enforced. See §4.

---

## 2. Signing

| Item | Answer |
|---|---|
| Algorithm | HMAC-SHA256 over the ASCII string `base64url(header) + "." + base64url(payload)`. The signature is base64url-encoded with no padding (`partnerAuth.ts:127-137`) |
| Key | **One shared symmetric secret.** There is no key pair |
| Where MAJR Books keeps it | `PARTNER_SHARED_SECRET`, a Supabase Edge Function secret (`partnerAuth.ts:82-87`). Never in a `VITE_*` variable and never in git (`supabase/functions/.env.example:35-39`) |
| Where MAJR Pro keeps it | MAJR Pro's server environment only. Never in browser code |
| Minimum length | 32 characters. If shorter or unset, every partner endpoint answers `integration_not_configured` (`partnerAuth.ts:120-122`, `:155-157`) |
| Who generates it | Not fixed by code. The documented procedure: one side generates it with `openssl rand -base64 48` (`supabase/functions/.env.example:38`) |
| Delivery | "Through a password manager or another one-time secure channel. Never by email, chat or ticket" (`docs/PARTNER-INTEGRATION.md:165`) |
| Emergency off switch | Unset `PARTNER_SHARED_SECRET`. Every partner function then refuses all requests (`partnerAuth.ts:13-16`) |

### Rotation

The mechanism is implemented: `kid: "previous"` selects `PARTNER_SHARED_SECRET_PREVIOUS` (`partnerAuth.ts:181`). **[Not implemented]:** the written runbook. `docs/PARTNER-INTEGRATION-PLAN.md:68` promises one, but `PARTNER-INTEGRATION.md` does not contain it.

The steps below are derived from the code. Because `kid` names an environment-variable slot, not a key, a rotation with no downtime has to use the `previous` slot as a staging slot:

1. **MAJR Books** sets `PARTNER_SHARED_SECRET_PREVIOUS = NEW`. `CURRENT` stays `OLD`.
2. **MAJR Pro** deploys: sign with `NEW` and header `kid: "previous"`. Tokens already in flight (`OLD`, `kid: "current"`) still verify.
3. **MAJR Books** sets `PARTNER_SHARED_SECRET = NEW`. Both slots now hold `NEW`.
4. **MAJR Pro** switches the header back to `kid: "current"`, or simply drops `kid`.
5. Wait at least 150 s. Then **MAJR Books** unsets `PARTNER_SHARED_SECRET_PREVIOUS`.

If a short outage is acceptable, do this instead:
- swap `CURRENT` to `NEW` and deploy MAJR Pro with `NEW` at the same time;
- tokens minted in the gap fail with `invalid_token` for at most about 150 s.

---

## 3. Transport

### URL

```
https://majrbooks.com/sso#t=<token>      ← preferred
https://majrbooks.com/sso?t=<token>      ← also accepted
```

- **Use the fragment.** Browsers never send a fragment to servers or put it in `Referer`.
- `/sso` reads `#t=` first, then `?t=` (`PartnerSso.tsx:93-101`).
- `t` is the only parameter. Nothing else is read: no `redirect`, no `firm` and no `state`.
- The page removes the hash and the query from the address bar and history immediately (`PartnerSso.tsx:97-99`).
- `www.majrbooks.com` also works. CORS on the function allows `APP_URL` plus its `www.` variant (`handler.ts:39-54`).
- **Do not use `majrbooks.vercel.app`.** It is an old deployment on a database MAJR Books no longer controls (`docs/PARTNER-INTEGRATION.md:6`).

The partner never calls the edge function itself. The `/sso` page does that from the browser:
1. It calls `POST https://wtroounrwpbanemprwwp.supabase.co/functions/v1/partner-sso` with the body `{"token":"..."}` (`PartnerSso.tsx:159`).
2. The function answers only to MAJR Books origins (`handler.ts:56-65`). It sets `verify_jwt = false` (`supabase/config.toml:71-72`).

### Framing
Production sends `Content-Security-Policy: frame-ancestors 'self' https://www.majrpro.com https://majrpro.com` (`vercel.json`) **[Verified in prod]**. No other origin can frame MAJR Books. That includes any MAJR Pro staging host and `localhost`.

### postMessage handshake (supported)

The handshake runs **only** when two things are both true (`PartnerSso.tsx:117`, `:152`):
- `/sso` is framed (`window.self !== window.top`; see `src/lib/safeStorage.ts:55-61`);
- there is no `t` in the URL.

| Direction | Message | Notes |
|---|---|---|
| Books → Pro | `{type:"majr-books:sso-ready"}` | Posted to each allowed origin with the target origin set, so only a parent on that origin receives it (`:103-111`, `:134`) |
| Pro → Books | `{type:"majr-pro:sso-token", token:"<JWT>"}` | Option A (`:123`) |
| Pro → Books | `{type:"majr-pro:session", access_token:"<Pro access token>"}` | Option B (`:124-126`) |
| Books → Pro | `{type:"majr-books:signed-in"}` | After a successful sign-in, just before navigating (`:191`) |
| Books → Pro | `{type:"majr-books:open-new-tab"}` | The user pressed "Open in a new tab" on an error screen. Sent for Option A only (`:199-205`). **Mint a new token** and `window.open("https://majrbooks.com/sso#t=" + token)` |

- Messages from Pro are accepted only if both conditions hold (`:121`):
  - `event.source === window.parent`;
  - `event.origin` is in the allowed list.
- The page waits **15 s** (`TOKEN_WAIT_MS`, `:35`). After that it shows `missing_token`.

**Allowed parent origins:**
- Variable: `VITE_PARTNER_ORIGINS`, a comma-separated list of exact origins (scheme + host, no trailing slash).
- Value: production currently uses the built-in default `https://www.majrpro.com,https://majrpro.com` **[Verified in prod]**.
- **Pending change (branch `claude/hopeful-pascal-beoru7`, not yet deployed):** at MAJR Pro's request (2026-12-11), the default and `frame-ancestors` become `https://www.majrpro.com` and `http://localhost:3002`. The bare domain is dropped because it 308-redirects to `www`. `localhost:3002` is MAJR Pro's local dev server and is **temporary**: remove it at go-live.
- If MAJR Pro serves the frame from any other origin, MAJR Books must add it in two places, followed by a Vercel rebuild:
  - `VITE_PARTNER_ORIGINS` in Vercel;
  - `frame-ancestors` in `vercel.json`.

---

## 4. Lifetime and reuse

| Item | Answer | Citation |
|---|---|---|
| Expiry | `exp − iat ≤ 120 s`; accepted until `exp + 30 s`. Mint with 60 s | `partnerAuth.ts:202-206` |
| Single use | **Enforced on the server.** The `jti` is inserted into `public.partner_token_uses`, whose primary key is `jti`. A duplicate (Postgres `23505`) gives `401 token_already_used` | `partnerAuth.ts:225-245`, `partner_integration.sql:57-68` |
| When the jti is used up | Right after the signature and claims check, **before** the firm and user checks. A token that then fails with `integration_disabled` or `not_authorized` is still used up | `handler.ts:164-172` |
| Ledger retention | `expires_at = exp + 30 s`. Rows that expired more than 24 h ago are pruned on about 5% of calls | `partnerAuth.ts:234`, `:240-244` |
| Ledger access | Service role only: `REVOKE ALL ... FROM anon, authenticated` and no policies | `partner_integration.sql:67-68` |
| Client-side double run | A `useRef` guard stops React StrictMode from sending the token twice | `PartnerSso.tsx:141`, `:146-147` |

What happens next:
- The function returns a Supabase magic-link `token_hash` (`handler.ts:184-201`).
- The page exchanges it with `supabase.auth.verifyOtp`. This first signs out any session already open in that browser context, with `scope: "local"` (`PartnerSso.tsx:175-181`).
- The `token_hash` is itself single use. Its lifetime is the project's email OTP expiry, a dashboard setting that is not in the repo.

### Reload or reopen: what MAJR Pro must do

| Situation | What happens | What MAJR Pro must do |
|---|---|---|
| The user reloads after sign-in finished (the frame is now on `/dashboard`) | The MAJR Books session is reused from storage. Where Safari blocks third-party storage, it lives in memory only and is lost on reload | Nothing, unless the user lands on `/auth`. Then reopen through SSO with a new token |
| The frame reloads `/sso` itself | The token was already removed from the URL, so there is no `t` | Framed: answer `majr-books:sso-ready` with a **new** token. Top-level: the user sees `missing_token` |
| The same `#t=` URL is loaded again (bookmark, history, retry) | `token_already_used` or `expired_token` | **Never reuse a URL.** Mint a new token every time the frame or tab is (re)opened |
| `majr-books:open-new-tab` received | — | Mint a new token and open it top-level |

Signing out of MAJR Pro does **not** sign the user out of MAJR Books. The two sessions are independent.

---

## 5. User matching

Implemented in `handler.ts:80-100` (`resolveUser`):

- **Email only.**
  - The token's `sub` is trimmed and lower-cased (`handler.ts:166`).
  - It is compared with lower-cased MAJR Books emails.
  - **Matching is case-insensitive.** It is otherwise exact: there is no Unicode normalization and no handling of `+tag` or Gmail dots.
- **The search is limited to the firm in the token**, `partner_links.books_user_id` (the owner):
  1. **The owner.** The owner's `auth.users.email` equals `sub` (`:81-83`). In that case the person is signed in **as the owner, with full owner privileges.**
  2. **Otherwise, an active team member of that owner.** The member needs all of these:
     - `team_members.owner_id = owner`;
     - `is_active = true`;
     - `user_id IS NOT NULL` (meaning the invite was accepted);
     - `team_members.email` matches `sub`;
     - **and** the member's own `auth.users.email` also matches `sub` (`:85-97`). Someone invited as one email who logs in with another is refused.
- Banned accounts are refused (`handler.ts:74-77`, `:176`).
> **Update 2026-12-11: accounts on first sign-in (opt-in per firm).** If `partner_links.auto_provision_domains` contains the person's email domain, `partner-sso` creates their MAJR Books account on their first sign-in, with no invite and no sign-up. It adds the account to the firm as an active team member with `auto_provision_role` (`employee` by default, or `accountant`; never admin), using the standard module access for that role. See `_shared/partnerProvision.ts` and migration `20261211100000_partner_auto_provision.sql`.
> - A pending invite for the same email is completed instead.
> - An email that already has a MAJR Books account elsewhere (another firm, a client, or a member whose login email differs) is never attached: `not_authorized`.
> - With Option B, an account is created only if exactly one active firm takes that domain.
> - Firms without the column set keep the behaviour described below.

- **No just-in-time provisioning.** "Never creates accounts" (`handler.ts:20`). The only Auth admin calls are `getUserById` and `generateLink({type:"magiclink"})`. For an existing user, `generateLink` sends no email and creates no user.
- A pending invite (`user_id IS NULL`) gives `not_authorized`. This is covered by a test: `handler_test.ts:129`.

### Onboarding: invites must come first
1. The firm owner opens MAJR Books → User Permissions → Invite.
2. The browser inserts the `team_members` row (`role` defaults to `employee`) and its `module_access` rows (`src/components/permissions/InviteEmployeeDialog.tsx:78-102`).
3. The `send-team-invite` function sends the email.
4. The invitee must accept **within 7 days** by signing up with **the same email** (`accept_team_invite`, `supabase/migrations/20261104130000_phase0_security_hardening.sql:237-262`).

The invited email must be the address the person uses in MAJR Pro.

### Bulk invite: [Not implemented]
- There is no bulk-invite endpoint, CSV import or admin script. Onboarding a firm means one invite per person, and each person accepts.
- Inserting `team_members` rows by SQL does not help on its own. `user_id` is set only when the invite is accepted.
- A bulk path would be new work. For example, a service-role function could create accounts with `auth.admin.createUser` plus `team_members` rows, but nothing like that exists today.

---

## 6. Tenancy

- **MAJR Books has no `firm_id`, `company_id` or `account_id`.**
  - The tenant key is the **firm owner's `auth.users.id`**.
  - Firm data hangs off it, for example `clients.user_id` and `team_members.owner_id`.
  - A user's tenant is worked out by `getScopeOwnerId`: the `owner_id` of their active `team_members` row, otherwise their own id (`security.ts:98-106`).
- **The mapping lives in `public.partner_links`** (`partner_integration.sql:26-38`):
  - `partner_firm_id` (TEXT, PK, `^[A-Za-z0-9_-]{1,64}$`), which is your `firm` claim;
  - `books_user_id`, the MAJR Books owner's user id;
  - `is_active`.
  - There is a unique index on `books_user_id`, so the mapping is one-to-one: one MAJR Pro firm per MAJR Books firm.
- **The token carries the firm (`firm`), and it is validated against the resolved user.** Three things tie them together:
  1. `requireActiveLink(firm)` gives the owner (`handler.ts:170`).
  2. The user is looked up only within that owner's firm (`handler.ts:172`).
  3. The user's actual tenant must equal that owner, otherwise `not_authorized` (`handler.ts:178-182`).

  A token for firm A cannot sign anyone into firm B. This is tested in `handler_test.ts:139`.
- **Option B has no firm claim.** The firm is inferred:
  - every active link is scanned for an owner or member with that email (`handler.ts:103-124`);
  - the user's own tenant then decides which firm applies.
- **Edge case:** `getScopeOwnerId` uses `.maybeSingle()`. If someone is an active member of **two** firms, the query errors and the error is discarded. The person is then treated as their own owner, and SSO answers `not_authorized`.

---

## 7. Enablement

| Switch | Scope | Turns it off | Error when off | Who can change it |
|---|---|---|---|---|
| `PARTNER_SHARED_SECRET` (function secret) | **Global**, Option A and every partner endpoint | Unset or < 32 characters | `503 integration_not_configured` (`partnerAuth.ts:155-157`) | Whoever has access to the MAJR Books Supabase project (`supabase secrets set/unset`) |
| `PARTNER_PRO_SUPABASE_URL` + `PARTNER_PRO_SUPABASE_KEY` | **Global**, Option B only | Either unset, or the URL is not `https:` | `503 integration_not_configured` (`proSession.ts:33-44`, `:51`) | Same as above |
| `partner_links` row for `firm` | **Per firm** | Row missing, or `is_active = false` | Option A: `403 integration_disabled`. Missing and inactive give the same answer, so firm ids can't be probed (`partnerAuth.ts:256-265`). **Option B: `403 not_authorized`**, because only active links are searched (`handler.ts:106-118`) | Platform admins only. RLS policy `"partner_links admin all"` requires `has_app_role(auth.uid(),'admin')`. `anon` is revoked (`partner_integration.sql:40-47`). The service role and SQL also work |

- **[Not implemented]:** a UI for `partner_links`. Nothing under `src/` references it. Enabling a firm is one SQL insert by MAJR Books:
  ```sql
  INSERT INTO partner_links (partner_firm_id, books_user_id) VALUES ('<firm>', '<owner uuid>');
  ```
- Firm owners and staff cannot see or change the row.
- Setting `is_active = false`, or deleting an active row, fires `partner_links_revoke_sessions`. It deletes every `auth.sessions` row of the owner and the firm's active members, which signs them out on all devices, including email/password logins. It then writes an audit row (`partner_integration.sql:205-247`). Access tokens already issued stay valid until they expire.

---

## 8. Why MAJR Pro's publishable key is needed (Option B only)

Option A needs **no** MAJR Pro URL or key, and MAJR Books never calls MAJR Pro.

For Option B, MAJR Books makes **exactly one call**:

| | |
|---|---|
| From | The `partner-sso` **edge function** (server side), not the browser (`proSession.ts:56-61`) |
| Request | `GET {PARTNER_PRO_SUPABASE_URL}/auth/v1/user`, with headers `apikey: <PARTNER_PRO_SUPABASE_KEY>` and `Authorization: Bearer <user's MAJR Pro access token>`, and a 5 s timeout |
| Why the key | Supabase Auth requires the project's `apikey` header on every request. It is a public value |
| Tables / REST / Storage | **None.** Only the Auth `/user` endpoint |
| Data read | From the user object: `id`, `email`, `email_confirmed_at`, `is_anonymous` (`proSession.ts:74-86`). The full response arrives but no other field is used |
| Response handling | `401`/`403` → `expired_token`. Other non-2xx answers and timeouts → `500 internal_error`. No email, anonymous, or unconfirmed → `not_authorized` |

**Is MAJR Pro's user access token sent to MAJR Books? Yes, in Option B.**
1. MAJR Pro's page posts it to the `/sso` frame.
2. The `/sso` page sends it in the JSON body to the MAJR Books edge function (`PartnerSso.tsx:124-126`, `:159`).

| Question | Answer |
|---|---|
| Lifetime | MAJR Pro's project JWT expiry, 3600 s by Supabase default |
| Persisted? | No. It is held in a local variable only; the page never writes it to storage, and it is never put in a URL |
| Logged? | Not by the code. The audit row stores `pro_user_id`, `staff_email` and `method`, but not the token (`handler.ts:161`, `:197`). Failure logs include the HTTP status but not the token (`proSession.ts:63-71`) |
| Platform logs | Whether Supabase's own platform logs keep request bodies is outside the code. **I have not verified it** |

Weaknesses of Option B, all from the code:
- **No replay protection.** The same MAJR Pro access token can be exchanged for a MAJR Books session any number of times until it expires.
- **No firm claim.** The firm is inferred from the email.

**Option A is the recommended path.** If Option A is chosen, MAJR Books can switch Option B off by unsetting either `PARTNER_PRO_*` secret. As of 2026-12-11 they are not set and Option B is not deployed (§0.3).

---

## 9. Roles

- **There is no role mapping [Not implemented].** The token has no role claim, and any extra claim is ignored (`partnerAuth.ts:189`).
- **`app_user_roles` is not touched by SSO.**
  - It holds platform-level roles: enum `app_role` = `admin`, `user`, `client` (`supabase/migrations/20251210091421_*.sql:2`; `client` was added in `20260119172830_*.sql:18`).
  - Accounts get `user` from the `on_auth_user_created_app_role` trigger when they **sign up** (`20251210091421_*.sql:47-61`).
  - SSO never creates users, so it never applies a default role.
- **Permissions inside a firm come from the owner's invite.** They do not come from MAJR Pro:
  - `team_members.role` is `admin`, `accountant` or `employee`; the invite dialog defaults it to `employee`;
  - `module_access` holds per-module view/edit/delete flags (`InviteEmployeeDialog.tsx:35-36`, `:78-102`);
  - the owner can change both later in MAJR Books.
- **Consequence for your note:**
  - A MAJR Pro staff member reaches MAJR Books only if the owner invited them, they accepted, and their membership is active.
  - Their MAJR Books permissions are whatever the owner set, whatever their MAJR Pro role says.
  - Staff who were not invited get `not_authorized`.
  - A MAJR Pro user whose email equals the **owner's** MAJR Books email is signed in **as the owner**.

---

## 10. Revocation

| Goal | Supported way | Effect | Citation |
|---|---|---|---|
| Stop one person signing in through SSO | **MAJR Pro stops minting tokens for them** (Option A), or deletes or signs them out (Option B: MAJR Pro's `/auth/v1/user` then refuses) | No new SSO sessions | — |
| Remove one person's MAJR Books access | **The firm owner deactivates them** in MAJR Books (User Permissions → toggle). This sets `team_members.is_active = false` | New SSO refused (`handler.ts:89`). Firm data access that goes through `can_access_client` / tenant checks stops at once (`20261107100000_client_statement_transactions.sql:55-70`). **Existing sessions are not revoked** | `src/pages/UserPermissions.tsx:118-123` |
| End one person's sessions immediately | **[Not implemented] for partners.** `public.revoke_user_sessions(uuid)` exists but is service-role only and is used for password resets | — | `20261125100001_email_notifications.sql:179-190` |
| Switch off the whole firm | MAJR Books admin sets `partner_links.is_active = false` | All the firm's sessions revoked; all SSO and API refused | `partner_integration.sql:205-247` |

**[Not implemented]:** any partner-callable API or webhook for de-provisioning. Removing someone from MAJR Pro does not change MAJR Books. Today the supported procedure is:
- MAJR Pro stops issuing tokens for the person;
- the firm owner deactivates the person in MAJR Books.

---

## 11. Error codes

### From the edge function

Every error body is `{"error":"<code>"}`. A `message` field is added only when it differs from the code; `partner-sso` adds none. Details go to the function log only (`partnerAuth.ts:309-317`). Statuses are defined in `partnerAuth.ts:59-70`.

| HTTP | `error` | Trigger | Citation |
|---|---|---|---|
| 503 | `integration_not_configured` | `PARTNER_SHARED_SECRET` unset or < 32 characters (Option A) | `partnerAuth.ts:155-157` |
| 503 | `integration_not_configured` | `PARTNER_PRO_SUPABASE_URL` or `_KEY` unset or not https (Option B) | `proSession.ts:51` |
| 401 | `invalid_token` | `token` missing, empty, not a string, or > 4096 characters. **A body without a token gives this, not `missing_token`** | `partnerAuth.ts:158-160` |
| 401 | `invalid_token` | Not 3 parts; undecodable base64url or JSON; header or payload not an object | `:161-177` |
| 401 | `invalid_token` | `alg ≠ HS256`; unknown `kid`, or its secret is unset | `:179-182` |
| 401 | `invalid_token` | Bad signature | `:185-186` |
| 401 | `invalid_token` | `iss` or `aud` wrong (including an API token used for SSO); `firm` or `jti` malformed; `iat`/`exp` not integers; `sub` wrong type or length | `:190-197` |
| 401 | `invalid_token` | `exp ≤ iat` or `exp − iat > 120`; `iat` > now + 30 s | `:202-205` |
| 401 | `invalid_token` | `sub` missing, empty, or without `@` (checked before the jti is used up) | `handler.ts:167` |
| 401 | `invalid_token` | Option B: the access token is not shaped like a JWT, or is > 8192 characters | `proSession.ts:52-54` |
| 401 | `expired_token` | `now ≥ exp + 30` | `partnerAuth.ts:206` |
| 401 | `expired_token` | Option B: MAJR Pro's auth answered 401 or 403 | `proSession.ts:65-68` |
| 401 | `token_already_used` | The `jti` was seen before | `partnerAuth.ts:237` |
| 403 | `integration_disabled` | No `partner_links` row for `firm`, or `is_active = false` (Option A only) | `partnerAuth.ts:263` |
| 403 | `not_authorized` | Owner account missing; no owner or active, accepted member with that email; login email differs from the invited email | `handler.ts:82`, `:99` |
| 403 | `not_authorized` | User is banned | `handler.ts:176` |
| 403 | `not_authorized` | User's tenant ≠ the token's firm | `handler.ts:180-182` |
| 403 | `not_authorized` | Option B: no linked user, firm inactive, tenant mismatch; MAJR Pro user has no email, is anonymous, or is unconfirmed | `handler.ts:118-123`, `proSession.ts:81-85` |
| 400 | `invalid_request` | Body is not JSON | `handler.ts:145` |
| 405 | `invalid_request` | Method other than POST or OPTIONS | `handler.ts:134` |
| 500 | `internal_error` | Database error, `generateLink` failure, MAJR Pro auth unreachable or answering 5xx | `partnerAuth.ts:315-316` |

`not_found`, `conflict` and `too_many_attempts` exist in the shared type but are never produced by `partner-sso`. They belong to the document endpoints.

### On the `/sso` page only (never returned by the function)

| Code | Trigger | Citation |
|---|---|---|
| `missing_token` | No `t` in the URL, and either the page is not framed, or no valid message arrived within 15 s, or the origin list is empty | `PartnerSso.tsx:115-136`, `:153-156` |
| `unknown` | Any code the page doesn't know, including `invalid_request` and `internal_error`; a 200 with no `token_hash`; a thrown exception; a network or CORS failure | `:82-84`, `:160-171`, `:193-195` |
| `expired_token` (also) | The function succeeded but `verifyOtp` failed | `:182-185` |

### Audit
- **Successful sign-ins** write `audit_logs` with action `partner_sso` (`handler.ts:192-199`).
- **Denials** write `partner_sso_denied`, but **only once the firm's owner is known** (`handler.ts:203-211`). So denials such as `invalid_token`, `expired_token`, `token_already_used` and `integration_disabled` are **not** audited, only logged.
- The function log line for `not_authorized` includes the staff email (`handler.ts:99`, `partnerAuth.ts:311`).

---

## 12. Test plan

### Environments
- **There is no non-production environment.** "There is no staging environment" (`docs/PARTNER-INTEGRATION.md:22`). The staging project proposed in `PARTNER-INTEGRATION-PLAN.md:318` was never created **[Not implemented]**.
- Production also refuses to be framed by any non-MAJR Pro origin (§3).
- The options are:
  - the offline checks below;
  - the Deno unit tests in this repo;
  - a pilot with one firm in production, using a test staff account.

### Worked example (offline)

**Throwaway secret.** It is 44 characters long and is **not** a real secret:
```
test-only-NOT-A-REAL-SECRET-0123456789abcdef
```

**Header**, serialized exactly like this (no spaces, in this key order):
```
{"alg":"HS256","typ":"JWT","kid":"current"}
```

**Payload**, serialized exactly like this. `iat` is 2026-12-11T14:40:00Z.
```
{"iss":"majr-pro","aud":"majr-books-sso","firm":"acme-cpa","sub":"Jane.Doe@AcmeCPA.example","iat":1797000000,"exp":1797000060,"jti":"k3J9vQ2mX7pL4sT8wY1zAb"}
```

**Signing input:**
```
eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImN1cnJlbnQifQ.eyJpc3MiOiJtYWpyLXBybyIsImF1ZCI6Im1hanItYm9va3Mtc3NvIiwiZmlybSI6ImFjbWUtY3BhIiwic3ViIjoiSmFuZS5Eb2VAQWNtZUNQQS5leGFtcGxlIiwiaWF0IjoxNzk3MDAwMDAwLCJleHAiOjE3OTcwMDAwNjAsImp0aSI6ImszSjl2UTJtWDdwTDRzVDh3WTF6QWIifQ
```

**Expected signature:**
```
K8LIUnsGMirBNYcnl-YbFOai67ELS7clnZw35ze9ONc
```

**Full token:**
```
eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImN1cnJlbnQifQ.eyJpc3MiOiJtYWpyLXBybyIsImF1ZCI6Im1hanItYm9va3Mtc3NvIiwiZmlybSI6ImFjbWUtY3BhIiwic3ViIjoiSmFuZS5Eb2VAQWNtZUNQQS5leGFtcGxlIiwiaWF0IjoxNzk3MDAwMDAwLCJleHAiOjE3OTcwMDAwNjAsImp0aSI6ImszSjl2UTJtWDdwTDRzVDh3WTF6QWIifQ.K8LIUnsGMirBNYcnl-YbFOai67ELS7clnZw35ze9ONc
```

If your JSON serializer orders keys differently or adds whitespace, your bytes and signature will differ. That is still valid: MAJR Books verifies whatever bytes you sign. To compare byte for byte, though, reproduce the exact strings above.

**Expected verification results.** I ran the real `verifyPartnerToken` (`partnerAuth.ts:151`) on this token with `nowSeconds` fixed:

| `now` | Result |
|---|---|
| `1797000030` (inside the window) | OK → `{"iss":"majr-pro","aud":"majr-books-sso","firm":"acme-cpa","sub":"Jane.Doe@AcmeCPA.example","iat":1797000000,"exp":1797000060,"jti":"k3J9vQ2mX7pL4sT8wY1zAb"}` |
| `1797000089` (`exp` + 29) | OK (clock skew) |
| `1797000090` (`exp` + 30) | `401 expired_token` |
| `1796999969` (`iat` − 31) | `401 invalid_token` ("issued in the future") |
| any `now`, wrong secret | `401 invalid_token` |

**Expected end-to-end response.** Suppose:
- the secret is configured;
- `partner_links('acme-cpa', <owner>)` is active;
- `jane.doe@acmecpa.example` is the owner, or an active, accepted member.

Then `POST /functions/v1/partner-sso` with the body `{"token":"<token>"}` returns:
```http
HTTP/1.1 200
Content-Type: application/json
Cache-Control: no-store

{"token_hash":"<opaque hash from Supabase Auth>","type":"magiclink","redirect_to":"/dashboard"}
```
(`handler.ts:201`.) Posting the same body again returns `401 {"error":"token_already_used"}`.

Against production, this example token returns `401 {"error":"invalid_token"}`, because the throwaway secret is not the production secret. Never put the production secret into a test fixture.

### Self-checks for MAJR Pro's minting code
1. Port the table above into a unit test of your signer, using the throwaway secret.
2. Cross-check against the reference signer:
   ```bash
   PARTNER_SHARED_SECRET='test-only-NOT-A-REAL-SECRET-0123456789abcdef' node scripts/partner-sign-token.mjs sso acme-cpa jane.doe@acmecpa.example
   ```
   It prints `https://majrbooks.com/sso#t=…` with `exp = iat + 60` and a fresh `jti`. Decode the result and compare the structure.
3. Run MAJR Books' own tests. They passed 36/36 on 2026-12-11:
   ```bash
   cd supabase/functions && DENO_NO_PACKAGE_JSON=1 deno test --allow-env --no-check partner-sso/ _shared/partnerAuth_test.ts
   ```
4. Negative cases your code must never produce:
   - `exp − iat > 120`;
   - reusing a `jti`;
   - `aud` as an array;
   - missing `sub`;
   - `alg` other than HS256;
   - a token in a URL that is reloaded.

### Production pilot checklist
1. MAJR Books inserts one `partner_links` row for the pilot firm.
2. The owner invites a test staff address in MAJR Books, and that person accepts.
3. MAJR Pro opens `https://majrbooks.com/sso#t=<fresh token>` from `https://www.majrpro.com` or `https://majrpro.com`.
4. Confirm the `partner_sso` audit row.
5. Repeat with:
   - the same URL → expect `token_already_used`;
   - an uninvited email → expect `not_authorized`;
   - the firm set inactive → expect `integration_disabled`, plus sessions revoked.
