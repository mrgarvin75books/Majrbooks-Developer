-- MAJR Pro integration: single sign-on into the embedded MAJR Books, and
-- "Send to MAJR Books" document transfer. Additive only: no existing row,
-- policy or sign-in path changes.

-- 1. Which MAJR Books account holds each MAJR Pro firm's books.
--    No row (or is_active = false) means MAJR Pro can do nothing for that firm.
CREATE TABLE IF NOT EXISTS public.partner_links (
  partner_firm_id TEXT PRIMARY KEY,               -- MAJR Pro's firm id
  books_user_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Only the edge functions (service role) read or write it.
ALTER TABLE public.partner_links ENABLE ROW LEVEL SECURITY;

-- Single-use enforcement for signed MAJR Pro tokens.
CREATE TABLE IF NOT EXISTS public.partner_token_uses (
  jti        TEXT PRIMARY KEY,
  used_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.partner_token_uses ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS partner_token_uses_used_at_idx ON public.partner_token_uses (used_at);

-- 2. MAJR Pro's reference for a client, so matching runs once per client and
--    never creates duplicates. Partial index: existing rows are untouched.
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS external_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS clients_external_ref_uniq
  ON public.clients (user_id, external_ref) WHERE external_ref IS NOT NULL;

-- 3. Resolve which MAJR Books login an SSO request may open: the firm's owner
--    account itself, or an active team member of that owner, matched by email.
--    Each person gets their own session — nobody is signed in as someone else.
CREATE OR REPLACE FUNCTION public.partner_resolve_books_user(p_owner UUID, p_email TEXT)
RETURNS TABLE (user_id UUID, email TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, auth
AS $$
  SELECT u.id, u.email::text
  FROM auth.users u
  WHERE lower(u.email) = lower(trim(p_email))
    AND (
      u.id = p_owner
      OR EXISTS (
        SELECT 1 FROM public.team_members tm
        WHERE tm.owner_id = p_owner AND tm.user_id = u.id AND tm.is_active
      )
    )
  LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.partner_resolve_books_user(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_resolve_books_user(UUID, TEXT) TO service_role;
