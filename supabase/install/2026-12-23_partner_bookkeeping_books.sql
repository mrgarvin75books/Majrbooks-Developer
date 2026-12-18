-- =============================================================================
-- ONE-TIME INSTALL for production: MAJR Pro bookkeeping clients arrive with
-- their books. Paste the whole file into the SQL Editor and run it once.
-- Needs the "Add to MAJR Books" install (20261215100000_partner_client_enroll)
-- and accounting step A. Same content as
-- supabase/migrations/20261223100000_partner_bookkeeping_books.sql, in one
-- transaction: if anything fails, nothing is saved.
--
-- It changes no existing rows and posts nothing. It creates empty books
-- (standard chart of accounts) for MAJR Pro clients already sent for
-- bookkeeping that don't have books yet.
--
-- The check at the end should show partner_books_functions = 3,
-- bookkeeping_clients_without_books = 0, unbalanced_entries = 0.
-- bookkeeping_clients_with_books is the number of MAJR Pro bookkeeping
-- clients (for information).
-- =============================================================================
BEGIN;

-- =============================================================================
-- MAJR Pro "+ Add to MAJR Books": bookkeeping clients arrive with their books
--
-- Before this, a client sent from MAJR Pro was created (or linked) in MAJR
-- Books, but its books (chart of accounts, ledger) only appeared the first
-- time someone opened the client in the books picker. Now:
--
--   1. _create_client_books(client): the body of ensure_client_books, without
--      the signed-in-user check, for server-side callers only.
--      ensure_client_books keeps its checks and calls it.
--   2. partner_enroll_client(): unchanged, except that when the client needs
--      bookkeeping (the service MAJR Pro sent, or the one already stored, is
--      bookkeeping or tax_and_bookkeeping) its books are created in the same
--      transaction. Created, linked and repeat calls all do this; it is
--      idempotent, so a repeat click never makes a second set of books.
--   3. One-time: MAJR Pro clients already transferred for bookkeeping that have
--      no books yet get them (empty standard chart, no entries).
--
-- Requires 20261215100000_partner_client_enroll.sql and
-- 20261217100000_client_books.sql. Safe to run twice. Posts nothing.
-- =============================================================================
DO $$
BEGIN
  IF to_regprocedure('public.partner_enroll_client(uuid,text,uuid,jsonb)') IS NULL
     OR to_regprocedure('public.ensure_client_books(uuid)') IS NULL THEN
    RAISE EXCEPTION 'install 20261215100000_partner_client_enroll.sql and 20261217100000_client_books.sql first';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Client books, server side
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._create_client_books(p_client_id UUID)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id UUID;
  c RECORD;
