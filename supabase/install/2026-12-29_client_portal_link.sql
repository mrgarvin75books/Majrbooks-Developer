-- =============================================================================
-- ONE-TIME INSTALL for production: client portal link. Paste the whole file
-- into the SQL Editor and run it once. Same content as
-- supabase/migrations/20261229100000_client_portal_link.sql, in one
-- transaction: if anything fails, nothing is saved.
--
-- It adds one column to clients, fills it only where the match is certain,
-- and fixes accepting client invitations.
--
-- The check at the end should show link_column = 1 and wrong_links = 0.
-- linked_clients is for information.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Clients linked to their portal account (Financial Intelligence, phase 0)
--
-- clients.portal_user_id holds the sign-in of the client's portal user. Until
-- now that id was only written inside the client's notes, so nothing could
-- reliably say "this signed-in person is this client".
--
--   1. The column, and a rule: a client can only be linked to someone who
--      accepted an invitation from that same firm.
--   2. mark_invitation_used(): sets the link, and takes the firm from the
--      account that SENT the invitation. It used client_invitations.firm_id,
--      a text field the sender types in: comparing it to a UUID made
--      accepting an invitation fail, and it could name another firm.
--   3. Existing clients are linked only when the match is certain: one
--      accepted invitation account and one client with that email in the firm.
--
-- Changes no other data. Safe to run twice.
-- =============================================================================
DO $$
BEGIN
  IF to_regprocedure('public.firm_owner_of(uuid)') IS NULL THEN
    RAISE EXCEPTION 'client_portal_link: install 20261212100000_firm_workspace.sql first';
  END IF;
END $$;

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS portal_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS clients_portal_user_idx ON public.clients (portal_user_id) WHERE portal_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.check_client_portal_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.portal_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.client_invitations i
    WHERE i.client_user_id = NEW.portal_user_id AND i.used_at IS NOT NULL
      AND public.firm_owner_of(i.user_id) = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'INVALID_PORTAL_USER: this person has not accepted an invitation from this firm';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.check_client_portal_user() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS check_client_portal_user ON public.clients;
CREATE TRIGGER check_client_portal_user BEFORE INSERT OR UPDATE OF portal_user_id, user_id ON public.clients
  FOR EACH ROW EXECUTE FUNCTION public.check_client_portal_user();

CREATE OR REPLACE FUNCTION public.mark_invitation_used(p_token TEXT, p_client_user_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv public.client_invitations%ROWTYPE;
  v_firm UUID;
  v_email TEXT;
  v_created_at TIMESTAMPTZ;
  v_meta JSONB;
  v_matches UUID[];
BEGIN
  IF p_token IS NULL OR p_client_user_id IS NULL THEN
    RETURN FALSE;
  END IF;
  IF auth.uid() IS NOT NULL AND auth.uid() <> p_client_user_id THEN
    RETURN FALSE;
  END IF;

  SELECT * INTO v_inv
  FROM public.client_invitations
  WHERE invite_token = p_token
    AND used_at IS NULL
    AND status = 'pending'
    AND (expires_at IS NULL OR expires_at > now())
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  SELECT u.email, u.created_at, u.raw_user_meta_data INTO v_email, v_created_at, v_meta
  FROM auth.users u WHERE u.id = p_client_user_id;
  IF NOT FOUND OR lower(v_email) <> lower(v_inv.client_email) THEN
    RETURN FALSE;
  END IF;
  IF auth.uid() IS NULL AND v_created_at < now() - interval '1 hour' THEN
    RETURN FALSE;
  END IF;

  -- The firm is the one the sender works in, never the typed-in firm_id.
  v_firm := public.firm_owner_of(v_inv.user_id);

  UPDATE public.client_invitations
  SET used_at = now(),
      client_user_id = p_client_user_id,
      status = 'accepted',
      responded_at = now(),
      updated_at = now()
  WHERE id = v_inv.id;

  -- Make sure the portal user has the client role (in case the signup trigger
  -- ran without seeing the invitation).
  IF NOT EXISTS (SELECT 1 FROM public.app_user_roles WHERE user_id = p_client_user_id AND role = 'admin') THEN
    DELETE FROM public.app_user_roles WHERE user_id = p_client_user_id AND role = 'user';
    INSERT INTO public.app_user_roles (user_id, role)
    VALUES (p_client_user_id, 'client')
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;

  SELECT array_agg(c.id) INTO v_matches
  FROM public.clients c WHERE c.user_id = v_firm AND lower(c.email) = lower(v_email);

  IF v_matches IS NULL THEN
    -- Create the firm's CRM record for this client if it does not exist yet.
    INSERT INTO public.clients (user_id, client_name, email, phone, status, notes, portal_user_id)
    VALUES (
      v_firm,
      coalesce(nullif(v_meta->>'full_name', ''), v_inv.client_name),
      v_email,
      nullif(v_meta->>'phone', ''),
      'active',
      format('Client portal user ID: %s. Firm: %s', p_client_user_id, coalesce(v_inv.inviter_business_name, 'MAJR Books')),
      p_client_user_id
    );
  ELSIF cardinality(v_matches) = 1 THEN
    UPDATE public.clients SET portal_user_id = p_client_user_id
    WHERE id = v_matches[1] AND portal_user_id IS NULL;
  END IF;
  -- Several clients share the email: left unlinked, for the firm to decide.

  RETURN TRUE;
END;
$$;
REVOKE ALL ON FUNCTION public.mark_invitation_used(TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_invitation_used(TEXT, UUID) TO anon, authenticated;

-- Existing clients: certain matches only.
WITH accepted AS (
  SELECT public.firm_owner_of(i.user_id) AS firm, lower(i.client_email) AS email,
         min(i.client_user_id::text)::uuid AS portal_user
  FROM public.client_invitations i
  WHERE i.used_at IS NOT NULL AND i.client_user_id IS NOT NULL
  GROUP BY 1, 2 HAVING count(DISTINCT i.client_user_id) = 1
), single AS (
  SELECT c.user_id AS firm, lower(c.email) AS email, min(c.id::text)::uuid AS client_id
  FROM public.clients c WHERE c.email IS NOT NULL
  GROUP BY 1, 2 HAVING count(*) = 1
)
UPDATE public.clients c SET portal_user_id = a.portal_user
FROM accepted a JOIN single s ON s.firm = a.firm AND s.email = a.email
WHERE c.id = s.client_id AND c.portal_user_id IS NULL;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'clients' AND column_name = 'portal_user_id') AS link_column,
  (SELECT count(*) FROM public.clients WHERE portal_user_id IS NOT NULL) AS linked_clients,
  (SELECT count(*) FROM public.clients c WHERE c.portal_user_id IS NOT NULL AND NOT EXISTS (
     SELECT 1 FROM public.client_invitations i WHERE i.client_user_id = c.portal_user_id
       AND public.firm_owner_of(i.user_id) = c.user_id)) AS wrong_links;
