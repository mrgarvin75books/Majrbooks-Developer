-- =============================================================================
-- Re-applies part 4 of 20261212100000_firm_workspace.sql once the books
-- (businesses) exist.
--
-- On production the firm workspace migration ran BEFORE the phase 2 ledger
-- migrations, so its "staff work in the firm's books" step was skipped
-- (businesses did not exist yet). Installing 20261105100000_phase2_businesses
-- afterwards brings back its older default_business_id(), which would give
-- each staff member an empty set of books of their own.
--
-- This puts the firm-workspace version back and creates the firm's books for
-- firms that have staff. Safe to run more than once; does nothing when the
-- businesses table is missing.
-- =============================================================================
DO $do$
BEGIN
  IF to_regclass('public.businesses') IS NULL THEN
    RAISE NOTICE 'firm_books_after_ledger: businesses table not found, nothing to do';
    RETURN;
  END IF;
  EXECUTE $f$
  CREATE OR REPLACE FUNCTION public.default_business_id(p_user_id UUID)
  RETURNS UUID
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$
    SELECT COALESCE(
      -- staff: the firm's books
      (SELECT b.id FROM public.team_members tm
         JOIN public.businesses b ON b.owner_user_id = tm.owner_id AND b.is_default AND b.archived_at IS NULL
        WHERE tm.user_id = p_user_id AND tm.is_active AND tm.owner_id <> p_user_id
        ORDER BY tm.invite_accepted_at NULLS LAST, tm.created_at LIMIT 1),
      -- everyone else: their own books
      (SELECT b.id FROM public.businesses b
        WHERE b.owner_user_id = p_user_id AND b.is_default AND b.archived_at IS NULL)
    );
  $$;
  $f$;
  REVOKE ALL ON FUNCTION public.default_business_id(UUID) FROM PUBLIC, anon, authenticated;
END $do$;

DO $$
BEGIN
  IF to_regprocedure('public.ensure_default_business(uuid)') IS NOT NULL
     AND to_regclass('public.businesses') IS NOT NULL THEN
    PERFORM public.ensure_default_business(tm.owner_id)
    FROM (SELECT DISTINCT owner_id FROM public.team_members
          WHERE user_id IS NOT NULL AND is_active) tm
    WHERE NOT EXISTS (SELECT 1 FROM public.businesses b
                      WHERE b.owner_user_id = tm.owner_id AND b.is_default);
  END IF;
END $$;
