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

## Return page

After paying, customers can be sent back to
`https://majrbooks.com/billing/payment-complete`. It thanks them and explains
that the plan turns on once the payment is confirmed. CPACharge has no setting
for this: 8am Support has to turn the redirect on.
