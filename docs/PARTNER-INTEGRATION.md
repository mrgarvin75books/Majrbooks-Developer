# MAJR Books × MAJR Pro: reply and integration contract

For the MAJR Pro team, in answer to *"MAJR Books · Integration Request (draft for review)"*.
Status 2026-12-10: database live in production; SSO built and tested on a branch, **not yet deployed**; document endpoints designed, not built.

> **Action needed now (found 2026-12-10):** MAJR Pro's Bookkeeping frame loads **`https://majrbooks.vercel.app/dashboard`**. That is an old copy of MAJR Books, on a hosting account and database (`nwagunmqojlcxgmgyfdo`) that MAJR Books no longer uses or controls, so staff see out-of-date data there. Please change the frame to **`https://majrbooks.com/dashboard`**, and use **`https://majrbooks.com/sso#t=<token>`** for single sign-on. The sign-in endpoint only accepts requests from majrbooks.com.

**Short answer: yes, the approach is accepted.** Your four pieces are what we built, with the table and the `external_ref` column + index exactly as you proposed. Five details differ from your draft (§2). Each is small, but your side needs to know about them.

---

## 1. Your questions

**1. Is this approach acceptable?** Yes. We followed your design and our existing conventions (edge functions with the service role, `_shared/security.ts`, migrations in the repo).

**2. Which account should each firm map to?** `partner_links.books_user_id` is the firm **owner's** account, as you suggested. But staff are **not** all signed in as the owner. Each person is signed in as **their own** MAJR Books user: the owner, or a team member the owner has invited in MAJR Books. They're matched by the email in your token. This keeps per-person audit trails and keeps owner-only pages (Team, Billing) away from staff. Staff without a MAJR Books user get a clear "ask your firm owner to invite you" screen. No accounts are ever created.

**3. How do changes reach majrbooks.com?** **Vercel**, not Lovable. `majrbooks.com` and `www.majrbooks.com` answer with `server: Vercel` / `x-vercel-id`, and the live bundle was rebuilt two minutes after the last push to `main`. Lovable was the origin of the project but doesn't serve it. Edge functions are deployed separately with the Supabase CLI.

**4. Framing.** No objection; we'd like to make it deliberate too. Once you send us your production (and staging) origins, MAJR Books will send `Content-Security-Policy: frame-ancestors 'self' <your origins>`. After that only MAJR Pro can frame it. **Until we have your origins we won't add the header**, because a header without them would break the embed you have today.

**5. Staging.** There is no staging environment. At the MAJR Books owner's request, the database migration was applied to production (project `wtroounrwpbanemprwwp`) on 2026-12-10, after read-only checks and a self-cancelling test. It is inert: nothing happens for any firm until a row is added to `partner_links`. We'll pilot with one firm.

**Safari / localStorage (your early-test item).** We tested it. With storage blocked in a third-party frame, the **current live code shows a blank page**, not just a lost session. The new code keeps the session in memory when storage is blocked, and the embedded app works for as long as the frame is open, which is enough because each open signs in fresh. If you still want the new-tab fallback, it must carry a **new** token, not the same one: tokens are single-use. See the postMessage protocol in §3.

---

## 2. Differences from your draft

| # | Your draft | What we built | What you need to do |
|---|---|---|---|
| 1 | Token in the query: `/sso?t=` | Both work; **`/sso#t=` is preferred** (a fragment is never sent to servers or kept in access logs) | Use `#t=` if you can |
| 2 | Look up "the account this firm maps to" | Sign in as the staff member's own MAJR Books user | Put the staff member's **email** in the token's `sub` claim (required for SSO) |
| 3 | Client match creates a client if none matches | Exact `external_ref` match → that client. Otherwise **candidates are returned for your staff to confirm**, and a client is created only when you ask | Handle a `needs_confirmation` answer (§4.1) |
| 4 | Upload link → upload | Upload link → upload → **confirm** | Call `partner-upload-complete` after the upload; send an `idempotency_key` so retries never create a second file (§4.2–4.3) |
| 5 | New-tab fallback "carrying the same token" | Tokens are single-use, so a new tab needs a **new** token | Answer our `majr-books:open-new-tab` message by minting a new token (§3) |

Files you send land in a fixed **`From MAJR Pro`** folder inside the client's documents.

---

## 3. Single sign-on (built)

### Token
A compact JWT, **minted only on your server**, signed **HS256** with the shared secret. Reference code: `scripts/partner-sign-token.mjs` (Node, ~40 lines).

