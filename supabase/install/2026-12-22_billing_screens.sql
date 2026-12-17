-- =============================================================================
-- ONE-TIME INSTALL for production: accounting step E, part 2 (billing
-- screens). Paste the whole file into the SQL Editor and run it once, after
-- 2026-12-21_billing.sql. Same content as
-- supabase/migrations/20261222100000_billing_screens.sql, in one transaction:
-- if anything fails, nothing is saved.
--
-- It adds functions and two checks; it changes no existing rows and posts
-- nothing to the books. Recurring schedules can now also be "cancelled".
--
-- The check at the end should show billing_screen_functions = 7,
-- arrangement_check = 1, recurring_check = 1, odd_schedule_statuses = 0,
-- unbalanced_entries = 0.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Accounting step E (part 2): billing screens
--
-- Server functions for the invoice dashboard, accounts receivable, client
-- statements, the recurring invoice manager and billing arrangements. It adds
-- no tables and changes no existing rows:
--
--   * invoice_dashboard: the six tiles (invoiced, paid, outstanding, overdue,
--     draft, recurring revenue per month) for a period;
--   * ar_summary: AR aging total against Accounts Receivable in the ledger,
--     with the difference explained;
--   * client_statement: a balance-forward statement for one client;
--   * save_recurring_invoice: a schedule and its lines in one transaction,
--     with the same validation as invoices;
--   * set_recurring_status: pause, resume (billing or skipping the periods
--     missed while paused) or cancel a schedule;
--   * set_arrangement_status and a check on billing arrangements (the client
--     and package must belong to the firm);
--   * the schedule's next run date can only be moved to one of its own
--     billing dates after the last one invoiced, so a period can't be billed
--     twice under a different date.
-- =============================================================================

DO $$
BEGIN
  IF to_regprocedure('public.generate_due_recurring_invoices(date,uuid)') IS NULL
     OR to_regprocedure('public.ar_aging(date,uuid)') IS NULL THEN
    RAISE EXCEPTION 'billing screens: install 20261221100000_billing.sql first';
  END IF;
END $$;

-- Recurring schedules can be cancelled (kept for their history).
ALTER TABLE public.recurring_invoices DROP CONSTRAINT IF EXISTS recurring_invoices_status_check;
ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_status_check
  CHECK (status IN ('active', 'paused', 'completed', 'cancelled'));

-- -----------------------------------------------------------------------------
-- 1. Helpers
-- -----------------------------------------------------------------------------
-- Monthly equivalent of one billing at this frequency.
CREATE OR REPLACE FUNCTION public.recurring_monthly_factor(p_frequency TEXT, p_count INTEGER, p_unit TEXT)
RETURNS NUMERIC LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_frequency
    WHEN 'weekly'    THEN 52.0 / 12
    WHEN 'biweekly'  THEN 26.0 / 12
    WHEN 'monthly'   THEN 1.0
    WHEN 'quarterly' THEN 1.0 / 3
    WHEN 'yearly'    THEN 1.0 / 12
    WHEN 'custom'    THEN CASE p_unit
                            WHEN 'day'   THEN 365.0 / 12 / GREATEST(p_count, 1)
                            WHEN 'week'  THEN 52.0 / 12 / GREATEST(p_count, 1)
                            WHEN 'month' THEN 1.0 / GREATEST(p_count, 1)
                            WHEN 'year'  THEN 1.0 / 12 / GREATEST(p_count, 1)
                          END
  END;
$$;

-- The firm the caller bills for, or the one named.
CREATE OR REPLACE FUNCTION public._billing_firm(p_firm UUID)
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(p_firm, public.firm_owner_of(auth.uid()));
$$;

-- Invoices that count as receivables: posted, not void, and not the old
-- "marked paid with no payment recorded" ones (see the step E1 report).
CREATE OR REPLACE FUNCTION public._is_receivable(p_status TEXT, p_amount_paid NUMERIC)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT p_status NOT IN ('draft', 'void', 'cancelled') AND NOT (p_status = 'paid' AND COALESCE(p_amount_paid, 0) = 0);
$$;

-- -----------------------------------------------------------------------------
-- 2. Invoice dashboard
-- -----------------------------------------------------------------------------
-- Invoiced and paid are for the period (NULL = from the beginning / to
-- today); outstanding, overdue and draft are as of p_as_of; recurring revenue
-- is the monthly equivalent of active schedules.
CREATE OR REPLACE FUNCTION public.invoice_dashboard(p_from DATE DEFAULT NULL, p_to DATE DEFAULT NULL,
                                                   p_as_of DATE DEFAULT CURRENT_DATE, p_firm UUID DEFAULT NULL)
