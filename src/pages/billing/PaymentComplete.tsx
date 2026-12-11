import { useEffect } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/contexts/AuthContext";

/**
 * Where CPACharge sends customers after a subscription payment (the redirect
 * is set up by 8am Support). Public, so it works even when the plan has
 * lapsed or the session has expired. The plan itself turns on once an admin
 * confirms the payment under Admin > Billing.
 */
const PaymentComplete = () => {
  const { user, subscribed, isTrial, checkSubscription } = useAuth();

  useEffect(() => {
    if (user) checkSubscription();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  const active = subscribed && !isTrial;

  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/30 p-4">
      <Card className="max-w-lg w-full text-center">
        <CardHeader>
          <div className="mx-auto mb-2 h-16 w-16 rounded-full bg-green-100 flex items-center justify-center">
            <CheckCircle2 className="h-9 w-9 text-green-600" />
          </div>
          <CardTitle className="text-2xl">Thank you for your payment</CardTitle>
          <CardDescription className="text-base">
            {active
              ? "Your MAJR Books plan is active."
              : "We've received your payment. Your plan turns on as soon as we confirm it, usually within one business day. You'll keep any trial access in the meantime."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Your CPACharge receipt has been emailed to you. Questions? Contact support@prm3tax.com.
          </p>
          <Button asChild className="w-full">
            <Link to={user ? "/settings" : "/auth"}>{user ? "Go to my subscription" : "Sign in to MAJR Books"}</Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
};

export default PaymentComplete;
