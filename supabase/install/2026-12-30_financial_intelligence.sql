-- =============================================================================
-- ONE-TIME INSTALL for production: Financial Intelligence, phase 1. Paste the
-- whole file into the SQL Editor and run it once, after
-- 2026-12-29_client_portal_link.sql. Same content as
-- supabase/migrations/20261230100000_financial_intelligence.sql, in one
-- transaction: if anything fails, nothing is saved.
--
-- It adds six fi_* tables and their functions, and one permission
-- ("financial_intelligence"). It changes nothing in the books.
--
-- The check at the end should show fi_tables = 6, tables_without_rls = 0,
-- app_functions = 15, open_to_signed_out = 0, internal_open = 0.
--
-- Then run 2026-12-30_financial_intelligence_schedule.sql for the nightly run.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Financial Intelligence, phase 1: the analysis engine
--
-- Reads a set of books (the firm's own or a client's) and records findings:
-- what was detected, why it matters, the possible financial impact, what the
-- accountant should do, and a draft of what to recommend to the client.
--
-- It only READS the books (ledger, bank lines, reconciliations). It writes
-- nothing but its own fi_* tables: it never posts, changes or categorizes
-- anything, and nothing here is visible to clients.
--
--   fi_settings         thresholds, per firm and per set of books
--   fi_runs             each analysis: when, how complete the books were, figures
--   fi_findings         one row per issue (a stable key, so no duplicates)
--   fi_finding_evidence the ledger entries, bank lines and accounts behind it
--   fi_finding_events   append-only history of what people and the engine did
--   fi_recommendations  client wording: draft, approved or rejected
--
-- Every figure is worked out by SQL from posted entries. No AI is involved.
-- Safe to run twice.
-- =============================================================================
DO $$
BEGIN
  IF to_regprocedure('public._report_lines(uuid,date,date,text)') IS NULL
     OR to_regprocedure('public._report_accounts(uuid)') IS NULL THEN
    RAISE EXCEPTION 'financial_intelligence: install 20261219100000_ledger_reports.sql first';
  END IF;
  IF to_regclass('public.bank_reconciliations') IS NULL THEN
    RAISE EXCEPTION 'financial_intelligence: install 20261220100000_bank_reconciliation.sql first';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Permission: the financial_intelligence module
--    Owner and admins everything; accountants view and work; employees view
--    (their assigned clients only, as everywhere else in the books).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.default_module_permission(p_role TEXT, p_module TEXT, p_action TEXT)
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE SET search_path = public
AS $$
  SELECT CASE
    WHEN p_role = 'admin' THEN true
    WHEN p_role = 'accountant' THEN CASE
      WHEN p_action = 'view'   THEN p_module IN ('bookkeeping', 'invoices', 'payroll', 'tax', 'reports', 'crm', 'financial_intelligence')
      WHEN p_action = 'edit'   THEN p_module IN ('bookkeeping', 'invoices', 'tax', 'crm', 'financial_intelligence')
      ELSE false END
    WHEN p_role = 'employee' THEN CASE
      WHEN p_action = 'view'   THEN p_module IN ('bookkeeping', 'invoices', 'reports', 'crm', 'financial_intelligence')
      ELSE false END
    ELSE false
  END;
$$;

-- Staff whose access was set module by module have no row for the new module,
-- which would mean "no access". Give them what they already have in
-- Bookkeeping (the records findings are made from). Existing rows are kept.
INSERT INTO public.module_access (team_member_id, module_name, can_view, can_edit, can_delete)
SELECT ma.team_member_id, 'financial_intelligence', ma.can_view, ma.can_edit AND tm.role::text = 'accountant', false
FROM public.module_access ma JOIN public.team_members tm ON tm.id = ma.team_member_id
WHERE ma.module_name = 'bookkeeping'
ON CONFLICT (team_member_id, module_name) DO NOTHING;

-- The caller's role here: manage (owner, admin), work (investigate, decide),
-- view, or NULL. Portal clients always get NULL.
CREATE OR REPLACE FUNCTION public._fi_role(p_business_id UUID)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN NULL
    WHEN r.role IN ('owner', 'admin') THEN 'manage'
    WHEN r.role IN ('accountant', 'staff') THEN CASE
      WHEN b.owner_user_id IN (SELECT public.firm_ids_with('financial_intelligence', 'edit'))
       AND b.owner_user_id IN (SELECT public.firm_ids_with('financial_intelligence', 'view')) THEN 'work'
      WHEN b.owner_user_id IN (SELECT public.firm_ids_with('financial_intelligence', 'view')) THEN 'view'
    END
  END
  FROM public.businesses b CROSS JOIN LATERAL (SELECT public.business_role(b.id) AS role) r
  WHERE b.id = p_business_id;
$$;

-- Every set of books whose findings the caller may read (used by the policies).
CREATE OR REPLACE FUNCTION public.fi_business_ids()
RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT b.id FROM public.businesses b
  WHERE auth.uid() IS NOT NULL
    AND (b.owner_user_id = auth.uid()
         OR b.owner_user_id IN (SELECT tm.owner_id FROM public.team_members tm WHERE tm.user_id = auth.uid() AND tm.is_active))
    AND public._fi_role(b.id) IS NOT NULL;
$$;

-- -----------------------------------------------------------------------------
-- 2. Tables
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fi_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  business_id UUID REFERENCES public.businesses(id) ON DELETE CASCADE,   -- NULL = the firm's default
  settings JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS fi_settings_firm ON public.fi_settings (owner_user_id) WHERE business_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS fi_settings_business ON public.fi_settings (business_id) WHERE business_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.fi_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  as_of DATE NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'nightly')),
  -- ok: every check had enough history · limited: some did not · no_data: nothing posted yet
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'limited', 'no_data', 'failed')),
  checks_done TEXT[] NOT NULL DEFAULT '{}',
  completeness JSONB NOT NULL DEFAULT '{}'::jsonb,
  metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code TEXT,          -- SQLSTATE only: messages can contain client data
  requested_by UUID,
  started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS fi_runs_business_idx ON public.fi_runs (business_id, started_at DESC);