BEGIN
  SELECT id INTO v_id FROM public.businesses WHERE client_id = p_client_id;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  SELECT id, user_id, client_name, business_name INTO c FROM public.clients WHERE id = p_client_id;
  IF c.id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: client not found';
  END IF;

  INSERT INTO public.businesses (owner_user_id, client_id, name, legal_name, is_default)
  VALUES (c.user_id, c.id,
          left(COALESCE(NULLIF(trim(c.business_name), ''), NULLIF(trim(c.client_name), ''), 'Client'), 200),
          NULLIF(trim(c.business_name), ''), false)
  ON CONFLICT (client_id) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN  -- created concurrently
    SELECT id INTO v_id FROM public.businesses WHERE client_id = p_client_id;
    RETURN v_id;
  END IF;

  PERFORM public._seed_chart_from_template(v_id, 'standard', true);
  PERFORM public._audit(v_id, 'client_books_created', 'business', v_id,
                        jsonb_build_object('client_id', p_client_id));
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public._create_client_books(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.ensure_client_books(p_client_id UUID)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF public._client_books_role(p_client_id) IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: client not found';
  END IF;
  RETURN public._create_client_books(p_client_id);
END;
$$;
REVOKE ALL ON FUNCTION public.ensure_client_books(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ensure_client_books(UUID) TO authenticated;

-- -----------------------------------------------------------------------------
-- 2. MAJR Pro enrollment opens the books of bookkeeping clients
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.service_needs_bookkeeping(p_service_type TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(p_service_type IN ('bookkeeping', 'tax_and_bookkeeping'), false);
$$;

-- p_requested: the service MAJR Pro sent with this call (may be NULL).
CREATE OR REPLACE FUNCTION public._partner_client_books(p_client_id UUID, p_requested TEXT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_stored TEXT;
BEGIN
  SELECT service_type INTO v_stored FROM public.clients WHERE id = p_client_id;
  IF public.service_needs_bookkeeping(p_requested) OR public.service_needs_bookkeeping(v_stored) THEN
    RETURN public._create_client_books(p_client_id);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public._partner_client_books(UUID, TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.partner_enroll_client(
  p_owner UUID, p_external_ref TEXT, p_link_to UUID, p_fields JSONB
) RETURNS TABLE (client_id UUID, outcome TEXT, filled TEXT[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_text_keys CONSTANT TEXT[] := ARRAY['client_name', 'email', 'phone', 'business_name', 'address',
                                       'client_type', 'tax_id', 'service_type', 'notes'];
  v_f JSONB := COALESCE(p_fields, '{}'::jsonb);
  v_row public.clients%ROWTYPE;
  v_id UUID;
  v_outcome TEXT;
  v_filled TEXT[] := '{}';
  v_key TEXT;
  v_new TEXT;
  v_staff UUID := NULLIF(v_f->>'assigned_staff_id', '')::UUID;
BEGIN
  IF p_owner IS NULL OR COALESCE(p_external_ref, '') = '' THEN
    RAISE EXCEPTION 'owner and external_ref are required' USING ERRCODE = '22023';
  END IF;

  -- Normalise: trim, drop empty strings and unknown keys.
  SELECT COALESCE(jsonb_object_agg(k, btrim(v_f->>k)), '{}'::jsonb) INTO v_f
  FROM unnest(v_text_keys) AS k
  WHERE COALESCE(btrim(v_f->>k), '') <> '';

  -- 1. Already mapped?
  SELECT * INTO v_row FROM public.clients c
  WHERE c.user_id = p_owner AND c.external_ref = p_external_ref
  FOR UPDATE;

  IF FOUND THEN
    IF p_link_to IS NOT NULL AND p_link_to <> v_row.id THEN
      RETURN QUERY SELECT v_row.id, 'conflict'::TEXT, '{}'::TEXT[];
      RETURN;
    END IF;
    v_outcome := 'already_linked';
  ELSIF p_link_to IS NOT NULL THEN
    -- 2. Link an existing client chosen by staff.
    SELECT * INTO v_row FROM public.clients c
    WHERE c.id = p_link_to AND c.user_id = p_owner
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT NULL::UUID, 'not_found'::TEXT, '{}'::TEXT[];
      RETURN;
    END IF;
    IF v_row.external_ref IS NOT NULL THEN
      RETURN QUERY SELECT v_row.id, 'conflict'::TEXT, '{}'::TEXT[];
      RETURN;
    END IF;
    v_outcome := 'linked';
  ELSE
    -- 3. Create. A concurrent call for the same external_ref inserts nothing
    --    here and falls through to "already_linked" below.
    IF NOT (v_f ? 'client_name') THEN
      RAISE EXCEPTION 'client_name is required to create a client' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.clients (user_id, external_ref, client_name, email, phone, business_name, address,
                                client_type, tax_id, service_type, notes, assigned_staff_id)
    VALUES (p_owner, p_external_ref, v_f->>'client_name', v_f->>'email', v_f->>'phone', v_f->>'business_name',
            v_f->>'address', v_f->>'client_type', v_f->>'tax_id', v_f->>'service_type', v_f->>'notes', v_staff)
    ON CONFLICT (user_id, external_ref) WHERE external_ref IS NOT NULL DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NOT NULL THEN
      SELECT array_agg(k ORDER BY k) INTO v_filled FROM jsonb_object_keys(v_f) AS k;
      IF v_staff IS NOT NULL THEN v_filled := array_append(COALESCE(v_filled, '{}'), 'assigned_staff_id'); END IF;
      PERFORM public._partner_client_books(v_id, v_f->>'service_type');   -- step G
      RETURN QUERY SELECT v_id, 'created'::TEXT, COALESCE(v_filled, '{}'::TEXT[]);
      RETURN;
    END IF;

    SELECT * INTO v_row FROM public.clients c
    WHERE c.user_id = p_owner AND c.external_ref = p_external_ref
    FOR UPDATE;
    v_outcome := 'already_linked';
  END IF;

  -- Fill blanks only (linked / already_linked). Existing values always win.
  FOREACH v_key IN ARRAY v_text_keys LOOP
    v_new := v_f->>v_key;
    CONTINUE WHEN v_new IS NULL OR v_key = 'client_name';
    IF COALESCE(btrim(to_jsonb(v_row)->>v_key), '') = '' THEN
      v_filled := array_append(v_filled, v_key);
    END IF;
  END LOOP;
  IF v_staff IS NOT NULL AND v_row.assigned_staff_id IS NULL THEN
    v_filled := array_append(v_filled, 'assigned_staff_id');
  END IF;

  BEGIN
    UPDATE public.clients c SET
      external_ref      = p_external_ref,
      email             = CASE WHEN 'email'         = ANY(v_filled) THEN v_f->>'email'         ELSE c.email END,
      phone             = CASE WHEN 'phone'         = ANY(v_filled) THEN v_f->>'phone'         ELSE c.phone END,
      business_name     = CASE WHEN 'business_name' = ANY(v_filled) THEN v_f->>'business_name' ELSE c.business_name END,
      address           = CASE WHEN 'address'       = ANY(v_filled) THEN v_f->>'address'       ELSE c.address END,
      client_type       = CASE WHEN 'client_type'   = ANY(v_filled) THEN v_f->>'client_type'   ELSE c.client_type END,
      tax_id            = CASE WHEN 'tax_id'        = ANY(v_filled) THEN v_f->>'tax_id'        ELSE c.tax_id END,
      service_type      = CASE WHEN 'service_type'  = ANY(v_filled) THEN v_f->>'service_type'  ELSE c.service_type END,
      notes             = CASE WHEN 'notes'         = ANY(v_filled) THEN v_f->>'notes'         ELSE c.notes END,
      assigned_staff_id = CASE WHEN 'assigned_staff_id' = ANY(v_filled) THEN v_staff ELSE c.assigned_staff_id END
    WHERE c.id = v_row.id;
  EXCEPTION WHEN unique_violation THEN
    -- Another client of this owner took the external_ref meanwhile.
    RETURN QUERY SELECT v_row.id, 'conflict'::TEXT, '{}'::TEXT[];
    RETURN;
  END;

  SELECT COALESCE(array_agg(x ORDER BY x), '{}') INTO v_filled FROM unnest(v_filled) AS x;
  PERFORM public._partner_client_books(v_row.id, v_f->>'service_type');   -- step G
  RETURN QUERY SELECT v_row.id, v_outcome, v_filled;
END;
$$;

REVOKE ALL ON FUNCTION public.partner_enroll_client(UUID, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_enroll_client(UUID, TEXT, UUID, JSONB) TO service_role;

-- -----------------------------------------------------------------------------
-- 3. MAJR Pro bookkeeping clients already transferred
-- -----------------------------------------------------------------------------
SELECT public._create_client_books(c.id)
FROM public.clients c
WHERE c.external_ref IS NOT NULL
  AND public.service_needs_bookkeeping(c.service_type)
  AND NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.client_id = c.id);

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname IN ('_create_client_books', '_partner_client_books', 'service_needs_bookkeeping')) AS partner_books_functions,
  (SELECT count(*) FROM public.clients c
   WHERE c.external_ref IS NOT NULL AND public.service_needs_bookkeeping(c.service_type)
     AND NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.client_id = c.id))                  AS bookkeeping_clients_without_books,
  (SELECT count(*) FROM public.clients c
   WHERE c.external_ref IS NOT NULL AND public.service_needs_bookkeeping(c.service_type)
     AND EXISTS (SELECT 1 FROM public.businesses b WHERE b.client_id = c.id))                      AS bookkeeping_clients_with_books,
  (SELECT count(*) FROM (SELECT journal_entry_id FROM public.journal_entry_lines
                         GROUP BY 1 HAVING sum(debit) <> sum(credit)) u)                              AS unbalanced_entries;
