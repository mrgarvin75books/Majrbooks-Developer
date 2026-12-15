# MAJR Pro kit: "+ Add to MAJR Books"

For the MAJR Pro developers. These files add the button, the status column and the filters to MAJR Pro's Client Management. MAJR Books' side is already built (`partner-client-enroll`, `partner-client-status`, `/sso#to=`). The full contract is in [`../PARTNER-INTEGRATION.md`](../PARTNER-INTEGRATION.md) §4.5–4.7.

The kit was written against that contract **without access to MAJR Pro's code**. It assumes React with shadcn/ui and sonner, and a Node server. Adjust the imports and the column mapping to fit MAJR Pro.

| File | Goes in MAJR Pro | What it does |
|---|---|---|
| `majrBooksStatus.ts` | shared (e.g. `src/lib/`) | Service types, which clients need bookkeeping, button states and labels, status text, list filters, error messages. No secrets. Tested in `majrBooksStatus.test.ts` |
| `majrBooksServer.ts` | **server only** | Mints single-use tokens with the shared secret; calls enroll and status; builds the one-time "View in MAJR Books" link |
| `AddToMajrBooksButton.tsx` | client components | The button (Add → Adding... → Added ✓ → View), the "already registered — link?" dialog, success/error toasts with **Retry** and **View in MAJR Books** |

## Steps in MAJR Pro

1. **Service classification (brief §2).** Add a service field to MAJR Pro's client record and profile form, if MAJR Pro doesn't have one yet. Use exactly these values, because MAJR Books checks them: `tax_preparation`, `bookkeeping`, `tax_and_bookkeeping`, `tax_advisory`, `other`. Labels are in `SERVICE_TYPE_LABELS`. For a Postgres/Supabase table, for example:
   ```sql
   ALTER TABLE clients ADD COLUMN IF NOT EXISTS service_type TEXT
     CHECK (service_type IN ('tax_preparation','bookkeeping','tax_and_bookkeeping','tax_advisory','other'));
   ```
   No other new storage is needed: MAJR Books keeps the link (your client id = `external_ref`) and the sync log. If you want the status without calling MAJR Books, you may cache `client_id`, `status` and `synced_at` from the answers.
2. **Server routes.** Add server routes that use `majrBooksServer.ts`. Each route **must** check, with MAJR Pro's own session and permissions, that the signed-in staff member may act on that client, and must take the firm id from the staff member's firm, never from the browser.
   - `POST /api/clients/:id/majr-books` → load the client, map it to `ProClient` → `enrollInMajrBooks(firmId, client, staffEmail, choice)`. The body is `{}`, `{ link_to_client_id }` or `{ create_new: true }`.
   - `POST /api/clients/majr-books-status` → `majrBooksStatuses(firmId, clientIds)` for the client list page.
   - `POST /api/clients/:id/majr-books-link` → `{ url: majrBooksViewUrl(firmId, staffEmail, booksClientId) }`.
3. **Profile page.** Render `<AddToMajrBooksButton>` in the client profile header or action menu. It hides itself for clients that don't need bookkeeping and aren't connected.
4. **Client list (brief §8).** Add the columns *Client Name, Business Name, Services, Assigned Staff, MAJR Books Status, Actions*:
   - Load statuses once per page with the status route.
   - Show `statusLabel(...)` in the status column and `<AddToMajrBooksButton size="sm">` under Actions.
   - Filter with `matchesFilter(filter, client.service_type, status)`. `FILTER_LABELS` has the four filters from the brief.
5. **Environment (server):** `PARTNER_SHARED_SECRET`, `MAJR_BOOKS_API`, `MAJR_BOOKS_APP`. The secret is exchanged through a password manager, never by email or chat.

## Behaviour staff will see

- **New client:** one click. A toast says *"Client successfully added to MAJR Books!"* with **View in MAJR Books**. The button shows *Added to MAJR Books ✓*, then *View in MAJR Books*.
- **Possible duplicate:** a dialog says *"This client is already registered in MAJR Books. Would you like to link the existing client profile?"*. Staff can link one of the matches or create a new client. Nothing is created until they choose.
- **Already connected:** the button shows *View in MAJR Books*. A second click never makes a duplicate.
- **Failure:** an error toast with **Retry**. The list shows *Sync failed*. MAJR Books writes nothing on failure, so a retry is safe.
- **Warnings** (client added anyway):
  - The assigned staff member has no MAJR Books login in the firm.
  - The firm hasn't enabled tax ID transfer.
