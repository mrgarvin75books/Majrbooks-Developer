-- =============================================================================
-- ONE-TIME INSTALL for production: Quickstart Center. Paste the whole file
-- into the SQL Editor and run it once, after 2026-12-23_partner_bookkeeping_books.sql.
-- Same content as supabase/migrations/20261224100000_quickstart_center.sql, in
-- one transaction: if anything fails, nothing is saved.
--
-- It adds four tables, one empty column (businesses.business_type) and their
-- functions. It changes no existing rows and posts nothing to the books.
--
-- The check at the end should show quickstart_tables = 4, tables_without_rls = 0,
-- quickstart_steps = 6, quickstart_functions = 7, open_to_signed_out = 0.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Quickstart Center: guided onboarding and the video tutorial library
--
--   quickstart_settings   one row: welcome heading and the introduction video
--   onboarding_steps      the guide's steps (text, instructions, checklist)
--   quickstart_tutorials  the video library
--   onboarding_progress   one row per user, firm and step
--
-- The first three are shared content: every signed-in user reads the published
-- rows, only platform admins (app_user_roles = admin) write them.
--
-- onboarding_progress belongs to one user inside one firm (firm_id = the
-- firm's main account, as in my_firm()). Users can read their own rows and
-- write none: the functions below record progress, and each one checks the
-- step's real requirement first (a client exists, a file was imported, ...).
-- Pressing "Next" in the app never completes a step.
--
-- Also adds businesses.business_type and save_company_profile(), because the
-- fiscal year, accounting method and business type had no screen.
--
-- Requires 20261212100000_firm_workspace.sql, 20261217100000_client_books.sql
-- and 20261218100000_bank_line_posting.sql. Safe to run twice: content an
-- administrator edited is kept. Posts nothing and changes no existing row.
-- =============================================================================
DO $$
BEGIN
  IF to_regprocedure('public.my_firm()') IS NULL
     OR to_regprocedure('public.firm_owner_of(uuid)') IS NULL
     OR to_regprocedure('public.current_business()') IS NULL
     OR to_regprocedure('public.is_business_member(uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'client_statement_transactions'
                      AND column_name = 'reviewed_by') THEN
    RAISE EXCEPTION 'install the firm workspace, client books and bank line posting updates first';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Content tables
-- -----------------------------------------------------------------------------
-- Links and media: https, or a path on this site. Keeps javascript: and
-- protocol-relative addresses out of href and src.
CREATE OR REPLACE FUNCTION public.is_safe_media_url(p_url TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE SET search_path = public
AS $$ SELECT p_url IS NULL OR (length(p_url) <= 2000 AND p_url ~ '^(https://[^\s]+|/([^/\\\s][^\\\s]*)?)$'); $$;

CREATE TABLE IF NOT EXISTS public.quickstart_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),   -- a single row
  welcome_heading TEXT NOT NULL CHECK (length(trim(welcome_heading)) BETWEEN 1 AND 120),
  welcome_intro TEXT NOT NULL DEFAULT '' CHECK (length(welcome_intro) <= 600),
  video_url TEXT CHECK (public.is_safe_media_url(video_url)),
  video_title TEXT NOT NULL CHECK (length(trim(video_title)) BETWEEN 1 AND 120),
  video_description TEXT NOT NULL DEFAULT '' CHECK (length(video_description) <= 1000),
  video_thumbnail_url TEXT CHECK (public.is_safe_media_url(video_thumbnail_url)),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.onboarding_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  step_key TEXT NOT NULL UNIQUE CHECK (step_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(step_key) <= 60),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 300),
  body TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 4000),
  -- [{"title": "...", "detail": "...", "link": "/path", "link_label": "..."}]
  instructions JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(instructions) = 'array'),
  -- [{"id": "...", "label": "..."}]
  checklist JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(checklist) = 'array'),
  action_label TEXT CHECK (length(action_label) <= 60),
  action_path TEXT CHECK (public.is_safe_media_url(action_path)),
  -- What must really happen before the step counts as done.
  completion_rule TEXT NOT NULL DEFAULT 'checklist' CHECK (completion_rule IN
    ('video_watched', 'company_profile', 'client_created', 'data_imported', 'transactions_learned', 'report_viewed', 'checklist')),
  completion_hint TEXT NOT NULL DEFAULT '' CHECK (length(completion_hint) <= 400),
  display_order INTEGER NOT NULL DEFAULT 0,
  is_published BOOLEAN NOT NULL DEFAULT true,
  is_builtin BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A checklist step without a checklist could never be finished.
  CONSTRAINT onboarding_steps_checklist_needed
    CHECK (completion_rule <> 'checklist' OR jsonb_array_length(checklist) > 0)
);