| Field | Value |
|---|---|
| header | `{"alg":"HS256","typ":"JWT","kid":"current"}`. `kid: "previous"` is accepted only while we rotate the secret |
| `iss` | `"majr-pro"` |
| `aud` | `"majr-books-sso"` for sign-in, `"majr-books-api"` for the document endpoints. Each is accepted only where it belongs |
| `firm` | Your firm id, `[A-Za-z0-9_-]{1,64}`, must match a `partner_links` row |
| `sub` | **SSO only:** the staff member's email (case-insensitive) |
| `iat`, `exp` | Seconds. `exp − iat` ≤ **120** (we suggest 60). 30 s clock skew tolerated |
| `jti` | Random, unique per token, `[A-Za-z0-9_-]{16,128}`. **Every token works once** |

### Opening MAJR Books
```
iframe src = https://majrbooks.com/sso#t=<token>     (preferred; ?t= also works)
```
The page removes the token from the address bar immediately, signs in, and goes to `/dashboard`.

### Optional postMessage protocol (all messages origin-checked both ways)
| Direction | Message | Meaning |
|---|---|---|
| Books → Pro | `{type: "majr-books:sso-ready"}` | `/sso` opened **without** a token and is waiting up to 15 s for one |
| Pro → Books | `{type: "majr-pro:sso-token", token}` | Here is the token (alternative to `#t=`) |
| Books → Pro | `{type: "majr-books:signed-in"}` | Sign-in succeeded |
| Books → Pro | `{type: "majr-books:open-new-tab"}` | User pressed "Open in a new tab": mint a **new** token and `window.open("https://majrbooks.com/sso#t=" + token)` |

### Option B: sign in with the existing MAJR Pro login (no shared secret)
If generating a token on your server isn't possible, MAJR Books can instead check the user's **current MAJR Pro login** with your own Supabase Auth.
Set the frame to `https://majrbooks.com/sso` (nothing after it) and add this to the page that shows the frame, using your existing Supabase client:

```js
window.addEventListener("message", async (event) => {
  if (!["https://majrbooks.com", "https://www.majrbooks.com"].includes(event.origin)) return;
  if (event.data?.type !== "majr-books:sso-ready") return;
  const { data } = await supabase.auth.getSession();
  if (data.session) {
    event.source.postMessage({ type: "majr-pro:session", access_token: data.session.access_token }, event.origin);
  }
});
```

How we handle it:
- `/sso` asks only `https://www.majrpro.com` / `https://majrpro.com` for it, and accepts an answer only from them.
- The access token goes **only** by postMessage, never in a URL. We use it for one call, `GET <your Supabase>/auth/v1/user` with your publishable key, and never store or log it.
- We sign in **only** a MAJR Books account with the same (confirmed) email, as the owner or an active team member of a firm switched on in MAJR Books. No accounts are created.

Please confirm two public values to us: your Supabase project URL and your publishable (anon) key.
Trade-off for you: for that one check, MAJR Books receives a MAJR Pro access token (valid up to about an hour). Option A avoids that.


`expired_token`, `token_already_used` → "close and reopen Bookkeeping" · `integration_disabled` → firm switched off · `not_authorized` → no MAJR Books user with that email in the firm · `invalid_token`, `integration_not_configured`. Every error screen also offers normal email sign-in.

### Switching a firm off
Setting `partner_links.is_active = false` stops new sign-ins and transfers immediately **and signs that firm's MAJR Books users out** of their sessions.

---

## 4. Document endpoints (built; not live until we deploy them)

Server-to-server only, from your server, never from the browser (they send no CORS headers). `POST https://wtroounrwpbanemprwwp.supabase.co/functions/v1/<name>`, `Content-Type: application/json`, `Authorization: Bearer <token>`.
The token is the same HS256 format as for sign-in, with `aud: "majr-books-api"` and no `sub`. **Every call needs a fresh token** (each `jti` works once).
All answers are JSON with `Cache-Control: no-store`. Errors are `{ "error": "<code>", "message": "..." }`:

| HTTP | `error` | Meaning |
|---|---|---|
| 400 | `invalid_request` | A field is missing or invalid (the message names it) |
| 401 | `invalid_token` / `expired_token` / `token_already_used` | Mint a new token |
| 403 | `integration_disabled` | The firm is unknown or switched off on our side |
| 404 | `not_found` | No such client or transfer **for this firm** |
| 409 | `conflict` | The reference or idempotency key already belongs to something else |
| 422 | `not_eligible` | `partner-client-enroll` only: the client's service type doesn't include bookkeeping |
| 429 | `too_many_attempts` | 5 upload links for one document; contact us |
| 503 | `integration_not_configured` | The integration is off on our side |

