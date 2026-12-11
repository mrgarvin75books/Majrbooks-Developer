import { useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/contexts/AuthContext";
import { confirmPlanPayment, PAYMENT_STARTED_EVENT, PendingPayment } from "@/lib/cpacharge";
import { SUBSCRIPTION_TIERS } from "@/lib/subscriptionTiers";

/**
 * CPACharge cannot send customers back to the app, so the app stays open in
 * its own tab and asks them to confirm here once they have paid. Mounted once
 * in App; opens whenever a CPACharge payment page is opened, or from
 * Settings for a payment that is still waiting.
 */
const PaymentPendingDialog = () => {
  const { checkSubscription } = useAuth();
  const [payment, setPayment] = useState<PendingPayment | null>(null);
  const [receipt, setReceipt] = useState("");
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const onStarted = (e: Event) => {
      setPayment((e as CustomEvent<PendingPayment>).detail);
      setReceipt("");
      setDone((e as CustomEvent<PendingPayment>).detail.confirmed);
    };
    window.addEventListener(PAYMENT_STARTED_EVENT, onStarted);
    return () => window.removeEventListener(PAYMENT_STARTED_EVENT, onStarted);
  }, []);

  if (!payment) return null;

  const planName = `${SUBSCRIPTION_TIERS[payment.tier].name} (${payment.cycle})`;

  const confirm = async () => {
    setSaving(true);
    try {
      await confirmPlanPayment(payment.requestId, receipt);
      setDone(true);
      checkSubscription();
    } catch (error) {
      console.error(error);
      toast.error("Couldn't save your confirmation. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && setPayment(null)}>
      <DialogContent className="sm:max-w-md">
        {done ? (
          <>
            <DialogHeader>
              <div className="mx-auto mb-2 h-14 w-14 rounded-full bg-green-100 flex items-center justify-center">
                <CheckCircle2 className="h-8 w-8 text-green-600" />
              </div>
              <DialogTitle className="text-center">Thanks! We've got it.</DialogTitle>
              <DialogDescription className="text-center">
                We'll confirm your payment and turn on your {planName} plan, usually within one business day.
                We'll email you as soon as it's active.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button className="w-full" onClick={() => setPayment(null)}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Finish your payment</DialogTitle>
              <DialogDescription>
                Our secure CPACharge page opened in a new tab with <strong>${payment.amount.toFixed(2)}</strong> for
                the <strong>{planName}</strong> plan already filled in. When you've paid, come back to this tab
                and click <strong>I've paid</strong>.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4">
              <div className="rounded-md bg-muted/60 p-3 text-sm">
                <div className="text-muted-foreground">Your payment reference</div>
                <div className="font-mono font-medium">{payment.reference}</div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cpacharge-receipt">CPACharge receipt or transaction number (optional)</Label>
                <Input
                  id="cpacharge-receipt"
                  value={receipt}
                  maxLength={100}
                  onChange={(e) => setReceipt(e.target.value)}
                  placeholder="Shown on the confirmation screen and receipt email"
                />
              </div>
              <a
                href={payment.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-sm text-primary underline-offset-4 hover:underline"
              >
                <ExternalLink className="h-4 w-4" />
                Payment page didn't open? Open it again
              </a>
            </div>

            <DialogFooter className="gap-2 sm:gap-0">
              <Button variant="ghost" onClick={() => setPayment(null)}>I'll pay later</Button>
              <Button onClick={confirm} disabled={saving}>
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                I've paid
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default PaymentPendingDialog;
