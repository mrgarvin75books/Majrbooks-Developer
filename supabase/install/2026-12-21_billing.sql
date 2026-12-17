-- =============================================================================
-- ONE-TIME INSTALL for production: accounting step E, part 1 (invoicing and
-- billing on the ledger). Paste the whole file into the SQL Editor and run it
-- once, after 2026-12-20_bank_reconciliation.sql. Same content as
-- supabase/migrations/20261221100000_billing.sql, in one transaction: if
-- anything fails, nothing is saved.
--
-- What it changes in existing data (no journal entries are posted or voided):
--   * invoice statuses: pending/overdue -> sent or partially_paid,
--     cancelled -> void (overdue is now worked out from the due date);
--   * invoices and recurring invoices are linked to a client where the email
--     or name matches exactly one of the firm's clients.
-- If two invoices of one firm share a number it stops with
-- DUPLICATE_INVOICE_NUMBERS and lists them: renumber one of each, run again.
--
-- The check at the end should show billing_functions = 14, new_tables = 3,
-- old_statuses = 0, duplicate_numbers = 0, unbalanced_entries = 0.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Accounting step E (part 1): invoicing and billing on the ledger
--
-- The firm bills its bookkeeping clients from its own books (the firm's
-- default business). This migration:
--
--   * links invoices and recurring invoices to the firm's clients (client_id),
--     backfilled only where name or email matches exactly one client;
--   * makes invoice numbers unique per firm and hands out the next number
--     when none is given (INV-00001, ...);
--   * uses the brief's statuses: draft, sent, partially_paid, paid, void.
--     "Overdue" is worked out when read (due date passed, balance left), so it
--     no longer depends on a scheduled job. Old values written by older
--     screens (pending, overdue, cancelled) are translated on the way in;
--   * adds a discount and an income account per line. An invoice posts
--     Dr Accounts Receivable / Cr each line's income account (the discount
--     spread across them) / Cr Sales Tax Payable;
--   * saves an invoice and its lines in one transaction (save_invoice), so the
--     ledger is posted once, with the final figures;
--   * payments get a reference and the account the money went into (a bank
--     account or Undeposited Funds); they are voided, never deleted. Refunds
--     (invoice_refunds) post Dr Accounts Receivable / Cr bank and reopen the
--     balance;
--   * recurring invoices: biweekly and custom schedules, last run date, and a
--     run log with UNIQUE (recurring invoice, period) so a billing period can
--     never be invoiced twice, however often or concurrently generation runs;
--   * service packages and billing arrangements (fixed monthly, hourly,
--     package) per client;
--   * accounts receivable aging and invoice history.
--
-- Existing data: invoices keep their journal entries; nothing is re-posted.
-- Statuses are translated (pending/overdue -> sent or partially_paid,
-- cancelled -> void). If two invoices of one firm share a number the
-- migration stops and lists them, so they can be renumbered first.
-- =============================================================================

DO $$
BEGIN
  IF to_regclass('public.coa_report_groups') IS NULL
     OR to_regprocedure('public._post_entry(uuid,date,text,text,jsonb,text,uuid,text,boolean,uuid)') IS NULL
     OR to_regprocedure('public.ensure_default_business(uuid)') IS NULL
     OR to_regprocedure('public.firm_ids_with(text,text)') IS NULL THEN
    RAISE EXCEPTION 'billing: install 20261217100000_client_books.sql first';
  END IF;
END $$;

