-- MAJR Pro SSO: create accounts for a firm's staff on their first sign-in
-- (decision 2026-12-11). See supabase/functions/_shared/partnerProvision.ts.
--
-- Additive only. Both columns are NULL for every existing row, which keeps
-- today's behaviour (no account is ever created) until a firm opts in:
--
--   UPDATE public.partner_links
--   SET auto_provision_domains = ARRAY['prm3tax.com']
--   WHERE partner_firm_id = 'prm3tax';
--
-- Rollback:
--   ALTER TABLE public.partner_links
--     DROP COLUMN IF EXISTS auto_provision_domains,
--     DROP COLUMN IF EXISTS auto_provision_role;

ALTER TABLE public.partner_links
  ADD COLUMN IF NOT EXISTS auto_provision_domains TEXT[],
  ADD COLUMN IF NOT EXISTS auto_provision_role TEXT;

-- Staff roles only: an auto-created account is never a firm admin.
ALTER TABLE public.partner_links
  DROP CONSTRAINT IF EXISTS partner_links_auto_provision_role_check;
ALTER TABLE public.partner_links
  ADD CONSTRAINT partner_links_auto_provision_role_check
  CHECK (auto_provision_role IS NULL OR auto_provision_role IN ('employee', 'accountant'));

-- Bare lower-case domains only (no '@', no wildcards).
ALTER TABLE public.partner_links
  DROP CONSTRAINT IF EXISTS partner_links_auto_provision_domains_check;
ALTER TABLE public.partner_links
  ADD CONSTRAINT partner_links_auto_provision_domains_check
  CHECK (
    auto_provision_domains IS NULL
    OR array_to_string(auto_provision_domains, ',') ~ '^[a-z0-9.-]+(,[a-z0-9.-]+)*$'
  );