### 4.1 `partner-client-match` (once per client)
Request: `{ "external_ref": "<your client id>", "client_name"?: "...", "email"?: "...", "business_name"?: "...", "link_to_client_id"?: "<uuid>", "create_if_missing"?: false }`.
`external_ref`: letters, digits, `_ . : -`; up to 128 characters. Send `link_to_client_id` or `create_if_missing`, not both.

| Answer | When | Your next step |
|---|---|---|
| `{status:"matched", client_id, client_name}` | A client of this firm already has this `external_ref` | Store `client_id` |
| `{status:"needs_confirmation", candidates:[{client_id, client_name, business_name, email}]}` | No client has this `external_ref`. Candidates (up to 5) are this firm's clients **without** a reference whose email, client name or business name equals yours (case-insensitive, exact) | Show staff "Link to existing / Create new". Call again with `link_to_client_id` or `create_if_missing: true`. The list may be empty |
| `{status:"matched", client_id}` | You sent `link_to_client_id`: we stored your `external_ref` on that client (nothing else on it changes) | Store `client_id` |
| `{status:"created", client_id}` | You sent `create_if_missing: true` (needs `client_name`) | Store `client_id` |

A client that already has a different reference can't be relinked (409). Concurrent calls can never create two clients for one `external_ref`. The same `external_ref` in two firms is two different clients.

### 4.2 `partner-upload-link`
Request: `{ "client_id", "external_ref"?, "idempotency_key": "<your document id + version>", "file_name", "content_type", "size_bytes", "sha256"? }`.
If you send `external_ref`, it must be the one on that client.
Answer:
```json
{ "transfer_id": "...", "status": "uploading", "upload_url": "https://...", "token": "...",
  "path": "<owner>/<client>/From MAJR Pro/<timestamp>_<file name>", "method": "PUT",
  "headers": { "Content-Type": "application/pdf" } }
```
Send the raw bytes with `PUT upload_url` and those headers. The file goes straight to storage; it never passes through our function.
Accepted: PDF, JPEG, PNG, GIF, WebP, HEIC/HEIF, TIFF, CSV, TXT, XLS/XLSX, DOC/DOCX, up to **50 MB**. The extension must match the type. File names keep letters, digits, `. _ -`; anything else becomes `_` (as in MAJR Books itself).
Retrying with the same `idempotency_key` gives a fresh URL for the **same** destination. If the file already arrived, you get `{transfer_id, status:"transferred", path}` and no URL, so a document is never stored twice. An idempotency key can't be reused for a different client (409).
Upload URLs are valid for 2 hours (a fixed Supabase limit). Each can write only its own new file and can't overwrite anything. `sha256` is recorded for your reference; we check the size, not the hash.

### 4.3 `partner-upload-complete`
Request: `{ "transfer_id" }` after the PUT, or `{ "transfer_id", "result": "failed", "error": "..." }` if your upload failed.
We look for the file ourselves and check its size:
- `{transfer_id, status:"transferred"}`: the file is there at the declared size.
- `{transfer_id, status:"uploading", message:"file not received yet"}`: not there yet; call again shortly.
- `{transfer_id, status:"failed", message}`: wrong size (we delete the partial file) or you reported a failure. Retry with `partner-upload-link` and the same `idempotency_key`.

Safe to call repeatedly, so you can also use it to poll.

Statuses map 1:1 to your UI: `pending` → **Pending**, `uploading` → **Uploading**, `transferred` → **Successfully Transferred**, `failed` → **Failed**.

### 4.4 Embedding
MAJR Books now tells browsers that only `https://www.majrpro.com`, `https://majrpro.com` and MAJR Books itself may show it in a frame. Other sites get a blocked frame. Please embed `https://majrbooks.com/...`, not `majrbooks.vercel.app`, which is an old copy we no longer control.

---

### 4.5 `partner-client-enroll`: the "+ Add to MAJR Books" button (built; not live until deployed)
One call per click. It replaces calling `partner-client-match` by hand for bookkeeping clients; both endpoints share the same `external_ref` link, so they can be mixed.
A drop-in kit for your side (server helper, button, list column/filters) is in [`docs/majr-pro-kit/`](majr-pro-kit/README.md).