CREATE TABLE IF NOT EXISTS public.quickstart_tutorials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 160),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  category TEXT NOT NULL CHECK (category IN
    ('getting-started', 'company-setup', 'client-management', 'statements-imports',
     'transaction-management', 'bank-reconciliation', 'invoicing-billing', 'financial-reports')),
  video_url TEXT NOT NULL CHECK (public.is_safe_media_url(video_url) AND length(trim(video_url)) > 1),
  thumbnail_url TEXT CHECK (public.is_safe_media_url(thumbnail_url)),
  duration_seconds INTEGER CHECK (duration_seconds BETWEEN 1 AND 86400),
  display_order INTEGER NOT NULL DEFAULT 0,
  is_published BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS quickstart_tutorials_order_idx
  ON public.quickstart_tutorials (category, display_order);

-- -----------------------------------------------------------------------------
-- 2. Progress: per user, per firm
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.onboarding_progress (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  firm_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,   -- the firm's main account
  step_id UUID NOT NULL REFERENCES public.onboarding_steps(id) ON DELETE CASCADE,
  checked_items TEXT[] NOT NULL DEFAULT '{}',
  video_percent SMALLINT NOT NULL DEFAULT 0 CHECK (video_percent BETWEEN 0 AND 100),
  completed_at TIMESTAMPTZ,
  completed_via TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, firm_id, step_id)
);
CREATE INDEX IF NOT EXISTS onboarding_progress_step_idx ON public.onboarding_progress (step_id);
CREATE INDEX IF NOT EXISTS onboarding_progress_firm_idx ON public.onboarding_progress (firm_id);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['quickstart_settings', 'onboarding_steps', 'quickstart_tutorials', 'onboarding_progress'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', 'update_' || t || '_updated_at', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.update_updated_at()',
                   'update_' || t || '_updated_at', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 3. Row level security
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Signed-in users can read quickstart settings" ON public.quickstart_settings;
CREATE POLICY "Signed-in users can read quickstart settings" ON public.quickstart_settings
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "Admins can update quickstart settings" ON public.quickstart_settings;
CREATE POLICY "Admins can update quickstart settings" ON public.quickstart_settings
  FOR UPDATE TO authenticated
  USING (public.has_app_role(auth.uid(), 'admin')) WITH CHECK (public.has_app_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS "Signed-in users can read published steps" ON public.onboarding_steps;
CREATE POLICY "Signed-in users can read published steps" ON public.onboarding_steps
  FOR SELECT TO authenticated USING (is_published);
DROP POLICY IF EXISTS "Admins can manage steps" ON public.onboarding_steps;
CREATE POLICY "Admins can manage steps" ON public.onboarding_steps
  FOR ALL TO authenticated
  USING (public.has_app_role(auth.uid(), 'admin')) WITH CHECK (public.has_app_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS "Signed-in users can read published tutorials" ON public.quickstart_tutorials;
CREATE POLICY "Signed-in users can read published tutorials" ON public.quickstart_tutorials
  FOR SELECT TO authenticated USING (is_published);
DROP POLICY IF EXISTS "Admins can manage tutorials" ON public.quickstart_tutorials;
CREATE POLICY "Admins can manage tutorials" ON public.quickstart_tutorials
  FOR ALL TO authenticated
  USING (public.has_app_role(auth.uid(), 'admin')) WITH CHECK (public.has_app_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS "Users can read their own onboarding progress" ON public.onboarding_progress;
CREATE POLICY "Users can read their own onboarding progress" ON public.onboarding_progress
  FOR SELECT TO authenticated USING (user_id = auth.uid() AND public.is_firm_member(firm_id));
-- No write policy, and no write privilege either: only the functions write.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.onboarding_progress FROM authenticated;

-- -----------------------------------------------------------------------------
-- 4. Guards and audit for the shared content
-- -----------------------------------------------------------------------------
-- The built-in steps can be edited and unpublished, not deleted, and keep
-- their requirement; deleting one would delete everybody's progress on it.
CREATE OR REPLACE FUNCTION public.guard_onboarding_step()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_builtin THEN
      RAISE EXCEPTION 'BUILTIN_STEP: built-in steps cannot be deleted; unpublish the step instead';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.is_builtin := false;
  ELSE
    NEW.is_builtin := OLD.is_builtin;
    IF OLD.is_builtin THEN
      NEW.step_key := OLD.step_key;
      NEW.completion_rule := OLD.completion_rule;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_onboarding_step ON public.onboarding_steps;
CREATE TRIGGER guard_onboarding_step BEFORE INSERT OR UPDATE OR DELETE ON public.onboarding_steps
  FOR EACH ROW EXECUTE FUNCTION public.guard_onboarding_step();

CREATE OR REPLACE FUNCTION public.audit_quickstart_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row JSONB := to_jsonb(COALESCE(NEW, OLD));
BEGIN
  IF auth.uid() IS NOT NULL THEN
    INSERT INTO public.audit_logs (owner_id, user_id, action, entity_type, entity_id, details)
    VALUES (auth.uid(), auth.uid(), 'quickstart_' || lower(TG_OP), TG_TABLE_NAME,
            CASE WHEN TG_TABLE_NAME = 'quickstart_settings' THEN NULL ELSE (v_row->>'id')::uuid END,
            jsonb_build_object('title', COALESCE(v_row->>'title', v_row->>'video_title')));
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.audit_quickstart_change() FROM PUBLIC, anon, authenticated;
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['quickstart_settings', 'onboarding_steps', 'quickstart_tutorials'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS audit_quickstart_change ON public.%I', t);
    EXECUTE format('CREATE TRIGGER audit_quickstart_change AFTER INSERT OR UPDATE OR DELETE ON public.%I
                    FOR EACH ROW EXECUTE FUNCTION public.audit_quickstart_change()', t);
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 5. Company profile
-- -----------------------------------------------------------------------------
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS business_type TEXT;
ALTER TABLE public.businesses DROP CONSTRAINT IF EXISTS businesses_business_type_length;
ALTER TABLE public.businesses ADD CONSTRAINT businesses_business_type_length
  CHECK (business_type IS NULL OR length(trim(business_type)) BETWEEN 1 AND 60);

-- Saves the main account's profile and its own books' settings in one go.
-- SECURITY INVOKER: the existing row level security on profiles and
-- businesses still decides. A null argument leaves that field as it is.
CREATE OR REPLACE FUNCTION public.save_company_profile(
  p_business_name TEXT DEFAULT NULL, p_address TEXT DEFAULT NULL, p_city TEXT DEFAULT NULL,
  p_state TEXT DEFAULT NULL, p_zip TEXT DEFAULT NULL, p_phone TEXT DEFAULT NULL, p_ein TEXT DEFAULT NULL,
  p_business_type TEXT DEFAULT NULL, p_fiscal_year_start_month INTEGER DEFAULT NULL,
  p_accounting_method TEXT DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_business UUID;
  v_old RECORD;
  v_name TEXT := NULLIF(trim(p_business_name), '');
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED: sign in first'; END IF;
  IF NOT COALESCE((SELECT f.is_owner FROM public.my_firm() f), false) THEN
    RAISE EXCEPTION 'NOT_ALLOWED: only the firm''s main account can change the company profile';
  END IF;
  IF p_business_name IS NOT NULL AND v_name IS NULL THEN
    RAISE EXCEPTION 'INVALID: enter the business name';
  END IF;
  IF length(v_name) > 200 THEN RAISE EXCEPTION 'INVALID: the business name is too long'; END IF;
  SELECT c.business_id INTO v_business FROM public.current_business() c;
  IF v_business IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: your books were not found'; END IF;

  SELECT p.business_name, p.full_name INTO v_old FROM public.profiles p WHERE p.id = v_uid;
  UPDATE public.profiles p SET
    business_name    = COALESCE(v_name, p.business_name),
    business_address = COALESCE(trim(p_address), p.business_address),
    business_city    = COALESCE(trim(p_city), p.business_city),
    business_state   = COALESCE(trim(p_state), p.business_state),
    business_zip     = COALESCE(trim(p_zip), p.business_zip),
    business_phone   = COALESCE(trim(p_phone), p.business_phone),
    ein              = COALESCE(trim(p_ein), p.ein)
  WHERE p.id = v_uid;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: your profile was not found'; END IF;

  UPDATE public.businesses b SET
    business_type           = COALESCE(NULLIF(trim(p_business_type), ''), b.business_type),
    fiscal_year_start_month = COALESCE(p_fiscal_year_start_month::smallint, b.fiscal_year_start_month),
    accounting_method       = COALESCE(p_accounting_method, b.accounting_method),
    -- The books keep a name someone chose; one that was only copied from the
    -- profile at signup follows the profile.
    name = CASE WHEN v_name IS NOT NULL AND b.name IN (v_old.business_name, v_old.full_name, 'My Business')
                THEN v_name ELSE b.name END
  WHERE b.id = v_business;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_ALLOWED: you cannot change these books'; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.save_company_profile(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_company_profile(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT) TO authenticated;

-- -----------------------------------------------------------------------------
-- 6. Progress functions
-- -----------------------------------------------------------------------------
-- The caller's firm. Portal clients have no practice workspace to set up.
CREATE OR REPLACE FUNCTION public._quickstart_firm()
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED: sign in first'; END IF;
  IF public.has_app_role(auth.uid(), 'client') AND NOT public.has_app_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'NOT_ALLOWED: the Quickstart is for the practice workspace';
  END IF;
  RETURN public.firm_owner_of(auth.uid());
END;
$$;
REVOKE ALL ON FUNCTION public._quickstart_firm() FROM PUBLIC, anon, authenticated;

-- Requirements that can be read from the firm's own records. Returns what
-- satisfied the rule, or null. The other rules are met by an event (video,
-- checklist, report) and are recorded by their own function below.
CREATE OR REPLACE FUNCTION public._quickstart_rule_met(p_rule TEXT, p_user UUID, p_firm UUID)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_rule = 'company_profile' THEN
    IF EXISTS (
      SELECT 1 FROM public.profiles p
      JOIN public.businesses b ON b.owner_user_id = p.id AND b.is_default AND b.archived_at IS NULL
      WHERE p.id = p_firm AND b.business_type IS NOT NULL
        AND trim(COALESCE(p.business_name, '')) <> '' AND trim(COALESCE(p.business_address, '')) <> ''
        AND trim(COALESCE(p.business_city, '')) <> '' AND trim(COALESCE(p.business_state, '')) <> ''
        AND trim(COALESCE(p.business_zip, '')) <> '' AND trim(COALESCE(p.business_phone, '')) <> ''
    ) THEN RETURN 'company_profile_saved'; END IF;

  ELSIF p_rule = 'client_created' THEN
    IF EXISTS (SELECT 1 FROM public.clients c WHERE c.user_id = p_firm) THEN RETURN 'client_created'; END IF;

  ELSIF p_rule = 'data_imported' THEN
    IF EXISTS (SELECT 1 FROM public.client_statement_imports i WHERE i.user_id = p_firm AND i.imported_count > 0)
      THEN RETURN 'statement_imported'; END IF;
    -- The approved alternative: transactions in the firm's own books, imported or entered by hand.
    IF EXISTS (SELECT 1 FROM public.transactions t WHERE t.user_id = p_firm)
       OR EXISTS (SELECT 1 FROM public.bank_transactions t WHERE t.user_id = p_firm)
      THEN RETURN 'transactions_recorded'; END IF;

  ELSIF p_rule = 'transactions_learned' THEN
    -- A line this user approved into a category; suggestions do not count.
    IF EXISTS (SELECT 1 FROM public.client_statement_transactions t
               WHERE t.user_id = p_firm AND t.status = 'approved' AND t.reviewed_by = p_user)
      THEN RETURN 'transaction_categorized'; END IF;
    -- The firm's own transactions do not record who categorized them, so they
    -- count for the main account only.
    IF p_user = p_firm AND EXISTS (SELECT 1 FROM public.transactions t
                                   WHERE t.user_id = p_firm AND t.category_id IS NOT NULL)
      THEN RETURN 'transaction_categorized'; END IF;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public._quickstart_rule_met(TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;

-- Completes a step once; a completed step stays completed.
CREATE OR REPLACE FUNCTION public._quickstart_complete(p_user UUID, p_firm UUID, p_step UUID, p_via TEXT)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.onboarding_progress AS op (user_id, firm_id, step_id, completed_at, completed_via)
  VALUES (p_user, p_firm, p_step, now(), p_via)
  ON CONFLICT (user_id, firm_id, step_id) DO UPDATE
    SET completed_at = now(), completed_via = EXCLUDED.completed_via
    WHERE op.completed_at IS NULL;
$$;
REVOKE ALL ON FUNCTION public._quickstart_complete(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;

-- The caller's progress, after checking the firm's records for steps that have
-- been finished since the last visit.
CREATE OR REPLACE FUNCTION public.quickstart_progress()
RETURNS TABLE (step_id UUID, checked_items TEXT[], video_percent SMALLINT, completed_at TIMESTAMPTZ, completed_via TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  v_firm UUID := public._quickstart_firm();
  s RECORD;
  v_via TEXT;
BEGIN
  FOR s IN
    SELECT st.id, st.completion_rule FROM public.onboarding_steps st
    WHERE st.is_published AND NOT EXISTS (
      SELECT 1 FROM public.onboarding_progress p
      WHERE p.user_id = auth.uid() AND p.firm_id = v_firm AND p.step_id = st.id AND p.completed_at IS NOT NULL)
  LOOP
    v_via := public._quickstart_rule_met(s.completion_rule, auth.uid(), v_firm);
    IF v_via IS NOT NULL THEN
      PERFORM public._quickstart_complete(auth.uid(), v_firm, s.id, v_via);
    END IF;
  END LOOP;
  RETURN QUERY
    SELECT p.step_id, p.checked_items, p.video_percent, p.completed_at, p.completed_via
    FROM public.onboarding_progress p JOIN public.onboarding_steps st ON st.id = p.step_id
    WHERE p.user_id = auth.uid() AND p.firm_id = v_firm AND st.is_published;
END;
$$;

-- Ticks or unticks a checklist item. The full list finishes a "checklist" step
-- and the transaction tutorial; on other steps it is only a reminder.
CREATE OR REPLACE FUNCTION public.quickstart_check_item(p_step_id UUID, p_item_id TEXT, p_checked BOOLEAN)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_firm UUID := public._quickstart_firm();
  s public.onboarding_steps%ROWTYPE;
  v_items TEXT[];
BEGIN
  SELECT * INTO s FROM public.onboarding_steps st WHERE st.id = p_step_id AND st.is_published;
  IF s.id IS NULL OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(s.checklist) e WHERE e->>'id' = p_item_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: that checklist item no longer exists';
  END IF;

  INSERT INTO public.onboarding_progress (user_id, firm_id, step_id)
  VALUES (auth.uid(), v_firm, s.id) ON CONFLICT (user_id, firm_id, step_id) DO NOTHING;
  UPDATE public.onboarding_progress p
  SET checked_items = CASE WHEN p_checked THEN array_append(array_remove(p.checked_items, p_item_id), p_item_id)
                           ELSE array_remove(p.checked_items, p_item_id) END
  WHERE p.user_id = auth.uid() AND p.firm_id = v_firm AND p.step_id = s.id
  RETURNING p.checked_items INTO v_items;

  IF s.completion_rule IN ('checklist', 'transactions_learned')
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(s.checklist) e WHERE NOT (e->>'id' = ANY (v_items))) THEN
    PERFORM public._quickstart_complete(auth.uid(), v_firm, s.id,
      CASE s.completion_rule WHEN 'checklist' THEN 'checklist_finished' ELSE 'tutorial_finished' END);
    RETURN true;
  END IF;
  RETURN false;
END;
$$;

-- How much of the introduction video the user has played. 90% counts as
-- watched, so skipping the closing card is fine and skipping ahead is not.
CREATE OR REPLACE FUNCTION public.quickstart_record_video(p_percent INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_firm UUID := public._quickstart_firm();
  v_percent SMALLINT := least(greatest(COALESCE(p_percent, 0), 0), 100);
  s RECORD;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.quickstart_settings q WHERE q.video_url IS NOT NULL) THEN
    RAISE EXCEPTION 'NO_VIDEO: the introduction video has not been added yet';
  END IF;
  FOR s IN SELECT st.id FROM public.onboarding_steps st WHERE st.is_published AND st.completion_rule = 'video_watched' LOOP
    INSERT INTO public.onboarding_progress AS op (user_id, firm_id, step_id, video_percent)
    VALUES (auth.uid(), v_firm, s.id, v_percent)
    ON CONFLICT (user_id, firm_id, step_id) DO UPDATE
      SET video_percent = greatest(op.video_percent, EXCLUDED.video_percent);
    IF v_percent >= 90 THEN
      PERFORM public._quickstart_complete(auth.uid(), v_firm, s.id, 'video_watched');
    END IF;
  END LOOP;
  RETURN v_percent >= 90;
END;
$$;

-- Called when a financial statement has loaded. Counts only when those books
-- belong to the caller's firm, the caller may open them, and they hold posted
-- entries: an empty report is not a first report.
CREATE OR REPLACE FUNCTION public.quickstart_record_report(p_report TEXT, p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_firm UUID := public._quickstart_firm();
  s RECORD;
BEGIN
  IF p_report IS NULL OR p_report NOT IN ('profit_and_loss', 'balance_sheet', 'cash_flow', 'general_ledger') THEN
    RAISE EXCEPTION 'INVALID: unknown report';
  END IF;
  IF NOT public.is_business_member(p_business_id)
     OR NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_user_id = v_firm)
     OR NOT EXISTS (SELECT 1 FROM public.journal_entries e WHERE e.business_id = p_business_id AND e.status = 'posted') THEN
    RETURN false;
  END IF;
  FOR s IN SELECT st.id FROM public.onboarding_steps st WHERE st.is_published AND st.completion_rule = 'report_viewed' LOOP
    PERFORM public._quickstart_complete(auth.uid(), v_firm, s.id, p_report || '_viewed');
  END LOOP;
  RETURN true;
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. Administration
-- -----------------------------------------------------------------------------
-- Puts steps or tutorials in the given order, all or nothing.
CREATE OR REPLACE FUNCTION public.quickstart_reorder(p_kind TEXT, p_ids UUID[])
RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
BEGIN
  IF NOT public.has_app_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'NOT_ALLOWED: administrators only';
  END IF;
  IF p_kind = 'steps' THEN
    UPDATE public.onboarding_steps s SET display_order = o.ord
    FROM unnest(p_ids) WITH ORDINALITY AS o(id, ord) WHERE s.id = o.id AND s.display_order <> o.ord;
  ELSIF p_kind = 'tutorials' THEN
    UPDATE public.quickstart_tutorials t SET display_order = o.ord
    FROM unnest(p_ids) WITH ORDINALITY AS o(id, ord) WHERE t.id = o.id AND t.display_order <> o.ord;
  ELSE
    RAISE EXCEPTION 'INVALID: unknown list';
  END IF;
END;
$$;

-- Totals only: no names, firms or financial data.
CREATE OR REPLACE FUNCTION public.quickstart_admin_stats()
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v JSONB;
BEGIN
  IF NOT public.has_app_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'NOT_ALLOWED: administrators only';
  END IF;
  WITH steps AS (
    SELECT s.id, s.title, s.display_order FROM public.onboarding_steps s WHERE s.is_published
  ), people AS (
    SELECT p.user_id, p.firm_id,
           count(*) FILTER (WHERE p.completed_at IS NOT NULL AND s.id IS NOT NULL) AS done
    FROM public.onboarding_progress p LEFT JOIN steps s ON s.id = p.step_id
    GROUP BY 1, 2
  ), n AS (SELECT count(*) AS steps FROM steps)
  SELECT jsonb_build_object(
    'started', (SELECT count(*) FROM people),
    'finished', (SELECT count(*) FROM people, n WHERE n.steps > 0 AND people.done >= n.steps),
    'average_percent', COALESCE((SELECT round(avg(100.0 * people.done / NULLIF(n.steps, 0))) FROM people, n), 0),
    'steps', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('step_id', s.id, 'title', s.title,
               'completed', (SELECT count(*) FROM public.onboarding_progress p
                             WHERE p.step_id = s.id AND p.completed_at IS NOT NULL)) ORDER BY s.display_order)
      FROM steps s), '[]'::jsonb)) INTO v;
  RETURN v;
END;
$$;

REVOKE ALL ON FUNCTION public.quickstart_progress() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.quickstart_check_item(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.quickstart_record_video(INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.quickstart_record_report(TEXT, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.quickstart_reorder(TEXT, UUID[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.quickstart_admin_stats() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.quickstart_progress() TO authenticated;
GRANT EXECUTE ON FUNCTION public.quickstart_check_item(UUID, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quickstart_record_video(INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quickstart_record_report(TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quickstart_reorder(TEXT, UUID[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quickstart_admin_stats() TO authenticated;

-- -----------------------------------------------------------------------------
-- 8. Starting content (administrators change it in Admin console > Quickstart)
-- -----------------------------------------------------------------------------
INSERT INTO public.quickstart_settings
  (id, welcome_heading, welcome_intro, video_url, video_title, video_description, video_thumbnail_url)
VALUES (true, 'Welcome to MAJR Books',
  'Your bookkeeping journey starts here. Follow our quickstart guide to set up your workspace and discover everything you can do with MAJR Books.',
  '/videos/majr-books-welcome.mp4', 'Welcome to MAJR Books',
  'A one-minute tour of your dashboard: the sidebar and its sections, your own shortcuts, search, and the New button that creates any record.',
  '/videos/majr-books-welcome.jpg')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.onboarding_steps
  (step_key, title, summary, body, instructions, checklist, action_label, action_path, completion_rule, completion_hint, display_order, is_builtin)
VALUES
('watch-welcome-video', 'Watch the welcome video',
 'See what MAJR Books does and how the workspace is laid out.',
 E'MAJR Books is bookkeeping software for accounting firms, bookkeepers and business owners. It keeps clients, bank activity, invoices and reports in one workspace, so you are not reconciling spreadsheets against each other.\n\nEvery client has a separate set of books. Bank lines are reviewed there, posted to the ledger when someone approves them, and every report is built from those posted entries.',
 '[{"title":"Clients","detail":"Your client list, invitations, messages and multi-entity groups."},
   {"title":"Accounting","detail":"Each client''s books: transactions, reconciliation, chart of accounts, bank accounts and journal entries. Your firm''s own bookkeeping has its own group."},
   {"title":"Sales & Billing","detail":"Invoices, recurring billing and what clients still owe you."},
   {"title":"Reports","detail":"Profit and loss, balance sheet, cash flow, general ledger and more."},
   {"title":"New button and search","detail":"Create a record or jump to any page from anywhere in the app."}]',
 '[]', NULL, NULL, 'video_watched', 'Play the welcome video to the end. Skipping ahead does not count.', 1, true),

('company-profile', 'Set up your company profile',
 'Your business details, fiscal year and accounting method.',
 E'These details appear on invoices, reports and 1099 forms. The fiscal year and accounting method decide which dates and which basis your reports start with.',
 '[{"title":"Name, address and phone","detail":"Use the details your clients should see on an invoice."},
   {"title":"Business type and tax ID","detail":"Choose how the business is organized. The EIN is optional; add it if you prepare 1099 forms."},
   {"title":"Fiscal year","detail":"The month your year starts. Most small businesses use January."},
   {"title":"Accounting method","detail":"Cash counts money when it moves. Accrual counts income when it is invoiced. You can still switch the basis on any report."},
   {"title":"Currency","detail":"Books are kept in US dollars."}]',
 '[]', 'Open Settings', '/settings', 'company_profile',
 'Save the company profile with a name, address, phone number and business type.', 2, true),

('first-client', 'Add your first client',
 'Create a client record and open its bookkeeping workspace.',
 E'A client record holds contact details, documents, invoices and a separate set of books. If you only keep books for your own business, add that business as a client.',
 '[{"title":"Create the client","detail":"Use the Add client button here, or New > Client in the sidebar."},
   {"title":"Enter their details","detail":"Only the name is required. Add an email address if you will send invoices or a portal invitation."},
   {"title":"Add business information","detail":"The business name becomes the name of their books. Record the address and lead accountant too."},
   {"title":"Organize the record","detail":"Open the client from the client list to add documents, notes and invoices.","link":"/dashboard","link_label":"Client list"},
   {"title":"Open their books","detail":"Choose the client in the Books picker. Their chart of accounts is created the first time you do.","link":"/books/transactions","link_label":"Client books"}]',
 '[{"id":"details","label":"Client name and email entered"},{"id":"business","label":"Business information added"},{"id":"books","label":"Client''s books opened once"}]',
 'Go to the client list', '/dashboard', 'client_created', 'Create at least one client.', 3, true),

('import-statements', 'Upload bank statements or financial data',
 'Bring a client''s bank activity in from a file.',
 E'You can import a bank statement as PDF, Excel (.xlsx, .xls) or CSV. Nothing reaches the ledger yet: imported lines wait under review until someone approves them.\n\nNo bank connection is needed, and MAJR Books never connects one unless you start it yourself.',
 '[{"title":"Add the bank account","detail":"Choose the client in the Books picker, then add the account the statement belongs to.","link":"/bank-accounts","link_label":"Bank accounts"},
   {"title":"Import the statement","detail":"Pick the client''s books, choose Import statement and select the file.","link":"/books/transactions","link_label":"Client transactions"},
   {"title":"Check the preview","detail":"Dates, descriptions and amounts are shown before anything is saved. Correct the columns if they were read wrongly."},
   {"title":"Look at the duplicate count","detail":"A line with the same date, amount and description as one already imported is skipped, so importing the same file twice is safe."},
   {"title":"No file to hand?","detail":"Recording a transaction by hand in your firm''s books also completes this step.","link":"/bank-transactions","link_label":"Firm bank transactions"}]',
 '[{"id":"account","label":"Bank account added"},{"id":"preview","label":"Imported lines checked against the statement"},{"id":"duplicates","label":"Skipped duplicates reviewed"}]',
 'Import a statement', '/books/transactions', 'data_imported',
 'Import a file with at least one new transaction, or record a transaction by hand.', 4, true),

('transaction-management', 'Explore transaction management',
 'Categorize, approve and reconcile bank activity.',
 E'Each bank line needs a category, which is an account in the chart of accounts. Approving the line posts it to the ledger: income accounts and expense accounts feed the profit and loss, and the bank account feeds the balance sheet and cash flow.\n\nWork through the topics below, ticking each one off, or simply categorize and approve a real transaction.',
 '[{"title":"Bank transactions","detail":"Lines under review have not touched the books. Approved lines have.","link":"/books/transactions","link_label":"Client transactions"},
   {"title":"Categorization","detail":"MAJR Books suggests a category from your rules and past choices. Check it, change it if needed, then approve."},
   {"title":"Expense management","detail":"Record your firm''s expenses and bills in one list.","link":"/expenses","link_label":"Expenses and bills"},
   {"title":"Income tracking","detail":"Deposits are categorized as income. Match a deposit to an invoice payment instead of counting it twice.","link":"/invoices","link_label":"Invoices"},
   {"title":"Bank reconciliation","detail":"Tick off the lines on the bank statement until the difference is zero.","link":"/books/reconcile","link_label":"Reconcile"}]',
 '[{"id":"review","label":"I know the difference between a line under review and an approved one"},
   {"id":"categorize","label":"I know how to change a category and approve a line"},
   {"id":"expenses","label":"I have seen where expenses and bills are recorded"},
   {"id":"income","label":"I know to match deposits to invoice payments"},
   {"id":"reconcile","label":"I know how to reconcile an account to its statement"}]',
 'Categorize a transaction', '/books/transactions', 'transactions_learned',
 'Tick every topic in the tutorial, or approve a transaction with a category.', 5, true),

('first-report', 'Generate your first financial report',
 'See your approved transactions become financial statements.',
 E'Reports are calculated from posted ledger entries each time you open them. There is no separate report data to update: approve a transaction and it is in the next report you open.',
 '[{"title":"Profit and Loss","detail":"Income less expenses for a period.","link":"/profit-and-loss","link_label":"Profit and Loss"},
   {"title":"Balance Sheet","detail":"What the business owns and owes on a date.","link":"/balance-sheet","link_label":"Balance Sheet"},
   {"title":"Cash Flow","detail":"Where cash came from and where it went.","link":"/cash-flow","link_label":"Cash Flow"},
   {"title":"General Ledger","detail":"Every posted line behind the other three, account by account.","link":"/general-ledger","link_label":"General Ledger"}]',
 '[]', 'Open Profit and Loss', '/profit-and-loss', 'report_viewed',
 'Open one of these four reports for books that have at least one posted transaction.', 6, true)
ON CONFLICT (step_key) DO NOTHING;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
     AND c.relname IN ('quickstart_settings', 'onboarding_steps', 'quickstart_tutorials', 'onboarding_progress')) AS quickstart_tables,
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND NOT c.relrowsecurity
     AND c.relname IN ('quickstart_settings', 'onboarding_steps', 'quickstart_tutorials', 'onboarding_progress')) AS tables_without_rls,
  (SELECT count(*) FROM public.onboarding_steps WHERE is_builtin) AS quickstart_steps,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
     AND p.proname IN ('quickstart_progress', 'quickstart_check_item', 'quickstart_record_video', 'quickstart_record_report',
                       'quickstart_reorder', 'quickstart_admin_stats', 'save_company_profile')) AS quickstart_functions,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
     AND (p.proname LIKE 'quickstart\_%' OR p.proname LIKE '\_quickstart\_%' OR p.proname = 'save_company_profile')
     AND has_function_privilege('anon', p.oid, 'EXECUTE')) AS open_to_signed_out;
