-- =============================================================================
-- Per-client monthly close tracking (Bookkeeping tab)
--
-- One row per client per month. Holds the month-end checklist, when the
-- client's bank accounts were reconciled for that month, and when the month
-- was closed. The Bookkeeping tab reads these rows for "Last Reconciled",
-- "Monthly Close", "Reconciled This Month" and "Behind Schedule".
--
-- Self-contained: depends on public.clients and public.can_access_client()
-- (from 20261107100000_client_statement_transactions.sql).
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.client_monthly_close (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id),          -- firm owner (copied from the client)
  period_month DATE NOT NULL CHECK (EXTRACT(DAY FROM period_month) = 1),
  -- { "bank_reconciled": true, "ap_reviewed": false, ... }
  checklist JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checklist) = 'object'),
  reconciled_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  updated_by UUID REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (client_id, period_month)
);

CREATE INDEX IF NOT EXISTS client_monthly_close_owner_period_idx
  ON public.client_monthly_close (user_id, period_month);

-- user_id always comes from the client record, never from the browser.
CREATE OR REPLACE FUNCTION public.set_client_monthly_close_owner()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  SELECT user_id INTO NEW.user_id FROM public.clients WHERE id = NEW.client_id;
  IF NEW.user_id IS NULL THEN
    RAISE EXCEPTION 'Client not found';
  END IF;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS set_owner ON public.client_monthly_close;
CREATE TRIGGER set_owner BEFORE INSERT OR UPDATE ON public.client_monthly_close
  FOR EACH ROW EXECUTE FUNCTION public.set_client_monthly_close_owner();

ALTER TABLE public.client_monthly_close ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Firm can view client monthly close" ON public.client_monthly_close;
DROP POLICY IF EXISTS "Firm can add client monthly close" ON public.client_monthly_close;
DROP POLICY IF EXISTS "Firm can update client monthly close" ON public.client_monthly_close;
DROP POLICY IF EXISTS "Firm can delete client monthly close" ON public.client_monthly_close;
CREATE POLICY "Firm can view client monthly close" ON public.client_monthly_close
  FOR SELECT USING (public.can_access_client(client_id));
CREATE POLICY "Firm can add client monthly close" ON public.client_monthly_close
  FOR INSERT WITH CHECK (public.can_access_client(client_id));
CREATE POLICY "Firm can update client monthly close" ON public.client_monthly_close
  FOR UPDATE USING (public.can_access_client(client_id)) WITH CHECK (public.can_access_client(client_id));
CREATE POLICY "Firm can delete client monthly close" ON public.client_monthly_close
  FOR DELETE USING (public.can_access_client(client_id));