CREATE TABLE IF NOT EXISTS public.fi_findings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  client_id UUID REFERENCES public.clients(id) ON DELETE SET NULL,
  check_key TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  period DATE,                          -- the month a one-month finding is about
  category TEXT NOT NULL CHECK (category IN ('cash_flow', 'profitability', 'expenses', 'books_quality')),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'moderate', 'high', 'critical')),
  title TEXT NOT NULL,
  what_detected TEXT NOT NULL,
  why_it_matters TEXT NOT NULL,
  possible_impact TEXT NOT NULL,
  staff_action TEXT NOT NULL,
  facts JSONB NOT NULL DEFAULT '{}'::jsonb,
  measure NUMERIC NOT NULL DEFAULT 0,   -- how bad (higher is worse); decides when a closed finding comes back
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'under_review', 'action_required', 'waiting_client', 'resolved', 'dismissed')),
  assigned_to UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_by UUID, reviewed_at TIMESTAMPTZ,
  closed_by UUID, closed_at TIMESTAMPTZ, closed_reason TEXT, closed_measure NUMERIC, closed_severity TEXT,
  first_detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at TIMESTAMPTZ,               -- set when a later analysis no longer finds it
  last_run_id UUID REFERENCES public.fi_runs(id) ON DELETE SET NULL,
  UNIQUE (business_id, dedupe_key),
  CHECK (status NOT IN ('resolved', 'dismissed') OR closed_reason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS fi_findings_status_idx ON public.fi_findings (business_id, status);
CREATE INDEX IF NOT EXISTS fi_findings_assignee_idx ON public.fi_findings (assigned_to) WHERE assigned_to IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.fi_finding_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  finding_id UUID NOT NULL REFERENCES public.fi_findings(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('entry', 'bank_line', 'account')),
  entry_id UUID REFERENCES public.journal_entries(id) ON DELETE SET NULL,
  bank_line_id UUID REFERENCES public.client_statement_transactions(id) ON DELETE SET NULL,
  account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE SET NULL,
  label TEXT NOT NULL,
  item_date DATE,
  amount NUMERIC(15,2),
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS fi_finding_evidence_idx ON public.fi_finding_evidence (finding_id, sort);

CREATE TABLE IF NOT EXISTS public.fi_finding_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  finding_id UUID NOT NULL REFERENCES public.fi_findings(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  actor UUID,                           -- NULL = the engine
  kind TEXT NOT NULL CHECK (kind IN ('detected', 'detected_again', 'reopened', 'cleared', 'risk_changed', 'reviewed',
                                     'status', 'assigned', 'note', 'recommendation')),
  from_value TEXT, to_value TEXT, note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS fi_finding_events_idx ON public.fi_finding_events (finding_id, created_at);

CREATE TABLE IF NOT EXISTS public.fi_recommendations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  finding_id UUID NOT NULL REFERENCES public.fi_findings(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected')),
  source TEXT NOT NULL DEFAULT 'rule' CHECK (source IN ('rule', 'ai')),
  edited BOOLEAN NOT NULL DEFAULT false,
  decided_by UUID, decided_at TIMESTAMPTZ, decision_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status = 'draft' OR decided_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS fi_recommendations_one_draft ON public.fi_recommendations (finding_id) WHERE status = 'draft';
CREATE INDEX IF NOT EXISTS fi_recommendations_business_idx ON public.fi_recommendations (business_id, status);

-- History can't be rewritten (rows only go when their finding goes).
CREATE OR REPLACE FUNCTION public._fi_events_append_only()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'APPEND_ONLY: finding history cannot be changed';
END;
$$;
DROP TRIGGER IF EXISTS fi_events_append_only ON public.fi_finding_events;
CREATE TRIGGER fi_events_append_only BEFORE UPDATE ON public.fi_finding_events
  FOR EACH ROW EXECUTE FUNCTION public._fi_events_append_only();

-- Read through row security; every write goes through the functions below.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['fi_runs', 'fi_findings', 'fi_finding_evidence', 'fi_finding_events', 'fi_recommendations', 'fi_settings'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    IF t <> 'fi_settings' THEN
      EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
      EXECUTE format('DROP POLICY IF EXISTS "Firm can view" ON public.%I', t);
      EXECUTE format('CREATE POLICY "Firm can view" ON public.%I FOR SELECT TO authenticated USING (business_id IN (SELECT public.fi_business_ids()))', t);
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 3. Thresholds
-- -----------------------------------------------------------------------------
-- key, default, lowest and highest value accepted
CREATE OR REPLACE FUNCTION public._fi_setting_defs()
RETURNS TABLE (key TEXT, val NUMERIC, lo NUMERIC, hi NUMERIC) LANGUAGE sql IMMUTABLE AS $$
  VALUES ('min_amount', 250, 0, 1000000),          -- smaller differences are ignored
         ('cash_days_moderate', 60, 1, 730), ('cash_days_high', 30, 1, 730), ('cash_days_critical', 14, 0, 730),
         ('outflow_spike_ratio', 1.5, 1.05, 20), ('category_spike_ratio', 1.5, 1.05, 20),
         ('revenue_drop_pct', 15, 1, 100), ('expense_rise_pct', 15, 1, 1000),
         ('margin_drop_points', 5, 1, 100), ('payee_rise_pct', 20, 1, 1000),
         ('books_behind_days', 45, 10, 365), ('review_days', 30, 1, 365),
         ('undeposited_days', 30, 1, 365), ('reconcile_days', 60, 15, 730);
$$;

CREATE OR REPLACE FUNCTION public._fi_thresholds(p_business_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT (SELECT jsonb_object_agg(key, val) FROM public._fi_setting_defs())
    || COALESCE((SELECT s.settings FROM public.fi_settings s JOIN public.businesses b ON b.owner_user_id = s.owner_user_id
                 WHERE b.id = p_business_id AND s.business_id IS NULL), '{}'::jsonb)
    || COALESCE((SELECT s.settings FROM public.fi_settings s WHERE s.business_id = p_business_id), '{}'::jsonb);
$$;

-- -----------------------------------------------------------------------------
-- 4. Figures (internal: no permission check, not callable from the API)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_money(p NUMERIC)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p < 0 THEN '-' ELSE '' END || '$' || to_char(abs(round(COALESCE(p, 0), 2)), 'FM999,999,999,990.00');
$$;

-- Entries behind real activity: not opening balances, not voided entries, not
-- the mirror entries that void them.
CREATE OR REPLACE FUNCTION public._fi_entries(p_business_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (entry_id UUID, entry_date DATE, memo TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT e.id, e.entry_date, e.description
  FROM public.journal_entries e
  WHERE e.business_id = p_business_id AND e.status = 'posted'
    AND e.entry_date <= p_to AND (p_from IS NULL OR e.entry_date >= p_from)
    AND e.source_type IS DISTINCT FROM 'opening_balance'
    AND NOT EXISTS (SELECT 1 FROM public.journal_entries o WHERE o.id = e.reverses_entry_id AND o.status = 'voided')
    AND NOT EXISTS (SELECT 1 FROM public.journal_entry_lines l JOIN public.chart_of_accounts a ON a.id = l.account_id
                    WHERE l.journal_entry_id = e.id
                      AND (a.system_key = 'opening_balance_equity' OR a.report_group = 'equity.opening_balance'));
$$;

-- How far the books go: the last date with activity, the last month that is
-- complete in the books (not just on the calendar), and the first full month.
CREATE OR REPLACE FUNCTION public._fi_window(p_business_id UUID, p_as_of DATE)
RETURNS TABLE (books_through DATE, eval_month DATE, first_month DATE, months INTEGER)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_first DATE;
  v_m DATE;
BEGIN
  SELECT min(e.entry_date), max(e.entry_date) INTO v_first, books_through FROM public._fi_entries(p_business_id, NULL, p_as_of) e;
  IF books_through IS NULL THEN
    months := 0;
    RETURN NEXT;
    RETURN;
  END IF;
  v_m := date_trunc('month', books_through)::date;
  IF books_through < (v_m + interval '1 month - 8 days')::date THEN
    v_m := (v_m - interval '1 month')::date;
  END IF;
  eval_month := least(v_m, (date_trunc('month', p_as_of) - interval '1 month')::date);
  -- Books that start mid-month have a partial first month, unless an opening
  -- balance shows they were set up from its beginning.
  first_month := date_trunc('month', v_first)::date;
  IF extract(day FROM v_first) > 7 AND NOT EXISTS (
       SELECT 1 FROM public.journal_entries e
       WHERE e.business_id = p_business_id AND e.status = 'posted' AND e.source_type = 'opening_balance'
         AND e.entry_date BETWEEN first_month - 1 AND first_month + 6) THEN
    first_month := (first_month + interval '1 month')::date;
  END IF;
  months := greatest(0, ((extract(year FROM eval_month) - extract(year FROM first_month)) * 12
                         + extract(month FROM eval_month) - extract(month FROM first_month))::int + 1);
  RETURN NEXT;
END;
$$;

-- Income and expense per account and month, on the books' own basis, the same
-- lines the Profit and Loss reads. Positive = normal activity.
CREATE OR REPLACE FUNCTION public._fi_account_months(p_business_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (month DATE, account_id UUID, account_name TEXT, section TEXT, system_key TEXT, amount NUMERIC)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT date_trunc('month', r.entry_date)::date, a.id, a.name, a.section, a.system_key,
         sum(CASE WHEN a.account_class = 'income' THEN r.credit - r.debit ELSE r.debit - r.credit END)
  FROM public._report_lines(p_business_id, p_from, p_to,
         (SELECT accounting_method FROM public.businesses WHERE id = p_business_id)) r
  JOIN public._report_accounts(p_business_id) a ON a.id = r.account_id AND a.account_class IN ('income', 'cogs', 'expense')
  GROUP BY 1, 2, 3, 4, 5
  HAVING sum(r.credit - r.debit) <> 0;
$$;

-- One row per month (p_from is the first of a month). Cash in and out are the
-- net effect of each entry on bank and cash accounts, so a transfer between
-- the business's own accounts is neither.
CREATE OR REPLACE FUNCTION public._fi_monthly(p_business_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (month DATE, revenue NUMERIC, expenses NUMERIC, net_profit NUMERIC, cash_in NUMERIC, cash_out NUMERIC,
               operating_cash NUMERIC, investing_cash NUMERIC, financing_cash NUMERIC, cash_end NUMERIC)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH months AS (
    SELECT g::date AS m, (g + interval '1 month - 1 day')::date AS m_end
    FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 month') g
  ),
  accts AS (SELECT a.id, a.is_cash, a.cash_flow_activity AS act FROM public._report_accounts(p_business_id) a),
  pl AS (
    SELECT x.month AS m,
           sum(x.amount) FILTER (WHERE x.section IN ('income', 'other_income')) AS rev,
           sum(x.amount) FILTER (WHERE x.section IN ('cogs', 'expense', 'other_expense')) AS exp
    FROM public._fi_account_months(p_business_id, p_from, p_to) x GROUP BY 1
  ),
  per_entry AS (
    SELECT date_trunc('month', e.entry_date)::date AS m, e.entry_id,
           sum(l.debit - l.credit) FILTER (WHERE a.is_cash) AS cash,
           sum(l.credit - l.debit) FILTER (WHERE NOT a.is_cash AND a.act = 'operating') AS op,
           sum(l.credit - l.debit) FILTER (WHERE NOT a.is_cash AND a.act = 'investing') AS inv,
           sum(l.credit - l.debit) FILTER (WHERE NOT a.is_cash AND a.act = 'financing') AS fin
    FROM public._fi_entries(p_business_id, p_from, p_to) e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.entry_id
    JOIN accts a ON a.id = l.account_id
    GROUP BY 1, 2 HAVING bool_or(a.is_cash)
  ),
  flows AS (
    SELECT m, sum(greatest(cash, 0)) AS ci, sum(greatest(-cash, 0)) AS co, sum(op) AS op, sum(inv) AS inv, sum(fin) AS fin
    FROM per_entry GROUP BY m
  ),
  bal AS (   -- balances come from every ledger line, as on the balance sheet
    SELECT date_trunc('month', l.entry_date)::date AS m, sum(l.debit - l.credit) AS d
    FROM public.ledger_lines l JOIN accts a ON a.id = l.account_id AND a.is_cash
    WHERE l.business_id = p_business_id AND l.entry_date <= p_to GROUP BY 1
  )
  SELECT mo.m, COALESCE(pl.rev, 0), COALESCE(pl.exp, 0), COALESCE(pl.rev, 0) - COALESCE(pl.exp, 0),
         COALESCE(f.ci, 0), COALESCE(f.co, 0), COALESCE(f.op, 0), COALESCE(f.inv, 0), COALESCE(f.fin, 0),
         COALESCE((SELECT sum(b.d) FROM bal b WHERE b.m <= mo.m), 0)
  FROM months mo LEFT JOIN pl ON pl.m = mo.m LEFT JOIN flows f ON f.m = mo.m
  ORDER BY mo.m;
$$;

-- Balances from the ledger on a date, positive for the account's normal side.
CREATE OR REPLACE FUNCTION public._fi_balances(p_business_id UUID, p_as_of DATE)
RETURNS TABLE (account_id UUID, account_name TEXT, account_class TEXT, report_group TEXT, system_key TEXT,
               is_cash BOOLEAN, balance NUMERIC)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT a.id, a.name, a.account_class, a.report_group, a.system_key, a.is_cash,
         sum(CASE WHEN a.account_class IN ('liability', 'equity', 'income') THEN l.credit - l.debit ELSE l.debit - l.credit END)
  FROM public.ledger_lines l JOIN public._report_accounts(p_business_id) a ON a.id = l.account_id
  WHERE l.business_id = p_business_id AND l.entry_date <= p_as_of
  GROUP BY 1, 2, 3, 4, 5, 6;
$$;

CREATE OR REPLACE FUNCTION public._fi_avg(p NUMERIC[], p_from INTEGER, p_to INTEGER)
RETURNS NUMERIC LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(avg(x), 0) FROM unnest(p[p_from:p_to]) x;
$$;

-- -----------------------------------------------------------------------------
-- 5. Recording a finding
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_rank(p TEXT)
RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p WHEN 'low' THEN 1 WHEN 'moderate' THEN 2 WHEN 'high' THEN 3 WHEN 'critical' THEN 4 ELSE 0 END;
$$;

CREATE OR REPLACE FUNCTION public._fi_event(p_finding UUID, p_kind TEXT, p_from TEXT DEFAULT NULL, p_to TEXT DEFAULT NULL, p_note TEXT DEFAULT NULL)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.fi_finding_events (finding_id, business_id, actor, kind, from_value, to_value, note)
  SELECT f.id, f.business_id, CASE WHEN p_kind IN ('detected', 'detected_again', 'reopened', 'cleared', 'risk_changed') THEN NULL ELSE auth.uid() END,
         p_kind, p_from, p_to, p_note
  FROM public.fi_findings f WHERE f.id = p_finding;
$$;

-- p_text: {title, what, why, impact, staff, client}; client may be null (an
-- internal matter). A closed finding stays closed, unless it had gone away
-- after being resolved and is back, or is clearly worse (a higher risk level
-- or 25% more).
CREATE OR REPLACE FUNCTION public._fi_detect(
  p_run UUID, p_business_id UUID, p_check TEXT, p_suffix TEXT, p_period DATE, p_category TEXT, p_severity TEXT,
  p_measure NUMERIC, p_text JSONB, p_facts JSONB, p_evidence JSONB DEFAULT '[]'::jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_key TEXT := concat_ws(':', p_check, p_suffix, to_char(p_period, 'YYYY-MM'));
  v_client TEXT := NULLIF(p_text->>'client', '');
  f public.fi_findings%ROWTYPE;
  v_id UUID;
BEGIN
  SELECT * INTO f FROM public.fi_findings WHERE business_id = p_business_id AND dedupe_key = v_key FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.fi_findings (business_id, client_id, check_key, dedupe_key, period, category, severity, title,
      what_detected, why_it_matters, possible_impact, staff_action, facts, measure, last_run_id)
    SELECT b.id, b.client_id, p_check, v_key, p_period, p_category, p_severity, p_text->>'title',
      p_text->>'what', p_text->>'why', p_text->>'impact', p_text->>'staff', p_facts, p_measure, p_run
    FROM public.businesses b WHERE b.id = p_business_id
    RETURNING id INTO v_id;
    PERFORM public._fi_event(v_id, 'detected', NULL, p_severity);
  ELSE
    v_id := f.id;
    IF f.status IN ('resolved', 'dismissed') THEN
      IF NOT (public._fi_rank(p_severity) > public._fi_rank(f.closed_severity)
              OR p_measure > f.closed_measure * 1.25
              OR (f.status = 'resolved' AND f.cleared_at IS NOT NULL)) THEN
        UPDATE public.fi_findings SET last_run_id = p_run, last_detected_at = now(), cleared_at = NULL WHERE id = v_id;
        RETURN;
      END IF;
      PERFORM public._fi_event(v_id, 'reopened', f.status, 'new',
        CASE WHEN f.status = 'resolved' AND f.cleared_at IS NOT NULL THEN 'Detected again after it had gone away'
             ELSE 'Clearly worse than when it was closed' END);
      f.status := 'new';
    ELSE
      IF f.cleared_at IS NOT NULL THEN PERFORM public._fi_event(v_id, 'detected_again'); END IF;
      IF f.severity <> p_severity THEN PERFORM public._fi_event(v_id, 'risk_changed', f.severity, p_severity); END IF;
    END IF;
    UPDATE public.fi_findings SET
      severity = p_severity, title = p_text->>'title', what_detected = p_text->>'what', why_it_matters = p_text->>'why',
      possible_impact = p_text->>'impact', staff_action = p_text->>'staff', facts = p_facts, measure = p_measure,
      last_run_id = p_run, last_detected_at = now(), cleared_at = NULL, status = f.status,
      closed_by = NULL, closed_at = NULL, closed_reason = NULL, closed_measure = NULL, closed_severity = NULL,
      reviewed_by = CASE WHEN f.status = 'new' THEN NULL ELSE reviewed_by END,
      reviewed_at = CASE WHEN f.status = 'new' THEN NULL ELSE reviewed_at END
    WHERE id = v_id;
    DELETE FROM public.fi_finding_evidence WHERE finding_id = v_id;
  END IF;

  INSERT INTO public.fi_finding_evidence (finding_id, business_id, kind, entry_id, bank_line_id, account_id, label, item_date, amount, sort)
  SELECT v_id, p_business_id, x->>'kind', (x->>'entry_id')::uuid, (x->>'bank_line_id')::uuid, (x->>'account_id')::uuid,
         left(COALESCE(NULLIF(x->>'label', ''), 'No description'), 300), (x->>'date')::date, (x->>'amount')::numeric, i::int
  FROM jsonb_array_elements(COALESCE(p_evidence, '[]'::jsonb)) WITH ORDINALITY AS t(x, i);

  -- Client wording: refresh an untouched draft; never touch one a person has
  -- edited, approved or rejected.
  IF v_client IS NOT NULL THEN
    UPDATE public.fi_recommendations SET body = v_client WHERE finding_id = v_id AND status = 'draft' AND NOT edited AND source = 'rule';
    -- One draft per time the finding is opened (or reopened).
    IF NOT EXISTS (SELECT 1 FROM public.fi_recommendations q WHERE q.finding_id = v_id AND q.created_at >= COALESCE(
                     (SELECT max(e.created_at) FROM public.fi_finding_events e WHERE e.finding_id = v_id AND e.kind = 'reopened'), '-infinity')) THEN
      INSERT INTO public.fi_recommendations (finding_id, business_id, body, created_at)
      VALUES (v_id, p_business_id, v_client, clock_timestamp()) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. The analysis
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_analyze(p_business_id UUID, p_as_of DATE, p_trigger TEXT, p_user UUID)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_run UUID;
  s JSONB := public._fi_thresholds(p_business_id);
  v_min NUMERIC := (s->>'min_amount')::numeric;
  w RECORD; r RECORD;
  n INTEGER := 0;                       -- months of history used; index n = the month being looked at
  v_from DATE; v_eval_end DATE; v_mon TEXT; v_period3 TEXT; v_prior3 TEXT;
  m DATE[]; rev NUMERIC[]; ex NUMERIC[]; net NUMERIC[]; cin NUMERIC[]; cout NUMERIC[]; op NUMERIC[];
  v_done TEXT[] := ARRAY[]::TEXT[];
  v_cash NUMERIC; v_a NUMERIC; v_b NUMERIC; v_c NUMERIC; v_days NUMERIC; v_pct NUMERIC;
  v_sev TEXT; v_n INTEGER; v_ev JSONB; v_series JSONB; v_d DATE;
  v_pending INTEGER; v_pending_amt NUMERIC;
  v_ca NUMERIC; v_cl NUMERIC; v_debt NUMERIC; v_ar NUMERIC; v_ap NUMERIC;
BEGIN
  INSERT INTO public.fi_runs (business_id, as_of, trigger, requested_by)
  VALUES (p_business_id, p_as_of, p_trigger, p_user) RETURNING id INTO v_run;

  SELECT * INTO w FROM public._fi_window(p_business_id, p_as_of);
  SELECT count(*), COALESCE(sum(t.amount), 0) INTO v_pending, v_pending_amt
  FROM public.client_statement_transactions t
  WHERE t.business_id = p_business_id AND t.status = 'for_review' AND t.txn_date <= p_as_of;

  -- ---- Bank lines nobody has reviewed (works even with nothing posted) ------
  v_done := v_done || 'unreviewed_lines'::text;
  v_d := p_as_of - (s->>'review_days')::int;
  SELECT count(*) AS count, sum(t.amount) FILTER (WHERE t.direction = 'in') AS money_in, sum(t.amount) FILTER (WHERE t.direction = 'out') AS money_out, min(t.txn_date) AS oldest
    INTO r FROM public.client_statement_transactions t
    WHERE t.business_id = p_business_id AND t.status = 'for_review' AND t.txn_date < v_d;
  IF r.count > 0 THEN
    SELECT jsonb_agg(x) INTO v_ev FROM (
      SELECT 'bank_line' AS kind, t.id AS bank_line_id, COALESCE(NULLIF(t.payee, ''), t.description) AS label, t.txn_date AS date,
             CASE t.direction WHEN 'in' THEN t.amount ELSE -t.amount END AS amount
      FROM public.client_statement_transactions t
      WHERE t.business_id = p_business_id AND t.status = 'for_review' AND t.txn_date < v_d
      ORDER BY t.amount DESC, t.id LIMIT 8) x;
    PERFORM public._fi_detect(v_run, p_business_id, 'unreviewed_lines', NULL, NULL, 'books_quality',
      CASE WHEN r.count >= 100 THEN 'high' WHEN r.count >= 10 THEN 'moderate' ELSE 'low' END, r.count, jsonb_build_object(
      'title', 'Bank transactions waiting for review',
      'what', format('%s bank transaction(s) older than %s days have not been reviewed. The oldest is dated %s.', r.count, s->>'review_days', to_char(r.oldest, 'Mon FMDD, YYYY')),
      'why', 'Until they are reviewed they are not in the books, so reports, balances and this analysis leave them out.',
      'impact', format('%s of money in and %s of money out are missing from the figures.', public._fi_money(r.money_in), public._fi_money(r.money_out)),
      'staff', 'Review and approve these transactions, or exclude the ones that do not belong. Then run the analysis again.'),
      jsonb_build_object('count', r.count, 'oldest', r.oldest), v_ev);
  END IF;

  IF w.books_through IS NULL THEN
    UPDATE public.fi_findings SET cleared_at = now()
      WHERE business_id = p_business_id AND check_key = ANY (v_done) AND last_run_id IS DISTINCT FROM v_run AND cleared_at IS NULL;
    UPDATE public.fi_runs SET status = 'no_data', checks_done = v_done, finished_at = clock_timestamp(),
      completeness = jsonb_build_object('months', 0, 'pending_lines', v_pending, 'pending_amount', v_pending_amt) WHERE id = v_run;
    RETURN v_run;
  END IF;

  -- ---- Balances -------------------------------------------------------------
  SELECT COALESCE(sum(b.balance) FILTER (WHERE b.is_cash), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.is_cash OR b.report_group IN ('asset.receivable', 'asset.inventory', 'asset.other_current')), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.report_group IN ('liability.payable', 'liability.credit_card', 'liability.other_current')), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.report_group IN ('liability.loan', 'liability.credit_card', 'liability.other')), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.report_group = 'asset.receivable'), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.report_group = 'liability.payable'), 0)
    INTO v_cash, v_ca, v_cl, v_debt, v_ar, v_ap
  FROM public._fi_balances(p_business_id, p_as_of) b;

  v_done := v_done || 'negative_cash'::text;
  FOR r IN SELECT * FROM public._fi_balances(p_business_id, p_as_of) b WHERE b.is_cash AND b.balance < 0 ORDER BY b.balance LOOP
    PERFORM public._fi_detect(v_run, p_business_id, 'negative_cash', r.account_id::text, NULL, 'cash_flow',
      CASE WHEN v_cash < 0 THEN 'critical' ELSE 'high' END, -r.balance, jsonb_build_object(
      'title', format('%s has a negative balance', r.account_name),
      'what', format('The books show %s in %s on %s.', public._fi_money(r.balance), r.account_name, to_char(p_as_of, 'Mon FMDD, YYYY')),
      'why', 'Either the account is overdrawn, or deposits or transfers are missing from the books. Both need attention.',
      'impact', format('If the account is really overdrawn, %s is needed to bring it back to zero, before any bank fees.', public._fi_money(-r.balance)),
      'staff', 'Compare the balance with the latest bank statement. Look for missing deposits, transfers recorded once instead of twice, and duplicate payments.',
      'client', format('Our records show %s below zero. Please send us the latest statement for this account so we can confirm the balance, and hold non-urgent payments from it until we do.', r.account_name)),
      jsonb_build_object('balance', r.balance, 'total_cash', v_cash),
      jsonb_build_array(jsonb_build_object('kind', 'account', 'account_id', r.account_id, 'label', r.account_name, 'date', p_as_of, 'amount', r.balance)));
  END LOOP;

  -- ---- Books quality --------------------------------------------------------
  v_done := v_done || ARRAY['books_behind', 'uncategorized', 'undeposited', 'unclassified', 'unreconciled'];
  v_n := p_as_of - w.books_through;
  IF v_n > (s->>'books_behind_days')::int THEN
    PERFORM public._fi_detect(v_run, p_business_id, 'books_behind', NULL, NULL, 'books_quality',
      CASE WHEN v_n > 2 * (s->>'books_behind_days')::int THEN 'high' ELSE 'moderate' END, v_n, jsonb_build_object(
      'title', 'The books are behind',
      'what', format('The last recorded activity is from %s, %s days ago.', to_char(w.books_through, 'Mon FMDD, YYYY'), v_n),
      'why', 'Newer problems cannot be seen until the books catch up. This analysis only covers the period that is recorded.',
      'impact', 'Cash, profit and tax estimates may be out of date. The amount cannot be estimated until the missing activity is recorded.',
      'staff', 'Import the missing bank statements and approve the transactions.',
      'client', format('We have your records up to %s. Please send us the bank and credit card statements since then so we can bring your books up to date.', to_char(w.books_through, 'Mon FMDD, YYYY'))),
      jsonb_build_object('books_through', w.books_through, 'days', v_n));
  END IF;

  v_d := (date_trunc('month', p_as_of) - interval '11 months')::date;
  SELECT COALESCE(sum(abs(x.amount)), 0) INTO v_a FROM public._fi_account_months(p_business_id, v_d, p_as_of) x
    WHERE x.system_key IN ('uncategorized_income', 'uncategorized_expense');
  SELECT COALESCE(sum(abs(x.amount)), 0) INTO v_b FROM public._fi_account_months(p_business_id, v_d, p_as_of) x;
  IF v_a > 0 AND v_a >= v_min THEN
    SELECT jsonb_agg(x) INTO v_ev FROM (
      SELECT 'entry' AS kind, l.entry_id, COALESCE(NULLIF(l.description, ''), l.memo) AS label, l.entry_date AS date, l.debit + l.credit AS amount
      FROM public.ledger_lines l JOIN public._fi_entries(p_business_id, v_d, p_as_of) e ON e.entry_id = l.entry_id
      JOIN public.chart_of_accounts a ON a.id = l.account_id AND a.system_key IN ('uncategorized_income', 'uncategorized_expense')
      ORDER BY l.debit + l.credit DESC, l.line_id LIMIT 8) x;
    PERFORM public._fi_detect(v_run, p_business_id, 'uncategorized', NULL, NULL, 'books_quality',
      CASE WHEN v_a > 0.05 * v_b THEN 'moderate' ELSE 'low' END, v_a, jsonb_build_object(
      'title', 'Uncategorized income or expenses',
      'what', format('%s recorded since %s is in an "Uncategorized" account.', public._fi_money(v_a), to_char(v_d, 'FMMonth YYYY')),
      'why', 'Uncategorized amounts make category reports unreliable and can cause deductions to be missed at tax time.',
      'impact', format('Up to %s of deductions or income could end up on the wrong line.', public._fi_money(v_a)),
      'staff', 'Open each transaction and choose the right category. Ask the client where the purpose is not clear.',
      'client', 'A few of your transactions need more detail before we can categorize them. We will send you a short list; a one-line note on what each was for is enough.'),
      jsonb_build_object('amount', v_a, 'since', v_d), v_ev);
  END IF;

  v_d := p_as_of - (s->>'undeposited_days')::int;
  SELECT greatest(0, COALESCE(sum(l.debit - l.credit) FILTER (WHERE l.entry_date <= v_d), 0) - COALESCE(sum(l.credit) FILTER (WHERE l.entry_date > v_d), 0))
    INTO v_a FROM public.ledger_lines l JOIN public.chart_of_accounts a ON a.id = l.account_id AND a.system_key = 'undeposited_funds'
    WHERE l.business_id = p_business_id AND l.entry_date <= p_as_of;
  IF v_a > 0 AND v_a >= v_min THEN
    PERFORM public._fi_detect(v_run, p_business_id, 'undeposited', NULL, NULL, 'books_quality', 'moderate', v_a, jsonb_build_object(
      'title', 'Old balance in Undeposited Funds',
      'what', format('%s has been in Undeposited Funds for more than %s days.', public._fi_money(v_a), s->>'undeposited_days'),
      'why', 'Customer payments wait here until they are matched to a bank deposit. Old amounts usually mean the deposit was recorded separately, which can count income twice, or that a payment was never deposited.',
      'impact', format('Income could be overstated, or cash missing, by up to %s.', public._fi_money(v_a)),
      'staff', 'Match these payments to the bank deposits they were part of. If the deposit was posted as income, correct it so the income counts once.'),
      jsonb_build_object('amount', v_a));
  END IF;

  SELECT count(*) AS count, sum(abs(b.balance)) AS sum, jsonb_agg(jsonb_build_object('kind', 'account', 'account_id', b.account_id, 'label', b.account_name, 'date', p_as_of, 'amount', b.balance)) AS ev
    INTO r FROM public._fi_balances(p_business_id, p_as_of) b WHERE b.account_class IS NULL AND b.balance <> 0;
  IF r.count > 0 THEN
    PERFORM public._fi_detect(v_run, p_business_id, 'unclassified', NULL, NULL, 'books_quality', 'high', r.sum, jsonb_build_object(
      'title', 'Accounts without a type',
      'what', format('%s account(s) with a balance have no account type.', r.count),
      'why', 'They are left out of every total, so the balance sheet will not balance.',
      'impact', format('%s is missing from the financial statements.', public._fi_money(r.sum)),
      'staff', 'Set the type of these accounts in the chart of accounts.'), jsonb_build_object('count', r.count, 'amount', r.sum), r.ev);
  END IF;

  v_d := p_as_of - (s->>'reconcile_days')::int;
  SELECT count(*) AS count, jsonb_agg(jsonb_build_object('kind', 'account', 'account_id', x.id, 'label', x.name || CASE WHEN x.last IS NULL THEN ' (never reconciled)' ELSE ' (last reconciled ' || to_char(x.last, 'Mon FMDD, YYYY') || ')' END) ORDER BY x.last NULLS FIRST, x.name) AS ev
    INTO r FROM (
      SELECT a.id, a.name, (SELECT max(br.period_end) FROM public.bank_reconciliations br WHERE br.account_id = a.id AND br.status = 'reconciled') AS last
      FROM public.chart_of_accounts a
      WHERE a.business_id = p_business_id AND a.is_bank_account AND a.is_active AND a.name <> 'Cash on Hand'
        AND EXISTS (SELECT 1 FROM public.ledger_lines l WHERE l.account_id = a.id AND l.entry_date < v_d)) x
    WHERE x.last IS NULL OR x.last < v_d;
  IF r.count > 0 THEN
    PERFORM public._fi_detect(v_run, p_business_id, 'unreconciled', NULL, NULL, 'books_quality', 'low', r.count, jsonb_build_object(
      'title', 'Bank accounts not reconciled',
      'what', format('%s account(s) have not been reconciled in the last %s days.', r.count, s->>'reconcile_days'),
      'why', 'Reconciling proves the books agree with the bank. Until then, missing or duplicate transactions can go unnoticed.',
      'impact', 'Unknown until the accounts are reconciled.',
      'staff', 'Reconcile these accounts to their latest statements.'), jsonb_build_object('count', r.count), r.ev);
  END IF;

  -- ---- Trends over complete months -----------------------------------------
  n := least(w.months, 24);
  IF n >= 1 THEN
    v_from := (w.eval_month - make_interval(months => n - 1))::date;
    v_eval_end := (w.eval_month + interval '1 month - 1 day')::date;
    v_mon := to_char(w.eval_month, 'FMMonth YYYY');
    SELECT array_agg(x.month ORDER BY x.month), array_agg(x.revenue ORDER BY x.month), array_agg(x.expenses ORDER BY x.month),
           array_agg(x.net_profit ORDER BY x.month), array_agg(x.cash_in ORDER BY x.month), array_agg(x.cash_out ORDER BY x.month),
           array_agg(x.operating_cash ORDER BY x.month)
      INTO m, rev, ex, net, cin, cout, op
    FROM public._fi_monthly(p_business_id, v_from, v_eval_end) x;
  END IF;

  IF n >= 3 THEN
    v_period3 := to_char(m[n-2], 'Mon YYYY') || ' to ' || to_char(m[n], 'Mon YYYY');

    v_done := v_done || 'cash_runway'::text;
    v_a := public._fi_avg(cout, n-2, n);
    IF v_cash > 0 AND v_a > 0 AND v_a >= v_min THEN
      v_days := floor(v_cash / (v_a * 12 / 365));
      v_sev := CASE WHEN v_days < (s->>'cash_days_critical')::numeric THEN 'critical'
                    WHEN v_days < (s->>'cash_days_high')::numeric THEN 'high'
                    WHEN v_days < (s->>'cash_days_moderate')::numeric THEN 'moderate' END;
      IF v_sev IS NOT NULL THEN
        SELECT jsonb_agg(jsonb_build_object('kind', 'account', 'account_id', b.account_id, 'label', b.account_name, 'date', p_as_of, 'amount', b.balance) ORDER BY b.balance DESC)
          INTO v_ev FROM public._fi_balances(p_business_id, p_as_of) b WHERE b.is_cash AND b.balance <> 0;
        PERFORM public._fi_detect(v_run, p_business_id, 'cash_runway', NULL, NULL, 'cash_flow', v_sev, 365 / greatest(v_days, 1), jsonb_build_object(
          'title', 'Low cash cushion',
          'what', format('Cash on hand is %s. Money going out averaged %s a month (%s), so cash covers about %s days of spending.', public._fi_money(v_cash), public._fi_money(v_a), v_period3, v_days),
          'why', 'A small cushion leaves little room for a late customer payment or an unexpected bill.',
          'impact', format('If no money came in, cash would run out in about %s days. Money coming in averaged %s a month over the same period.', v_days, public._fi_money(public._fi_avg(cin, n-2, n))),
          'staff', 'Check the cash balance against the bank, then list the bills, payroll and taxes due in the next 30 days and the income expected.',
          'client', format('Your cash covers about %s days of typical spending. We suggest going over the next month''s bills with us, following up on unpaid invoices, and putting off spending that can wait.', v_days)),
          jsonb_build_object('cash', v_cash, 'average_monthly_out', v_a, 'days', v_days), v_ev);
      END IF;
    END IF;

    v_done := v_done || 'operating_cash_negative'::text;
    SELECT jsonb_agg(jsonb_build_object('month', to_char(m[i], 'YYYY-MM'), 'amount', op[i]) ORDER BY i) INTO v_series FROM generate_series(greatest(1, n-5), n) i;
    v_a := op[n-2] + op[n-1] + op[n];
    IF op[n-2] < 0 AND op[n-1] < 0 AND op[n] < 0 AND -v_a >= v_min THEN
      PERFORM public._fi_detect(v_run, p_business_id, 'operating_cash_negative', NULL, NULL, 'cash_flow',
        CASE WHEN v_cash <= 0 OR -v_a > v_cash THEN 'high' ELSE 'moderate' END, -v_a, jsonb_build_object(
        'title', 'Operations are using cash',
        'what', format('Day-to-day operations used more cash than they brought in for three months in a row: %s in total (%s).', public._fi_money(-v_a), v_period3),
        'why', 'A business that spends more than it collects has to rely on savings, loans or the owner to keep going.',
        'impact', format('At this rate, cash falls by about %s a month. Cash on hand is %s.', public._fi_money(-v_a / 3), public._fi_money(v_cash)),
        'staff', 'Find out whether customers are paying slower, costs have gone up or sales are down. The cash flow page shows each month.',
        'client', format('Over the last three months your day-to-day operations used about %s more cash than they brought in. Let''s look at when customers pay and which costs could be reduced.', public._fi_money(-v_a))),
        jsonb_build_object('total', v_a, 'series', v_series));
    END IF;

    v_done := v_done || 'net_loss'::text;
    v_a := net[n-2] + net[n-1] + net[n]; v_b := rev[n-2] + rev[n-1] + rev[n];
    SELECT jsonb_agg(jsonb_build_object('month', to_char(m[i], 'YYYY-MM'), 'amount', net[i]) ORDER BY i) INTO v_series FROM generate_series(greatest(1, n-5), n) i;
    IF v_a < 0 AND -v_a >= v_min THEN
      PERFORM public._fi_detect(v_run, p_business_id, 'net_loss', NULL, NULL, 'profitability',
        CASE WHEN -v_a > 0.10 * v_b THEN 'high' ELSE 'moderate' END, -v_a, jsonb_build_object(
        'title', 'Loss over the last three months',
        'what', format('Expenses were %s more than revenue for %s: revenue %s, expenses %s.', public._fi_money(-v_a), v_period3, public._fi_money(v_b), public._fi_money(v_b - v_a)),
        'why', 'Continued losses use up cash and make it harder to borrow.',
        'impact', format('About %s a month at the current pace.', public._fi_money(-v_a / 3)),
        'staff', 'Rule out timing first: missing income, annual bills paid at once, or personal spending recorded as business expense. Then review the largest expense categories.',
        'client', format('For %s your expenses were %s more than your revenue. We would like to go over pricing and your largest costs with you.', v_period3, public._fi_money(-v_a))),
        jsonb_build_object('revenue', v_b, 'loss', -v_a, 'series', v_series));
    END IF;
  END IF;

  IF n >= 6 THEN
    v_prior3 := to_char(m[n-5], 'Mon YYYY') || ' to ' || to_char(m[n-3], 'Mon YYYY');
    v_done := v_done || ARRAY['revenue_decline', 'expense_increase', 'margin_decline'];

    v_a := public._fi_avg(rev, n-2, n); v_b := public._fi_avg(rev, n-5, n-3);
    v_pct := CASE WHEN v_b > 0 THEN round(100 * (v_b - v_a) / v_b, 1) ELSE 0 END;
    -- With a year of earlier history, a normal seasonal dip is not reported.
    IF v_b >= v_min AND v_b - v_a >= v_min AND v_pct >= (s->>'revenue_drop_pct')::numeric
       AND NOT (n >= 15 AND public._fi_avg(rev, n-14, n-12) > 0 AND v_a >= 0.95 * public._fi_avg(rev, n-14, n-12)) THEN
      SELECT jsonb_agg(jsonb_build_object('month', to_char(m[i], 'YYYY-MM'), 'amount', rev[i]) ORDER BY i) INTO v_series FROM generate_series(n-5, n) i;
      PERFORM public._fi_detect(v_run, p_business_id, 'revenue_decline', NULL, NULL, 'profitability',
        CASE WHEN v_pct >= 2 * (s->>'revenue_drop_pct')::numeric THEN 'high' ELSE 'moderate' END, v_pct, jsonb_build_object(
        'title', 'Revenue is falling',
        'what', format('Revenue averaged %s a month in %s, down %s%% from %s a month in %s.', public._fi_money(v_a), v_period3, v_pct, public._fi_money(v_b), v_prior3),
        'why', 'Most costs do not fall with sales, so a drop in revenue reaches profit and cash quickly.',
        'impact', format('About %s less revenue each month than before.', public._fi_money(v_b - v_a)),
        'staff', format('First confirm that all income for %s is recorded. Then compare sales by customer to see where the change comes from.%s', v_period3, CASE WHEN n < 15 THEN ' There is not enough history yet to tell whether this is seasonal.' ELSE '' END),
        'client', format('Your revenue averaged %s a month recently, compared with %s a month before that. Is this expected for the season, or has something changed with your customers?', public._fi_money(v_a), public._fi_money(v_b))),
        jsonb_build_object('recent_average', v_a, 'earlier_average', v_b, 'change_pct', -v_pct, 'series', v_series));
    END IF;

    v_a := public._fi_avg(ex, n-2, n); v_b := public._fi_avg(ex, n-5, n-3);
    v_pct := CASE WHEN v_b > 0 THEN round(100 * (v_a - v_b) / v_b, 1) ELSE 0 END;
    v_c := public._fi_avg(rev, n-5, n-3);
    v_c := CASE WHEN v_c > 0 THEN round(100 * (public._fi_avg(rev, n-2, n) - v_c) / v_c, 1) ELSE 0 END;
    -- Costs that grow no faster than sales are normal growth.
    IF v_b >= v_min AND v_a - v_b >= v_min AND v_pct >= (s->>'expense_rise_pct')::numeric AND v_pct > v_c
       AND NOT (n >= 15 AND public._fi_avg(ex, n-14, n-12) > 0 AND v_a <= 1.05 * public._fi_avg(ex, n-14, n-12)) THEN
      SELECT jsonb_agg(jsonb_build_object('month', to_char(m[i], 'YYYY-MM'), 'amount', ex[i]) ORDER BY i) INTO v_series FROM generate_series(n-5, n) i;
      PERFORM public._fi_detect(v_run, p_business_id, 'expense_increase', NULL, NULL, 'expenses',
        CASE WHEN v_pct >= 2 * (s->>'expense_rise_pct')::numeric THEN 'high' ELSE 'moderate' END, v_pct, jsonb_build_object(
        'title', 'Expenses are rising faster than revenue',
        'what', format('Expenses averaged %s a month in %s, up %s%% from %s a month in %s. Revenue changed by %s%%.', public._fi_money(v_a), v_period3, v_pct, public._fi_money(v_b), v_prior3, v_c),
        'why', 'When costs grow faster than sales, each sale earns less.',
        'impact', format('About %s more spending each month than before.', public._fi_money(v_a - v_b)),
        'staff', 'Use the expense analysis to see which categories grew, and separate one-time costs from ongoing ones.',
        'client', format('Your expenses averaged %s a month recently, up from %s. We can show you which categories grew and which are worth a closer look.', public._fi_money(v_a), public._fi_money(v_b))),
        jsonb_build_object('recent_average', v_a, 'earlier_average', v_b, 'change_pct', v_pct, 'revenue_change_pct', v_c, 'series', v_series));
    END IF;

    -- Margin: only when revenue is steady, so a drop in sales isn't reported twice.
    v_a := rev[n-2] + rev[n-1] + rev[n]; v_b := rev[n-5] + rev[n-4] + rev[n-3];
    IF v_a >= v_min AND v_b >= v_min AND abs(v_a - v_b) < v_b * (s->>'revenue_drop_pct')::numeric / 100 THEN
      v_c := round(100 * (net[n-5] + net[n-4] + net[n-3]) / v_b, 1);
      v_pct := round(100 * (net[n-2] + net[n-1] + net[n]) / v_a, 1);
      IF v_c - v_pct >= (s->>'margin_drop_points')::numeric THEN
        PERFORM public._fi_detect(v_run, p_business_id, 'margin_decline', NULL, NULL, 'profitability',
          CASE WHEN v_c - v_pct >= 3 * (s->>'margin_drop_points')::numeric THEN 'high' ELSE 'moderate' END, v_c - v_pct, jsonb_build_object(
          'title', 'Profit margin is shrinking',
          'what', format('Net profit was %s%% of revenue in %s, down from %s%% in %s, while revenue stayed about the same.', v_pct, v_period3, v_c, v_prior3),
          'why', 'Sales are holding but less of each dollar is kept, which usually means costs went up without a price change.',
          'impact', format('About %s less profit each month on the same sales.', public._fi_money((v_c - v_pct) / 100 * v_a / 3)),
          'staff', 'Compare cost categories between the two periods, starting with direct costs.',
          'client', format('Your sales are steady, but you kept about %s%% of each sales dollar as profit recently, compared with %s%% before. It may be time to review prices or supplier costs.', v_pct, v_c)),
          jsonb_build_object('margin', v_pct, 'earlier_margin', v_c));
      END IF;
    END IF;
  END IF;

  IF n >= 7 THEN
    v_done := v_done || ARRAY['outflow_spike', 'category_spike', 'payee_increase'];

    v_a := cout[n]; v_b := public._fi_avg(cout, n-6, n-1);
    IF v_b >= v_min AND v_a - v_b >= v_min AND v_a >= v_b * (s->>'outflow_spike_ratio')::numeric THEN
      SELECT jsonb_agg(x) INTO v_ev FROM (
        SELECT 'entry' AS kind, e.entry_id, e.memo AS label, e.entry_date AS date, sum(l.debit - l.credit) AS amount
        FROM public._fi_entries(p_business_id, w.eval_month, v_eval_end) e
        JOIN public.journal_entry_lines l ON l.journal_entry_id = e.entry_id
        JOIN public._report_accounts(p_business_id) a ON a.id = l.account_id AND a.is_cash
        GROUP BY 2, 3, 4 HAVING sum(l.debit - l.credit) < 0 ORDER BY 5, 2 LIMIT 6) x;
      PERFORM public._fi_detect(v_run, p_business_id, 'outflow_spike', NULL, w.eval_month, 'cash_flow',
        CASE WHEN v_a >= 2.5 * v_b THEN 'high' ELSE 'moderate' END, v_a / v_b, jsonb_build_object(
        'title', format('Unusually high cash out in %s', v_mon),
        'what', format('%s went out in %s, compared with an average of %s a month over the six months before.', public._fi_money(v_a), v_mon, public._fi_money(v_b)),
        'why', 'A sudden increase can be a planned purchase, or a payment that was duplicated or not expected.',
        'impact', format('%s more than usual left the accounts in the month.', public._fi_money(v_a - v_b)),
        'staff', 'Review the largest payments listed below and confirm each one was expected.',
        'client', format('Your payments in %s were higher than usual (%s). Please confirm the larger ones were planned.', v_mon, public._fi_money(v_a))),
        jsonb_build_object('amount', v_a, 'average', v_b), v_ev);
    END IF;

    FOR r IN
      SELECT x.account_id, x.account_name, sum(x.amount) FILTER (WHERE x.month = w.eval_month) AS now_amt,
             COALESCE(sum(x.amount) FILTER (WHERE x.month < w.eval_month), 0) / 6 AS avg_amt
      FROM public._fi_account_months(p_business_id, m[n-6], v_eval_end) x
      WHERE x.section IN ('cogs', 'expense', 'other_expense') AND x.system_key IS DISTINCT FROM 'uncategorized_expense'
      GROUP BY 1, 2
      HAVING sum(x.amount) FILTER (WHERE x.month < w.eval_month) > 0
         AND sum(x.amount) FILTER (WHERE x.month = w.eval_month) >= (s->>'category_spike_ratio')::numeric * sum(x.amount) FILTER (WHERE x.month < w.eval_month) / 6
         AND sum(x.amount) FILTER (WHERE x.month = w.eval_month) - sum(x.amount) FILTER (WHERE x.month < w.eval_month) / 6 >= greatest(v_min, 0.05 * ex[n])
      ORDER BY 3 DESC LIMIT 5
    LOOP
      SELECT jsonb_agg(x) INTO v_ev FROM (
        SELECT 'entry' AS kind, l.entry_id, COALESCE(NULLIF(l.description, ''), l.memo) AS label, l.entry_date AS date, l.debit - l.credit AS amount
        FROM public.ledger_lines l JOIN public._fi_entries(p_business_id, w.eval_month, v_eval_end) e ON e.entry_id = l.entry_id
        WHERE l.account_id = r.account_id ORDER BY l.debit - l.credit DESC, l.line_id LIMIT 6) x;
      PERFORM public._fi_detect(v_run, p_business_id, 'category_spike', r.account_id::text, w.eval_month, 'expenses',
        CASE WHEN r.now_amt >= 2 * (s->>'category_spike_ratio')::numeric * r.avg_amt THEN 'high' ELSE 'moderate' END, r.now_amt / r.avg_amt, jsonb_build_object(
        'title', format('%s was higher than usual in %s', r.account_name, v_mon),
        'what', format('%s was %s in %s. The average for the six months before was %s.', r.account_name, public._fi_money(r.now_amt), v_mon, public._fi_money(r.avg_amt)),
        'why', 'A jump in one category can be a one-time purchase, a price increase, or a transaction in the wrong category.',
        'impact', format('%s above the usual amount for the month.', public._fi_money(r.now_amt - r.avg_amt)),
        'staff', 'Check the transactions below: right category, not entered twice, and a business expense.',
        'client', format('Your spending on %s was %s in %s, compared with about %s in a usual month. Was this a one-time cost?', lower(r.account_name), public._fi_money(r.now_amt), v_mon, public._fi_money(r.avg_amt))),
        jsonb_build_object('amount', r.now_amt, 'average', r.avg_amt), v_ev);
    END LOOP;

    -- Regular charges (paid in at least 4 of the 6 months before, always about
    -- the same) that went up.
    FOR r IN
      WITH lines AS (
        SELECT public.bank_payee_key(t.payee, t.description) AS k, COALESCE(NULLIF(btrim(t.payee), ''), t.description) AS label,
               date_trunc('month', t.txn_date)::date AS mo, t.amount
        FROM public.client_statement_transactions t JOIN public.chart_of_accounts a ON a.id = t.account_id AND a.account_class IN ('expense', 'cogs')
        WHERE t.business_id = p_business_id AND t.status IN ('approved', 'matched') AND t.direction = 'out'
          AND t.txn_date BETWEEN m[n-6] AND v_eval_end
      ), per_month AS (SELECT k, max(label) AS label, mo, sum(amount) AS amt FROM lines WHERE k IS NOT NULL GROUP BY k, mo)
      SELECT p.k, max(p.label) AS label, max(p.amt) FILTER (WHERE p.mo = w.eval_month) AS now_amt, avg(p.amt) FILTER (WHERE p.mo < w.eval_month) AS avg_amt
      FROM per_month p GROUP BY p.k
      HAVING count(*) FILTER (WHERE p.mo < w.eval_month) >= 4
         AND max(p.amt) FILTER (WHERE p.mo < w.eval_month) <= 1.3 * min(p.amt) FILTER (WHERE p.mo < w.eval_month)
         AND max(p.amt) FILTER (WHERE p.mo = w.eval_month) >= avg(p.amt) FILTER (WHERE p.mo < w.eval_month) * (1 + (s->>'payee_rise_pct')::numeric / 100)
         AND max(p.amt) FILTER (WHERE p.mo = w.eval_month) - avg(p.amt) FILTER (WHERE p.mo < w.eval_month) >= v_min / 5
      ORDER BY 3 DESC LIMIT 5
    LOOP
      v_pct := round(100 * (r.now_amt - r.avg_amt) / r.avg_amt, 1);
      SELECT jsonb_agg(x) INTO v_ev FROM (
        SELECT 'bank_line' AS kind, t.id AS bank_line_id, COALESCE(NULLIF(btrim(t.payee), ''), t.description) AS label, t.txn_date AS date, -t.amount AS amount
        FROM public.client_statement_transactions t
        WHERE t.business_id = p_business_id AND t.status IN ('approved', 'matched') AND t.direction = 'out'
          AND t.txn_date BETWEEN m[n-6] AND v_eval_end AND public.bank_payee_key(t.payee, t.description) = r.k
        ORDER BY t.txn_date DESC, t.id LIMIT 7) x;
      PERFORM public._fi_detect(v_run, p_business_id, 'payee_increase', md5(r.k), w.eval_month, 'expenses',
        CASE WHEN v_pct >= 50 THEN 'moderate' ELSE 'low' END, v_pct, jsonb_build_object(
        'title', left(format('Regular payment to %s went up', r.label), 200),
        'what', format('Payments to %s were %s in %s, up %s%% from a usual %s a month.', r.label, public._fi_money(r.now_amt), v_mon, v_pct, public._fi_money(r.avg_amt)),
        'why', 'Small increases in regular charges are easy to miss and repeat every month.',
        'impact', format('About %s more a year if it stays at the new amount.', public._fi_money((r.now_amt - r.avg_amt) * 12)),
        'staff', 'Check that it was not charged twice, then ask the client whether they agreed to the new price.',
        'client', format('What you pay %s went from about %s to %s a month. Did you agree to this change? If not, it may be worth calling them.', r.label, public._fi_money(r.avg_amt), public._fi_money(r.now_amt))),
        jsonb_build_object('amount', r.now_amt, 'average', r.avg_amt, 'change_pct', v_pct), v_ev);
    END LOOP;
  END IF;

  -- ---- Findings this analysis looked for and did not find any more ----------
  FOR r IN
    UPDATE public.fi_findings f SET cleared_at = now()
    WHERE f.business_id = p_business_id AND f.check_key = ANY (v_done) AND f.last_run_id IS DISTINCT FROM v_run
      AND f.cleared_at IS NULL AND (f.period IS NULL OR f.period >= w.eval_month)
    RETURNING f.id
  LOOP
    PERFORM public._fi_event(r.id, 'cleared');
  END LOOP;

  UPDATE public.fi_runs SET
    status = CASE WHEN n >= 7 THEN 'ok' ELSE 'limited' END, checks_done = v_done, finished_at = clock_timestamp(),
    completeness = jsonb_build_object('books_through', w.books_through, 'eval_month', w.eval_month, 'months', w.months,
      'pending_lines', v_pending, 'pending_amount', v_pending_amt),
    metrics = jsonb_build_object('cash', v_cash, 'receivable', v_ar, 'payable', v_ap,
      'current_assets', v_ca, 'current_liabilities', v_cl, 'debt', v_debt)
      || CASE WHEN n >= 1 THEN jsonb_build_object('revenue', rev[n], 'expenses', ex[n], 'net_profit', net[n]) ELSE '{}'::jsonb END
      || CASE WHEN n >= 3 THEN jsonb_build_object(
           'revenue_3m', rev[n-2] + rev[n-1] + rev[n], 'net_profit_3m', net[n-2] + net[n-1] + net[n],
           'cash_out_avg', round(public._fi_avg(cout, n-2, n), 2), 'operating_cash_3m', op[n-2] + op[n-1] + op[n],
           'cash_days', CASE WHEN v_cash > 0 AND public._fi_avg(cout, n-2, n) > 0
                             THEN floor(v_cash / (public._fi_avg(cout, n-2, n) * 12 / 365)) END) ELSE '{}'::jsonb END
  WHERE id = v_run;
  RETURN v_run;
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. Running it
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_require(p_business_id UUID, p_level TEXT)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_role TEXT := public._fi_role(p_business_id);
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: these books were not found';
  END IF;
  IF (p_level = 'work' AND v_role = 'view') OR (p_level = 'manage' AND v_role <> 'manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: you don''t have permission to do this';
  END IF;
  RETURN v_role;
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_run_analysis(p_business_id UUID)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._fi_require(p_business_id, 'work');
  IF NOT pg_try_advisory_xact_lock(hashtext('fi_run'), hashtext(p_business_id::text)) THEN
    RAISE EXCEPTION 'BUSY: these books are being analyzed right now. Try again in a moment.';
  END IF;
  RETURN public._fi_analyze(p_business_id, current_date, 'manual', auth.uid());
END;
$$;

-- The nightly run: every set of books not analyzed yet today. One failure does
-- not stop the rest. Called by the scheduler, not from the app.
CREATE OR REPLACE FUNCTION public.fi_run_due(p_limit INTEGER DEFAULT 200)
RETURNS TABLE (analyzed INTEGER, failed INTEGER) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b RECORD; v_code TEXT;
BEGIN
  analyzed := 0; failed := 0;
  FOR b IN
    SELECT x.id FROM public.businesses x LEFT JOIN public.clients c ON c.id = x.client_id
    WHERE x.archived_at IS NULL AND (x.client_id IS NULL OR c.status = 'active')
      AND (EXISTS (SELECT 1 FROM public.journal_entries e WHERE e.business_id = x.id AND e.status = 'posted')
           OR EXISTS (SELECT 1 FROM public.client_statement_transactions t WHERE t.business_id = x.id))
      AND NOT EXISTS (SELECT 1 FROM public.fi_runs r WHERE r.business_id = x.id AND r.trigger = 'nightly' AND r.as_of = current_date)
    ORDER BY (SELECT max(r.started_at) FROM public.fi_runs r WHERE r.business_id = x.id) NULLS FIRST, x.id
    LIMIT greatest(1, p_limit)
  LOOP
    IF NOT pg_try_advisory_xact_lock(hashtext('fi_run'), hashtext(b.id::text)) THEN CONTINUE; END IF;
    BEGIN
      PERFORM public._fi_analyze(b.id, current_date, 'nightly', NULL);
      analyzed := analyzed + 1;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_code = RETURNED_SQLSTATE;
      INSERT INTO public.fi_runs (business_id, as_of, trigger, status, error_code, finished_at)
      VALUES (b.id, current_date, 'nightly', 'failed', v_code, clock_timestamp());
      failed := failed + 1;
    END;
  END LOOP;
  DELETE FROM public.fi_runs WHERE started_at < now() - interval '120 days';
  RETURN NEXT;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. Reading
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fi_portfolio()
RETURNS TABLE (business_id UUID, client_id UUID, name TEXT, kind TEXT, role TEXT, last_run_at TIMESTAMPTZ, run_status TEXT,
               completeness JSONB, metrics JSONB, open_count INTEGER, worst TEXT, critical_count INTEGER, high_count INTEGER, drafts INTEGER)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT b.id, b.client_id, COALESCE(NULLIF(trim(c.business_name), ''), c.client_name, b.name),
         CASE WHEN b.client_id IS NULL THEN 'firm' ELSE 'client' END, public._fi_role(b.id),
         r.started_at, r.status, r.completeness, r.metrics, COALESCE(f.n, 0)::int,
         CASE f.worst WHEN 4 THEN 'critical' WHEN 3 THEN 'high' WHEN 2 THEN 'moderate' WHEN 1 THEN 'low' END,
         COALESCE(f.crit, 0)::int, COALESCE(f.high, 0)::int,
         (SELECT count(*) FROM public.fi_recommendations q JOIN public.fi_findings g ON g.id = q.finding_id
          WHERE q.business_id = b.id AND q.status = 'draft' AND g.status NOT IN ('resolved', 'dismissed'))::int
  FROM public.businesses b LEFT JOIN public.clients c ON c.id = b.client_id
  LEFT JOIN LATERAL (SELECT * FROM public.fi_runs x WHERE x.business_id = b.id ORDER BY x.started_at DESC LIMIT 1) r ON true
  LEFT JOIN LATERAL (
    SELECT count(*) AS n, max(public._fi_rank(g.severity)) AS worst, count(*) FILTER (WHERE g.severity = 'critical') AS crit,
           count(*) FILTER (WHERE g.severity = 'high') AS high
    FROM public.fi_findings g WHERE g.business_id = b.id AND g.status NOT IN ('resolved', 'dismissed')) f ON true
  WHERE b.archived_at IS NULL AND b.id IN (SELECT public.fi_business_ids())
  ORDER BY f.worst DESC NULLS LAST, f.n DESC NULLS LAST, 3;
$$;

CREATE OR REPLACE FUNCTION public.fi_overview(p_business_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_role TEXT := public._fi_require(p_business_id, 'view');
  v_run public.fi_runs%ROWTYPE;
  w RECORD;
BEGIN
  SELECT * INTO v_run FROM public.fi_runs r WHERE r.business_id = p_business_id AND r.status <> 'failed' ORDER BY r.started_at DESC LIMIT 1;
  SELECT * INTO w FROM public._fi_window(p_business_id, current_date);
  RETURN jsonb_build_object(
    'role', v_role,
    'run', CASE WHEN v_run.id IS NOT NULL THEN jsonb_build_object('at', v_run.started_at, 'status', v_run.status,
             'completeness', v_run.completeness, 'metrics', v_run.metrics) END,
    'last_failed_at', (SELECT max(r.started_at) FROM public.fi_runs r WHERE r.business_id = p_business_id AND r.status = 'failed'
                       AND r.started_at > COALESCE(v_run.started_at, '-infinity')),
    'books_changed', v_run.id IS NOT NULL AND EXISTS (SELECT 1 FROM public.journal_entries e
                       WHERE e.business_id = p_business_id AND greatest(e.created_at, e.updated_at) > v_run.finished_at),
    'window', jsonb_build_object('books_through', w.books_through, 'eval_month', w.eval_month, 'first_month', w.first_month, 'months', w.months),
    'cash_accounts', COALESCE((SELECT jsonb_agg(jsonb_build_object('account_id', b.account_id, 'name', b.account_name, 'balance', b.balance) ORDER BY b.balance DESC)
                       FROM public._fi_balances(p_business_id, current_date) b
                       JOIN public.chart_of_accounts a ON a.id = b.account_id
                       WHERE b.is_cash AND (a.is_active OR b.balance <> 0)), '[]'::jsonb),
    -- null = these books don't track it
    'receivable', (SELECT sum(b.balance) FROM public._fi_balances(p_business_id, current_date) b WHERE b.report_group = 'asset.receivable'),
    'payable', (SELECT sum(b.balance) FROM public._fi_balances(p_business_id, current_date) b WHERE b.report_group = 'liability.payable'),
    'areas', (SELECT jsonb_agg(jsonb_build_object('key', a.key, 'status', CASE
                 WHEN a.worst = 4 THEN 'critical' WHEN a.worst = 3 THEN 'warning' WHEN a.worst = 2 THEN 'attention'
                 WHEN NOT a.enough THEN 'not_enough_data' ELSE 'healthy' END, 'open', a.open) ORDER BY a.sort)
              FROM (SELECT d.key, d.sort, COALESCE(v_run.checks_done @> d.needs, false) AND w.books_through IS NOT NULL AS enough,
                           (SELECT max(public._fi_rank(f.severity)) FROM public.fi_findings f WHERE f.business_id = p_business_id AND f.category = d.key
                              AND f.status NOT IN ('resolved', 'dismissed') AND f.cleared_at IS NULL) AS worst,
                           (SELECT count(*) FROM public.fi_findings f WHERE f.business_id = p_business_id AND f.category = d.key
                              AND f.status NOT IN ('resolved', 'dismissed')) AS open
                    FROM (VALUES ('cash_flow', 1, ARRAY['cash_runway', 'operating_cash_negative']), ('profitability', 2, ARRAY['net_loss', 'revenue_decline']),
                                 ('expenses', 3, ARRAY['expense_increase', 'category_spike']), ('books_quality', 4, ARRAY['uncategorized'])) AS d(key, sort, needs)) a),
    'counts', (SELECT jsonb_build_object(
                 'open', count(*) FILTER (WHERE f.status NOT IN ('resolved', 'dismissed')),
                 'new', count(*) FILTER (WHERE f.status = 'new'),
                 'critical', count(*) FILTER (WHERE f.severity = 'critical' AND f.status NOT IN ('resolved', 'dismissed')),
                 'high', count(*) FILTER (WHERE f.severity = 'high' AND f.status NOT IN ('resolved', 'dismissed')),
                 'drafts', (SELECT count(*) FROM public.fi_recommendations q JOIN public.fi_findings g ON g.id = q.finding_id
                            WHERE q.business_id = p_business_id AND q.status = 'draft' AND g.status NOT IN ('resolved', 'dismissed')))
               FROM public.fi_findings f WHERE f.business_id = p_business_id));
END;
$$;

CREATE OR REPLACE FUNCTION public._fi_check_range(p_from DATE, p_to DATE)
RETURNS void LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to OR extract(day FROM p_from) <> 1 OR p_to > p_from + 1900 THEN
    RAISE EXCEPTION 'INVALID_PERIOD: choose a period of up to five years that starts on the first of a month';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_monthly(p_business_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (month DATE, revenue NUMERIC, expenses NUMERIC, net_profit NUMERIC, cash_in NUMERIC, cash_out NUMERIC,
               operating_cash NUMERIC, investing_cash NUMERIC, financing_cash NUMERIC, cash_end NUMERIC)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._fi_require(p_business_id, 'view');
  PERFORM public._fi_check_range(p_from, p_to);
  RETURN QUERY SELECT * FROM public._fi_monthly(p_business_id, p_from, p_to);
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_expenses(p_business_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (month DATE, account_id UUID, account_name TEXT, section TEXT, amount NUMERIC)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._fi_require(p_business_id, 'view');
  PERFORM public._fi_check_range(p_from, p_to);
  RETURN QUERY SELECT x.month, x.account_id, x.account_name, x.section, x.amount
    FROM public._fi_account_months(p_business_id, p_from, p_to) x
    WHERE x.section IN ('cogs', 'expense', 'other_expense') ORDER BY 1, 5 DESC;
END;
$$;

-- Who the money went to, from reviewed bank lines (client books).
CREATE OR REPLACE FUNCTION public.fi_payees(p_business_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (payee TEXT, payments INTEGER, months INTEGER, total NUMERIC, last_date DATE)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._fi_require(p_business_id, 'view');
  PERFORM public._fi_check_range(p_from, p_to);
  RETURN QUERY
  SELECT max(COALESCE(NULLIF(btrim(t.payee), ''), t.description)), count(*)::int,
         count(DISTINCT date_trunc('month', t.txn_date))::int, sum(t.amount), max(t.txn_date)
  FROM public.client_statement_transactions t JOIN public.chart_of_accounts a ON a.id = t.account_id AND a.account_class IN ('expense', 'cogs')
  WHERE t.business_id = p_business_id AND t.status IN ('approved', 'matched') AND t.direction = 'out'
    AND t.txn_date BETWEEN p_from AND p_to AND public.bank_payee_key(t.payee, t.description) IS NOT NULL
  GROUP BY public.bank_payee_key(t.payee, t.description) ORDER BY 4 DESC LIMIT 15;
END;
$$;

-- People a finding of these books can be assigned to: those who can open them.
CREATE OR REPLACE FUNCTION public._fi_assignee_ids(p_business_id UUID)
RETURNS SETOF UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT b.owner_user_id FROM public.businesses b WHERE b.id = p_business_id
  UNION
  SELECT tm.user_id FROM public.businesses b LEFT JOIN public.clients c ON c.id = b.client_id
  JOIN public.team_members tm ON tm.owner_id = b.owner_user_id AND tm.is_active AND tm.user_id IS NOT NULL
  WHERE b.id = p_business_id
    AND (tm.role::text IN ('admin', 'accountant') OR b.client_id IS NULL OR c.assigned_staff_id = tm.user_id);
$$;

CREATE OR REPLACE FUNCTION public.fi_assignees(p_business_id UUID)
RETURNS TABLE (user_id UUID, name TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._fi_require(p_business_id, 'view');
  RETURN QUERY
  SELECT i.id, COALESCE(NULLIF(trim(tm.first_name || ' ' || tm.last_name), ''), NULLIF(trim(p.full_name), ''), split_part(u.email, '@', 1))::text
  FROM public._fi_assignee_ids(p_business_id) i(id)
  JOIN auth.users u ON u.id = i.id LEFT JOIN public.profiles p ON p.id = i.id
  LEFT JOIN public.businesses b ON b.id = p_business_id
  LEFT JOIN public.team_members tm ON tm.user_id = i.id AND tm.owner_id = b.owner_user_id AND tm.is_active
  ORDER BY 2;
END;
$$;

-- -----------------------------------------------------------------------------
-- 9. What staff do with a finding
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_open(p_finding_id UUID)
RETURNS public.fi_findings LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE f public.fi_findings;
BEGIN
  SELECT * INTO f FROM public.fi_findings WHERE id = p_finding_id FOR UPDATE;
  IF f.id IS NULL OR public._fi_role(f.business_id) IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: this alert was not found';
  END IF;
  PERFORM public._fi_require(f.business_id, 'work');
  RETURN f;
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_set_status(p_finding_id UUID, p_status TEXT, p_note TEXT DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  f public.fi_findings := public._fi_open(p_finding_id);
  v_note TEXT := NULLIF(btrim(p_note), '');
  v_close BOOLEAN := p_status IN ('resolved', 'dismissed');
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('new', 'under_review', 'action_required', 'waiting_client', 'resolved', 'dismissed') THEN
    RAISE EXCEPTION 'INVALID_STATUS: unknown status';
  END IF;
  IF length(v_note) > 2000 THEN RAISE EXCEPTION 'TOO_LONG: keep the note under 2,000 characters'; END IF;
  IF v_close AND v_note IS NULL THEN
    RAISE EXCEPTION 'REASON_REQUIRED: say how this was resolved or why it is dismissed';
  END IF;
  IF f.status = p_status THEN RETURN; END IF;
  UPDATE public.fi_findings SET status = p_status,
    closed_by = CASE WHEN v_close THEN auth.uid() END, closed_at = CASE WHEN v_close THEN now() END,
    closed_reason = CASE WHEN v_close THEN v_note END,
    closed_measure = CASE WHEN v_close THEN measure END, closed_severity = CASE WHEN v_close THEN severity END,
    reviewed_by = CASE WHEN p_status = 'new' THEN NULL ELSE COALESCE(reviewed_by, auth.uid()) END,
    reviewed_at = CASE WHEN p_status = 'new' THEN NULL ELSE COALESCE(reviewed_at, now()) END
  WHERE id = f.id;
  PERFORM public._fi_event(f.id, 'status', f.status, p_status, v_note);
  PERFORM public._audit(f.business_id, 'fi_status', 'fi_finding', f.id, jsonb_build_object('from', f.status, 'to', p_status));
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_mark_reviewed(p_finding_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE f public.fi_findings := public._fi_open(p_finding_id);
BEGIN
  IF f.reviewed_at IS NOT NULL THEN RETURN; END IF;
  UPDATE public.fi_findings SET reviewed_by = auth.uid(), reviewed_at = now(),
    status = CASE WHEN status = 'new' THEN 'under_review' ELSE status END WHERE id = f.id;
  PERFORM public._fi_event(f.id, 'reviewed');
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_assign(p_finding_id UUID, p_user_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE f public.fi_findings := public._fi_open(p_finding_id);
BEGIN
  IF p_user_id IS NOT NULL AND p_user_id NOT IN (SELECT public._fi_assignee_ids(f.business_id)) THEN
    RAISE EXCEPTION 'INVALID_ASSIGNEE: this person can''t open these books';
  END IF;
  IF f.assigned_to IS NOT DISTINCT FROM p_user_id THEN RETURN; END IF;
  UPDATE public.fi_findings SET assigned_to = p_user_id WHERE id = f.id;
  PERFORM public._fi_event(f.id, 'assigned', f.assigned_to::text, p_user_id::text);
  PERFORM public._audit(f.business_id, 'fi_assign', 'fi_finding', f.id, jsonb_build_object('to', p_user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_add_note(p_finding_id UUID, p_note TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE f public.fi_findings := public._fi_open(p_finding_id); v TEXT := NULLIF(btrim(p_note), '');
BEGIN
  IF v IS NULL THEN RAISE EXCEPTION 'EMPTY: write a note first'; END IF;
  IF length(v) > 2000 THEN RAISE EXCEPTION 'TOO_LONG: keep the note under 2,000 characters'; END IF;
  PERFORM public._fi_event(f.id, 'note', NULL, NULL, v);
END;
$$;

-- Approving freezes the wording. It does not send anything: sharing with the
-- client portal is a later step with its own confirmation.
CREATE OR REPLACE FUNCTION public.fi_decide_recommendation(p_recommendation_id UUID, p_decision TEXT, p_body TEXT DEFAULT NULL, p_reason TEXT DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  q public.fi_recommendations%ROWTYPE;
  f public.fi_findings;
  v_body TEXT := NULLIF(btrim(p_body), '');
  v_reason TEXT := NULLIF(btrim(p_reason), '');
BEGIN
  SELECT * INTO q FROM public.fi_recommendations WHERE id = p_recommendation_id;
  IF q.id IS NULL OR public._fi_role(q.business_id) IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: this recommendation was not found';
  END IF;
  f := public._fi_open(q.finding_id);
  SELECT * INTO q FROM public.fi_recommendations WHERE id = p_recommendation_id FOR UPDATE;
  IF length(v_body) > 4000 OR length(v_reason) > 2000 THEN RAISE EXCEPTION 'TOO_LONG: the text is too long'; END IF;
  IF p_decision = 'approve' THEN
    IF q.status <> 'draft' THEN RAISE EXCEPTION 'ALREADY_DECIDED: this recommendation was already decided'; END IF;
    IF f.status = 'dismissed' THEN RAISE EXCEPTION 'DISMISSED: this alert was dismissed. Reopen it first.'; END IF;
    UPDATE public.fi_recommendations SET status = 'approved', body = COALESCE(v_body, body),
      edited = edited OR COALESCE(v_body <> body, false), decided_by = auth.uid(), decided_at = now(), decision_reason = v_reason
    WHERE id = q.id;
  ELSIF p_decision = 'reject' THEN
    IF q.status = 'rejected' THEN RETURN; END IF;
    IF v_reason IS NULL THEN RAISE EXCEPTION 'REASON_REQUIRED: say why this is rejected'; END IF;
    UPDATE public.fi_recommendations SET status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_reason = v_reason WHERE id = q.id;
  ELSE
    RAISE EXCEPTION 'INVALID_DECISION: approve or reject';
  END IF;
  PERFORM public._fi_event(f.id, 'recommendation', q.status, CASE p_decision WHEN 'approve' THEN 'approved' ELSE 'rejected' END, v_reason);
  PERFORM public._audit(f.business_id, 'fi_recommendation', 'fi_recommendation', q.id, jsonb_build_object('decision', p_decision));
END;
$$;

-- -----------------------------------------------------------------------------
-- 10. Settings (owner and admins)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fi_get_settings(p_business_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._fi_require(p_business_id, 'view');
  RETURN jsonb_build_object(
    'defaults', (SELECT jsonb_object_agg(key, val) FROM public._fi_setting_defs()),
    'limits', (SELECT jsonb_object_agg(key, jsonb_build_array(lo, hi)) FROM public._fi_setting_defs()),
    'firm', COALESCE((SELECT s.settings FROM public.fi_settings s JOIN public.businesses b ON b.owner_user_id = s.owner_user_id
                      WHERE b.id = p_business_id AND s.business_id IS NULL), '{}'::jsonb),
    'books', COALESCE((SELECT s.settings FROM public.fi_settings s WHERE s.business_id = p_business_id), '{}'::jsonb),
    'effective', public._fi_thresholds(p_business_id));
END;
$$;

-- p_scope: 'firm' (all the firm's books) or 'books' (only these). The values
-- replace the ones saved before; leave a key out to use the level above.
CREATE OR REPLACE FUNCTION public.fi_save_settings(p_business_id UUID, p_scope TEXT, p_settings JSONB)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE k TEXT; d RECORD; v_owner UUID; e JSONB;
BEGIN
  PERFORM public._fi_require(p_business_id, 'manage');
  IF p_scope IS NULL OR p_scope NOT IN ('firm', 'books') OR p_settings IS NULL OR jsonb_typeof(p_settings) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_SETTING: invalid settings';
  END IF;
  FOR k IN SELECT jsonb_object_keys(p_settings) LOOP
    SELECT * INTO d FROM public._fi_setting_defs() x WHERE x.key = k;
    IF NOT FOUND OR jsonb_typeof(p_settings->k) <> 'number' OR (p_settings->>k)::numeric NOT BETWEEN d.lo AND d.hi THEN
      RAISE EXCEPTION 'INVALID_SETTING: % must be a number between % and %', replace(k, '_', ' '), COALESCE(d.lo, 0), COALESCE(d.hi, 0);
    END IF;
  END LOOP;
  SELECT b.owner_user_id INTO v_owner FROM public.businesses b WHERE b.id = p_business_id;
  DELETE FROM public.fi_settings s WHERE s.owner_user_id = v_owner
    AND s.business_id IS NOT DISTINCT FROM CASE p_scope WHEN 'books' THEN p_business_id END;
  IF p_settings <> '{}'::jsonb THEN
    INSERT INTO public.fi_settings (owner_user_id, business_id, settings, updated_by)
    VALUES (v_owner, CASE p_scope WHEN 'books' THEN p_business_id END, p_settings, auth.uid());
  END IF;
  e := public._fi_thresholds(p_business_id);
  IF NOT ((e->>'cash_days_critical')::numeric <= (e->>'cash_days_high')::numeric AND (e->>'cash_days_high')::numeric <= (e->>'cash_days_moderate')::numeric) THEN
    RAISE EXCEPTION 'INVALID_SETTING: cash days must go down from Moderate to High to Critical';
  END IF;
  PERFORM public._audit(p_business_id, 'fi_settings', 'fi_settings', NULL, jsonb_build_object('scope', p_scope, 'settings', p_settings));
END;
$$;

-- -----------------------------------------------------------------------------
-- 11. Who can call what: nothing by default, then the app's functions
-- -----------------------------------------------------------------------------
DO $$
DECLARE f RECORD;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig, p.proname FROM pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE 'fi\_%' OR p.proname LIKE '\_fi\_%') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    IF f.proname LIKE 'fi\_%' AND f.proname <> 'fi_run_due' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.sig);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.fi_run_due(INTEGER) TO service_role;
  END IF;
END $$;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'fi\_%') AS fi_tables,
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'fi\_%' AND NOT c.relrowsecurity) AS tables_without_rls,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'fi\_%'
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS app_functions,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE 'fi\_%' OR p.proname LIKE '\_fi\_%')
     AND has_function_privilege('anon', p.oid, 'EXECUTE')) AS open_to_signed_out,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE '\_fi\_%' OR p.proname = 'fi_run_due')
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS internal_open;
