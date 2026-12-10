-- MAJR Pro partner integration (SSO, client matching, document transfer).
-- See docs/PARTNER-INTEGRATION-PLAN.md.
--
-- Additive only:
--   * three new tables, readable/writable only by platform admins (and, for
--     transfer status, the firm that owns the client) or by edge functions
--     using the service role;
--   * one nullable column + partial unique index on public.clients;
--   * two service-role-only helper functions for client matching;
--   * a trigger that signs a firm's users out when its link is turned off.
-- No existing row is updated and no existing policy is created, dropped or
-- altered.
--
-- Rollback (in this order):
--   DROP TRIGGER IF EXISTS partner_links_revoke_sessions ON public.partner_links;
--   DROP FUNCTION IF EXISTS public.partner_links_revoke_sessions();
--   DROP FUNCTION IF EXISTS public.partner_create_client(UUID, TEXT, TEXT, TEXT, TEXT);
--   DROP FUNCTION IF EXISTS public.partner_link_client(UUID, UUID, TEXT);
--   DROP TABLE IF EXISTS public.partner_document_transfers, public.partner_token_uses, public.partner_links;
--   DROP INDEX IF EXISTS public.clients_external_ref_uniq;
--   ALTER TABLE public.clients DROP COLUMN IF EXISTS external_ref;

