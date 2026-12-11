# Subscription billing with CPACharge

MAJR Books subscriptions are paid through the firm's CPACharge payment page.
Stripe is no longer used for subscriptions.

Payment page: https://secure.cpacharge.com/pages/prolifictaxandmultiservice/payments
(override with the `VITE_CPACHARGE_PAYMENT_PAGE_URL` build variable).

## How it works

1. A subscriber picks a plan (Settings, the upgrade dialog, the trial-ending
   dialog or Billing → Firm Subscriptions).
2. The app saves a pending row in `subscription_payment_requests` and opens the
   CPACharge page with these fields filled in and locked:
   - `amount`: the plan price in dollars, e.g. `amount=37.00` shows as $37.00
   - `reference`: e.g. `MAJR-PRO-MONTHLY-1A2B3C4D`, unique to the request
   - `email` and `name` from the account
3. CPACharge does not notify the app when someone pays. An admin opens
   **Admin → Billing**, finds the payment in CPACharge by its reference, and
   clicks **Payment received**. That writes `subscriptions` with
   `current_period_end` one month or one year out. Paying before the current
   period ends adds the new period on top, so no days are lost.
4. `check-subscription` reads `subscriptions`. When the paid period ends,
   access stops and Settings offers a one-click **Renew**.

Cancellation: the subscriber clicks **Cancel Subscription**, which files a
cancel request. The admin clicks **Cancel plan** in Admin → Billing. Access
continues until the paid period ends. If the firm set up a recurring charge in
CPACharge, stop it there as well.

## Prices

Prices come from `src/lib/subscriptionTiers.ts`:

| Plan | Monthly | Yearly |
|---|---|---|
| Starter | $29 | $290 |
| Professional | $37 | $370 |
| Enterprise | $97 | $970 |

## Deploying

1. Apply the migration `20261210120000_cpacharge_subscriptions.sql`.
2. Deploy `check-subscription`.
3. Delete the old `create-checkout` and `customer-portal` functions from the
   Supabase project.
4. Anyone currently paying through Stripe needs a `subscriptions` row before
   their Stripe subscription is canceled, or they will lose access. An admin
   can add one in the Supabase table editor (`tier`, `billing_cycle`,
   `current_period_end`).

## No help needed from 8am

CPACharge can't send customers back to the app, notify it of payments, or
charge on a schedule without 8am Support. The app works around all three:

- **Coming back after paying.** The payment page opens in a new tab and the app
  stays open with a "Finish your payment" box. The customer pays, returns to
  the app tab, and clicks **I've paid**. They can add the CPACharge receipt
  number. Settings shows the same reminder for any payment still waiting.
- **Knowing someone paid.** "I've paid" emails the billing admin
  (`subscription_payment_submitted`) and moves the request to the top of
  Admin → Billing with a "Says paid" badge.
- **Telling the customer.** Clicking **Payment received** emails them that their
  plan is active (`subscription_activated`). Settings also refreshes on its own
  every minute while a payment is waiting.
- **Renewals.** A daily job emails a one-click renewal link 7 days before, 1 day
  before, and the day a plan runs out (`subscription_renewal_reminder`).

All three emails can be reworded or switched off under Admin → Email
Notifications.

`/billing/payment-complete` is a thank-you page that can be used as a
redirect if 8am ever turns one on. Nothing depends on it.

## Extra setup for the emails and reminders

1. Deploy the `subscription-billing` function and run the migration
   `20261211100000_cpacharge_payment_confirmation.sql`.
2. Optional secret `BILLING_NOTIFY_EMAILS`: who gets "customer says they paid"
   emails, comma-separated. Without it they go to `SUPPORT_EMAIL`
   (support@prm3tax.com by default).
3. Schedule it once a day, the same way as `check-overdue-invoices`. It needs the
   `x-cron-secret` header and this body:

   ```json
   { "action": "reminders" }
   ```

   With pg_cron, in the SQL editor (fill in the project ref and secret):

   ```sql
   select cron.schedule(
     'subscription-renewal-reminders',
     '0 14 * * *',
     $$ select net.http_post(
          url := 'https://<project-ref>.supabase.co/functions/v1/subscription-billing',
          headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '<CRON_SECRET>'),
          body := '{"action":"reminders"}'::jsonb
        ) $$
   );
   ```
