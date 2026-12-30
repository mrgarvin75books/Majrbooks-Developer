# Financial Intelligence, phase 4: AI insights

An **AI insights** page per client. When staff click **Write insights**, Claude (Anthropic) explains what the client's open alerts mean together and drafts what to do and what to tell the client. It is installed **switched off**.

The real AI service has not been called yet: there is no key in the development environment. Everything around it was tested with stand-in answers. The first real run should be on a client you know well.

## What was implemented

- **Drafts:** normally two to five insights, each with an explanation, a next step, an optional client text, the figures used and links to the alerts behind it.
- **Approval:** staff can edit the client text, approve, reject or withdraw approval. Approving saves the wording and sends nothing. Clients can't see insights.
- **Figures:** the AI writes placeholders and the server fills them in from the books. An insight is thrown away if it contains a number the AI wrote itself, an unknown placeholder, or a word such as "fraud" or "guarantee".
- **Two switches:** one for the whole platform, one per firm (owner or admins). Both start off.
- **Monthly limits:** 50 runs per firm by default, at most 100, and 500 for all firms together.

The checks stop invented figures. They can't judge whether the reasoning is right, or whether a figure is used in the right place, so an accountant must read every draft.

## What is sent to Anthropic

Sent: the kind of each open alert (up to 25), its risk level, month and figures, and totals such as cash, revenue and profit.

Not sent: names of clients, payees or customers, bank descriptions, account numbers, tax IDs, contact details, documents. The list of what may be sent is in `supabase/functions/_shared/insights/figures.ts`; anything not on it stays here.

Anthropic says it deletes this within 30 days, with exceptions such as legal requirements and enforcement of its usage policy. The chosen model needs that 30-day storage. If the account has a "zero data retention" agreement, the model has to be changed.

## Cost

$4 per million tokens read and $20 per million written (Anthropic's price list, 2026-12-30). Estimate, not yet measured: **about 4 to 10 cents a run**, so about $2 to $5 a month for 50 runs. The length limit keeps one run at roughly 20 cents at most; a request passed to a backup model (see below) can cost somewhat more. Each run stores its token counts in `fi_ai_runs`.

## Files

- Database: `supabase/migrations/20270103100000_ai_insights.sql`; installer `supabase/install/2027-01-03_ai_insights.sql`
- Server function: `supabase/functions/financial-insights/`, `supabase/functions/_shared/insights/`; one-file copy for pasting: `supabase/install/2027-01-03_financial-insights_function.ts` (made by `scripts/bundle-financial-insights.mjs`)
- Pages: `Insights.tsx`, `InsightCard.tsx`, `useAiInsights.ts`; a tab in `FiShell.tsx`, a route in `App.tsx`
- Tests: `scripts/db-sim/ai-insights.test.mjs`, `supabase/functions/_shared/insights/insights_test.ts`

## Database changes

Four new tables: `fi_ai_platform` (switch and limits), `fi_ai_settings` (per firm), `fi_ai_runs` (runs and tokens) and `fi_insights`. Seven functions. No existing table or function is changed, and nothing writes to the books.

## API integrations

Anthropic, through its official library, from the server only. It uses the `ANTHROPIC_API_KEY` secret the support chat already uses. If the model declines a request, Anthropic automatically tries another of its models.

## Security

- The database decides who may run it, with the caller's own sign-in: owners, admins and accountants. Employees with view access can read. Clients, other firms and unassigned employees get nothing.
- Only the server can save insights. The key never reaches the browser.
- Logs contain only the error type, never client data. Switching, runs and decisions are in the audit log.

## Testing

| Check | Result |
|---|---|
| AI insights database, migration and installer | 61 and 62, all pass |
| All 19 database suites | pass |
| Server function, with stand-in AI answers | 7 of 7 |
| One-file copy starts and refuses signed-out callers | yes |
| App tests | 290 of 290 |
| Browser, from before installing to approval | 13 of 13 |
| Type check | no new errors (5 older ones remain) |
| Real AI answers | **not tested yet** |

## Installing

1. Merge. Nothing changes for users.
2. Run `2027-01-03_ai_insights.sql` once in the Supabase SQL Editor. Expected check: **7, 0, 0, 0**.
3. Supabase > Edge Functions > Deploy a new function > Via Editor. Name it exactly `financial-insights`, replace all the code with `2027-01-03_financial-insights_function.ts`, and deploy. Leave JWT verification on.
4. Check that `ANTHROPIC_API_KEY` is among the Edge Function secrets and that the Anthropic account has credit.
5. When ready, run in the SQL Editor: `UPDATE public.fi_ai_platform SET enabled = true;`
6. Open Financial Intelligence > AI insights as the owner and click **Turn on**.

To stop it for everyone: `UPDATE public.fi_ai_platform SET enabled = false;`

## Before turning it on

Check that your agreements with clients and your privacy policy allow sending their figures, without names, to an AI provider. Ask your attorney if you are not sure.

## Limits to know about

- Switching on the platform lets every firm's owner turn it on, and all runs are charged to the one Anthropic account. The overall monthly limit caps that.
- The plan rule (not on Starter) is applied by the app, as in the rest of the module, not by the database.
- There is no box for free questions to the AI.

## Remaining

Phase 5: reports, Financing Readiness Report and sharing approved insights in the client portal.