RETURNS TABLE (
  total_invoiced NUMERIC, invoiced_count INTEGER, total_paid NUMERIC,
  outstanding NUMERIC, outstanding_count INTEGER, overdue NUMERIC, overdue_count INTEGER,
  draft_amount NUMERIC, draft_count INTEGER, recurring_monthly NUMERIC, recurring_count INTEGER
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_firm UUID := public._billing_firm(p_firm);
  v_to DATE := COALESCE(p_to, p_as_of, CURRENT_DATE);
  v_from DATE := COALESCE(p_from, DATE '1900-01-01');
BEGIN
  IF NOT public._can_bill(v_firm, 'view') THEN
    RAISE EXCEPTION 'NOT_FOUND: firm not found';
  END IF;
  IF v_from > v_to OR p_as_of IS NULL THEN
    RAISE EXCEPTION 'INVALID_PERIOD: the start date is after the end date';
  END IF;

  SELECT COALESCE(sum(i.amount), 0), count(*)::int INTO total_invoiced, invoiced_count
  FROM public.invoices i
  WHERE i.user_id = v_firm AND i.status NOT IN ('draft', 'void', 'cancelled') AND i.issue_date BETWEEN v_from AND v_to;

  total_paid :=
    COALESCE((SELECT sum(p.amount) FROM public.invoice_payments p JOIN public.invoices i ON i.id = p.invoice_id
              WHERE i.user_id = v_firm AND p.voided_at IS NULL AND p.payment_date BETWEEN v_from AND v_to), 0)
    - COALESCE((SELECT sum(f.amount) FROM public.invoice_refunds f JOIN public.invoices i ON i.id = f.invoice_id
                WHERE i.user_id = v_firm AND f.voided_at IS NULL AND f.refund_date BETWEEN v_from AND v_to), 0);

  SELECT COALESCE(sum(a.balance), 0), count(*)::int,
         COALESCE(sum(a.balance) FILTER (WHERE a.bucket <> 'current'), 0),
         (count(*) FILTER (WHERE a.bucket <> 'current'))::int
    INTO outstanding, outstanding_count, overdue, overdue_count
  FROM public.ar_aging(p_as_of, v_firm) a;

  SELECT COALESCE(sum(i.amount), 0), count(*)::int INTO draft_amount, draft_count
  FROM public.invoices i WHERE i.user_id = v_firm AND i.status = 'draft';

  SELECT COALESCE(round(sum(r.amount * public.recurring_monthly_factor(r.frequency, r.interval_count, r.interval_unit)), 2), 0),
         count(*)::int
    INTO recurring_monthly, recurring_count
  FROM public.recurring_invoices r
  WHERE r.user_id = v_firm AND r.status = 'active' AND (r.end_date IS NULL OR r.end_date >= p_as_of);
  RETURN NEXT;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Accounts receivable against the ledger
-- -----------------------------------------------------------------------------
-- aging_total + legacy_paid + other_difference = ledger_ar. legacy_paid is
-- invoices marked paid before payments were recorded (still in ledger AR);
-- other_difference is anything else posted to Accounts Receivable, such as a
-- manual journal entry.
CREATE OR REPLACE FUNCTION public.ar_summary(p_as_of DATE DEFAULT CURRENT_DATE, p_firm UUID DEFAULT NULL)
RETURNS TABLE (aging_total NUMERIC, ledger_ar NUMERIC, legacy_paid NUMERIC, legacy_paid_count INTEGER, other_difference NUMERIC)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_firm UUID := public._billing_firm(p_firm);
  v_books UUID;
  v_ar UUID;
BEGIN
  IF NOT public._can_bill(v_firm, 'view') THEN
    RAISE EXCEPTION 'NOT_FOUND: firm not found';
  END IF;
  IF p_as_of IS NULL THEN
    RAISE EXCEPTION 'INVALID_DATE: choose a date';
  END IF;
  SELECT id INTO v_books FROM public.businesses WHERE owner_user_id = v_firm AND is_default;
  SELECT id INTO v_ar FROM public.chart_of_accounts WHERE business_id = v_books AND system_key = 'accounts_receivable';

  SELECT COALESCE(sum(a.balance), 0) INTO aging_total FROM public.ar_aging(p_as_of, v_firm) a;
  SELECT COALESCE(sum(l.debit - l.credit), 0) INTO ledger_ar
  FROM public.ledger_lines l WHERE l.business_id = v_books AND l.account_id = v_ar AND l.entry_date <= p_as_of;
  SELECT COALESCE(sum(l.debit - l.credit), 0), count(DISTINCT i.id)::int INTO legacy_paid, legacy_paid_count
  FROM public.invoices i
  JOIN public.ledger_lines l ON l.source_type = 'invoice' AND l.source_id = i.id AND l.account_id = v_ar
  WHERE i.user_id = v_firm AND i.status = 'paid' AND COALESCE(i.amount_paid, 0) = 0 AND l.entry_date <= p_as_of;
  other_difference := ledger_ar - aging_total - legacy_paid;
  RETURN NEXT;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Client statement (balance forward)
-- -----------------------------------------------------------------------------
-- An opening balance on p_from, then invoices (charges), refunds (charges)
-- and payments (credits) in date order with a running balance. Draft and void
-- invoices and voided payments and refunds are left out, as in the aging, so
-- the closing balance equals the client's total in ar_aging(p_to).
CREATE OR REPLACE FUNCTION public.client_statement(p_client_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (line_no INTEGER, line_date DATE, kind TEXT, reference TEXT, description TEXT,
               charge NUMERIC, credit NUMERIC, balance NUMERIC, invoice_id UUID)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  v_firm UUID;
BEGIN
  SELECT c.user_id INTO v_firm FROM public.clients c WHERE c.id = p_client_id;
  IF v_firm IS NULL OR NOT public._can_bill(v_firm, 'view') THEN
    RAISE EXCEPTION 'NOT_FOUND: client not found';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'INVALID_PERIOD: choose a start date on or before the end date';
  END IF;
  RETURN QUERY
  WITH inv AS (
    SELECT i.* FROM public.invoices i
    WHERE i.user_id = v_firm AND i.client_id = p_client_id AND public._is_receivable(i.status, i.amount_paid)
  ), moves AS (
    SELECT inv.issue_date AS d, 1 AS ord, inv.created_at AS ts, 'invoice'::text AS k, inv.invoice_number AS ref,
           ('Invoice ' || inv.invoice_number || ', due ' || to_char(inv.due_date, 'Mon DD, YYYY')) AS descr,
           inv.amount AS chg, 0::numeric AS cr, inv.id AS inv_id
    FROM inv
    UNION ALL
    SELECT f.refund_date, 2, f.created_at, 'refund', COALESCE(NULLIF(f.reference, ''), inv.invoice_number),
           'Refund on ' || inv.invoice_number, f.amount, 0, inv.id
    FROM public.invoice_refunds f JOIN inv ON inv.id = f.invoice_id WHERE f.voided_at IS NULL
    UNION ALL
    SELECT p.payment_date, 3, p.created_at, 'payment', COALESCE(NULLIF(p.reference, ''), inv.invoice_number),
           'Payment on ' || inv.invoice_number || COALESCE(' (' || NULLIF(p.payment_method, '') || ')', ''),
           0, p.amount, inv.id
    FROM public.invoice_payments p JOIN inv ON inv.id = p.invoice_id WHERE p.voided_at IS NULL
  ), opening AS (
    SELECT COALESCE(sum(chg - cr), 0) AS bal FROM moves WHERE d < p_from
  ), period AS (
    SELECT m.*, row_number() OVER (ORDER BY m.d, m.ord, m.ts, m.ref) AS rn FROM moves m WHERE m.d BETWEEN p_from AND p_to
  )
  SELECT 0, p_from, 'opening'::text, NULL::text, 'Balance forward'::text, NULL::numeric, NULL::numeric, opening.bal, NULL::uuid
  FROM opening
  UNION ALL
  SELECT period.rn::int, period.d, period.k, period.ref, period.descr, period.chg, period.cr,
         opening.bal + sum(period.chg - period.cr) OVER (ORDER BY period.rn), period.inv_id
  FROM period, opening
  ORDER BY 1;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Recurring schedules
-- -----------------------------------------------------------------------------
-- next_run_date is always one of the schedule's billing dates, after the last
-- period invoiced. (Replaces the step E1 check, adding the last rule and the
-- start date on insert.)
CREATE OR REPLACE FUNCTION public.check_recurring_invoice()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_last DATE;
BEGIN
  IF TG_OP = 'UPDATE' THEN NEW.user_id := OLD.user_id; END IF;
  IF NEW.client_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.clients WHERE id = NEW.client_id AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'CROSS_FIRM_REFERENCE: that client does not belong to this firm';
  END IF;
  IF NEW.end_date IS NOT NULL AND NEW.end_date < NEW.start_date THEN
    RAISE EXCEPTION 'INVALID_DATE: the end date is before the start date';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.next_run_date := NEW.start_date;
  ELSE
    SELECT max(period_start) INTO v_last FROM public.recurring_invoice_runs WHERE recurring_invoice_id = NEW.id;
    IF NEW.start_date IS DISTINCT FROM OLD.start_date OR NEW.frequency IS DISTINCT FROM OLD.frequency
       OR NEW.interval_count IS DISTINCT FROM OLD.interval_count OR NEW.interval_unit IS DISTINCT FROM OLD.interval_unit THEN
      NEW.next_run_date := CASE WHEN v_last IS NULL THEN NEW.start_date
        ELSE public.recurring_next_date(NEW.start_date, NEW.frequency, NEW.interval_count, NEW.interval_unit, v_last) END;
    ELSIF NEW.next_run_date IS DISTINCT FROM OLD.next_run_date THEN
      IF NEW.next_run_date IS NULL
         OR NEW.next_run_date <> public.recurring_next_date(NEW.start_date, NEW.frequency, NEW.interval_count,
                                                            NEW.interval_unit, NEW.next_run_date - 1)
         OR NEW.next_run_date <= COALESCE(v_last, NEW.start_date - 1) THEN
        RAISE EXCEPTION 'INVALID_DATE: the next invoice date must be one of the schedule''s dates after the last one invoiced';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Creates or updates a schedule and its lines together. Amounts are worked
-- out here exactly as _save_invoice will when each invoice is generated.
CREATE OR REPLACE FUNCTION public.save_recurring_invoice(p_id UUID, p_data JSONB, p_lines JSONB)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_firm UUID;
  v_old RECORD;
  v_id UUID := p_id;
  v_line JSONB;
  v_qty NUMERIC;
  v_rate NUMERIC;
  v_subtotal NUMERIC := 0;
  v_discount NUMERIC;
  v_tax_rate NUMERIC;
  v_tax NUMERIC;
  v_amount NUMERIC;
  v_freq TEXT;
  v_count INTEGER;
  v_unit TEXT;
  v_start DATE;
  v_end DATE;
  v_due_days INTEGER;
  v_prefix TEXT;
  v_client RECORD;
  v_client_id UUID;
  v_name TEXT;
  v_email TEXT;
  v_n INTEGER := 0;
BEGIN
  IF p_id IS NOT NULL THEN
    SELECT * INTO v_old FROM public.recurring_invoices WHERE id = p_id FOR UPDATE;
    v_firm := v_old.user_id;
  ELSE
    v_firm := COALESCE(NULLIF(p_data->>'firm_id', '')::uuid, public.firm_owner_of(auth.uid()));
  END IF;
  IF v_firm IS NULL OR NOT public._can_bill(v_firm, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: recurring invoice not found';
  END IF;
  IF p_id IS NOT NULL THEN
    IF v_old.status IN ('cancelled', 'completed') THEN
      RAISE EXCEPTION 'SCHEDULE_ENDED: this schedule has ended; create a new one';
    END IF;
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'INVALID_LINE: a recurring invoice needs at least one line';
  END IF;
  IF jsonb_array_length(p_lines) > 200 THEN
    RAISE EXCEPTION 'INVALID_LINE: at most 200 lines';
  END IF;
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    IF NULLIF(trim(v_line->>'description'), '') IS NULL THEN
      RAISE EXCEPTION 'INVALID_LINE: every line needs a description';
    END IF;
    BEGIN
      v_qty := COALESCE(NULLIF(v_line->>'quantity', '')::numeric, 1);
      v_rate := COALESCE(NULLIF(v_line->>'rate', '')::numeric, 0);
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'INVALID_AMOUNT: quantity and rate must be numbers';
    END;
    IF v_qty <= 0 OR v_qty <> round(v_qty, 4) OR v_rate <> round(v_rate, 4) THEN
      RAISE EXCEPTION 'INVALID_AMOUNT: quantity must be above zero; quantity and rate can have at most 4 decimals';
    END IF;
    PERFORM public._check_income_account(v_firm, NULLIF(v_line->>'income_account_id', '')::uuid);
    v_subtotal := v_subtotal + round(v_qty * v_rate, 2);
  END LOOP;

  v_discount := COALESCE(NULLIF(p_data->>'discount', '')::numeric, 0);
  IF v_discount < 0 OR v_discount <> round(v_discount, 2) OR v_discount > v_subtotal THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: the discount must be between 0 and the subtotal';
  END IF;
  v_tax_rate := COALESCE(NULLIF(p_data->>'tax_rate', '')::numeric, 0);
  IF v_tax_rate < 0 OR v_tax_rate > 100 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: the tax rate must be between 0 and 100';
  END IF;
  v_tax := round((v_subtotal - v_discount) * v_tax_rate / 100, 2);
  v_amount := v_subtotal - v_discount + v_tax;
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: the invoice total must be greater than zero';
  END IF;

  v_freq := COALESCE(NULLIF(p_data->>'frequency', ''), 'monthly');
  IF v_freq NOT IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom') THEN
    RAISE EXCEPTION 'INVALID_FREQUENCY: choose weekly, biweekly, monthly, quarterly, yearly or custom';
  END IF;
  v_count := COALESCE(NULLIF(p_data->>'interval_count', '')::int, 1);
  v_unit := CASE WHEN v_freq = 'custom' THEN NULLIF(p_data->>'interval_unit', '') END;
  IF v_freq = 'custom' AND (v_unit IS NULL OR v_unit NOT IN ('day', 'week', 'month', 'year') OR v_count NOT BETWEEN 1 AND 366) THEN
    RAISE EXCEPTION 'INVALID_FREQUENCY: a custom schedule needs every 1 to 366 days, weeks, months or years';
  END IF;
  IF v_freq <> 'custom' THEN v_count := 1; END IF;
  v_start := NULLIF(p_data->>'start_date', '')::date;
  IF v_start IS NULL THEN
    RAISE EXCEPTION 'INVALID_DATE: choose a start date';
  END IF;
  v_end := NULLIF(p_data->>'end_date', '')::date;
  IF v_end IS NOT NULL AND v_end < v_start THEN
    RAISE EXCEPTION 'INVALID_DATE: the end date is before the start date';
  END IF;
  v_due_days := COALESCE(NULLIF(p_data->>'due_days', '')::int, 30);
  IF v_due_days NOT BETWEEN 0 AND 365 THEN
    RAISE EXCEPTION 'INVALID_DATE: invoices must be due 0 to 365 days after they are issued';
  END IF;
  v_prefix := upper(COALESCE(NULLIF(trim(p_data->>'invoice_number_prefix'), ''), 'INV'));
  IF v_prefix !~ '^[A-Z0-9]{1,10}$' THEN
    RAISE EXCEPTION 'INVALID_PREFIX: the number prefix can be 1 to 10 letters or digits';
  END IF;

  IF NULLIF(p_data->>'client_id', '') IS NOT NULL THEN
    SELECT * INTO v_client FROM public.clients WHERE id = (p_data->>'client_id')::uuid AND user_id = v_firm;
    IF v_client.id IS NULL THEN
      RAISE EXCEPTION 'CROSS_FIRM_REFERENCE: that client does not belong to this firm';
    END IF;
    v_client_id := v_client.id;
    v_name := COALESCE(NULLIF(trim(p_data->>'client_name'), ''), NULLIF(trim(v_client.business_name), ''), v_client.client_name);
    v_email := COALESCE(NULLIF(trim(p_data->>'client_email'), ''), v_client.email);
  ELSE
    v_name := NULLIF(trim(p_data->>'client_name'), '');
    v_email := NULLIF(trim(p_data->>'client_email'), '');
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'INVALID_CLIENT: choose a client';
    END IF;
  END IF;
  IF COALESCE((p_data->>'auto_send')::boolean, false) AND v_email IS NULL THEN
    RAISE EXCEPTION 'INVALID_EMAIL: automatic sending needs the client''s email address';
  END IF;

  IF v_id IS NULL THEN
    INSERT INTO public.recurring_invoices
      (user_id, client_id, client_name, client_email, invoice_number_prefix, frequency, interval_count, interval_unit,
       start_date, next_run_date, end_date, status, notes, terms, due_days, discount, tax_rate, tax_name,
       subtotal, tax, amount, auto_send)
    VALUES
      (v_firm, v_client_id, v_name, v_email, v_prefix, v_freq, v_count, v_unit,
       v_start, v_start, v_end, 'active', NULLIF(p_data->>'notes', ''), NULLIF(p_data->>'terms', ''), v_due_days,
       v_discount, v_tax_rate, NULLIF(p_data->>'tax_name', ''), v_subtotal, v_tax, v_amount,
       COALESCE((p_data->>'auto_send')::boolean, false))
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.recurring_invoices SET
      client_id = v_client_id, client_name = v_name, client_email = v_email, invoice_number_prefix = v_prefix,
      frequency = v_freq, interval_count = v_count, interval_unit = v_unit, start_date = v_start, end_date = v_end,
      notes = NULLIF(p_data->>'notes', ''), terms = NULLIF(p_data->>'terms', ''), due_days = v_due_days,
      discount = v_discount, tax_rate = v_tax_rate, tax_name = NULLIF(p_data->>'tax_name', ''),
      subtotal = v_subtotal, tax = v_tax, amount = v_amount,
      auto_send = COALESCE((p_data->>'auto_send')::boolean, false), updated_at = now()
    WHERE id = v_id;
    DELETE FROM public.recurring_invoice_line_items WHERE recurring_invoice_id = v_id;
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_n := v_n + 1;
    INSERT INTO public.recurring_invoice_line_items (recurring_invoice_id, description, quantity, rate, income_account_id, position)
    VALUES (v_id, trim(v_line->>'description'), COALESCE(NULLIF(v_line->>'quantity', '')::numeric, 1),
            COALESCE(NULLIF(v_line->>'rate', '')::numeric, 0), NULLIF(v_line->>'income_account_id', '')::uuid, v_n);
  END LOOP;

  PERFORM public._audit(public.ensure_default_business(v_firm),
    CASE WHEN p_id IS NULL THEN 'recurring_invoice_created' ELSE 'recurring_invoice_updated' END,
    'recurring_invoice', v_id,
    jsonb_build_object('client', v_name, 'amount', v_amount, 'frequency', v_freq, 'start_date', v_start));
  RETURN v_id;
END;
$$;

-- Pause, resume or cancel. Resuming with p_skip_missed moves the next
-- invoice to the first billing date from today, so the periods missed while
-- paused are not billed; without it they are billed on the next run.
CREATE OR REPLACE FUNCTION public.set_recurring_status(p_id UUID, p_status TEXT, p_skip_missed BOOLEAN DEFAULT true)
RETURNS DATE LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r RECORD;
  v_next DATE;
BEGIN
  SELECT * INTO r FROM public.recurring_invoices WHERE id = p_id FOR UPDATE;
  IF r.id IS NULL OR NOT public._can_bill(r.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: recurring invoice not found';
  END IF;
  IF p_status NOT IN ('active', 'paused', 'cancelled') THEN
    RAISE EXCEPTION 'INVALID_STATUS: choose active, paused or cancelled';
  END IF;
  IF r.status IN ('cancelled', 'completed') THEN
    RAISE EXCEPTION 'SCHEDULE_ENDED: this schedule has ended; create a new one';
  END IF;
  IF r.status = p_status THEN
    RETURN r.next_run_date;
  END IF;
  v_next := r.next_run_date;
  IF p_status = 'active' AND COALESCE(p_skip_missed, true) AND r.next_run_date < CURRENT_DATE THEN
    v_next := public.recurring_next_date(r.start_date, r.frequency, r.interval_count, r.interval_unit, CURRENT_DATE - 1);
  END IF;
  UPDATE public.recurring_invoices
  SET status = CASE WHEN p_status = 'active' AND end_date IS NOT NULL AND v_next > end_date THEN 'completed' ELSE p_status END,
      next_run_date = v_next, updated_at = now()
  WHERE id = p_id;
  PERFORM public._audit(public.ensure_default_business(r.user_id),
    CASE p_status WHEN 'active' THEN 'recurring_invoice_resumed' WHEN 'paused' THEN 'recurring_invoice_paused'
                  ELSE 'recurring_invoice_cancelled' END,
    'recurring_invoice', p_id,
    jsonb_build_object('from', r.status, 'next_run_date', v_next,
                       'skipped_from', CASE WHEN v_next <> r.next_run_date THEN r.next_run_date END));
  RETURN v_next;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Billing arrangements
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_client_subscription()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN NEW.user_id := OLD.user_id; END IF;
  IF NEW.client_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.clients WHERE id = NEW.client_id AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'CROSS_FIRM_REFERENCE: that client does not belong to this firm';
  END IF;
  IF NEW.service_package_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.service_packages WHERE id = NEW.service_package_id AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'CROSS_FIRM_REFERENCE: that service package does not belong to this firm';
  END IF;
  IF NEW.recurring_invoice_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.recurring_invoices WHERE id = NEW.recurring_invoice_id AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'CROSS_FIRM_REFERENCE: that recurring invoice does not belong to this firm';
  END IF;
  IF COALESCE(NEW.price, 0) < 0 OR COALESCE(NEW.hourly_rate, 0) < 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: amounts cannot be negative';
  END IF;
  IF NEW.billing_type = 'hourly' AND COALESCE(NEW.hourly_rate, 0) <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: an hourly arrangement needs an hourly rate';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DO $$
BEGIN
  IF to_regclass('public.client_subscriptions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS check_client_subscription ON public.client_subscriptions;
    CREATE TRIGGER check_client_subscription BEFORE INSERT OR UPDATE ON public.client_subscriptions
      FOR EACH ROW EXECUTE FUNCTION public.check_client_subscription();
  END IF;
END $$;

-- Pauses, resumes or cancels an arrangement and its recurring invoice
-- together.
CREATE OR REPLACE FUNCTION public.set_arrangement_status(p_id UUID, p_status TEXT, p_skip_missed BOOLEAN DEFAULT true)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s RECORD;
  v_rec RECORD;
BEGIN
  SELECT * INTO s FROM public.client_subscriptions WHERE id = p_id FOR UPDATE;
  IF s.id IS NULL OR NOT public._can_bill(s.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: billing arrangement not found';
  END IF;
  IF p_status NOT IN ('active', 'paused', 'cancelled') THEN
    RAISE EXCEPTION 'INVALID_STATUS: choose active, paused or cancelled';
  END IF;
  IF s.status = 'cancelled' AND p_status <> 'cancelled' THEN
    RAISE EXCEPTION 'ARRANGEMENT_ENDED: this arrangement was cancelled; add a new one';
  END IF;
  UPDATE public.client_subscriptions SET status = p_status WHERE id = p_id;
  SELECT * INTO v_rec FROM public.recurring_invoices WHERE id = s.recurring_invoice_id;
  IF v_rec.id IS NOT NULL AND v_rec.status IN ('active', 'paused') AND v_rec.status <> p_status THEN
    PERFORM public.set_recurring_status(v_rec.id, p_status, p_skip_missed);
  END IF;
  PERFORM public._audit(public.ensure_default_business(s.user_id), 'arrangement_status_changed', 'client_subscription', p_id,
    jsonb_build_object('from', s.status, 'to', p_status));
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. Privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._billing_firm(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.invoice_dashboard(DATE, DATE, DATE, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ar_summary(DATE, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.client_statement(UUID, DATE, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.save_recurring_invoice(UUID, JSONB, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_recurring_status(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_arrangement_status(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.invoice_dashboard(DATE, DATE, DATE, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.ar_summary(DATE, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.client_statement(UUID, DATE, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.save_recurring_invoice(UUID, JSONB, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_recurring_status(UUID, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_arrangement_status(UUID, TEXT, BOOLEAN) TO authenticated;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname IN ('invoice_dashboard', 'ar_summary', 'client_statement', 'save_recurring_invoice',
                     'set_recurring_status', 'set_arrangement_status', 'recurring_monthly_factor')) AS billing_screen_functions,
  (SELECT count(*) FROM pg_trigger WHERE tgname = 'check_client_subscription' AND NOT tgisinternal)  AS arrangement_check,
  (SELECT count(*) FROM pg_trigger WHERE tgname = 'b_check_recurring_invoice' AND NOT tgisinternal)  AS recurring_check,
  (SELECT count(*) FROM public.recurring_invoices
   WHERE status NOT IN ('active', 'paused', 'completed', 'cancelled'))                               AS odd_schedule_statuses,
  (SELECT count(*) FROM (SELECT journal_entry_id FROM public.journal_entry_lines
                         GROUP BY 1 HAVING sum(debit) <> sum(credit)) u)                              AS unbalanced_entries;
