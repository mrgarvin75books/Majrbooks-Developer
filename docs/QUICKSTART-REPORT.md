# Quickstart Center

Guided onboarding inside the existing app: a welcome video, six steps, a video
library and a help page, with an admin screen for all of the content.

## Install

Run `supabase/install/2026-12-24_quickstart_center.sql` once in the Supabase SQL
Editor. It needs the firm workspace, client books and bank line posting updates
first, and stops with a message if they are missing. The last result should read:

`quickstart_tables 4, tables_without_rls 0, quickstart_steps 6, quickstart_functions 7, open_to_signed_out 0`

Then run `supabase/install/2026-12-25_quickstart_public_preview.sql` the same
way. Expected: `preview_ready true, has_video true, preview_steps 5, tables_open_to_visitors 0`.
It lets visitors see the video before they sign up. Until it is run, the home
page leaves the video out and `/quickstart` tells visitors the preview couldn't load.

Until the first script is run, the Quickstart pages say the feature isn't available yet and
the dashboard card stays hidden. The rest of the app is unaffected, except that
saving Books Settings needs this update.

## Pages

| Path | What it is |
| --- | --- |
| `/quickstart` | Signed in: welcome video, progress and the list of steps. Signed out: a public preview with the video, what is inside and the setup steps |
| `/quickstart/guide/:stepKey` | One step (`/quickstart/guide` opens the current one) |
| `/quickstart/tutorials` | Published videos by category |
| `/quickstart/help` | Links to the existing help pages and support |
| `/admin?tab=quickstart` | Content and completion statistics, platform admins only |

## What completes a step

The database decides (`quickstart_progress()` and the functions beside it).
Users have no write access to `onboarding_progress`.

| Step | Requirement |
| --- | --- |
| Welcome video | 90% of the video played. Skipping ahead doesn't count. The browser reports the percentage. |
| Company profile | Name, address, city, state, ZIP, phone and business type are saved |
| First client | The firm has a client |
| Statements | A file import added lines, or the firm has a transaction |
| Transactions | Every checklist item is ticked, or a transaction was categorized and approved |
| First report | A profit and loss, balance sheet, cash flow or general ledger opened on books with a posted entry |
| Steps an admin adds | Every checklist item is ticked |

Progress is kept per user and firm. Work on the firm's records counts for
everyone in the firm; the video and the checklists are personal. A completed
step stays completed.

## Changing the content

Admin console, **Quickstart** tab:

- **Welcome video**: heading, text, video, title, description, thumbnail. The
  video can be a YouTube or Vimeo link, an https file address or an upload
  (MP4 or WebM up to 50 MB). Uploads go to `quickstart/` in the public `assets`
  bucket, so anyone with the address can open them.
- **Steps**: edit, add, reorder, publish. Built-in steps can be unpublished but
  not deleted, and keep their requirement.
- **Tutorials**: add, edit, reorder, publish, delete. New ones start as drafts.
- **Progress**: totals only, no names.

Changes are written to `audit_logs`.

## Tests

- `src/lib/quickstart.test.ts` (runs with `npm test`)
- `scripts/db-sim/quickstart.test.mjs` (runs with `npm run test:db-sim`;
  `DB_SIM_INSTALLER=1` tests the installer file)
