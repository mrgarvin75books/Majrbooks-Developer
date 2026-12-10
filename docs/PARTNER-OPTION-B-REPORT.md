# Option B report: sign in with the existing MAJR Pro login

Status: **built and tested on branch `claude/great-fermi-uvjgah`. Not deployed.**

## What it does
1. MAJR Pro's Bookkeeping window opens `https://majrbooks.com/sso`.
2. MAJR Books asks MAJR Pro's page, by postMessage, for the user's current MAJR Pro login.
3. The `partner-sso` function checks that login with **MAJR Pro's own Supabase** (`/auth/v1/user`).
4. It signs the person into **their own** MAJR Books account (same confirmed email; firm owner or active team member of a firm switched on in `partner_links`).
5. The page goes to the dashboard.

Option A (signed pass from MAJR Pro's server) keeps working unchanged.

## Files
- `supabase/functions/_shared/proSession.ts` (new): checks the MAJR Pro login. On/off by two settings.
- `supabase/functions/partner-sso/handler.ts`: accepts `{ pro_access_token }` and finds the firm from the person.
- `src/pages/PartnerSso.tsx`: accepts the `majr-pro:session` message. MAJR Pro's two addresses are the default allowed origins.
- Docs: `docs/PARTNER-INTEGRATION.md` (§3, snippet for MAJR Pro), and the env examples.

No database changes.

## Security
- The MAJR Pro token travels only by postMessage between majrpro.com and majrbooks.com, never in a URL. It is used for one check and never stored or logged (a test checks the audit log).
- A forged, expired or signed-out token is refused by MAJR Pro's own auth server.
- Refused: unconfirmed and anonymous MAJR Pro users, people without a matching MAJR Books account, pending invites, and firms switched off.
- Other websites can't use it: `/sso` only talks to www.majrpro.com and majrpro.com.
- Kill switch: remove `PARTNER_PRO_SUPABASE_URL` or `PARTNER_PRO_SUPABASE_KEY`.
- Trade-off: MAJR Books briefly receives a MAJR Pro access token. MAJR Pro should agree to this.

## Tests
| Check | Result |
|---|---|
| Deno (all functions) | 75 passed, 0 failed (7 new for Option B) |
| Browser, simulated www.majrpro.com framing majrbooks.com with the exact MAJR Pro snippet | 7/7: www and bare domain sign in to the dashboard; Safari-style blocked storage works; clear messages for no account and an expired login; nothing is sent when logged out of MAJR Pro; another website gets nothing |
| `vitest` / `vite build` / `tsc` | 173 passed / OK / no new errors |

Not yet tested against MAJR Pro's real login system. That needs MAJR Pro's agreement and their snippet in place.

## To go live
1. Deploy `partner-sso` again (the same command as before).
2. Set the two settings (the values come from MAJR Pro).
3. Merge the branch (updates the `/sso` page on majrbooks.com).
4. Add the firm in `partner_links` (one SQL line).
5. MAJR Pro adds the snippet and points the frame at `https://majrbooks.com/sso`.