Request:
```json
{ "external_ref": "<your client id>", "service_type": "bookkeeping",
  "client_name": "...", "email"?: "...", "phone"?: "...", "business_name"?: "...",
  "address"?: "1 Main St, Austin, TX" | { "line1", "line2", "city", "state", "postal_code", "country" },
  "entity_type"?: "S Corporation", "tax_id"?: "12-3456789",
  "assigned_staff_email"?: "...", "service_notes"?: "...", "requested_by"?: "<staff email who clicked>",
  "link_to_client_id"?: "<uuid>", "create_new"?: false }
```
- `service_type` is required: `tax_preparation`, `bookkeeping`, `tax_and_bookkeeping`, `tax_advisory` or `other`. Only **`bookkeeping`** and **`tax_and_bookkeeping`** can be added; anything else answers **422 `not_eligible`**.
- The firm comes **only from the token**. Nothing in the body can choose a firm.
- `tax_id` (EIN `12-3456789`, or SSN/ITIN `123-45-6789`; 9 bare digits are read as an EIN) is stored only if the firm opted in (`partner_links.sync_tax_id`, off by default). Otherwise it is dropped with the warning `tax_id_not_synced`. It is never logged.
- `assigned_staff_email` must be the firm's main account or an active MAJR Books staff member of that firm. Otherwise the client is left unassigned, with the warning `assigned_staff_not_in_firm`.
- Send `link_to_client_id` or `create_new`, not both.

| Answer | When | Your next step |
|---|---|---|
| `{status:"created", message:"Client successfully added to MAJR Books!", client_id, client_name, profile_url, fields_filled, warnings, synced_at}` | Nobody in MAJR Books matched: the client was created with every field you sent | Store `client_id`; show the message, button "Added to MAJR Books ✓" then "View in MAJR Books" |
| `{status:"needs_confirmation", message, candidates:[...]}` | No client has this `external_ref`, but this firm has unlinked clients with the same email, name or business name. **Nothing was created** | Show staff *"This client is already registered in MAJR Books. Would you like to link the existing client profile?"*. Call again with `link_to_client_id` or `create_new: true` |
| `{status:"linked", ...}` | You sent `link_to_client_id`: that client now carries your `external_ref` | As for `created` |
| `{status:"already_linked", ...}` | A client of this firm already carries this `external_ref` (a second click, or a retry) | As for `created`. Never a duplicate |

**Existing MAJR Books data is never overwritten.** When linking, or on a repeat click, only **blank** fields are filled in. `fields_filled` names them (never their values).
**Bookkeeping clients arrive ready to work on** (since 2026-12-23). With `created`, `linked` and `already_linked`, if the service you sent or the one stored in MAJR Books is `bookkeeping` or `tax_and_bookkeeping`, the client's books (standard chart of accounts, ledger) are created in the same transaction. They are created once; a second click never creates a second set. Tax-only clients get none. The answer is unchanged, so MAJR Pro needs no change.
**Failures leave nothing behind.** Creating or linking-and-filling is one database statement, so it either completes or writes nothing. 5xx and network errors are safe to retry with the same body. Errors use the codes in the table above §4.1, plus `not_eligible` (422).

### 4.6 `partner-client-status`: the client list column and filters
Request `{ "external_refs": ["<your client id>", ...] }` (1–500, duplicates ignored). Answer:
```json
{ "clients": [
    { "external_ref": "A1", "status": "added", "client_id": "...", "client_name": "...", "service_type": "bookkeeping",
      "profile_url": "https://majrbooks.com/sso#to=%2Fclient%2F...", "last_synced_at": "..." },
    { "external_ref": "A2", "status": "failed", "last_error": "internal_error", "last_attempt_at": "..." },
    { "external_ref": "A3", "status": "not_added", "pending_confirmation": true, "last_attempt_at": "..." } ],
  "counts": { "added": 1, "not_added": 1, "failed": 1 } }
```
`failed` means the **latest** attempt failed and the client isn't in MAJR Books. A later success clears it. Use it for the filters *Already Added*, *Not Yet Added* and *Synchronization Failed*. *Bookkeeping Required* is your own `service_type`.

### 4.7 "View in MAJR Books"
Open `https://majrbooks.com/sso#t=<new SSO token>&to=/client/<client_id>` in a new tab. Mint the token when the button is clicked; it works once.
Option B frames can use `https://majrbooks.com/sso#to=/client/<client_id>` without a token.
`to` accepts only `/client/<uuid>`, `/dashboard` and `/bookkeeping`; anything else opens the dashboard. If the browser is already signed in to MAJR Books and no token is sent, `/sso#to=...` opens the page directly. The `profile_url` in the answers above is this link without a token.

## 5. What we need from you

1. **Production and staging origins** of MAJR Pro (for the frame policy and postMessage checks).
2. The **firm ids** you'll use and, for the pilot firm, which MAJR Books owner account it maps to.
3. The **shared secret**, exchanged through a password manager or another one-time secure channel. Never by email, chat or ticket. We store it only as a Supabase function secret; you store it only in your server environment.
4. Your offered **shared test set / local mock** is welcome. `scripts/partner-sign-token.mjs` shows exactly how we verify tokens, if you want to check your minting against it.
