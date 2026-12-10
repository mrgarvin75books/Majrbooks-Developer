-- Subscriptions are paid through the firm's CPACharge payment page instead of
-- Stripe. CPACharge does not notify the app when a payment is made, so:
--   1. A subscriber picks a plan. The app records a payment request and opens
--      the CPACharge page with the amount and a reference filled in.
--   2. An admin matches the CPACharge payment to the request by its reference
--      and activates the plan, which writes the subscription below.
-- check-subscription reads public.subscriptions instead of calling Stripe.

CREATE TABLE IF NOT EXISTS public.subscriptions (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  tier TEXT NOT NULL CHECK (tier IN ('starter', 'pro', 'enterprise')),
  billing_cycle TEXT NOT NULL CHECK (billing_cycle IN ('monthly', 'yearly')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'canceled')),
  current_period_end TIMESTAMPTZ NOT NULL,
  payment_reference TEXT,
  activated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;

-- Subscribers can read their own plan. Only admins can grant or change one.
CREATE POLICY "Users can view their own subscription"
  ON public.subscriptions FOR SELECT
  USING (auth.uid() = user_id OR public.has_app_role(auth.uid(), 'admin'));

CREATE POLICY "Admins manage subscriptions"
  ON public.subscriptions FOR ALL
  USING (public.has_app_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_app_role(auth.uid(), 'admin'));

CREATE TABLE IF NOT EXISTS public.subscription_payment_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  request_type TEXT NOT NULL DEFAULT 'payment' CHECK (request_type IN ('payment', 'cancel')),
  tier TEXT CHECK (tier IN ('starter', 'pro', 'enterprise')),
  billing_cycle TEXT CHECK (billing_cycle IN ('monthly', 'yearly')),
  amount NUMERIC(10, 2),
  reference TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'dismissed')),
  handled_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  handled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (request_type = 'cancel' OR (tier IS NOT NULL AND billing_cycle IS NOT NULL AND amount IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS subscription_payment_requests_pending_idx
  ON public.subscription_payment_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS subscription_payment_requests_user_idx
  ON public.subscription_payment_requests (user_id, created_at DESC);

ALTER TABLE public.subscription_payment_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view their own payment requests"
  ON public.subscription_payment_requests FOR SELECT
  USING (auth.uid() = user_id OR public.has_app_role(auth.uid(), 'admin'));

-- A request grants nothing on its own, so users may file their own pending
-- ones. Only admins can mark them completed or dismissed.
CREATE POLICY "Users can file their own pending requests"
  ON public.subscription_payment_requests FOR INSERT
  WITH CHECK (
    auth.uid() = user_id
    AND status = 'pending'
    AND handled_by IS NULL
    AND handled_at IS NULL
  );

CREATE POLICY "Admins manage payment requests"
  ON public.subscription_payment_requests FOR UPDATE
  USING (public.has_app_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_app_role(auth.uid(), 'admin'));

CREATE POLICY "Admins delete payment requests"
  ON public.subscription_payment_requests FOR DELETE
  USING (public.has_app_role(auth.uid(), 'admin'));

-- Activates (or renews) a plan from a payment request in one step. A renewal
-- paid before the current period ends extends from that period's end, so
-- paying early never loses days.
CREATE OR REPLACE FUNCTION public.activate_subscription_from_request(p_request_id UUID)
RETURNS public.subscriptions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req public.subscription_payment_requests;
  v_existing public.subscriptions;
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_result public.subscriptions;
BEGIN
  IF NOT public.has_app_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Only admins can activate subscriptions';
  END IF;

  SELECT * INTO v_req FROM public.subscription_payment_requests
  WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment request not found';
  END IF;
  IF v_req.request_type <> 'payment' THEN
    RAISE EXCEPTION 'Only payment requests can activate a plan';
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'This request was already handled';
  END IF;

  SELECT * INTO v_existing FROM public.subscriptions WHERE user_id = v_req.user_id;
  v_start := CASE
    WHEN FOUND AND v_existing.status = 'active' AND v_existing.current_period_end > now()
      THEN v_existing.current_period_end
    ELSE now()
  END;
  v_end := v_start + CASE WHEN v_req.billing_cycle = 'yearly' THEN interval '1 year' ELSE interval '1 month' END;

  INSERT INTO public.subscriptions AS s
    (user_id, tier, billing_cycle, status, current_period_end, payment_reference, activated_by, updated_at)
  VALUES
    (v_req.user_id, v_req.tier, v_req.billing_cycle, 'active', v_end, v_req.reference, auth.uid(), now())
  ON CONFLICT (user_id) DO UPDATE SET
    tier = EXCLUDED.tier,
    billing_cycle = EXCLUDED.billing_cycle,
    status = 'active',
    current_period_end = EXCLUDED.current_period_end,
    payment_reference = EXCLUDED.payment_reference,
    activated_by = EXCLUDED.activated_by,
    updated_at = now()
  RETURNING * INTO v_result;

  UPDATE public.subscription_payment_requests
  SET status = 'completed', handled_by = auth.uid(), handled_at = now()
  WHERE id = p_request_id;

  -- A paying customer no longer needs the app-managed trial.
  UPDATE public.profiles SET trial_ends_at = NULL WHERE id = v_req.user_id;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.activate_subscription_from_request(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.activate_subscription_from_request(UUID) TO authenticated;
