-- =============================================================================
-- ONE-TIME INSTALL for production: AI insights.
-- Open a SQL query (not a Logs query), paste the whole file and run it once,
-- after 2027-01-02_risk_monitoring.sql. The bank connections file (2027-01-01)
-- is NOT needed.
-- Same content as supabase/migrations/20270103100000_ai_insights.sql, in one
-- transaction: if anything fails, nothing is saved.
--
-- It is installed switched OFF and nothing is sent to the AI. To make it
-- available later, run this on its own:
--     UPDATE public.fi_ai_platform SET enabled = true;
-- and to switch it off again for everyone:
--     UPDATE public.fi_ai_platform SET enabled = false;
--
-- The check at the end should show functions_installed = 7, switched_on = 0,
-- open_to_signed_out = 0, internal_open = 0.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Financial Intelligence: AI insights
--
-- The AI explains alerts the analysis has already found. It gets the kind of
-- alert, its level, month and figures: no names, no bank text, no contact or
-- account details. It writes placeholders where figures belong and the server
-- fills them in from the books. Everything is a draft until staff approve it,
-- approving sends nothing, and nothing in the books is changed.
--
-- Two switches, both off at first: one for the whole platform (fi_ai_platform,
-- SQL only) and one per firm (its owner or admins). Both have monthly limits.
-- Safe to run twice.
-- =============================================================================
DO $$
BEGIN
  IF to_regprocedure('public._fi_require(uuid,text)') IS NULL OR to_regprocedure('public.fi_business_ids()') IS NULL THEN
    RAISE EXCEPTION 'Run the Financial Intelligence update first.';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fi_ai_platform (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  enabled BOOLEAN NOT NULL DEFAULT false,
  firm_monthly_max INTEGER NOT NULL DEFAULT 100 CHECK (firm_monthly_max BETWEEN 1 AND 10000),
  total_monthly_max INTEGER NOT NULL DEFAULT 500 CHECK (total_monthly_max BETWEEN 1 AND 100000)
);
INSERT INTO public.fi_ai_platform (id) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS public.fi_ai_settings (
  owner_user_id UUID PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT false,
  monthly_limit INTEGER NOT NULL DEFAULT 50 CHECK (monthly_limit BETWEEN 1 AND 10000),
  updated_by UUID, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.fi_ai_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  requested_by UUID,
  model TEXT, input_tokens INTEGER, output_tokens INTEGER,   -- tokens are set once the AI service has charged for the run
  error TEXT CHECK (length(error) <= 200),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS fi_ai_runs_owner_idx ON public.fi_ai_runs (owner_user_id, started_at);
CREATE UNIQUE INDEX IF NOT EXISTS fi_ai_runs_one_running ON public.fi_ai_runs (business_id) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS public.fi_insights (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES public.fi_ai_runs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  explanation TEXT NOT NULL CHECK (length(explanation) BETWEEN 1 AND 4000),
  next_step TEXT NOT NULL CHECK (length(next_step) BETWEEN 1 AND 2000),
  client_text TEXT CHECK (length(client_text) BETWEEN 1 AND 4000),   -- null = nothing for the client
  figures JSONB NOT NULL DEFAULT '[]'::jsonb,                        -- [{label, value, finding_id}]: every figure used, from the books
  finding_ids UUID[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected', 'replaced')),
  edited BOOLEAN NOT NULL DEFAULT false,
  decided_by UUID, decided_at TIMESTAMPTZ, decision_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status IN ('draft', 'replaced') OR decided_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS fi_insights_business_idx ON public.fi_insights (business_id, status, created_at);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['fi_ai_platform', 'fi_ai_settings', 'fi_ai_runs', 'fi_insights'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS "Firm can view" ON public.fi_insights;
CREATE POLICY "Firm can view" ON public.fi_insights FOR SELECT TO authenticated USING (business_id IN (SELECT public.fi_business_ids()));
GRANT SELECT ON public.fi_insights TO authenticated;

-- -----------------------------------------------------------------------------
-- 2. Switches and limits
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fi_ai_on()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE((SELECT p.enabled FROM public.fi_ai_platform p), false);
$$;

-- Runs this calendar month (UTC) that were charged, or may still be.
CREATE OR REPLACE FUNCTION public._fi_ai_used(p_owner UUID)
RETURNS INTEGER LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT count(*)::int FROM public.fi_ai_runs r
  WHERE (p_owner IS NULL OR r.owner_user_id = p_owner) AND r.started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    AND (r.status <> 'failed' OR r.input_tokens IS NOT NULL);
$$;

CREATE OR REPLACE FUNCTION public.fi_ai_status(p_business_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_role TEXT := public._fi_require(p_business_id, 'view');
  v_owner UUID := (SELECT b.owner_user_id FROM public.businesses b WHERE b.id = p_business_id);
  p public.fi_ai_platform%ROWTYPE;
  s public.fi_ai_settings%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.fi_ai_platform;
  SELECT * INTO s FROM public.fi_ai_settings x WHERE x.owner_user_id = v_owner;
  RETURN jsonb_build_object('role', v_role, 'available', COALESCE(p.enabled, false), 'enabled', COALESCE(s.enabled, false),
    'used', public._fi_ai_used(v_owner), 'limit', least(COALESCE(s.monthly_limit, 50), p.firm_monthly_max), 'max_limit', p.firm_monthly_max,
    'running', EXISTS (SELECT 1 FROM public.fi_ai_runs r WHERE r.business_id = p_business_id AND r.status = 'running' AND r.started_at > now() - interval '5 minutes'));
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_ai_save(p_business_id UUID, p_enabled BOOLEAN, p_monthly_limit INTEGER)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_owner UUID; v_max INTEGER := (SELECT p.firm_monthly_max FROM public.fi_ai_platform p);
BEGIN
  PERFORM public._fi_require(p_business_id, 'manage');
  IF NOT public.fi_ai_on() THEN RAISE EXCEPTION 'AI_OFF: AI insights are not available yet'; END IF;
  IF p_enabled IS NULL OR p_monthly_limit IS NULL OR p_monthly_limit NOT BETWEEN 1 AND v_max THEN
    RAISE EXCEPTION 'INVALID_LIMIT: enter a monthly limit from 1 to %', v_max;
  END IF;
  SELECT b.owner_user_id INTO v_owner FROM public.businesses b WHERE b.id = p_business_id;
  INSERT INTO public.fi_ai_settings AS s (owner_user_id, enabled, monthly_limit, updated_by) VALUES (v_owner, p_enabled, p_monthly_limit, auth.uid())
  ON CONFLICT (owner_user_id) DO UPDATE SET enabled = EXCLUDED.enabled, monthly_limit = EXCLUDED.monthly_limit, updated_by = auth.uid(), updated_at = now();
  PERFORM public._audit(p_business_id, 'fi_ai_settings', 'fi_ai_settings', NULL, jsonb_build_object('enabled', p_enabled, 'monthly_limit', p_monthly_limit));
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. One run: start (staff), finish (server only)
-- -----------------------------------------------------------------------------
-- Returns what the server needs. Only numbers leave the facts here; the titles
-- are for filling in placeholders and are not sent to the AI.
CREATE OR REPLACE FUNCTION public.fi_ai_start(p_business_id UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_owner UUID;
  v_last public.fi_runs%ROWTYPE;
  v_alerts JSONB;
  v_run UUID;
  st JSONB;
BEGIN
  PERFORM public._fi_require(p_business_id, 'work');
  PERFORM pg_advisory_xact_lock(hashtext('fi_ai'));   -- so limits hold when several people start at once
  SELECT b.owner_user_id INTO v_owner FROM public.businesses b WHERE b.id = p_business_id;
  -- A run that never reported back may have been charged, so it counts.
  UPDATE public.fi_ai_runs SET status = 'failed', error = 'No answer', input_tokens = COALESCE(input_tokens, 0), finished_at = now()
  WHERE status = 'running' AND started_at <= now() - interval '5 minutes';
  st := public.fi_ai_status(p_business_id);
  IF NOT (st->>'available')::boolean THEN RAISE EXCEPTION 'AI_OFF: AI insights are not available yet'; END IF;
  IF NOT (st->>'enabled')::boolean THEN RAISE EXCEPTION 'AI_OFF: an owner or admin has to turn on AI insights first'; END IF;
  IF (st->>'running')::boolean THEN RAISE EXCEPTION 'BUSY: insights for these books are being written right now'; END IF;
  IF (st->>'used')::int >= (st->>'limit')::int THEN RAISE EXCEPTION 'LIMIT: your firm has used its % AI runs for this month', st->>'limit'; END IF;
  IF public._fi_ai_used(NULL) >= (SELECT p.total_monthly_max FROM public.fi_ai_platform p) THEN
    RAISE EXCEPTION 'LIMIT: AI insights have reached their limit for this month';
  END IF;
  SELECT * INTO v_last FROM public.fi_runs r WHERE r.business_id = p_business_id AND r.status <> 'failed' ORDER BY r.started_at DESC LIMIT 1;
  IF v_last.id IS NULL THEN RAISE EXCEPTION 'NO_ANALYSIS: run the analysis first'; END IF;
  SELECT jsonb_agg(jsonb_build_object('id', a.id, 'check', a.check_key, 'level', a.severity, 'period', a.period, 'title', a.title,
           'facts', (SELECT COALESCE(jsonb_object_agg(k.key, k.value), '{}'::jsonb) FROM jsonb_each(a.facts) k WHERE jsonb_typeof(k.value) = 'number')) ORDER BY a.n)
  INTO v_alerts FROM (
    SELECT f.*, row_number() OVER (ORDER BY public._fi_rank(f.severity) DESC, f.measure DESC, f.id) AS n FROM public.fi_findings f
    WHERE f.business_id = p_business_id AND f.status NOT IN ('resolved', 'dismissed') AND f.cleared_at IS NULL) a WHERE a.n <= 25;
  IF v_alerts IS NULL THEN RAISE EXCEPTION 'NOTHING_OPEN: there are no open alerts to explain'; END IF;
  INSERT INTO public.fi_ai_runs (business_id, owner_user_id, requested_by) VALUES (p_business_id, v_owner, auth.uid()) RETURNING id INTO v_run;
  PERFORM public._audit(p_business_id, 'fi_ai_run', 'fi_ai_run', v_run, jsonb_build_object('alerts', jsonb_array_length(v_alerts)));
  RETURN jsonb_build_object('run_id', v_run, 'alerts', v_alerts, 'books_through', v_last.completeness->>'books_through',
    'metrics', (SELECT COALESCE(jsonb_object_agg(k.key, k.value), '{}'::jsonb) FROM jsonb_each(v_last.metrics) k WHERE jsonb_typeof(k.value) = 'number'));
END;
$$;

CREATE OR REPLACE FUNCTION public._fi_ai_finish(p_run_id UUID, p_model TEXT, p_input_tokens INTEGER, p_output_tokens INTEGER, p_error TEXT, p_insights JSONB)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.fi_ai_runs%ROWTYPE; v_n INTEGER := 0; v_ok BOOLEAN := p_error IS NULL AND jsonb_array_length(COALESCE(p_insights, '[]'::jsonb)) > 0;
BEGIN
  SELECT * INTO r FROM public.fi_ai_runs WHERE id = p_run_id FOR UPDATE;
  IF r.id IS NULL OR r.status <> 'running' THEN RAISE EXCEPTION 'NOT_RUNNING: this run is already over'; END IF;
  UPDATE public.fi_ai_runs SET status = CASE WHEN v_ok THEN 'succeeded' ELSE 'failed' END, model = left(p_model, 100), input_tokens = p_input_tokens,
    output_tokens = p_output_tokens, error = left(CASE WHEN NOT v_ok THEN COALESCE(p_error, 'Nothing usable') END, 200), finished_at = now() WHERE id = r.id;
  IF NOT v_ok THEN RETURN 0; END IF;
  -- Drafts nobody decided on make way for the new ones; decisions stay.
  UPDATE public.fi_insights SET status = 'replaced' WHERE business_id = r.business_id AND status = 'draft';
  INSERT INTO public.fi_insights (business_id, run_id, position, title, explanation, next_step, client_text, figures, finding_ids)
  SELECT r.business_id, r.id, x.n, x.i->>'title', x.i->>'explanation', x.i->>'next_step', NULLIF(x.i->>'client_text', ''), COALESCE(x.i->'figures', '[]'::jsonb),
    ARRAY(SELECT f.id FROM public.fi_findings f WHERE f.business_id = r.business_id AND f.id::text IN (SELECT jsonb_array_elements_text(x.i->'finding_ids')))
  FROM jsonb_array_elements(p_insights) WITH ORDINALITY x(i, n);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Staff decide. Approving saves the wording; it sends nothing. An empty
--    client text means nothing for the client; leaving it out keeps the draft's.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fi_decide_insight(p_insight_id UUID, p_decision TEXT, p_client_text TEXT DEFAULT NULL, p_reason TEXT DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE i public.fi_insights%ROWTYPE; v_text TEXT := NULLIF(btrim(p_client_text), ''); v_reason TEXT := NULLIF(btrim(p_reason), '');
BEGIN
  SELECT * INTO i FROM public.fi_insights WHERE id = p_insight_id FOR UPDATE;
  IF i.id IS NULL OR public._fi_role(i.business_id) IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: this insight was not found'; END IF;
  PERFORM public._fi_require(i.business_id, 'work');
  IF length(v_text) > 4000 OR length(v_reason) > 2000 THEN RAISE EXCEPTION 'TOO_LONG: the text is too long'; END IF;
  IF p_decision = 'approve' THEN
    IF i.status <> 'draft' THEN RAISE EXCEPTION 'ALREADY_DECIDED: this insight is no longer a draft'; END IF;
    UPDATE public.fi_insights SET status = 'approved', client_text = CASE WHEN p_client_text IS NULL THEN client_text ELSE v_text END,
      edited = p_client_text IS NOT NULL AND v_text IS DISTINCT FROM i.client_text,
      decided_by = auth.uid(), decided_at = now(), decision_reason = v_reason WHERE id = i.id;
  ELSIF p_decision = 'reject' THEN
    IF i.status NOT IN ('draft', 'approved') THEN RAISE EXCEPTION 'ALREADY_DECIDED: this insight is no longer a draft'; END IF;
    UPDATE public.fi_insights SET status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_reason = v_reason WHERE id = i.id;
  ELSE
    RAISE EXCEPTION 'INVALID_DECISION: approve or reject';
  END IF;
  PERFORM public._audit(i.business_id, 'fi_insight', 'fi_insight', i.id, jsonb_build_object('decision', p_decision));
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Who may call what
-- -----------------------------------------------------------------------------
DO $$
DECLARE f RECORD;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig, p.proname AS name FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('fi_ai_on', 'fi_ai_status', 'fi_ai_save', 'fi_ai_start', 'fi_decide_insight', '_fi_ai_used', '_fi_ai_finish') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    IF f.name = '_fi_ai_finish' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
    ELSIF f.name NOT LIKE '\_%' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.sig); END IF;
  END LOOP;
END $$;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('fi_ai_on', 'fi_ai_status', 'fi_ai_save', 'fi_ai_start', 'fi_decide_insight', '_fi_ai_used', '_fi_ai_finish')) AS functions_installed,
  (SELECT count(*) FROM public.fi_ai_platform p WHERE p.enabled) AS switched_on,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^_?fi_' AND has_function_privilege('anon', p.oid, 'EXECUTE')) AS open_to_signed_out,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^_fi_' AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS internal_open;
