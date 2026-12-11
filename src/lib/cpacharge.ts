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

export interface PendingPayment {
  requestId: string;
  reference: string;
  amount: number;
  tier: PaidTier;
  cycle: BillingCycle;
  url: string;
  confirmed: boolean;
}

/** Fired after the CPACharge page opens, so the app can show "I've paid". */
export const PAYMENT_STARTED_EVENT = "majr:cpacharge-payment-started";

export const announcePendingPayment = (payment: PendingPayment) =>
  window.dispatchEvent(new CustomEvent<PendingPayment>(PAYMENT_STARTED_EVENT, { detail: payment }));

/**
 * Records a pending payment request for the signed-in user, then opens the
 * CPACharge page with the plan's price filled in. An admin activates the plan
 * once the payment shows up in CPACharge under the same reference.
 */
export const startPlanPayment = async (tier: PaidTier, cycle: BillingCycle): Promise<PendingPayment> => {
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
    else window.open(url, "_blank");

    const payment: PendingPayment = { requestId, reference, amount, tier, cycle, url, confirmed: false };
    announcePendingPayment(payment);
    return payment;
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

/**
 * The subscriber says they finished paying. Saves the optional CPACharge
 * receipt number and emails the billing admin. Grants nothing by itself.
 */
export const confirmPlanPayment = async (requestId: string, receiptNumber?: string): Promise<void> => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).rpc("confirm_subscription_payment", {
    p_request_id: requestId,
    p_receipt_number: receiptNumber?.trim() || null,
  });
  if (error) throw error;
  // The admin alert is best-effort: the request already shows in Admin > Billing.
  await supabase.functions
    .invoke("subscription-billing", { body: { action: "payment_submitted", requestId } })
    .catch((err) => console.error("Billing alert failed:", err));
};

/** The signed-in user's most recent pending payment, if any. */
export const fetchPendingPayment = async (): Promise<PendingPayment | null> => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from("subscription_payment_requests")
    .select("id, reference, amount, tier, billing_cycle, customer_confirmed_at")
    .eq("user_id", user.id)
    .eq("request_type", "payment")
    .eq("status", "pending")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  const amount = Number(data.amount);
  return {
    requestId: data.id,
    reference: data.reference,
    amount,
    tier: data.tier,
    cycle: data.billing_cycle,
    url: buildCpaChargeUrl({
      amount,
      reference: data.reference,
      email: user.email,
      name: (user.user_metadata?.full_name as string | undefined) ?? null,
    }),
    confirmed: !!data.customer_confirmed_at,
  };
};
