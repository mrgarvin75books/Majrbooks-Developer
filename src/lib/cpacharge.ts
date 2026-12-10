import { supabase } from "@/integrations/supabase/client";
import { BillingCycle, getPlanPrice, PaidTier, SUBSCRIPTION_TIERS } from "@/lib/subscriptionTiers";

/**
 * The firm's CPACharge hosted payment page. Fields are prefilled with query
 * parameters (8am hosted payment page docs). `amount` is in dollars:
 * `amount=37.00` shows as $37.00 on the page.
 */
export const CPACHARGE_PAYMENT_PAGE_URL =
  import.meta.env.VITE_CPACHARGE_PAYMENT_PAGE_URL ||
  "https://secure.cpacharge.com/pages/prolifictaxandmultiservice/payments";

export interface CpaChargeLinkOptions {
  amount: number;
  reference: string;
  email?: string | null;
  name?: string | null;
}

export const buildCpaChargeUrl = ({ amount, reference, email, name }: CpaChargeLinkOptions): string => {
  const url = new URL(CPACHARGE_PAYMENT_PAGE_URL);
  url.searchParams.set("amount", amount.toFixed(2));
  url.searchParams.set("reference", reference);
  if (email) url.searchParams.set("email", email);
  if (name) url.searchParams.set("name", name);
  // The customer cannot change the price or the reference the admin matches on.
  url.searchParams.set("readOnlyFields", "amount,reference");
  return url.toString();
};

/** e.g. MAJR-PRO-MONTHLY-1A2B3C4D. Unique per request, shown on the CPACharge receipt. */
export const buildPaymentReference = (tier: PaidTier, cycle: BillingCycle, requestId: string): string =>
  `MAJR-${tier.toUpperCase()}-${cycle.toUpperCase()}-${requestId.replace(/-/g, "").slice(0, 8).toUpperCase()}`;

/**
 * Records a pending payment request for the signed-in user, then opens the
 * CPACharge page with the plan's price filled in. An admin activates the plan
 * once the payment shows up in CPACharge under the same reference.
 */
export const startPlanPayment = async (tier: PaidTier, cycle: BillingCycle): Promise<void> => {
  // Open the tab before the first await so pop-up blockers treat it as part
  // of the click.
  const tab = window.open("about:blank", "_blank");

  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) throw new Error("Please sign in to choose a plan.");

    const requestId = crypto.randomUUID();
    const amount = getPlanPrice(tier, cycle);
    const reference = buildPaymentReference(tier, cycle, requestId);

    // The generated types predate this table.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from("subscription_payment_requests").insert({
      id: requestId,
      user_id: user.id,
      request_type: "payment",
      tier,
      billing_cycle: cycle,
      amount,
      reference,
    });
    if (error) throw error;

    const url = buildCpaChargeUrl({
      amount,
      reference,
      email: user.email,
      name: (user.user_metadata?.full_name as string | undefined) ?? null,
    });
    if (tab) tab.location.href = url;
    else window.location.href = url;
  } catch (err) {
    tab?.close();
    throw err;
  }
};

/** Files a cancellation request. The plan stays active until the paid period ends. */
export const requestCancellation = async (): Promise<void> => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error("Please sign in first.");
  const requestId = crypto.randomUUID();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from("subscription_payment_requests").insert({
    id: requestId,
    user_id: user.id,
    request_type: "cancel",
    reference: `MAJR-CANCEL-${requestId.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
  });
  if (error) throw error;
};

export const planLabel = (tier: PaidTier, cycle: BillingCycle): string =>
  `${SUBSCRIPTION_TIERS[tier].name} (${cycle === "yearly" ? "yearly" : "monthly"})`;
