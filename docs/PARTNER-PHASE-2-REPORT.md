# MAJR Pro integration, Phase 2 report: single sign-on

Branch: `claude/great-fermi-uvjgah` · 2026-12-10 · Committed to this branch. **Not deployed.** The edge function is not on Supabase yet, and the frontend reaches majrbooks.com only when merged to `main` (Vercel).

Reply and contract for the MAJR Pro team, answering their integration request PDF: `docs/PARTNER-INTEGRATION.md`.

## Files

| File | Status | What it is |
|---|---|---|
| `supabase/functions/partner-sso/handler.ts` | new | Token → own user → one-time sign-in token (logic) |
| `supabase/functions/partner-sso/index.ts` | new | One line: `Deno.serve(handle)` |
| `supabase/functions/partner-sso/handler_test.ts` | new | 10 Deno tests against a fake service-role client |
| `src/pages/PartnerSso.tsx` | new | `/sso` page: reads the token (`#t=`, `?t=` or postMessage), signs in with `verifyOtp`, goes to `/dashboard`; branded error screens |
| `src/lib/safeStorage.ts` | new | `localStorage` when allowed, memory when the browser blocks it |
| `src/integrations/supabase/client.ts` | modified | `storage: safeStorage` (one line) |
| `src/components/Layout.tsx`, `TrialExpiryModal.tsx`, `bank-transactions/TransactionSettingsDialog.tsx`, `src/pages/BusinessHome.tsx`, `ClientOnboarding.tsx` | modified | `localStorage.x(` → `safeStorage.x(`: same behaviour, but no crash when storage is blocked |
| `src/App.tsx` | modified | Public route `/sso` |
| `supabase/config.toml` | modified | `[functions.partner-sso] verify_jwt = false` (it checks the partner token itself) |
| `.env.example` | modified | `VITE_PARTNER_ORIGINS` (public: MAJR Pro origins for postMessage) |
| `scripts/partner-sign-token.mjs` | new | Mints test tokens exactly as MAJR Pro's server must; reference for MAJR Pro |
| `docs/PARTNER-INTEGRATION.md` | new | Reply to MAJR Pro + contract |

`AuthContext`, the sign-in page, password login and all existing functions are unchanged.

## Security measures

* Everything from Phase 1 (HS256 only, audience separation, ≤ 120 s, single-use `jti`, identical answer for missing/inactive firms).
* Signs in the staff member's **own** account: the owner, or an **active, accepted** team member of the mapped owner whose MAJR Books login email equals the token's `sub`. Pending invites, emails that only match the invite address, banned users, and users whose books belong to another firm are refused. No account is ever created.
* The sign-in token from `generateLink` is single-use too and goes only to the browser that presented a valid partner token. Responses are `Cache-Control: no-store`.
* CORS on `partner-sso` allows only MAJR Books' own origins (`APP_URL` ± `www.`, `ALLOWED_APP_ORIGINS`).
* `/sso` strips the token from the address bar and history before doing anything; runs at most once (React StrictMode safe); only accepts postMessage from configured MAJR Pro origins and only from `window.parent`; redirects only to same-site paths.
* Before signing in, any session already open in that browser context is signed out **locally only** (never the user's other devices).
* Audit rows: `partner_sso` (with staff email and `jti`) and `partner_sso_denied` (with reason).

## Tests

| Test | Result |
|---|---|
| Deno: `partner-sso` handler (owner, team member, unknown/pending/mismatched email, cross-firm, banned, inactive/unknown firm, replay, expired, wrong audience, missing `sub`, malformed body, CORS, switched off) | ✅ 10 / 10 |
| Deno: Phase 1 shared modules (regression) | ✅ 24 / 24 |
| Node signer → Deno verifier cross-check | ✅ |
| Chromium, `/sso` with Supabase simulated (no real calls): top-level `#t=`, top-level `?t=`, embedded cross-site `#t=`, embedded postMessage, **embedded with localStorage blocked (Safari-style)**, expired token screen, "Open in a new tab" button, no token | ✅ 8 / 8; token removed from the URL every time; sent exactly once |
| Control: **current live code** embedded with localStorage blocked | ❌ **Blank page.** Confirms the safe-storage fix is needed |
| `vite build` | ✅ |
| `vitest` (existing 173 tests) | ✅ 173 / 173 |
| `eslint` on new files | ✅ clean |
| `tsc` | 5 errors, all pre-existing in files not touched here (same count before and after) |
| Real Supabase (`generateLink` + `verifyOtp` end to end) | ⏳ Needs the function deployed |
| Real Safari (macOS, iOS), Firefox | ⏳ Manual; this environment has Chromium only |

## To deploy (when you approve)

1. Generate the shared secret (≥ 32 random characters) and share it with MAJR Pro through a password manager. Set it in Supabase → Edge Functions → Secrets as `PARTNER_SHARED_SECRET`.
2. Deploy the function: `supabase functions deploy partner-sso` (needs the Supabase CLI; the function imports `_shared/`, so the dashboard editor is not suitable).
3. Merge this branch to `main` → Vercel publishes `/sso` and the Safari fix. Optionally set `VITE_PARTNER_ORIGINS` in Vercel first.
4. Test with `scripts/partner-sign-token.mjs` against one real firm before adding MAJR Pro's button.
5. Add the pilot row to `partner_links`.

## Outstanding

* MAJR Pro origins → then the `frame-ancestors` header in `vercel.json` (not added yet: without their origin it would break today's embed).
* MAJR Pro must put the staff email in `sub` and handle the differences listed in `docs/PARTNER-INTEGRATION.md` §2.
* Real-browser matrix (Safari macOS/iOS, Firefox, Chrome) once deployed.

## Next: Phase 3

`partner-client-match`.
