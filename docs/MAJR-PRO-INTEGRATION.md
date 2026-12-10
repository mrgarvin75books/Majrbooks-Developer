# MAJR Pro integration — MAJR Books side

Answer to the MAJR Pro "Integration Request" (two features, four pieces).
All four pieces are built as proposed, with one change to single sign-on
(see **Who gets signed in**). Everything is additive.

| Piece | Where |
|---|---|
| Link table, `clients.external_ref`, single-use token store | `supabase/migrations/20261210100000_partner_integration.sql` |
| Token verification (shared) | `supabase/functions/_shared/partner.ts` |
| Sign-in endpoint | `supabase/functions/partner-sso` |
| `/sso` route | `src/pages/PartnerSso.tsx` |
| Client-match endpoint | `supabase/functions/partner-client-match` |
| Upload-link endpoint | `supabase/functions/partner-upload-link` |

Endpoints live at `https://<project>.supabase.co/functions/v1/<name>`.
Send the project's publishable (anon) key as the `apikey` header.

## Signed tokens

One shared secret, stored on our side as `MAJR_PRO_SHARED_SECRET`
(Supabase → Edge Functions → Secrets). Every call carries a token:

```
token = base64url(JSON payload) + "." + base64url(HMAC_SHA256(secret, <first part>))
```

Every payload has:

| Field | Rule |
|---|---|
| `purpose` | `"sso"`, `"client-match"` or `"upload-link"`; a token works only for its purpose |
| `firm_id` | MAJR Pro firm id; needs an active row in `partner_links` |
| `jti` | unique id, 16–128 chars; each token is accepted once |
| `iat`, `exp` | Unix seconds; `exp - iat` ≤ 120; 30 s clock skew allowed |

Node example:

```js
import { createHmac, randomUUID } from "node:crypto";
function mint(payload, secret) {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ jti: randomUUID(), iat: now, exp: now + 60, ...payload })).toString("base64url");
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}
```

## 1 · Single sign-on

Open `https://majrbooks.com/sso?t=<token>` (in the frame, or a new tab).
Payload: `purpose: "sso"`, `firm_id`, `email` (the MAJR Pro user's email),
optional `redirect` (a MAJR Books path such as `/dashboard`).

The page exchanges the token through `partner-sso`, which uses
`auth.admin.generateLink({ type: "magiclink" })`; the page then calls
`verifyOtp` and gets an ordinary session. Any older login the frame
remembered is dropped first, so the frame can no longer show a stale or
different account.

### Who gets signed in (change from the proposal)

The proposal mapped each firm to **one** account and signed everyone at the
firm into it. We sign each person into **their own** MAJR Books login: the
`email` in the token must be the firm's linked account (`books_user_id`) or
an **active team member** of it. Otherwise SSO is refused (403) with a
message telling the person to ask their owner for an invite.

Why: one shared login means every action looks like the owner's, staff
permissions (`team_members.role`, `can_edit`) are bypassed, and the header
shows the wrong person. This answers question 2.

## 2 · Client match

`POST /functions/v1/partner-client-match` with `{ "token": "..." }`.
Payload: `purpose: "client-match"`, `firm_id`, `external_ref` (required),
`client_name` (required when it must be created), optional `email`, `phone`,
`business_name`, `contact_name`.

Returns `{ client_id, created }`. Matches on `(user_id, external_ref)` with
the partial unique index; a race returns the existing row. Existing clients
are never changed.

## 3 · Upload link

`POST /functions/v1/partner-upload-link` with `{ "token": "..." }`.
Payload: `purpose: "upload-link"`, `firm_id`, `client_id`, `file_name`,
optional `folder` (up to 5 levels, letters/digits/space `_ . ( ) -`).

Returns `{ path, signed_url, token }`. Upload with
`supabase.storage.from("client-documents").uploadToSignedUrl(path, token, file)`
or a `PUT` of the file body to `signed_url`. The file lands at
`{owner}/{client}/{folder}/{timestamp}_{file_name}` and shows up in the
client's Documents tab with no other change. Max file size: 50 MB (bucket limit).

## Answers to the other questions

3. **How changes reach majrbooks.com** — *to confirm with the owner before go-live.*
   The repo has both a Lovable project and a `vercel.json`. Whichever host
   serves majrbooks.com must deploy from this repo's `main`; the migration
   and the three edge functions must also be deployed to Supabase project
   `wtroounrwpbanemprwwp`.
4. **Framing** — fine, and intended. No frame policy is set today. Once MAJR
   Pro's production origin is known we will add
   `Content-Security-Policy: frame-ancestors 'self' <majr-pro-origin>` so it is
   deliberate.
5. **Staging** — none yet. Suggest a Supabase branch or second project.

**Safari:** `/sso` checks that the frame can store a login before using the
token. If it cannot, it says so and offers "Open MAJR Books in a new tab".
MAJR Pro should then mint a fresh token and open `/sso?t=…` with
`window.open`, because tokens are single use.

## Turning it on (MAJR Books owner)

1. Apply the migration and deploy `partner-sso`, `partner-client-match`,
   `partner-upload-link`.
2. Generate a long random secret (`openssl rand -base64 48`), set it as
   `MAJR_PRO_SHARED_SECRET` in Supabase, and give it to MAJR Pro privately.
3. Link each firm (SQL editor):
   ```sql
   insert into partner_links (partner_firm_id, books_user_id)
   values ('<majr-pro-firm-id>', (select id from auth.users where email = '<owner email>'));
   ```
   Switch a firm off with `update partner_links set is_active = false where partner_firm_id = '…';`.
