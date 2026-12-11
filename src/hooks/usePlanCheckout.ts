import { useState } from "react";
import { toast } from "sonner";
import { useAuth } from "@/contexts/AuthContext";
import { startPlanPayment } from "@/lib/cpacharge";
import { BillingCycle, PaidTier } from "@/lib/subscriptionTiers";

/** Plan purchase and cancellation through the firm's CPACharge page. */
export const usePlanCheckout = () => {
  const { cancelSubscription } = useAuth();
  const [checkoutLoading, setCheckoutLoading] = useState<PaidTier | null>(null);
  const [cancelLoading, setCancelLoading] = useState(false);

  const choosePlan = async (tier: PaidTier, cycle: BillingCycle): Promise<boolean> => {
    setCheckoutLoading(tier);
    try {
      await startPlanPayment(tier, cycle);
      toast.success("Complete your payment in the CPACharge tab", {
        description:
          "Your plan turns on as soon as we confirm the payment, usually within one business day.",
        duration: 10000,
      });
      return true;
    } catch (error) {
      console.error("Checkout error:", error);
      toast.error("Couldn't open the payment page. Please try again.");
      return false;
    } finally {
      setCheckoutLoading(null);
    }
  };

  const cancel = async (): Promise<boolean> => {
    if (!window.confirm("Cancel your subscription? You keep access until the end of the period you've paid for.")) {
      return false;
    }
    setCancelLoading(true);
    try {
      await cancelSubscription();
      toast.success("Cancellation requested", {
        description: "You won't be billed again. You keep access until the end of your paid period.",
      });
      return true;
    } catch (error) {
      console.error("Cancel error:", error);
      toast.error("Couldn't send your cancellation. Please try again.");
      return false;
    } finally {
      setCancelLoading(false);
    }
  };

  return { choosePlan, cancel, checkoutLoading, cancelLoading };
};