-- -----------------------------------------------------------------------------
-- 1. Partner firm -> MAJR Books firm owner
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.partner_links (
  partner_firm_id TEXT PRIMARY KEY CHECK (partner_firm_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  books_user_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  partner         TEXT NOT NULL DEFAULT 'majr_pro',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      UUID REFERENCES auth.users(id) ON DELETE SET NULL
);

-- One MAJR Pro firm per MAJR Books firm.
CREATE UNIQUE INDEX IF NOT EXISTS partner_links_books_user_uniq
  ON public.partner_links (books_user_id);

ALTER TABLE public.partner_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.partner_links FROM anon;

DROP POLICY IF EXISTS "partner_links admin all" ON public.partner_links;
CREATE POLICY "partner_links admin all" ON public.partner_links
  FOR ALL TO authenticated
  USING (public.has_app_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_app_role(auth.uid(), 'admin'));

DROP TRIGGER IF EXISTS partner_links_updated_at ON public.partner_links;
CREATE TRIGGER partner_links_updated_at
  BEFORE UPDATE ON public.partner_links
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

-- -----------------------------------------------------------------------------
-- 2. Single-use token ledger (replay protection). Service role only.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.partner_token_uses (
  jti             TEXT PRIMARY KEY CHECK (length(jti) BETWEEN 16 AND 128),
  partner_firm_id TEXT NOT NULL,
  purpose         TEXT NOT NULL CHECK (purpose IN ('sso', 'api')),
  used_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS partner_token_uses_expires_idx
  ON public.partner_token_uses (expires_at);

ALTER TABLE public.partner_token_uses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.partner_token_uses FROM anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Document transfers: status + idempotency. Writes are service role only.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.partner_document_transfers (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_firm_id TEXT NOT NULL REFERENCES public.partner_links(partner_firm_id) ON DELETE CASCADE,
  books_owner_id  UUID NOT NULL,
  client_id       UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  original_name   TEXT NOT NULL,
  content_type    TEXT NOT NULL,
  size_bytes      BIGINT NOT NULL CHECK (size_bytes > 0),
  sha256          TEXT CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  storage_path    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'uploading', 'transferred', 'failed')),
  error           TEXT,
  attempts        INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (partner_firm_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS partner_document_transfers_client_idx
  ON public.partner_document_transfers (client_id, created_at DESC);

ALTER TABLE public.partner_document_transfers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.partner_document_transfers FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.partner_document_transfers FROM authenticated;

DROP POLICY IF EXISTS "partner transfers firm read" ON public.partner_document_transfers;
CREATE POLICY "partner transfers firm read" ON public.partner_document_transfers
  FOR SELECT TO authenticated
  USING (public.can_access_client(client_id) OR public.has_app_role(auth.uid(), 'admin'));

DROP TRIGGER IF EXISTS partner_document_transfers_updated_at ON public.partner_document_transfers;
CREATE TRIGGER partner_document_transfers_updated_at
  BEFORE UPDATE ON public.partner_document_transfers
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

-- -----------------------------------------------------------------------------
-- 4. External client reference (the only change to an existing table).
--    Nullable, no default: existing rows and existing inserts are unaffected.
--    client_number is deliberately not reused.
-- -----------------------------------------------------------------------------
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS external_ref TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS clients_external_ref_uniq
  ON public.clients (user_id, external_ref)
  WHERE external_ref IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 5. Client-matching helpers (service role only; called by partner-client-match).
--    They never change any column other than external_ref, and only fill it in
--    when it is empty.
-- -----------------------------------------------------------------------------

-- Creates a client for (owner, external_ref) unless one already exists, and
-- returns the id either way. Safe under concurrent calls.
CREATE OR REPLACE FUNCTION public.partner_create_client(
  p_owner UUID, p_external_ref TEXT, p_client_name TEXT, p_email TEXT, p_business_name TEXT
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF p_owner IS NULL OR coalesce(p_external_ref, '') = '' OR coalesce(btrim(p_client_name), '') = '' THEN
    RAISE EXCEPTION 'owner, external_ref and client_name are required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.clients (user_id, client_name, email, business_name, external_ref)
  VALUES (p_owner, btrim(p_client_name), nullif(btrim(p_email), ''), nullif(btrim(p_business_name), ''), p_external_ref)
  ON CONFLICT (user_id, external_ref) WHERE external_ref IS NOT NULL DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT id INTO v_id FROM public.clients
    WHERE user_id = p_owner AND external_ref = p_external_ref;
  END IF;
  RETURN v_id;
END;
$$;

-- Links an existing client of this owner to external_ref. Returns:
--   'linked'        external_ref was empty and is now set
--   'already'       the client already carries this same external_ref
--   'not_found'     no such client for this owner
--   'conflict'      the client carries a different external_ref, or another
--                   client of this owner already carries this one
CREATE OR REPLACE FUNCTION public.partner_link_client(
  p_owner UUID, p_client_id UUID, p_external_ref TEXT
) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_current TEXT;
BEGIN
  SELECT external_ref INTO v_current FROM public.clients
  WHERE id = p_client_id AND user_id = p_owner
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_current = p_external_ref THEN
    RETURN 'already';
  END IF;
  IF v_current IS NOT NULL THEN
    RETURN 'conflict';
  END IF;

  BEGIN
    UPDATE public.clients SET external_ref = p_external_ref
    WHERE id = p_client_id AND user_id = p_owner AND external_ref IS NULL;
  EXCEPTION WHEN unique_violation THEN
    RETURN 'conflict';
  END;
  RETURN 'linked';
END;
$$;

REVOKE ALL ON FUNCTION public.partner_create_client(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.partner_link_client(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_create_client(UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.partner_link_client(UUID, UUID, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- 6. Turning a link off signs the firm's people out.
--    Decision (2026-12-10): when a link goes from active to inactive (or an
--    active link is deleted), end every session of the firm owner and of the
--    firm's active team members. Deleting auth.sessions revokes their refresh
--    tokens, so no new access token can be issued; an access token already
--    issued stays valid until it expires (the project's JWT expiry, 1 hour by
--    default). This signs those users out on every device, including direct
--    email/password logins.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.partner_links_revoke_sessions()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_owner UUID;
  v_count INT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NOT (OLD.is_active AND NOT NEW.is_active) THEN
      RETURN NEW;
    END IF;
    v_owner := OLD.books_user_id;
  ELSE -- DELETE
    IF NOT OLD.is_active THEN
      RETURN OLD;
    END IF;
    v_owner := OLD.books_user_id;
  END IF;

  DELETE FROM auth.sessions s
  WHERE s.user_id = v_owner
     OR s.user_id IN (
       SELECT tm.user_id FROM public.team_members tm
       WHERE tm.owner_id = v_owner AND tm.is_active AND tm.user_id IS NOT NULL
     );
  GET DIAGNOSTICS v_count = ROW_COUNT;

  INSERT INTO public.audit_logs (owner_id, user_id, action, entity_type, details)
  VALUES (v_owner, auth.uid(), 'partner_link_disabled', 'partner_link',
          jsonb_build_object('partner_firm_id', OLD.partner_firm_id,
                             'operation', TG_OP,
                             'sessions_revoked', v_count));

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
REVOKE ALL ON FUNCTION public.partner_links_revoke_sessions() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS partner_links_revoke_sessions ON public.partner_links;
CREATE TRIGGER partner_links_revoke_sessions
  AFTER UPDATE OF is_active OR DELETE ON public.partner_links
  FOR EACH ROW EXECUTE FUNCTION public.partner_links_revoke_sessions();
