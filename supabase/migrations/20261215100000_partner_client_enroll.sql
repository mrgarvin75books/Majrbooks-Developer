-- =============================================================================
-- MAJR Pro "Add to MAJR Books": one-click client enrollment
-- See docs/PARTNER-INTEGRATION.md §4.5–4.6 and docs/PARTNER-ENROLL-REPORT.md.
--
-- Additive only. Builds on 20261210100000_partner_integration.sql (partner_links,
-- clients.external_ref) and 20261212100000_firm_workspace.sql (assigned staff).
--
--   1. clients.service_type and clients.tax_id (nullable, no default).
--   2. partner_links.sync_tax_id: a firm must opt in before MAJR Pro may send
--      an EIN / tax ID. Off by default.
--   3. partner_client_syncs: one row per "Add to MAJR Books" attempt
--      (synchronization log + timestamps). Field NAMES only, never values.
--   4. partner_enroll_client(): creates the client, or links an existing one,
--      and fills in its blank fields, in ONE statement/transaction. Never
--      overwrites a value already in MAJR Books, never creates a duplicate for
--      an external_ref, and leaves nothing half-written if it fails.
--
-- Idempotent: safe to run more than once.
--
-- Rollback (in this order):
--   DROP FUNCTION IF EXISTS public.partner_enroll_client(UUID, TEXT, UUID, JSONB);
--   DROP TABLE IF EXISTS public.partner_client_syncs;
--   ALTER TABLE public.partner_links DROP COLUMN IF EXISTS sync_tax_id;
--   ALTER TABLE public.clients DROP COLUMN IF EXISTS tax_id, DROP COLUMN IF EXISTS service_type;
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Client columns
-- -----------------------------------------------------------------------------
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS service_type TEXT;
ALTER TABLE public.clients DROP CONSTRAINT IF EXISTS clients_service_type_check;
ALTER TABLE public.clients ADD CONSTRAINT clients_service_type_check CHECK (
  service_type IS NULL OR service_type IN
    ('tax_preparation', 'bookkeeping', 'tax_and_bookkeeping', 'tax_advisory', 'other')
);

ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS tax_id TEXT;
ALTER TABLE public.clients DROP CONSTRAINT IF EXISTS clients_tax_id_format;
ALTER TABLE public.clients ADD CONSTRAINT clients_tax_id_format CHECK (
  tax_id IS NULL OR tax_id ~ '^[0-9]{2}-[0-9]{7}$' OR tax_id ~ '^[0-9]{3}-[0-9]{2}-[0-9]{4}$'
);

-- -----------------------------------------------------------------------------
-- 2. Per-firm opt-in for tax ID transfer
-- -----------------------------------------------------------------------------
ALTER TABLE public.partner_links ADD COLUMN IF NOT EXISTS sync_tax_id BOOLEAN NOT NULL DEFAULT false;

-- -----------------------------------------------------------------------------
-- 3. Synchronization log
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.partner_client_syncs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_firm_id TEXT NOT NULL REFERENCES public.partner_links(partner_firm_id) ON DELETE CASCADE,
  books_owner_id  UUID NOT NULL,
  external_ref    TEXT NOT NULL,
  client_id       UUID REFERENCES public.clients(id) ON DELETE SET NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN
                    ('created', 'linked', 'already_linked', 'needs_confirmation', 'failed')),
  service_type    TEXT,
  requested_by    TEXT,          -- email of the MAJR Pro staff member who clicked
  fields_filled   TEXT[] NOT NULL DEFAULT '{}',
  warnings        TEXT[] NOT NULL DEFAULT '{}',
  error           TEXT,          -- error code only
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS partner_client_syncs_ref_idx
  ON public.partner_client_syncs (books_owner_id, external_ref, created_at DESC);

ALTER TABLE public.partner_client_syncs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.partner_client_syncs FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.partner_client_syncs FROM authenticated;

DROP POLICY IF EXISTS "partner client syncs firm read" ON public.partner_client_syncs;
CREATE POLICY "partner client syncs firm read" ON public.partner_client_syncs
  FOR SELECT TO authenticated
  USING (public.is_firm_member(books_owner_id) OR public.has_app_role(auth.uid(), 'admin'));

-- -----------------------------------------------------------------------------
-- 4. Create-or-link-and-fill, atomically (service role only)
--
-- p_fields keys (all optional except client_name when creating):
--   client_name, email, phone, business_name, address, client_type, tax_id,
--   assigned_staff_id, service_type, notes
-- Returns one row (client_id, outcome, filled):
--   outcome 'created'        new client inserted with every given field
--           'linked'         p_link_to had no external_ref; now it does, and
--                            its blank fields were filled
--           'already_linked' a client of this owner already carries
--                            p_external_ref; its blank fields were filled
--           'not_found'      p_link_to is not a client of this owner
--           'conflict'       p_link_to carries a different external_ref
-- `filled` lists the field names that were written (never the values).
-- assigned_staff_id is checked by the check_client_assignee trigger
-- (firm_workspace) and must be the owner or an active staff member.
-- -----------------------------------------------------------------------------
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
  RETURN QUERY SELECT v_row.id, v_outcome, v_filled;
END;
$$;

REVOKE ALL ON FUNCTION public.partner_enroll_client(UUID, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_enroll_client(UUID, TEXT, UUID, JSONB) TO service_role;
