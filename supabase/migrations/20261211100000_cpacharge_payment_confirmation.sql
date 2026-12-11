-- Lets a subscriber tell us they finished paying on CPACharge, since
-- CPACharge cannot redirect back to the app or notify it. The subscriber may
-- add the receipt number CPACharge shows, which helps the admin match the
-- payment. Confirming grants nothing: only an admin activates a plan.

ALTER TABLE public.subscription_payment_requests
  ADD COLUMN IF NOT EXISTS customer_confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS receipt_number TEXT
    CHECK (receipt_number IS NULL OR char_length(receipt_number) <= 100);

CREATE OR REPLACE FUNCTION public.confirm_subscription_payment(
  p_request_id UUID,
  p_receipt_number TEXT DEFAULT NULL
)
RETURNS public.subscription_payment_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result public.subscription_payment_requests;
BEGIN
  UPDATE public.subscription_payment_requests
  SET customer_confirmed_at = now(),
      receipt_number = NULLIF(left(btrim(COALESCE(p_receipt_number, '')), 100), '')
  WHERE id = p_request_id
    AND user_id = auth.uid()
    AND request_type = 'payment'
    AND status = 'pending'
  RETURNING * INTO v_result;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment request not found';
  END IF;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_subscription_payment(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_subscription_payment(UUID, TEXT) TO authenticated;