-- Duplicate invoice numbers must be fixed by a person before numbers can be
-- made unique.
DO $$
DECLARE v_list TEXT;
BEGIN
  SELECT string_agg(format('%s (%s invoices)', invoice_number, n), ', ')
    INTO v_list
  FROM (SELECT invoice_number, count(*) AS n FROM public.invoices
        GROUP BY user_id, invoice_number HAVING count(*) > 1
        ORDER BY invoice_number LIMIT 25) d;
  IF v_list IS NOT NULL THEN
    RAISE EXCEPTION 'DUPLICATE_INVOICE_NUMBERS: these invoice numbers are used more than once in the same firm: %. Give each a different number, then run this again.', v_list;
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Columns and tables
-- -----------------------------------------------------------------------------
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES public.clients(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS created_by UUID,
  ADD COLUMN IF NOT EXISTS recurring_invoice_id UUID REFERENCES public.recurring_invoices(id) ON DELETE SET NULL;
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_discount_check;
ALTER TABLE public.invoices ADD CONSTRAINT invoices_discount_check CHECK (discount >= 0 AND discount = round(discount, 2));
CREATE INDEX IF NOT EXISTS invoices_client_id_idx ON public.invoices (client_id);
CREATE INDEX IF NOT EXISTS invoices_user_due_idx ON public.invoices (user_id, due_date);

ALTER TABLE public.invoice_line_items
  ADD COLUMN IF NOT EXISTS income_account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS service_package_id UUID,
  ADD COLUMN IF NOT EXISTS position INTEGER;

ALTER TABLE public.invoice_payments
  ADD COLUMN IF NOT EXISTS reference TEXT,
  ADD COLUMN IF NOT EXISTS deposit_account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS voided_by UUID,
  ADD COLUMN IF NOT EXISTS created_by UUID;

ALTER TABLE public.recurring_invoices
  ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES public.clients(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS interval_count INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS interval_unit TEXT,
  ADD COLUMN IF NOT EXISTS last_run_date DATE,
  ADD COLUMN IF NOT EXISTS due_days INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_rate NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_name TEXT,
  ADD COLUMN IF NOT EXISTS service_package_id UUID;
ALTER TABLE public.recurring_invoices DROP CONSTRAINT IF EXISTS recurring_invoices_frequency_check;
ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_frequency_check
  CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom'));
ALTER TABLE public.recurring_invoices DROP CONSTRAINT IF EXISTS recurring_invoices_custom_check;
ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_custom_check CHECK (
  interval_count BETWEEN 1 AND 366
  AND (interval_unit IS NULL OR interval_unit IN ('day', 'week', 'month', 'year'))
  AND (frequency <> 'custom' OR interval_unit IS NOT NULL)
  AND due_days BETWEEN 0 AND 365
  AND discount >= 0 AND tax_rate >= 0 AND tax_rate <= 100);

ALTER TABLE public.recurring_invoice_line_items
  ADD COLUMN IF NOT EXISTS income_account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS position INTEGER;

-- One row per billing period invoiced: the database refuses a second.
CREATE TABLE IF NOT EXISTS public.recurring_invoice_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recurring_invoice_id UUID NOT NULL REFERENCES public.recurring_invoices(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  period_start DATE NOT NULL,
  invoice_id UUID REFERENCES public.invoices(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recurring_invoice_runs_period_key UNIQUE (recurring_invoice_id, period_start)
);
CREATE INDEX IF NOT EXISTS recurring_invoice_runs_user_idx ON public.recurring_invoice_runs (user_id);

CREATE TABLE IF NOT EXISTS public.invoice_refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE RESTRICT,
  payment_id UUID REFERENCES public.invoice_payments(id) ON DELETE RESTRICT,
  user_id UUID NOT NULL,
  refund_date DATE NOT NULL,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  account_id UUID NOT NULL REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  method TEXT,
  reference TEXT,
  notes TEXT,
  voided_at TIMESTAMPTZ,
  void_reason TEXT,
  voided_by UUID,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invoice_refunds_invoice_idx ON public.invoice_refunds (invoice_id);

CREATE TABLE IF NOT EXISTS public.service_packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  description TEXT,
  billing_type TEXT NOT NULL DEFAULT 'fixed' CHECK (billing_type IN ('fixed', 'hourly', 'package')),
  price NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  hourly_rate NUMERIC(12,2) CHECK (hourly_rate IS NULL OR hourly_rate >= 0),
  billing_cycle TEXT NOT NULL DEFAULT 'monthly'
    CHECK (billing_cycle IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'one_time')),
  income_account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS service_packages_name_per_firm ON public.service_packages (user_id, lower(trim(name)));

DO $$
BEGIN
  IF to_regclass('public.client_subscriptions') IS NOT NULL THEN
    ALTER TABLE public.client_subscriptions
      ADD COLUMN IF NOT EXISTS service_package_id UUID REFERENCES public.service_packages(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS billing_type TEXT NOT NULL DEFAULT 'fixed',
      ADD COLUMN IF NOT EXISTS hourly_rate NUMERIC(12,2),
      ADD COLUMN IF NOT EXISTS description TEXT,
      ADD COLUMN IF NOT EXISTS recurring_invoice_id UUID REFERENCES public.recurring_invoices(id) ON DELETE SET NULL;
    ALTER TABLE public.client_subscriptions DROP CONSTRAINT IF EXISTS client_subscriptions_billing_type_check;
    ALTER TABLE public.client_subscriptions ADD CONSTRAINT client_subscriptions_billing_type_check
      CHECK (billing_type IN ('fixed', 'hourly', 'package'));
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Helpers
-- -----------------------------------------------------------------------------

-- The caller may view / edit / delete the firm's invoices: the firm's main
-- account, or staff with that Invoices permission.
CREATE OR REPLACE FUNCTION public._can_bill(p_firm UUID, p_action TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NOT NULL AND p_firm IS NOT NULL AND (
    p_firm = auth.uid() OR p_firm IN (SELECT public.firm_ids_with('invoices', p_action)));
$$;

-- What the screens show. Overdue is never stored.
CREATE OR REPLACE FUNCTION public.invoice_display_status(
  p_status TEXT, p_due_date DATE, p_amount NUMERIC, p_amount_paid NUMERIC, p_as_of DATE DEFAULT CURRENT_DATE)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_status IN ('draft', 'void', 'cancelled') THEN CASE WHEN p_status = 'cancelled' THEN 'void' ELSE p_status END
    WHEN COALESCE(p_amount, 0) - COALESCE(p_amount_paid, 0) <= 0 AND COALESCE(p_amount, 0) > 0 THEN 'paid'
    WHEN p_status = 'paid' AND COALESCE(p_amount_paid, 0) = 0 THEN 'paid'   -- marked paid before payments were recorded
    WHEN p_due_date < p_as_of THEN 'overdue'
    WHEN COALESCE(p_amount_paid, 0) > 0 THEN 'partially_paid'
    ELSE 'sent'
  END;
$$;

-- Next free number for the firm, from the firm books' sequence.
CREATE OR REPLACE FUNCTION public._next_invoice_number(p_firm UUID, p_prefix TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_business UUID := public.ensure_default_business(p_firm);
  v_prefix TEXT := COALESCE(NULLIF(trim(p_prefix), ''), 'INV');
  v_num TEXT;
  v_i INTEGER := 0;
BEGIN
  LOOP
    v_num := v_prefix || '-' || lpad(public._next_sequence(v_business, 'invoice')::text, 5, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.invoices WHERE user_id = p_firm AND invoice_number = v_num);
    v_i := v_i + 1;
    IF v_i > 10000 THEN RAISE EXCEPTION 'could not find a free invoice number'; END IF;
  END LOOP;
  RETURN v_num;
END;
$$;

-- Income account check: an active income account of the firm's books.
CREATE OR REPLACE FUNCTION public._check_income_account(p_firm UUID, p_account UUID)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_account IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.chart_of_accounts a
                 WHERE a.id = p_account AND a.business_id = public.ensure_default_business(p_firm)
                   AND a.account_class = 'income' AND a.is_active AND a.archived_at IS NULL) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: choose an active income account of the firm''s books';
  END IF;
END;
$$;

-- Where received money can go: a bank / cash account of the firm's books, or
-- Undeposited Funds.
CREATE OR REPLACE FUNCTION public._money_account(p_firm UUID, p_account UUID)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_business UUID := public.ensure_default_business(p_firm);
BEGIN
  IF p_account IS NULL THEN
    RETURN public._system_account(v_business, 'undeposited_funds');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.chart_of_accounts a
                 WHERE a.id = p_account AND a.business_id = v_business AND a.is_active AND a.archived_at IS NULL
                   AND (a.is_bank_account OR a.system_key = 'undeposited_funds')) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: choose a bank account of the firm''s books, or Undeposited Funds';
  END IF;
  RETURN p_account;
END;
$$;

-- Payments minus refunds, ignoring voided ones.
CREATE OR REPLACE FUNCTION public._invoice_net_paid(p_invoice_id UUID)
RETURNS NUMERIC LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE((SELECT sum(amount) FROM public.invoice_payments WHERE invoice_id = p_invoice_id AND voided_at IS NULL), 0)
       - COALESCE((SELECT sum(amount) FROM public.invoice_refunds WHERE invoice_id = p_invoice_id AND voided_at IS NULL), 0);
$$;

-- Is this write coming from the API (the browser), rather than from one of
-- the definer functions? Only meaningful in SECURITY INVOKER triggers.
CREATE OR REPLACE FUNCTION public._is_api_write()
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT current_user IN ('authenticated', 'anon');
$$;

-- -----------------------------------------------------------------------------
-- 3. Invoice rules (before write)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._invoice_client(p_client UUID, p_firm UUID)
RETURNS TABLE (client_name TEXT, email TEXT) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN QUERY SELECT COALESCE(NULLIF(trim(c.business_name), ''), c.client_name), c.email
  FROM public.clients c WHERE c.id = p_client AND c.user_id = p_firm;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CROSS_FIRM_REFERENCE: that client does not belong to this firm';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public._invoice_number_taken(p_firm UUID, p_number TEXT, p_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.invoices WHERE user_id = p_firm AND invoice_number = p_number AND id <> p_id);
$$;

-- Only drafts can be deleted from the app; anything sent is in the books and
-- is voided instead. Runs as the caller, to tell app writes from internal ones.
CREATE OR REPLACE FUNCTION public.guard_invoice_delete()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public._is_api_write() AND OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'INVOICE_POSTED: invoice % is in the books; void it instead of deleting it', OLD.invoice_number;
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.normalize_invoice()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_req TEXT;
  v_paid NUMERIC;
  v_derived TEXT;
  c RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.user_id := OLD.user_id;
    IF OLD.status = 'void' AND NEW.status IS DISTINCT FROM 'void' THEN
      RAISE EXCEPTION 'INVOICE_VOID: invoice % is void and cannot be reopened; duplicate it instead', OLD.invoice_number;
    END IF;
  END IF;

  -- Number: blank means "give me the next one".
  NEW.invoice_number := NULLIF(trim(COALESCE(NEW.invoice_number, '')), '');
  IF NEW.invoice_number IS NULL THEN
    NEW.invoice_number := public._next_invoice_number(NEW.user_id, NULL);
  ELSIF (TG_OP = 'INSERT' OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number)
        AND public._invoice_number_taken(NEW.user_id, NEW.invoice_number, NEW.id) THEN
    RAISE EXCEPTION 'DUPLICATE_NUMBER: invoice number % is already used', NEW.invoice_number;
  END IF;

  -- Client: must be one of the firm's clients; fills in name and email.
  IF NEW.client_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.client_id IS DISTINCT FROM OLD.client_id
                                    OR NULLIF(trim(NEW.client_name), '') IS NULL) THEN
    SELECT * INTO c FROM public._invoice_client(NEW.client_id, NEW.user_id);
    IF NULLIF(trim(COALESCE(NEW.client_name, '')), '') IS NULL OR (TG_OP = 'UPDATE' AND NEW.client_id IS DISTINCT FROM OLD.client_id) THEN
      NEW.client_name := c.client_name;
    END IF;
    IF NULLIF(trim(COALESCE(NEW.client_email, '')), '') IS NULL THEN
      NEW.client_email := c.email;
    END IF;
  END IF;

  -- Status: old words from older screens are translated.
  v_req := CASE NEW.status WHEN 'pending' THEN 'sent' WHEN 'overdue' THEN 'sent' WHEN 'cancelled' THEN 'void'
                           ELSE COALESCE(NEW.status, 'draft') END;
  v_paid := COALESCE(NEW.amount_paid, 0);

  IF v_req = 'void' THEN
    IF TG_OP = 'UPDATE' AND OLD.status <> 'void' THEN
      IF v_paid > 0 THEN
        RAISE EXCEPTION 'INVOICE_HAS_PAYMENTS: void or refund the payments on invoice % before voiding it', NEW.invoice_number;
      END IF;
      NEW.voided_at := COALESCE(NEW.voided_at, now());
    ELSIF TG_OP = 'INSERT' THEN
      NEW.voided_at := COALESCE(NEW.voided_at, now());
    END IF;
    NEW.status := 'void';
  ELSIF v_req = 'draft' AND v_paid = 0 THEN
    NEW.status := 'draft';
  ELSIF v_req IN ('draft', 'sent', 'partially_paid', 'paid') THEN
    -- Marked paid before payments were recorded (older data): left alone
    -- unless the amounts change.
    IF TG_OP = 'UPDATE' AND OLD.status = 'paid' AND v_req = 'paid'
       AND NEW.amount = OLD.amount AND COALESCE(OLD.amount_paid, 0) = v_paid AND v_paid < NEW.amount THEN
      NEW.status := 'paid';
    ELSE
      v_derived := CASE WHEN NEW.amount > 0 AND v_paid >= NEW.amount THEN 'paid'
                        WHEN v_paid > 0 THEN 'partially_paid'
                        ELSE 'sent' END;
      IF v_req = 'paid' AND v_derived <> 'paid' AND (TG_OP = 'INSERT' OR OLD.status <> 'paid') THEN
        RAISE EXCEPTION 'PAYMENT_REQUIRED: record a payment to mark invoice % paid', NEW.invoice_number;
      END IF;
      NEW.status := v_derived;
    END IF;
  ELSE
    RAISE EXCEPTION 'INVALID_STATUS: % is not an invoice status', NEW.status;
  END IF;

  IF NEW.status <> 'draft' AND NEW.sent_at IS NULL AND NEW.status <> 'void' THEN
    NEW.sent_at := now();
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := COALESCE(NEW.created_by, auth.uid());
  END IF;
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Posting: the invoice's entry is kept in step with the invoice
-- -----------------------------------------------------------------------------
-- The lines the invoice should have in the ledger (account, debit, credit).
CREATE OR REPLACE FUNCTION public._invoice_entry_lines(p_invoice_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inv RECORD;
  v_business UUID;
  v_total NUMERIC;
  v_tax NUMERIC;
  v_revenue NUMERIC;
  v_base NUMERIC;
  v_left NUMERIC;
  v_alloc NUMERIC;
  v_lines JSONB;
  g RECORD;
  v_n INTEGER;
  v_i INTEGER := 0;
BEGIN
  SELECT * INTO inv FROM public.invoices WHERE id = p_invoice_id;
  IF inv.id IS NULL OR inv.status IN ('draft', 'void', 'cancelled') OR COALESCE(inv.amount, 0) <= 0 THEN
    RETURN NULL;
  END IF;
  v_business := public.ensure_default_business(inv.user_id);
  v_total := round(inv.amount, 2);
  v_tax := LEAST(GREATEST(round(COALESCE(inv.tax, 0), 2), 0), v_total);
  v_revenue := v_total - v_tax;

  v_lines := jsonb_build_array(jsonb_build_object(
    'account_id', public._system_account(v_business, 'accounts_receivable'),
    'debit', v_total, 'credit', 0, 'description', 'Invoice to ' || inv.client_name));

  -- Revenue split by income account in proportion to the line amounts (this
  -- spreads any discount); the last share takes the rounding.
  SELECT count(*), COALESCE(sum(amt), 0) INTO v_n, v_base FROM (
    SELECT COALESCE(l.income_account_id, public._system_account(v_business, 'sales')) AS acct,
           sum(round(l.quantity * l.rate, 2)) AS amt
    FROM public.invoice_line_items l WHERE l.invoice_id = p_invoice_id GROUP BY 1) s;

  IF v_n = 0 OR v_base = 0 THEN
    IF v_revenue <> 0 THEN
      v_lines := v_lines || jsonb_build_object('account_id', public._system_account(v_business, 'sales'),
        'debit', greatest(-v_revenue, 0), 'credit', greatest(v_revenue, 0), 'description', 'Sales');
    END IF;
  ELSE
    v_left := v_revenue;
    FOR g IN
      SELECT acct, amt FROM (
        SELECT COALESCE(l.income_account_id, public._system_account(v_business, 'sales')) AS acct,
               sum(round(l.quantity * l.rate, 2)) AS amt
        FROM public.invoice_line_items l WHERE l.invoice_id = p_invoice_id GROUP BY 1) s
      ORDER BY abs(amt), acct
    LOOP
      v_i := v_i + 1;
      v_alloc := CASE WHEN v_i = v_n THEN v_left ELSE round(v_revenue * g.amt / v_base, 2) END;
      v_left := v_left - v_alloc;
      IF v_alloc <> 0 THEN
        v_lines := v_lines || jsonb_build_object('account_id', g.acct,
          'debit', greatest(-v_alloc, 0), 'credit', greatest(v_alloc, 0), 'description', 'Services');
      END IF;
    END LOOP;
  END IF;

  IF v_tax > 0 THEN
    v_lines := v_lines || jsonb_build_object('account_id', public._system_account(v_business, 'sales_tax_payable'),
      'debit', 0, 'credit', v_tax, 'description', 'Sales tax');
  END IF;
  RETURN v_lines;
END;
$$;

-- Same as the live entry? (amounts per account, ignoring descriptions)
CREATE OR REPLACE FUNCTION public._entry_matches(p_entry UUID, p_lines JSONB)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH want AS (
    SELECT (x->>'account_id')::uuid AS acct, sum((x->>'debit')::numeric - (x->>'credit')::numeric) AS net
    FROM jsonb_array_elements(p_lines) x GROUP BY 1),
  have AS (
    SELECT account_id AS acct, sum(debit - credit) AS net
    FROM public.journal_entry_lines WHERE journal_entry_id = p_entry GROUP BY 1)
  SELECT NOT EXISTS (
    SELECT 1 FROM want FULL JOIN have USING (acct)
    WHERE COALESCE(want.net, 0) <> COALESCE(have.net, 0));
$$;

-- Brings the invoice's ledger entry in line with the invoice: posts, voids,
-- or voids and re-posts. Does nothing when they already agree.
CREATE OR REPLACE FUNCTION public._sync_invoice_entry(p_invoice_id UUID, p_date_changed BOOLEAN DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inv RECORD;
  v_live UUID;
  v_lines JSONB;
  v_business UUID;
  v_date DATE;
BEGIN
  SELECT * INTO inv FROM public.invoices WHERE id = p_invoice_id;
  v_live := public._live_source_entry('invoice', p_invoice_id);
  IF inv.id IS NULL THEN
    IF v_live IS NOT NULL THEN
      PERFORM public._void_entry(v_live, 'Invoice deleted', CURRENT_DATE);
    END IF;
    RETURN;
  END IF;
  v_lines := public._invoice_entry_lines(p_invoice_id);

  IF v_live IS NOT NULL THEN
    IF v_lines IS NOT NULL AND NOT p_date_changed AND public._entry_matches(v_live, v_lines) THEN
      RETURN;
    END IF;
    PERFORM public._void_entry(v_live,
      CASE WHEN v_lines IS NULL THEN 'Invoice ' || inv.invoice_number || ' ' || inv.status
           ELSE 'Invoice ' || inv.invoice_number || ' changed' END,
      CURRENT_DATE);
  END IF;

  IF v_lines IS NOT NULL AND jsonb_array_length(v_lines) >= 2 THEN
    v_business := public.ensure_default_business(inv.user_id);
    -- Posting into a closed period is not allowed; such invoices post on the
    -- first open day.
    v_date := GREATEST(COALESCE(inv.issue_date, CURRENT_DATE),
                       COALESCE((SELECT lock_date + 1 FROM public.businesses WHERE id = v_business), '-infinity'::date));
    PERFORM public._post_entry(v_business, v_date,
      'Invoice ' || inv.invoice_number || ' - ' || inv.client_name,
      inv.invoice_number, v_lines, 'invoice', inv.id);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.generate_invoice_journal_entry()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_business UUID;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public._sync_invoice_entry(OLD.id);
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND COALESCE(NEW.amount_paid, 0) > 0 AND NEW.amount < NEW.amount_paid THEN
    RAISE EXCEPTION 'INVOICE_HAS_PAYMENTS: invoice % cannot be less than the % already paid', NEW.invoice_number, NEW.amount_paid;
  END IF;
  -- save_invoice() posts once, after the lines are written.
  IF current_setting('majr.saving_invoice', true) IS DISTINCT FROM NEW.id::text THEN
    PERFORM public._sync_invoice_entry(NEW.id,
      TG_OP = 'UPDATE' AND NEW.issue_date IS DISTINCT FROM OLD.issue_date);
  END IF;

  v_business := public.ensure_default_business(NEW.user_id);
  IF TG_OP = 'INSERT' THEN
    PERFORM public._audit(v_business, 'invoice_created', 'invoice', NEW.id,
      jsonb_build_object('invoice_number', NEW.invoice_number, 'status', NEW.status, 'amount', NEW.amount, 'client_id', NEW.client_id));
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    PERFORM public._audit(v_business, 'invoice_status_changed', 'invoice', NEW.id,
      jsonb_build_object('invoice_number', NEW.invoice_number, 'from', OLD.status, 'to', NEW.status,
                         'amount_paid', NEW.amount_paid, 'reason', NEW.void_reason));
  ELSIF NEW.amount IS DISTINCT FROM OLD.amount OR NEW.issue_date IS DISTINCT FROM OLD.issue_date
        OR NEW.due_date IS DISTINCT FROM OLD.due_date OR NEW.client_id IS DISTINCT FROM OLD.client_id
        OR NEW.discount IS DISTINCT FROM OLD.discount OR NEW.tax IS DISTINCT FROM OLD.tax THEN
    PERFORM public._audit(v_business, 'invoice_updated', 'invoice', NEW.id,
      jsonb_build_object('invoice_number', NEW.invoice_number,
        'from', jsonb_build_object('amount', OLD.amount, 'issue_date', OLD.issue_date, 'due_date', OLD.due_date, 'discount', OLD.discount),
        'to', jsonb_build_object('amount', NEW.amount, 'issue_date', NEW.issue_date, 'due_date', NEW.due_date, 'discount', NEW.discount)));
  END IF;
  RETURN NEW;
END;
$$;

-- Line items written directly (older screens) re-sync a posted invoice.
CREATE OR REPLACE FUNCTION public.sync_invoice_from_lines()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id UUID := COALESCE(NEW.invoice_id, OLD.invoice_id);
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.income_account_id IS NOT NULL THEN
    PERFORM public._check_income_account((SELECT user_id FROM public.invoices WHERE id = NEW.invoice_id), NEW.income_account_id);
  END IF;
  IF current_setting('majr.saving_invoice', true) IS DISTINCT FROM v_id::text THEN
    PERFORM public._sync_invoice_entry(v_id);
    IF TG_OP = 'UPDATE' AND OLD.invoice_id <> NEW.invoice_id THEN
      PERFORM public._sync_invoice_entry(OLD.invoice_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS a_guard_invoice_delete ON public.invoices;
CREATE TRIGGER a_guard_invoice_delete
  BEFORE DELETE ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.guard_invoice_delete();
DROP TRIGGER IF EXISTS a_normalize_invoice ON public.invoices;
CREATE TRIGGER a_normalize_invoice
  BEFORE INSERT OR UPDATE ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.normalize_invoice();
DROP TRIGGER IF EXISTS invoice_journal_entry_trigger ON public.invoices;
CREATE TRIGGER invoice_journal_entry_trigger
  AFTER INSERT OR UPDATE OR DELETE ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.generate_invoice_journal_entry();
DROP TRIGGER IF EXISTS invoice_lines_sync_entry ON public.invoice_line_items;
CREATE TRIGGER invoice_lines_sync_entry
  AFTER INSERT OR UPDATE OR DELETE ON public.invoice_line_items
  FOR EACH ROW EXECUTE FUNCTION public.sync_invoice_from_lines();

-- -----------------------------------------------------------------------------
-- 5. Payments and refunds
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._recalculate_invoice_paid(p_invoice_id UUID)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  -- The status follows from amount_paid (normalize_invoice).
  -- A draft that receives a payment is finalized.
  UPDATE public.invoices i
  SET amount_paid = n.net,
      status = CASE WHEN i.status IN ('draft', 'void') AND n.net = 0 THEN i.status ELSE 'sent' END,
      updated_at = now()
  FROM (SELECT public._invoice_net_paid(p_invoice_id) AS net) n
  WHERE i.id = p_invoice_id AND COALESCE(i.amount_paid, 0) <> n.net;
$$;

CREATE OR REPLACE FUNCTION public.enforce_invoice_payment_integrity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_invoice RECORD;
  v_open NUMERIC;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'PAYMENT_VOID: this payment is voided and cannot be changed';
    END IF;
    IF NEW.voided_at IS NOT NULL THEN
      -- Voiding: nothing else may change.
      IF coalesce(trim(NEW.void_reason), '') = '' THEN
        RAISE EXCEPTION 'REASON_REQUIRED: enter a reason for voiding this payment';
      END IF;
      IF NEW.amount IS DISTINCT FROM OLD.amount OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
         OR NEW.payment_date IS DISTINCT FROM OLD.payment_date THEN
        RAISE EXCEPTION 'PAYMENT_VOID: void the payment without changing it';
      END IF;
      IF public._invoice_net_paid(NEW.invoice_id) - NEW.amount < 0 THEN
        RAISE EXCEPTION 'PAYMENT_REFUNDED: void the refunds on this invoice before voiding the payment';
      END IF;
      NEW.voided_by := COALESCE(NEW.voided_by, auth.uid());
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.amount IS NULL OR NEW.amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: payment amount must be greater than zero';
  END IF;
  IF NEW.amount <> round(NEW.amount, 2) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: amounts can have at most two decimal places';
  END IF;
  -- Locking the invoice serializes concurrent payments on it.
  SELECT id, user_id, amount, COALESCE(amount_paid, 0) AS amount_paid, status INTO v_invoice
  FROM public.invoices WHERE id = NEW.invoice_id FOR UPDATE;
  IF v_invoice.id IS NULL OR v_invoice.user_id <> NEW.user_id THEN
    RAISE EXCEPTION 'NOT_FOUND: invoice not found';
  END IF;
  IF v_invoice.status IN ('void', 'cancelled') THEN
    RAISE EXCEPTION 'INVOICE_VOID: payments cannot be recorded on a void invoice';
  END IF;
  v_open := v_invoice.amount - v_invoice.amount_paid
            + CASE WHEN TG_OP = 'UPDATE' AND OLD.invoice_id = NEW.invoice_id THEN OLD.amount ELSE 0 END;
  IF NEW.amount > v_open THEN
    RAISE EXCEPTION 'OVERAPPLIED: payment of % is more than the % still owed on this invoice', NEW.amount, v_open;
  END IF;
  NEW.deposit_account_id := public._money_account(NEW.user_id, NEW.deposit_account_id);
  NEW.reference := NULLIF(trim(NEW.reference), '');
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := COALESCE(NEW.created_by, auth.uid());
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a_enforce_invoice_payment_integrity ON public.invoice_payments;
CREATE TRIGGER a_enforce_invoice_payment_integrity
  BEFORE INSERT OR UPDATE ON public.invoice_payments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_invoice_payment_integrity();

-- Payments are voided, never deleted, from the API.
CREATE OR REPLACE FUNCTION public.guard_payment_delete()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public._is_api_write() THEN
    RAISE EXCEPTION 'PAYMENT_VOID_ONLY: payments cannot be deleted; void the payment instead';
  END IF;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS a_guard_payment_delete ON public.invoice_payments;
CREATE TRIGGER a_guard_payment_delete
  BEFORE DELETE ON public.invoice_payments
  FOR EACH ROW EXECUTE FUNCTION public.guard_payment_delete();

CREATE OR REPLACE FUNCTION public.generate_payment_journal_entry()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_business UUID;
  v_live UUID;
  v_invoice RECORD;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    v_live := public._live_source_entry('payment', OLD.id);
    IF v_live IS NOT NULL AND (TG_OP = 'DELETE'
        OR NEW.voided_at IS NOT NULL
        OR NEW.amount IS DISTINCT FROM OLD.amount
        OR NEW.payment_date IS DISTINCT FROM OLD.payment_date
        OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
        OR NEW.deposit_account_id IS DISTINCT FROM OLD.deposit_account_id) THEN
      PERFORM public._void_entry(v_live,
        CASE WHEN TG_OP = 'DELETE' THEN 'Payment deleted'
             WHEN NEW.voided_at IS NOT NULL THEN 'Payment voided: ' || COALESCE(NEW.void_reason, '')
             ELSE 'Payment changed' END, CURRENT_DATE);
      v_live := NULL;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    PERFORM public._recalculate_invoice_paid(OLD.invoice_id);
    RETURN OLD;
  END IF;

  SELECT invoice_number, client_name INTO v_invoice FROM public.invoices WHERE id = NEW.invoice_id;
  v_business := public.ensure_default_business(NEW.user_id);

  IF NEW.voided_at IS NULL AND (TG_OP = 'INSERT' OR v_live IS NULL) THEN
    PERFORM public._post_entry(
      v_business,
      GREATEST(NEW.payment_date,
               COALESCE((SELECT lock_date + 1 FROM public.businesses WHERE id = v_business), '-infinity'::date)),
      'Payment received for invoice ' || v_invoice.invoice_number,
      COALESCE(NEW.reference, v_invoice.invoice_number),
      jsonb_build_array(
        jsonb_build_object('account_id', public._money_account(NEW.user_id, NEW.deposit_account_id),
                           'debit', round(NEW.amount, 2), 'description', 'Payment via ' || NEW.payment_method),
        jsonb_build_object('account_id', public._system_account(v_business, 'accounts_receivable'),
                           'credit', round(NEW.amount, 2), 'description', 'Payment from ' || v_invoice.client_name)),
      'payment', NEW.id);
  END IF;

  PERFORM public._recalculate_invoice_paid(NEW.invoice_id);
  IF TG_OP = 'UPDATE' AND OLD.invoice_id <> NEW.invoice_id THEN
    PERFORM public._recalculate_invoice_paid(OLD.invoice_id);
  END IF;

  IF TG_OP = 'INSERT' THEN
    PERFORM public._audit(v_business, 'payment_recorded', 'invoice', NEW.invoice_id,
      jsonb_build_object('payment_id', NEW.id, 'amount', NEW.amount, 'payment_date', NEW.payment_date,
                         'method', NEW.payment_method, 'reference', NEW.reference));
  ELSIF NEW.voided_at IS NOT NULL AND OLD.voided_at IS NULL THEN
    PERFORM public._audit(v_business, 'payment_voided', 'invoice', NEW.invoice_id,
      jsonb_build_object('payment_id', NEW.id, 'amount', NEW.amount, 'reason', NEW.void_reason));
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payment_journal_entry_trigger ON public.invoice_payments;
CREATE TRIGGER payment_journal_entry_trigger
  AFTER INSERT OR UPDATE OR DELETE ON public.invoice_payments
  FOR EACH ROW EXECUTE FUNCTION public.generate_payment_journal_entry();

-- -----------------------------------------------------------------------------
-- 6. Data: statuses, client links, number sequence
-- -----------------------------------------------------------------------------
-- Translate statuses without touching the ledger: posted invoices stay
-- posted (pending/overdue -> sent or partially_paid) and cancelled ones stay
-- unposted (-> void).
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'public.invoices'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) ILIKE '%status%' LOOP
    EXECUTE format('ALTER TABLE public.invoices DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE public.invoices DISABLE TRIGGER USER;
UPDATE public.invoices SET status = CASE
    WHEN COALESCE(amount_paid, 0) > 0 AND COALESCE(amount_paid, 0) < amount THEN 'partially_paid'
    WHEN COALESCE(amount_paid, 0) >= amount AND amount > 0 THEN 'paid'
    ELSE 'sent' END,
  sent_at = COALESCE(sent_at, created_at)
WHERE status IN ('pending', 'overdue');
UPDATE public.invoices SET status = 'void', voided_at = COALESCE(voided_at, updated_at, now())
WHERE status = 'cancelled';
UPDATE public.invoices SET sent_at = COALESCE(sent_at, created_at) WHERE status IN ('paid', 'partially_paid', 'sent') AND sent_at IS NULL;

-- Client links: exactly one matching client of the same firm, by email, then
-- by name. Anything else is left for a person to link.
WITH m AS (
  SELECT i.id, (array_agg(c.id))[1] AS client_id
  FROM public.invoices i
  JOIN public.clients c ON c.user_id = i.user_id
   AND NULLIF(trim(i.client_email), '') IS NOT NULL AND lower(trim(c.email)) = lower(trim(i.client_email))
  WHERE i.client_id IS NULL
  GROUP BY i.id HAVING count(*) = 1)
UPDATE public.invoices i SET client_id = m.client_id FROM m WHERE i.id = m.id;
WITH m AS (
  SELECT i.id, (array_agg(c.id))[1] AS client_id
  FROM public.invoices i
  JOIN public.clients c ON c.user_id = i.user_id
   AND (lower(trim(c.client_name)) = lower(trim(i.client_name))
        OR lower(trim(COALESCE(c.business_name, ''))) = lower(trim(i.client_name)))
  WHERE i.client_id IS NULL
  GROUP BY i.id HAVING count(DISTINCT c.id) = 1)
UPDATE public.invoices i SET client_id = m.client_id FROM m WHERE i.id = m.id;
ALTER TABLE public.invoices ENABLE TRIGGER USER;

ALTER TABLE public.invoices ADD CONSTRAINT invoices_status_check
  CHECK (status IN ('draft', 'sent', 'partially_paid', 'paid', 'void'));
CREATE UNIQUE INDEX IF NOT EXISTS invoices_number_per_firm ON public.invoices (user_id, invoice_number);

ALTER TABLE public.recurring_invoices DISABLE TRIGGER USER;
WITH m AS (
  SELECT r.id, (array_agg(c.id))[1] AS client_id
  FROM public.recurring_invoices r
  JOIN public.clients c ON c.user_id = r.user_id
   AND ((NULLIF(trim(r.client_email), '') IS NOT NULL AND lower(trim(c.email)) = lower(trim(r.client_email)))
        OR lower(trim(c.client_name)) = lower(trim(r.client_name))
        OR lower(trim(COALESCE(c.business_name, ''))) = lower(trim(r.client_name)))
  WHERE r.client_id IS NULL
  GROUP BY r.id HAVING count(DISTINCT c.id) = 1)
UPDATE public.recurring_invoices r SET client_id = m.client_id FROM m WHERE r.id = m.id;
ALTER TABLE public.recurring_invoices ENABLE TRIGGER USER;

-- Start each firm's sequence after its highest INV-<n> number.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT user_id, max(substring(invoice_number FROM '^INV-(\d{1,9})$')::bigint) AS top
    FROM public.invoices WHERE invoice_number ~ '^INV-\d{1,9}$' GROUP BY user_id
  LOOP
    INSERT INTO public.business_sequences (business_id, name, last_value)
    VALUES (public.ensure_default_business(r.user_id), 'invoice', r.top)
    ON CONFLICT (business_id, name) DO UPDATE SET last_value = GREATEST(public.business_sequences.last_value, EXCLUDED.last_value);
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 7. Saving invoices
-- -----------------------------------------------------------------------------
-- Writes an invoice and its lines in one transaction and posts it once.
-- Totals are computed here:
--   subtotal = sum(round(quantity x rate, 2)); tax = round((subtotal -
--   discount) x tax_rate / 100, 2), or the "tax" amount when no rate is given;
--   amount = subtotal - discount + tax.
-- p_invoice: {client_id, client_name, client_email, invoice_number (blank =
--   next), issue_date, due_date, terms, notes, reference, discount, tax_rate,
--   tax_name, tax_rate_id, template_id, status ('draft' | 'sent'), firm_id}
-- p_lines: [{description, quantity, rate, income_account_id, service_package_id}]
CREATE OR REPLACE FUNCTION public._save_invoice(p_firm UUID, p_invoice_id UUID, p_invoice JSONB, p_lines JSONB,
                                                p_recurring_id UUID DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id UUID := p_invoice_id;
  v_old RECORD;
  v_line JSONB;
  v_qty NUMERIC;
  v_rate NUMERIC;
  v_subtotal NUMERIC := 0;
  v_discount NUMERIC;
  v_tax_rate NUMERIC;
  v_tax NUMERIC;
  v_amount NUMERIC;
  v_status TEXT;
  v_n INTEGER := 0;
  v_issue DATE;
  v_due DATE;
  v_date_changed BOOLEAN := false;
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'INVALID_LINE: an invoice needs at least one line';
  END IF;
  IF jsonb_array_length(p_lines) > 200 THEN
    RAISE EXCEPTION 'INVALID_LINE: at most 200 lines per invoice';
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
    PERFORM public._check_income_account(p_firm, NULLIF(v_line->>'income_account_id', '')::uuid);
    v_subtotal := v_subtotal + round(v_qty * v_rate, 2);
  END LOOP;

  v_discount := COALESCE(NULLIF(p_invoice->>'discount', '')::numeric, 0);
  IF v_discount < 0 OR v_discount <> round(v_discount, 2) OR v_discount > v_subtotal THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: the discount must be between 0 and the subtotal';
  END IF;
  v_tax_rate := NULLIF(p_invoice->>'tax_rate', '')::numeric;
  IF v_tax_rate IS NOT NULL AND (v_tax_rate < 0 OR v_tax_rate > 100) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: the tax rate must be between 0 and 100';
  END IF;
  v_tax := CASE WHEN COALESCE(v_tax_rate, 0) > 0 THEN round((v_subtotal - v_discount) * v_tax_rate / 100, 2)
                ELSE GREATEST(COALESCE(NULLIF(p_invoice->>'tax', '')::numeric, 0), 0) END;
  IF v_tax <> round(v_tax, 2) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: tax can have at most two decimal places';
  END IF;
  v_amount := v_subtotal - v_discount + v_tax;
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: the invoice total must be greater than zero';
  END IF;

  v_status := COALESCE(NULLIF(p_invoice->>'status', ''), 'draft');
  IF v_status NOT IN ('draft', 'sent') THEN
    RAISE EXCEPTION 'INVALID_STATUS: save an invoice as draft or sent';
  END IF;
  v_issue := COALESCE(NULLIF(p_invoice->>'issue_date', '')::date, CURRENT_DATE);
  v_due := COALESCE(NULLIF(p_invoice->>'due_date', '')::date, v_issue + 30);
  IF v_due < v_issue THEN
    RAISE EXCEPTION 'INVALID_DATE: the due date is before the invoice date';
  END IF;
  IF NULLIF(p_invoice->>'client_id', '') IS NULL AND NULLIF(trim(p_invoice->>'client_name'), '') IS NULL THEN
    RAISE EXCEPTION 'INVALID_CLIENT: choose a client';
  END IF;

  IF v_id IS NOT NULL THEN
    SELECT * INTO v_old FROM public.invoices WHERE id = v_id AND user_id = p_firm FOR UPDATE;
    IF v_old.id IS NULL THEN
      RAISE EXCEPTION 'NOT_FOUND: invoice not found';
    END IF;
    IF v_old.status = 'void' THEN
      RAISE EXCEPTION 'INVOICE_VOID: a void invoice cannot be edited; duplicate it instead';
    END IF;
    IF v_amount < COALESCE(v_old.amount_paid, 0) THEN
      RAISE EXCEPTION 'INVOICE_HAS_PAYMENTS: the total cannot be less than the % already paid', v_old.amount_paid;
    END IF;
    -- Once sent, an invoice is not taken back to draft here.
    IF v_old.status <> 'draft' THEN v_status := 'sent'; END IF;
    v_date_changed := v_old.issue_date IS DISTINCT FROM v_issue;
  END IF;

  PERFORM set_config('majr.saving_invoice', COALESCE(v_id::text, 'new'), true);
  IF v_id IS NULL THEN
    v_id := gen_random_uuid();
    PERFORM set_config('majr.saving_invoice', v_id::text, true);
    INSERT INTO public.invoices
      (id, user_id, client_id, client_name, client_email, invoice_number, issue_date, due_date, terms, notes, reference,
       subtotal, discount, tax, tax_rate, tax_name, tax_rate_id, template_id, amount, status, amount_paid, recurring_invoice_id)
    VALUES
      (v_id, p_firm, NULLIF(p_invoice->>'client_id', '')::uuid, COALESCE(NULLIF(trim(p_invoice->>'client_name'), ''), ''),
       NULLIF(trim(p_invoice->>'client_email'), ''), NULLIF(trim(p_invoice->>'invoice_number'), ''),
       v_issue, v_due, NULLIF(p_invoice->>'terms', ''), NULLIF(p_invoice->>'notes', ''), NULLIF(p_invoice->>'reference', ''),
       v_subtotal, v_discount, v_tax, COALESCE(v_tax_rate, 0), NULLIF(p_invoice->>'tax_name', ''),
       NULLIF(p_invoice->>'tax_rate_id', '')::uuid, NULLIF(p_invoice->>'template_id', '')::uuid,
       v_amount, v_status, 0, p_recurring_id);
  ELSE
    UPDATE public.invoices SET
      client_id = NULLIF(p_invoice->>'client_id', '')::uuid,
      client_name = COALESCE(NULLIF(trim(p_invoice->>'client_name'), ''), CASE WHEN NULLIF(p_invoice->>'client_id', '') IS NULL THEN client_name ELSE '' END),
      client_email = NULLIF(trim(p_invoice->>'client_email'), ''),
      invoice_number = COALESCE(NULLIF(trim(p_invoice->>'invoice_number'), ''), invoice_number),
      issue_date = v_issue, due_date = v_due,
      terms = NULLIF(p_invoice->>'terms', ''), notes = NULLIF(p_invoice->>'notes', ''), reference = NULLIF(p_invoice->>'reference', ''),
      subtotal = v_subtotal, discount = v_discount, tax = v_tax, tax_rate = COALESCE(v_tax_rate, 0),
      tax_name = NULLIF(p_invoice->>'tax_name', ''), tax_rate_id = NULLIF(p_invoice->>'tax_rate_id', '')::uuid,
      template_id = NULLIF(p_invoice->>'template_id', '')::uuid,
      amount = v_amount, status = v_status, updated_at = now()
    WHERE id = v_id;
    DELETE FROM public.invoice_line_items WHERE invoice_id = v_id;
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_n := v_n + 1;
    INSERT INTO public.invoice_line_items (invoice_id, description, quantity, rate, income_account_id, service_package_id, position)
    VALUES (v_id, trim(v_line->>'description'), COALESCE(NULLIF(v_line->>'quantity', '')::numeric, 1),
            COALESCE(NULLIF(v_line->>'rate', '')::numeric, 0), NULLIF(v_line->>'income_account_id', '')::uuid,
            NULLIF(v_line->>'service_package_id', '')::uuid, v_n);
  END LOOP;

  PERFORM set_config('majr.saving_invoice', '', true);
  PERFORM public._sync_invoice_entry(v_id, v_date_changed);
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.save_invoice(p_invoice_id UUID, p_invoice JSONB, p_lines JSONB)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_firm UUID;
BEGIN
  IF p_invoice_id IS NOT NULL THEN
    SELECT user_id INTO v_firm FROM public.invoices WHERE id = p_invoice_id;
  ELSE
    v_firm := COALESCE(NULLIF(p_invoice->>'firm_id', '')::uuid, public.firm_owner_of(auth.uid()));
  END IF;
  IF NOT public._can_bill(v_firm, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: invoice not found';
  END IF;
  RETURN public._save_invoice(v_firm, p_invoice_id, p_invoice, p_lines, NULL);
END;
$$;

-- A new draft with the same client and lines, dated today.
CREATE OR REPLACE FUNCTION public.duplicate_invoice(p_invoice_id UUID)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inv RECORD;
  v_lines JSONB;
BEGIN
  SELECT * INTO inv FROM public.invoices WHERE id = p_invoice_id;
  IF inv.id IS NULL OR NOT public._can_bill(inv.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: invoice not found';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('description', description, 'quantity', quantity, 'rate', rate,
                                      'income_account_id', income_account_id, 'service_package_id', service_package_id)
                   ORDER BY position NULLS LAST, created_at)
    INTO v_lines FROM public.invoice_line_items WHERE invoice_id = p_invoice_id;
  IF v_lines IS NULL THEN
    v_lines := jsonb_build_array(jsonb_build_object('description', 'Services', 'quantity', 1,
                                                    'rate', inv.amount - COALESCE(inv.tax, 0) + COALESCE(inv.discount, 0)));
  END IF;
  RETURN public._save_invoice(inv.user_id, NULL, jsonb_build_object(
    'client_id', inv.client_id, 'client_name', inv.client_name, 'client_email', inv.client_email,
    'issue_date', CURRENT_DATE, 'due_date', CURRENT_DATE + GREATEST(inv.due_date - inv.issue_date, 0),
    'terms', inv.terms, 'notes', inv.notes, 'discount', inv.discount,
    'tax_rate', NULLIF(inv.tax_rate, 0), 'tax', CASE WHEN COALESCE(inv.tax_rate, 0) = 0 THEN inv.tax END,
    'tax_name', inv.tax_name, 'tax_rate_id', inv.tax_rate_id, 'template_id', inv.template_id, 'status', 'draft'), v_lines);
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_invoice_sent(p_invoice_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE inv RECORD;
BEGIN
  SELECT * INTO inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF inv.id IS NULL OR NOT public._can_bill(inv.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: invoice not found';
  END IF;
  IF inv.status = 'void' THEN
    RAISE EXCEPTION 'INVOICE_VOID: a void invoice cannot be sent';
  END IF;
  UPDATE public.invoices SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END, sent_at = now()
  WHERE id = p_invoice_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.void_invoice(p_invoice_id UUID, p_reason TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE inv RECORD;
BEGIN
  SELECT * INTO inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF inv.id IS NULL OR NOT public._can_bill(inv.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: invoice not found';
  END IF;
  IF coalesce(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'REASON_REQUIRED: enter a reason for voiding this invoice';
  END IF;
  IF inv.status = 'void' THEN
    RETURN;
  END IF;
  UPDATE public.invoices SET status = 'void', void_reason = trim(p_reason), voided_at = now() WHERE id = p_invoice_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.void_invoice_payment(p_payment_id UUID, p_reason TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p RECORD;
BEGIN
  SELECT * INTO p FROM public.invoice_payments WHERE id = p_payment_id;
  IF p.id IS NULL OR NOT public._can_bill(p.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: payment not found';
  END IF;
  PERFORM 1 FROM public.invoices WHERE id = p.invoice_id FOR UPDATE;
  UPDATE public.invoice_payments SET voided_at = now(), void_reason = trim(COALESCE(p_reason, '')), voided_by = auth.uid()
  WHERE id = p_payment_id;
END;
$$;

-- Money given back to the client: Dr Accounts Receivable / Cr the account it
-- was paid from. The invoice's balance opens up again by the same amount.
CREATE OR REPLACE FUNCTION public.record_invoice_refund(
  p_invoice_id UUID, p_refund_date DATE, p_amount NUMERIC, p_account_id UUID DEFAULT NULL,
  p_method TEXT DEFAULT NULL, p_reference TEXT DEFAULT NULL, p_notes TEXT DEFAULT NULL, p_payment_id UUID DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inv RECORD;
  v_account UUID;
  v_business UUID;
  v_id UUID;
BEGIN
  SELECT * INTO inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF inv.id IS NULL OR NOT public._can_bill(inv.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: invoice not found';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: enter the refund in dollars and cents';
  END IF;
  IF p_refund_date IS NULL THEN
    RAISE EXCEPTION 'INVALID_DATE: enter the refund date';
  END IF;
  IF p_amount > public._invoice_net_paid(p_invoice_id) THEN
    RAISE EXCEPTION 'OVER_REFUND: the refund is more than the % paid on this invoice', public._invoice_net_paid(p_invoice_id);
  END IF;
  IF p_payment_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.invoice_payments WHERE id = p_payment_id AND invoice_id = p_invoice_id AND voided_at IS NULL) THEN
    RAISE EXCEPTION 'NOT_FOUND: payment not found on this invoice';
  END IF;
  v_account := public._money_account(inv.user_id,
    COALESCE(p_account_id, (SELECT deposit_account_id FROM public.invoice_payments WHERE id = p_payment_id)));
  v_business := public.ensure_default_business(inv.user_id);

  INSERT INTO public.invoice_refunds (invoice_id, payment_id, user_id, refund_date, amount, account_id, method, reference, notes, created_by)
  VALUES (p_invoice_id, p_payment_id, inv.user_id, p_refund_date, p_amount, v_account,
          NULLIF(trim(p_method), ''), NULLIF(trim(p_reference), ''), NULLIF(trim(p_notes), ''), auth.uid())
  RETURNING id INTO v_id;

  PERFORM public._post_entry(v_business,
    GREATEST(p_refund_date, COALESCE((SELECT lock_date + 1 FROM public.businesses WHERE id = v_business), '-infinity'::date)),
    'Refund for invoice ' || inv.invoice_number, COALESCE(NULLIF(trim(p_reference), ''), inv.invoice_number),
    jsonb_build_array(
      jsonb_build_object('account_id', public._system_account(v_business, 'accounts_receivable'), 'debit', p_amount,
                         'description', 'Refund to ' || inv.client_name),
      jsonb_build_object('account_id', v_account, 'credit', p_amount, 'description', 'Refund paid')),
    'refund', v_id);
  PERFORM public._recalculate_invoice_paid(p_invoice_id);
  PERFORM public._audit(v_business, 'refund_recorded', 'invoice', p_invoice_id,
    jsonb_build_object('refund_id', v_id, 'amount', p_amount, 'refund_date', p_refund_date, 'reference', p_reference));
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.void_invoice_refund(p_refund_id UUID, p_reason TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r RECORD;
  inv RECORD;
  v_live UUID;
BEGIN
  SELECT * INTO r FROM public.invoice_refunds WHERE id = p_refund_id;
  IF r.id IS NULL OR NOT public._can_bill(r.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: refund not found';
  END IF;
  IF coalesce(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'REASON_REQUIRED: enter a reason for voiding this refund';
  END IF;
  IF r.voided_at IS NOT NULL THEN RETURN; END IF;
  SELECT * INTO inv FROM public.invoices WHERE id = r.invoice_id FOR UPDATE;
  IF inv.amount - (public._invoice_net_paid(r.invoice_id) + r.amount) < 0 THEN
    RAISE EXCEPTION 'OVERAPPLIED: voiding this refund would make the payments more than the invoice';
  END IF;
  UPDATE public.invoice_refunds SET voided_at = now(), void_reason = trim(p_reason), voided_by = auth.uid() WHERE id = p_refund_id;
  v_live := public._live_source_entry('refund', p_refund_id);
  IF v_live IS NOT NULL THEN
    PERFORM public._void_entry(v_live, 'Refund voided: ' || trim(p_reason), CURRENT_DATE);
  END IF;
  PERFORM public._recalculate_invoice_paid(r.invoice_id);
  PERFORM public._audit(public.ensure_default_business(r.user_id), 'refund_voided', 'invoice', r.invoice_id,
    jsonb_build_object('refund_id', p_refund_id, 'amount', r.amount, 'reason', trim(p_reason)));
END;
$$;

-- Everything that happened to an invoice, newest first.
CREATE OR REPLACE FUNCTION public.invoice_history(p_invoice_id UUID)
RETURNS TABLE (at TIMESTAMPTZ, action TEXT, user_name TEXT, details JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE v_firm UUID;
BEGIN
  SELECT user_id INTO v_firm FROM public.invoices WHERE id = p_invoice_id;
  IF v_firm IS NULL OR NOT public._can_bill(v_firm, 'view') THEN
    RAISE EXCEPTION 'NOT_FOUND: invoice not found';
  END IF;
  RETURN QUERY
  SELECT a.created_at, a.action,
         (SELECT COALESCE(NULLIF(trim(p.full_name), ''), p.email) FROM public.profiles p WHERE p.id = a.user_id),
         a.details
  FROM public.audit_logs a
  WHERE a.entity_id = p_invoice_id AND a.entity_type = 'invoice'
  ORDER BY a.created_at DESC;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. Recurring invoices
-- -----------------------------------------------------------------------------
-- The k-th billing date from the start date (k = 0 is the start). Months are
-- counted from the start so 31st-of-month schedules don't drift.
CREATE OR REPLACE FUNCTION public.recurring_period_date(p_start DATE, p_frequency TEXT, p_count INTEGER, p_unit TEXT, p_k INTEGER)
RETURNS DATE LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_start + CASE p_frequency
    WHEN 'weekly'    THEN make_interval(days => 7 * p_k)
    WHEN 'biweekly'  THEN make_interval(days => 14 * p_k)
    WHEN 'monthly'   THEN make_interval(months => p_k)
    WHEN 'quarterly' THEN make_interval(months => 3 * p_k)
    WHEN 'yearly'    THEN make_interval(years => p_k)
    WHEN 'custom'    THEN CASE p_unit
                            WHEN 'day'   THEN make_interval(days => p_count * p_k)
                            WHEN 'week'  THEN make_interval(days => 7 * p_count * p_k)
                            WHEN 'month' THEN make_interval(months => p_count * p_k)
                            WHEN 'year'  THEN make_interval(years => p_count * p_k)
                          END
  END)::date;
$$;

-- The first billing date after p_after.
CREATE OR REPLACE FUNCTION public.recurring_next_date(p_start DATE, p_frequency TEXT, p_count INTEGER, p_unit TEXT, p_after DATE)
RETURNS DATE LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  k INTEGER := 0;
  d DATE;
BEGIN
  IF p_after < p_start THEN RETURN p_start; END IF;
  -- Jump close, then step.
  k := GREATEST(0, CASE p_frequency
         WHEN 'weekly' THEN (p_after - p_start) / 7
         WHEN 'biweekly' THEN (p_after - p_start) / 14
         WHEN 'monthly' THEN ((p_after - p_start) / 31)
         WHEN 'quarterly' THEN ((p_after - p_start) / 92)
         WHEN 'yearly' THEN ((p_after - p_start) / 366)
         ELSE 0 END - 1);
  LOOP
    d := public.recurring_period_date(p_start, p_frequency, p_count, p_unit, k);
    EXIT WHEN d > p_after;
    k := k + 1;
    IF k > 100000 THEN RAISE EXCEPTION 'schedule too long'; END IF;
  END LOOP;
  RETURN d;
END;
$$;

-- Generates every due billing period (up to 36 per schedule per call). A
-- period is claimed by inserting its run row first; a second, concurrent or
-- repeated call finds it taken and creates nothing. Firm staff run it for
-- their own firm; the scheduler (service role, no user) runs it for all.
CREATE OR REPLACE FUNCTION public.generate_due_recurring_invoices(p_as_of DATE DEFAULT CURRENT_DATE, p_recurring_id UUID DEFAULT NULL)
RETURNS TABLE (recurring_invoice_id UUID, period_start DATE, invoice_id UUID, invoice_number TEXT, auto_send BOOLEAN, client_email TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  r RECORD;
  v_period DATE;
  v_run UUID;
  v_inv UUID;
  v_lines JSONB;
  v_last DATE;
  v_i INTEGER;
  v_uid UUID := auth.uid();
  v_status TEXT;
BEGIN
  -- Only signed-in users and the service role can execute this; with no
  -- user it is the scheduler, which runs every firm's schedules.
  IF p_as_of IS NULL OR p_as_of > CURRENT_DATE + 366 THEN
    RAISE EXCEPTION 'INVALID_DATE: generate up to today (or a date within a year)';
  END IF;

  FOR r IN
    SELECT ri.* FROM public.recurring_invoices ri
    WHERE ri.status = 'active' AND ri.next_run_date <= p_as_of
      AND (p_recurring_id IS NULL OR ri.id = p_recurring_id)
      AND (v_uid IS NULL OR public._can_bill(ri.user_id, 'edit'))
    ORDER BY ri.next_run_date
    FOR UPDATE SKIP LOCKED
  LOOP
    v_period := r.next_run_date;
    v_last := r.last_run_date;
    v_i := 0;
    SELECT jsonb_agg(jsonb_build_object('description', description, 'quantity', quantity, 'rate', rate,
                                        'income_account_id', income_account_id) ORDER BY position NULLS LAST, created_at)
      INTO v_lines FROM public.recurring_invoice_line_items WHERE recurring_invoice_id = r.id;
    IF v_lines IS NULL THEN
      v_lines := jsonb_build_array(jsonb_build_object('description', COALESCE(NULLIF(r.notes, ''), 'Services'),
                                                      'quantity', 1, 'rate', r.amount - COALESCE(r.tax, 0)));
    END IF;

    WHILE v_period <= p_as_of AND (r.end_date IS NULL OR v_period <= r.end_date) AND v_i < 36 LOOP
      v_i := v_i + 1;
      INSERT INTO public.recurring_invoice_runs (recurring_invoice_id, user_id, period_start)
      VALUES (r.id, r.user_id, v_period)
      ON CONFLICT ON CONSTRAINT recurring_invoice_runs_period_key DO NOTHING
      RETURNING id INTO v_run;
      IF v_run IS NOT NULL THEN
        v_status := CASE WHEN COALESCE(r.auto_send, false) THEN 'sent' ELSE 'draft' END;
        v_inv := public._save_invoice(r.user_id, NULL, jsonb_build_object(
          'client_id', r.client_id, 'client_name', r.client_name, 'client_email', r.client_email,
          'invoice_number', public._next_invoice_number(r.user_id, NULLIF(r.invoice_number_prefix, '')),
          'issue_date', v_period, 'due_date', v_period + r.due_days,
          'terms', r.terms, 'notes', r.notes, 'discount', r.discount,
          'tax_rate', NULLIF(r.tax_rate, 0), 'tax', CASE WHEN COALESCE(r.tax_rate, 0) = 0 THEN r.tax END,
          'tax_name', r.tax_name, 'template_id', r.template_id, 'status', v_status), v_lines, r.id);
        UPDATE public.recurring_invoice_runs SET invoice_id = v_inv WHERE id = v_run;
        v_last := v_period;
        recurring_invoice_id := r.id; period_start := v_period; invoice_id := v_inv;
        invoice_number := (SELECT i.invoice_number FROM public.invoices i WHERE i.id = v_inv);
        auto_send := COALESCE(r.auto_send, false); client_email := r.client_email;
        RETURN NEXT;
      END IF;
      v_period := public.recurring_next_date(r.start_date, r.frequency, r.interval_count, r.interval_unit, v_period);
    END LOOP;

    UPDATE public.recurring_invoices
    SET next_run_date = v_period, last_run_date = v_last,
        status = CASE WHEN end_date IS NOT NULL AND v_period > end_date THEN 'completed' ELSE status END,
        updated_at = now()
    WHERE id = r.id;
    IF v_last IS DISTINCT FROM r.last_run_date THEN
      PERFORM public._audit(public.ensure_default_business(r.user_id), 'recurring_invoices_generated', 'recurring_invoice', r.id,
        jsonb_build_object('through', v_last, 'next_run_date', v_period));
    END IF;
  END LOOP;
END;
$$;

-- Keeps the schedule consistent when it's edited: next_run_date is always a
-- billing date of the schedule, after the last one invoiced.
CREATE OR REPLACE FUNCTION public.check_recurring_invoice()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_last DATE;
BEGIN
  IF NEW.client_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.clients WHERE id = NEW.client_id AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'CROSS_FIRM_REFERENCE: that client does not belong to this firm';
  END IF;
  IF NEW.end_date IS NOT NULL AND NEW.end_date < NEW.start_date THEN
    RAISE EXCEPTION 'INVALID_DATE: the end date is before the start date';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.next_run_date := COALESCE(NEW.next_run_date, NEW.start_date);
  ELSIF NEW.start_date IS DISTINCT FROM OLD.start_date OR NEW.frequency IS DISTINCT FROM OLD.frequency
        OR NEW.interval_count IS DISTINCT FROM OLD.interval_count OR NEW.interval_unit IS DISTINCT FROM OLD.interval_unit THEN
    SELECT max(period_start) INTO v_last FROM public.recurring_invoice_runs WHERE recurring_invoice_id = NEW.id;
    NEW.next_run_date := CASE WHEN v_last IS NULL THEN NEW.start_date
      ELSE public.recurring_next_date(NEW.start_date, NEW.frequency, NEW.interval_count, NEW.interval_unit, v_last) END;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS b_check_recurring_invoice ON public.recurring_invoices;
CREATE TRIGGER b_check_recurring_invoice
  BEFORE INSERT OR UPDATE ON public.recurring_invoices
  FOR EACH ROW EXECUTE FUNCTION public.check_recurring_invoice();

-- -----------------------------------------------------------------------------
-- 9. Billing arrangements
-- -----------------------------------------------------------------------------
-- Turns a fixed-fee or package arrangement into a recurring invoice.
CREATE OR REPLACE FUNCTION public.start_arrangement_billing(p_subscription_id UUID, p_start DATE DEFAULT NULL, p_auto_send BOOLEAN DEFAULT false)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s RECORD;
  pk RECORD;
  c RECORD;
  v_freq TEXT;
  v_price NUMERIC;
  v_desc TEXT;
  v_id UUID;
BEGIN
  SELECT * INTO s FROM public.client_subscriptions WHERE id = p_subscription_id FOR UPDATE;
  IF s.id IS NULL OR NOT public._can_bill(s.user_id, 'edit') THEN
    RAISE EXCEPTION 'NOT_FOUND: billing arrangement not found';
  END IF;
  IF s.billing_type = 'hourly' THEN
    RAISE EXCEPTION 'HOURLY_ARRANGEMENT: hourly arrangements are billed from time entries, not on a schedule';
  END IF;
  IF s.recurring_invoice_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.recurring_invoices WHERE id = s.recurring_invoice_id AND status = 'active') THEN
    RAISE EXCEPTION 'ALREADY_BILLING: this arrangement already has an active recurring invoice';
  END IF;
  IF s.client_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_CLIENT: link the arrangement to a client first';
  END IF;
  SELECT * INTO c FROM public.clients WHERE id = s.client_id AND user_id = s.user_id;
  IF c.id IS NULL THEN
    RAISE EXCEPTION 'CROSS_FIRM_REFERENCE: that client does not belong to this firm';
  END IF;
  SELECT * INTO pk FROM public.service_packages WHERE id = s.service_package_id AND user_id = s.user_id;
  v_freq := CASE COALESCE(s.billing_cycle, pk.billing_cycle) WHEN 'annual' THEN 'yearly' WHEN 'annually' THEN 'yearly'
                 ELSE COALESCE(s.billing_cycle, pk.billing_cycle) END;
  IF v_freq NOT IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly') THEN
    RAISE EXCEPTION 'INVALID_CYCLE: the billing cycle must be weekly, biweekly, monthly, quarterly or yearly';
  END IF;
  v_price := COALESCE(NULLIF(s.price, 0), pk.price);
  IF v_price IS NULL OR v_price <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: the arrangement needs a price above zero';
  END IF;
  v_desc := COALESCE(NULLIF(trim(s.description), ''), NULLIF(trim(pk.description), ''), s.plan_name, pk.name, 'Bookkeeping services');

  INSERT INTO public.recurring_invoices
    (user_id, client_id, client_name, client_email, frequency, start_date, next_run_date, status, amount, subtotal, tax,
     invoice_number_prefix, auto_send, service_package_id, notes)
  VALUES
    (s.user_id, c.id, COALESCE(NULLIF(trim(c.business_name), ''), c.client_name), c.email, v_freq,
     COALESCE(p_start, s.next_billing_date, CURRENT_DATE), COALESCE(p_start, s.next_billing_date, CURRENT_DATE),
     'active', v_price, v_price, 0, 'INV', p_auto_send, s.service_package_id, NULL)
  RETURNING id INTO v_id;
  INSERT INTO public.recurring_invoice_line_items (recurring_invoice_id, description, quantity, rate, income_account_id, position)
  VALUES (v_id, v_desc, 1, v_price, pk.income_account_id, 1);
  UPDATE public.client_subscriptions SET recurring_invoice_id = v_id, updated_at = now() WHERE id = s.id;
  PERFORM public._audit(public.ensure_default_business(s.user_id), 'arrangement_billing_started', 'client_subscription', s.id,
    jsonb_build_object('recurring_invoice_id', v_id, 'frequency', v_freq, 'price', v_price));
  RETURN v_id;
END;
$$;

-- -----------------------------------------------------------------------------
-- 10. Accounts receivable
-- -----------------------------------------------------------------------------
-- Open invoices as of a date with their balance then and their aging bucket
-- (by days past due). Payments and refunds count from their dates. Voided
-- invoices, payments and refunds are left out altogether, as in the ledger
-- (a void reverses the entry on its original date).
CREATE OR REPLACE FUNCTION public.ar_aging(p_as_of DATE DEFAULT CURRENT_DATE, p_firm UUID DEFAULT NULL)
RETURNS TABLE (
  client_id UUID, client_name TEXT, invoice_id UUID, invoice_number TEXT, issue_date DATE, due_date DATE,
  amount NUMERIC, paid NUMERIC, balance NUMERIC, days_past_due INTEGER, bucket TEXT
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE v_firm UUID := COALESCE(p_firm, public.firm_owner_of(auth.uid()));
BEGIN
  IF NOT public._can_bill(v_firm, 'view') THEN
    RAISE EXCEPTION 'NOT_FOUND: firm not found';
  END IF;
  IF p_as_of IS NULL THEN
    RAISE EXCEPTION 'INVALID_DATE: choose a date';
  END IF;
  RETURN QUERY
  WITH inv AS (
    SELECT i.*,
      COALESCE((SELECT sum(p.amount) FROM public.invoice_payments p
                WHERE p.invoice_id = i.id AND p.payment_date <= p_as_of AND p.voided_at IS NULL), 0)
      - COALESCE((SELECT sum(f.amount) FROM public.invoice_refunds f
                  WHERE f.invoice_id = i.id AND f.refund_date <= p_as_of AND f.voided_at IS NULL), 0) AS paid_then
    FROM public.invoices i
    WHERE i.user_id = v_firm AND i.status NOT IN ('draft', 'void') AND i.issue_date <= p_as_of
      AND NOT (i.status = 'paid' AND COALESCE(i.amount_paid, 0) = 0)   -- marked paid before payments were recorded
  )
  SELECT inv.client_id, inv.client_name, inv.id, inv.invoice_number, inv.issue_date, inv.due_date,
         inv.amount, inv.paid_then, inv.amount - inv.paid_then,
         GREATEST(p_as_of - inv.due_date, 0),
         CASE WHEN p_as_of <= inv.due_date THEN 'current'
              WHEN p_as_of - inv.due_date <= 30 THEN '1_30'
              WHEN p_as_of - inv.due_date <= 60 THEN '31_60'
              WHEN p_as_of - inv.due_date <= 90 THEN '61_90'
              ELSE 'over_90' END
  FROM inv
  WHERE inv.amount - inv.paid_then > 0
  ORDER BY inv.client_name, inv.due_date, inv.invoice_number;
END;
$$;

-- -----------------------------------------------------------------------------
-- 11. Row level security for the new tables
-- -----------------------------------------------------------------------------
ALTER TABLE public.recurring_invoice_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_packages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Firm can view runs" ON public.recurring_invoice_runs;
CREATE POLICY "Firm can view runs" ON public.recurring_invoice_runs FOR SELECT TO authenticated
  USING (public._can_bill(user_id, 'view'));
DROP POLICY IF EXISTS "Firm can view refunds" ON public.invoice_refunds;
CREATE POLICY "Firm can view refunds" ON public.invoice_refunds FOR SELECT TO authenticated
  USING (public._can_bill(user_id, 'view'));
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.recurring_invoice_runs, public.invoice_refunds FROM anon, authenticated;
REVOKE ALL ON public.recurring_invoice_runs, public.invoice_refunds FROM anon;
GRANT SELECT ON public.recurring_invoice_runs, public.invoice_refunds TO authenticated;

DROP POLICY IF EXISTS "Firm can view packages" ON public.service_packages;
DROP POLICY IF EXISTS "Firm can add packages" ON public.service_packages;
DROP POLICY IF EXISTS "Firm can update packages" ON public.service_packages;
DROP POLICY IF EXISTS "Firm can delete packages" ON public.service_packages;
CREATE POLICY "Firm can view packages" ON public.service_packages FOR SELECT TO authenticated
  USING (public._can_bill(user_id, 'view'));
CREATE POLICY "Firm can add packages" ON public.service_packages FOR INSERT TO authenticated
  WITH CHECK (public._can_bill(user_id, 'edit'));
CREATE POLICY "Firm can update packages" ON public.service_packages FOR UPDATE TO authenticated
  USING (public._can_bill(user_id, 'edit')) WITH CHECK (public._can_bill(user_id, 'edit'));
CREATE POLICY "Firm can delete packages" ON public.service_packages FOR DELETE TO authenticated
  USING (public._can_bill(user_id, 'delete'));
REVOKE ALL ON public.service_packages FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.service_packages TO authenticated;

CREATE OR REPLACE FUNCTION public.check_service_package()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN NEW.user_id := OLD.user_id; END IF;
  NEW.name := trim(NEW.name);
  PERFORM public._check_income_account(NEW.user_id, NEW.income_account_id);
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS check_service_package ON public.service_packages;
CREATE TRIGGER check_service_package BEFORE INSERT OR UPDATE ON public.service_packages
  FOR EACH ROW EXECUTE FUNCTION public.check_service_package();

-- Billing arrangements: firm staff with Invoices permission, not only the
-- main account.
DO $$
BEGIN
  IF to_regclass('public.client_subscriptions') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Firm staff can view" ON public.client_subscriptions;
    DROP POLICY IF EXISTS "Firm staff can add" ON public.client_subscriptions;
    DROP POLICY IF EXISTS "Firm staff can update" ON public.client_subscriptions;
    DROP POLICY IF EXISTS "Firm staff can delete" ON public.client_subscriptions;
    CREATE POLICY "Firm staff can view" ON public.client_subscriptions FOR SELECT TO authenticated
      USING (user_id IN (SELECT public.firm_ids_with('invoices', 'view')));
    CREATE POLICY "Firm staff can add" ON public.client_subscriptions FOR INSERT TO authenticated
      WITH CHECK (user_id IN (SELECT public.firm_ids_with('invoices', 'edit')));
    CREATE POLICY "Firm staff can update" ON public.client_subscriptions FOR UPDATE TO authenticated
      USING (user_id IN (SELECT public.firm_ids_with('invoices', 'edit')))
      WITH CHECK (user_id IN (SELECT public.firm_ids_with('invoices', 'edit')));
    CREATE POLICY "Firm staff can delete" ON public.client_subscriptions FOR DELETE TO authenticated
      USING (user_id IN (SELECT public.firm_ids_with('invoices', 'delete')));
  END IF;
END $$;

-- Client portal: a client sees the invoices linked to their account once they
-- have been sent (drafts are the firm's work in progress).
DROP POLICY IF EXISTS "Clients can view invoices linked to their account" ON public.invoices;
CREATE POLICY "Clients can view invoices linked to their account" ON public.invoices FOR SELECT TO authenticated
  USING (auth.uid() = client_user_id AND status <> 'draft');

-- Invoice lines follow their invoice: staff who can see or edit the invoice
-- can see or edit its lines (the original policies cover the main account).
DROP POLICY IF EXISTS "Firm staff can view lines" ON public.invoice_line_items;
DROP POLICY IF EXISTS "Firm staff can change lines" ON public.invoice_line_items;
CREATE POLICY "Firm staff can view lines" ON public.invoice_line_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_id
                 AND i.user_id IN (SELECT public.firm_ids_with('invoices', 'view'))));
CREATE POLICY "Firm staff can change lines" ON public.invoice_line_items FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_id
                 AND i.user_id IN (SELECT public.firm_ids_with('invoices', 'edit'))))
  WITH CHECK (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_id
                      AND i.user_id IN (SELECT public.firm_ids_with('invoices', 'edit'))));
DO $$
BEGIN
  IF to_regclass('public.recurring_invoice_line_items') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Firm staff can view lines" ON public.recurring_invoice_line_items;
    DROP POLICY IF EXISTS "Firm staff can change lines" ON public.recurring_invoice_line_items;
    CREATE POLICY "Firm staff can view lines" ON public.recurring_invoice_line_items FOR SELECT TO authenticated
      USING (EXISTS (SELECT 1 FROM public.recurring_invoices r WHERE r.id = recurring_invoice_id
                     AND r.user_id IN (SELECT public.firm_ids_with('invoices', 'view'))));
    CREATE POLICY "Firm staff can change lines" ON public.recurring_invoice_line_items FOR ALL TO authenticated
      USING (EXISTS (SELECT 1 FROM public.recurring_invoices r WHERE r.id = recurring_invoice_id
                     AND r.user_id IN (SELECT public.firm_ids_with('invoices', 'edit'))))
      WITH CHECK (EXISTS (SELECT 1 FROM public.recurring_invoices r WHERE r.id = recurring_invoice_id
                          AND r.user_id IN (SELECT public.firm_ids_with('invoices', 'edit'))));
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 12. Privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._can_bill(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._can_bill(UUID, TEXT) TO authenticated;  -- used by policies
REVOKE ALL ON FUNCTION public._next_invoice_number(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._check_income_account(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._money_account(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._invoice_net_paid(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._invoice_client(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._invoice_number_taken(UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._is_api_write() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._is_api_write() TO authenticated;   -- invoker triggers
REVOKE ALL ON FUNCTION public._invoice_entry_lines(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._entry_matches(UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._sync_invoice_entry(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._save_invoice(UUID, UUID, JSONB, JSONB, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._recalculate_invoice_paid(UUID) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.save_invoice(UUID, JSONB, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.duplicate_invoice(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mark_invoice_sent(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.void_invoice(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.void_invoice_payment(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.record_invoice_refund(UUID, DATE, NUMERIC, UUID, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.void_invoice_refund(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.invoice_history(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.generate_due_recurring_invoices(DATE, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.start_arrangement_billing(UUID, DATE, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ar_aging(DATE, UUID) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.save_invoice(UUID, JSONB, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.duplicate_invoice(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mark_invoice_sent(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.void_invoice(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.void_invoice_payment(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.record_invoice_refund(UUID, DATE, NUMERIC, UUID, TEXT, TEXT, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.void_invoice_refund(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.invoice_history(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.generate_due_recurring_invoices(DATE, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.start_arrangement_billing(UUID, DATE, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.ar_aging(DATE, UUID) TO authenticated;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.generate_due_recurring_invoices(DATE, UUID) TO service_role;
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 13. Cash-basis reports: refunds are converted like payments
-- -----------------------------------------------------------------------------
-- A refund's Accounts Receivable side becomes negative income on the cash
-- basis, split like the invoice it refunds (same as a payment, reversed).
-- The ledger lines a report reads, on the basis asked for. p_from NULL means
-- from the beginning. Lines produced by the cash-basis conversion carry the
-- payment entry's id, number and date, and converted = true.
CREATE OR REPLACE FUNCTION public._report_lines(p_business_id UUID, p_from DATE, p_to DATE, p_basis TEXT)
RETURNS TABLE (entry_id UUID, entry_number TEXT, entry_date DATE, memo TEXT, reference TEXT,
               source_type TEXT, source_id UUID, line_no INTEGER, account_id UUID, description TEXT,
               debit NUMERIC, credit NUMERIC, converted BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH base AS (
    SELECT l.*
    FROM public.ledger_lines l
    WHERE l.business_id = p_business_id
      AND l.entry_date <= p_to
      AND (p_from IS NULL OR l.entry_date >= p_from)
  ),
  arap AS (
    SELECT a.id FROM public.chart_of_accounts a
    WHERE a.business_id = p_business_id
      AND (a.report_group IN ('asset.receivable', 'liability.payable')
           OR a.system_key IN ('accounts_receivable', 'accounts_payable'))
  ),
  kept AS (
    SELECT b.entry_id, b.entry_number, b.entry_date, b.memo, b.reference, b.source_type, b.source_id,
           b.line_no, b.account_id, b.description, b.debit, b.credit, false AS converted
    FROM base b
    WHERE p_basis IS DISTINCT FROM 'cash'
       OR (b.source_type IS DISTINCT FROM 'invoice'
           AND NOT (b.source_type IN ('payment', 'refund') AND b.account_id IN (SELECT id FROM arap)))
  ),
  -- Cash basis: the Accounts Receivable side of each payment (and of a
  -- payment's void mirror), with the invoice entry it pays.
  pay AS (
    SELECT b.line_id, b.entry_id, b.entry_number, b.entry_date, b.memo, b.reference, b.source_type,
           b.source_id, b.line_no, b.account_id, b.description, b.debit, b.credit,
           b.debit - b.credit AS net,
           COALESCE(
             (SELECT je.id
              FROM (SELECT x.invoice_id FROM public.invoice_payments x WHERE x.id = b.source_id AND b.source_type = 'payment'
                    UNION ALL
                    SELECT x.invoice_id FROM public.invoice_refunds x WHERE x.id = b.source_id AND b.source_type = 'refund') ip
              JOIN public.journal_entries je ON je.source_type = 'invoice' AND je.source_id = ip.invoice_id
              WHERE je.business_id = p_business_id
                AND je.reverses_entry_id IS NULL AND je.status IN ('posted', 'voided')
              ORDER BY (je.status = 'posted') DESC, je.created_at DESC LIMIT 1),
             -- The payment row is gone (deleted payment or invoice): find the
             -- invoice entry by the invoice number the payment entry carries.
             (SELECT je.id
              FROM public.journal_entries je
              WHERE je.business_id = p_business_id AND je.source_type = 'invoice'
                AND je.reference = b.reference
                AND je.reverses_entry_id IS NULL AND je.status IN ('posted', 'voided')
              ORDER BY (je.status = 'posted') DESC, je.created_at DESC LIMIT 1)
           ) AS invoice_entry_id
    FROM base b
    WHERE p_basis = 'cash' AND b.source_type IN ('payment', 'refund') AND b.account_id IN (SELECT id FROM arap)
  ),
  inv AS (
    SELECT p.line_id, p.net, il.account_id, il.description, il.debit - il.credit AS m,
           sum(il.debit - il.credit) OVER (PARTITION BY p.line_id) AS total_m,
           row_number() OVER (PARTITION BY p.line_id
                              ORDER BY abs(il.debit - il.credit) DESC, il.line_no NULLS LAST, il.id) AS rn
    FROM pay p
    JOIN public.journal_entry_lines il ON il.journal_entry_id = p.invoice_entry_id
    WHERE il.account_id NOT IN (SELECT id FROM arap)
  ),
  alloc AS (
    SELECT i.line_id, i.account_id, i.description, i.rn,
           round(i.net * i.m / i.total_m, 2) AS amt,
           i.net - sum(round(i.net * i.m / i.total_m, 2)) OVER (PARTITION BY i.line_id) AS residual
    FROM inv i
    WHERE i.total_m <> 0
  ),
  converted AS (
    SELECT p.entry_id, p.entry_number, p.entry_date, p.memo, p.reference, p.source_type, p.source_id,
           p.line_no, a.account_id, COALESCE(a.description, p.description) AS description,
           GREATEST(a.amt + CASE WHEN a.rn = 1 THEN a.residual ELSE 0 END, 0) AS debit,
           GREATEST(-(a.amt + CASE WHEN a.rn = 1 THEN a.residual ELSE 0 END), 0) AS credit,
           true AS converted
    FROM pay p JOIN alloc a ON a.line_id = p.line_id
  ),
  -- No invoice entry to follow: the payment is income in full.
  fallback AS (
    SELECT p.entry_id, p.entry_number, p.entry_date, p.memo, p.reference, p.source_type, p.source_id,
           p.line_no,
           COALESCE((SELECT c.id FROM public.chart_of_accounts c
                     WHERE c.business_id = p_business_id AND c.system_key IN ('sales', 'uncategorized_income')
                     ORDER BY (c.system_key = 'sales') DESC LIMIT 1), p.account_id) AS account_id,
           p.description, p.debit, p.credit, true AS converted
    FROM pay p
    WHERE NOT EXISTS (SELECT 1 FROM alloc a WHERE a.line_id = p.line_id)
  )
  SELECT * FROM kept
  UNION ALL
  SELECT * FROM converted WHERE debit <> 0 OR credit <> 0
  UNION ALL
  SELECT * FROM fallback;
$$;
REVOKE ALL ON FUNCTION public._report_lines(UUID, DATE, DATE, TEXT) FROM PUBLIC, anon, authenticated;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname IN ('save_invoice', 'duplicate_invoice', 'mark_invoice_sent', 'void_invoice',
                     'void_invoice_payment', 'record_invoice_refund', 'void_invoice_refund', 'invoice_history',
                     'generate_due_recurring_invoices', 'start_arrangement_billing', 'ar_aging',
                     'invoice_display_status', 'recurring_period_date', 'recurring_next_date'))          AS billing_functions,
  (SELECT count(*) FROM pg_class
   WHERE relnamespace = 'public'::regnamespace
     AND relname IN ('recurring_invoice_runs', 'invoice_refunds', 'service_packages') AND relrowsecurity) AS new_tables,
  (SELECT count(*) FROM public.invoices WHERE status NOT IN ('draft', 'sent', 'partially_paid', 'paid', 'void')) AS old_statuses,
  (SELECT count(*) FROM (SELECT 1 FROM public.invoices GROUP BY user_id, invoice_number HAVING count(*) > 1) d) AS duplicate_numbers,
  (SELECT count(*) FROM public.invoices WHERE client_id IS NOT NULL)                                  AS invoices_linked_to_clients,
  (SELECT count(*) FROM public.invoices WHERE client_id IS NULL)                                      AS invoices_not_linked,
  (SELECT count(*) FROM (SELECT journal_entry_id FROM public.journal_entry_lines
                         GROUP BY 1 HAVING sum(debit) <> sum(credit)) u)                              AS unbalanced_entries;
