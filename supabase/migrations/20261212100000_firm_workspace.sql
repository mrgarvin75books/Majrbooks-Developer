-- =============================================================================
-- Firm workspace: one firm account, many staff logins
--
-- A firm is identified by its main account's user id (for Prolific Tax &
-- Multi Services that is support@prm3tax.com). Every firm-owned row keeps
-- user_id = that main account, exactly as today, so no existing data moves.
-- Staff keep their own logins and are linked to the firm through
-- team_members (owner_id = firm, user_id = staff login).
--
-- What this migration adds:
--   1. Helper functions that answer "which firm am I in, and what may I do
--      there" from team_members + module_access (the existing Team and
--      User Permissions screens).
--   2. my_firm(): the signed-in user's firm, for routing after login.
--   3. claim_team_membership(): links a staff login to the firm that added
--      that (verified) email address, so a staff member who already had an
--      account lands in the firm instead of an empty workspace.
--   4. default_business_id(): staff resolve to the firm's books first, so a
--      login never creates a separate empty set of books for them.
--   5. Additive RLS policies: firm staff can read (and, where their module
--      permission allows, write) the firm's rows. The existing
--      "auth.uid() = user_id" policies are left untouched, so the main
--      account and every single-user account behave exactly as before.
--   6. clients.assigned_staff_id and clients.client_type.
--   7. firm_dashboard(): the shared firm dashboard's numbers, computed from
--      the firm's real client bookkeeping records (never sample data).
--
-- Idempotent: safe to run more than once, and safe to paste into the
-- Supabase SQL editor on its own.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. Permission helpers
-- -----------------------------------------------------------------------------

-- Role defaults, used when a team member has no module_access rows.
-- Mirrors DEFAULT_PERMISSIONS in src/hooks/usePermissions.ts.
CREATE OR REPLACE FUNCTION public.default_module_permission(p_role TEXT, p_module TEXT, p_action TEXT)
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE SET search_path = public
AS $$
  SELECT CASE
    WHEN p_role = 'admin' THEN true
    WHEN p_role = 'accountant' THEN CASE
      WHEN p_action = 'view'   THEN p_module IN ('bookkeeping', 'invoices', 'payroll', 'tax', 'reports', 'crm')
      WHEN p_action = 'edit'   THEN p_module IN ('bookkeeping', 'invoices', 'tax', 'crm')
      ELSE false END
    WHEN p_role = 'employee' THEN CASE
      WHEN p_action = 'view'   THEN p_module IN ('bookkeeping', 'invoices', 'reports', 'crm')
      ELSE false END
    ELSE false
  END;
$$;

-- Firms (main-account user ids) in which the caller, as STAFF, holds the
-- given module permission. Never includes the caller's own id: the existing
-- owner policies already cover that. Used as an uncorrelated sub-select in
-- policies, so it runs once per query rather than once per row.
CREATE OR REPLACE FUNCTION public.firm_ids_with(p_module TEXT, p_action TEXT)
RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT tm.owner_id
  FROM public.team_members tm
  WHERE auth.uid() IS NOT NULL
    AND tm.user_id = auth.uid()
    AND tm.is_active
    AND tm.owner_id <> auth.uid()
    AND (
      tm.role::text = 'admin'
      OR CASE
        WHEN EXISTS (SELECT 1 FROM public.module_access x WHERE x.team_member_id = tm.id) THEN
          COALESCE((
            SELECT CASE p_action
                     WHEN 'view' THEN ma.can_view
                     WHEN 'edit' THEN ma.can_edit
                     WHEN 'delete' THEN ma.can_delete
                     ELSE false END
            FROM public.module_access ma
            WHERE ma.team_member_id = tm.id AND ma.module_name = p_module
          ), false)
        ELSE public.default_module_permission(tm.role::text, p_module, p_action)
      END
    );
$$;
REVOKE ALL ON FUNCTION public.firm_ids_with(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.firm_ids_with(TEXT, TEXT) TO authenticated;

-- The firm the given user works in: the firm that added them as staff
-- (earliest active membership), otherwise their own account.
CREATE OR REPLACE FUNCTION public.firm_owner_of(p_user_id UUID)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT tm.owner_id FROM public.team_members tm
      WHERE tm.user_id = p_user_id AND tm.is_active AND tm.owner_id <> p_user_id
      ORDER BY tm.invite_accepted_at NULLS LAST, tm.created_at
      LIMIT 1),
    p_user_id
  );
$$;
REVOKE ALL ON FUNCTION public.firm_owner_of(UUID) FROM PUBLIC, anon, authenticated;

-- True when the caller is the firm's main account or one of its active staff.
CREATE OR REPLACE FUNCTION public.is_firm_member(p_owner_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    p_owner_id = auth.uid()
    OR EXISTS (SELECT 1 FROM public.team_members tm
               WHERE tm.owner_id = p_owner_id AND tm.user_id = auth.uid() AND tm.is_active)
  );
$$;
REVOKE ALL ON FUNCTION public.is_firm_member(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_firm_member(UUID) TO authenticated;


-- -----------------------------------------------------------------------------
-- 2. my_firm(): where a signed-in user belongs
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.my_firm();
CREATE OR REPLACE FUNCTION public.my_firm()
RETURNS TABLE (
  firm_owner_id UUID,
  firm_name TEXT,
  owner_email TEXT,
  my_role TEXT,           -- owner | admin | accountant | employee
  team_member_id UUID,
  is_owner BOOLEAN
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_owner UUID;
  v_member public.team_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  v_owner := public.firm_owner_of(v_uid);
  IF v_owner <> v_uid THEN
    SELECT * INTO v_member FROM public.team_members tm
    WHERE tm.owner_id = v_owner AND tm.user_id = v_uid AND tm.is_active
    ORDER BY tm.created_at LIMIT 1;
  END IF;

  RETURN QUERY
  SELECT
    v_owner,
    COALESCE(NULLIF(trim(p.business_name), ''), NULLIF(trim(p.full_name), ''), 'MAJR Books'),
    COALESCE(p.email, u.email)::TEXT,
    CASE WHEN v_owner = v_uid THEN 'owner' ELSE v_member.role::text END,
    v_member.id,
    v_owner = v_uid
  FROM auth.users u
  LEFT JOIN public.profiles p ON p.id = u.id
  WHERE u.id = v_owner;
END;
$$;
REVOKE ALL ON FUNCTION public.my_firm() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_firm() TO authenticated;


-- -----------------------------------------------------------------------------
-- 3. claim_team_membership(): link an existing login to the firm that added it
--
-- The firm's main account (or a firm admin) adds a staff email on the Team /
-- User Permissions screen. If that person already has a MAJR Books login, or
-- signs up without using the emailed link, they would otherwise get their own
-- empty account. This links them on sign-in instead.
--
-- Only links when the caller's email address has been VERIFIED, so nobody can
-- claim a staff seat by registering someone else's address. Client portal
-- users are never linked.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_team_membership()
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_email TEXT;
  v_confirmed TIMESTAMPTZ;
  v_count INTEGER;
BEGIN
  IF v_uid IS NULL THEN
    RETURN 0;
  END IF;

  SELECT lower(u.email), u.email_confirmed_at INTO v_email, v_confirmed
  FROM auth.users u WHERE u.id = v_uid;
  IF v_email IS NULL OR v_confirmed IS NULL THEN
    RETURN 0;
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_user_roles r WHERE r.user_id = v_uid AND r.role = 'client') THEN
    RETURN 0;
  END IF;

  UPDATE public.team_members tm
  SET user_id = v_uid,
      invite_accepted_at = COALESCE(tm.invite_accepted_at, now()),
      updated_at = now()
  WHERE tm.user_id IS NULL
    AND tm.is_active
    AND lower(tm.email) = v_email
    AND tm.owner_id <> v_uid;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  IF v_count > 0 THEN
    UPDATE public.team_members tm SET last_login_at = now()
    WHERE tm.user_id = v_uid AND tm.is_active;
  END IF;

  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_team_membership() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_team_membership() TO authenticated;


-- -----------------------------------------------------------------------------
-- 4. Staff work in the firm's books, never in a new empty set of books
-- -----------------------------------------------------------------------------
-- Only when the businesses table (blueprint phase 2) is installed.
DO $do$
BEGIN
  IF to_regclass('public.businesses') IS NULL THEN
    RAISE NOTICE 'firm_workspace: businesses table not found, default_business_id left as is';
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

-- A staff member whose firm has no books yet: create the FIRM's default
-- business (not the staff member's) so the membership has somewhere to point.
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


-- -----------------------------------------------------------------------------
-- 5. Firm-staff access to firm-owned tables (additive)
--
-- Each table is mapped to the permission module that already governs it on
-- the User Permissions screen. View → SELECT, edit → INSERT/UPDATE,
-- delete → DELETE. Tables that do not exist are skipped.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('clients',                'crm'),
      ('documents',              'crm'),
      ('client_bank_accounts',   'crm'),
      ('transactions',           'bookkeeping'),
      ('categories',             'bookkeeping'),
      ('bank_transactions',      'bookkeeping'),
      ('bills',                  'bookkeeping'),
      ('receipts',               'bookkeeping'),
      ('transaction_rules',      'bookkeeping'),
      ('recurring_transactions', 'bookkeeping'),
      ('reconciliation_matches', 'bookkeeping'),
      ('invoices',               'invoices'),
      ('recurring_invoices',     'invoices'),
      ('invoice_templates',      'invoices'),
      ('tax_rates',              'invoices'),
      ('tax_returns',            'tax'),
      ('schedule_c_reports',     'tax')
    ) AS t(tbl, module)
  LOOP
    IF to_regclass('public.' || r.tbl) IS NULL THEN
      RAISE NOTICE 'firm_workspace: table % not found, skipped', r.tbl;
      CONTINUE;
    END IF;

    EXECUTE format('DROP POLICY IF EXISTS "Firm staff can view" ON public.%I', r.tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Firm staff can add" ON public.%I', r.tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Firm staff can update" ON public.%I', r.tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Firm staff can delete" ON public.%I', r.tbl);

    EXECUTE format($p$CREATE POLICY "Firm staff can view" ON public.%I FOR SELECT TO authenticated
      USING (user_id IN (SELECT public.firm_ids_with(%L, 'view')))$p$, r.tbl, r.module);
    EXECUTE format($p$CREATE POLICY "Firm staff can add" ON public.%I FOR INSERT TO authenticated
      WITH CHECK (user_id IN (SELECT public.firm_ids_with(%L, 'edit')))$p$, r.tbl, r.module);
    EXECUTE format($p$CREATE POLICY "Firm staff can update" ON public.%I FOR UPDATE TO authenticated
      USING (user_id IN (SELECT public.firm_ids_with(%L, 'edit')))
      WITH CHECK (user_id IN (SELECT public.firm_ids_with(%L, 'edit')))$p$, r.tbl, r.module, r.module);
    EXECUTE format($p$CREATE POLICY "Firm staff can delete" ON public.%I FOR DELETE TO authenticated
      USING (user_id IN (SELECT public.firm_ids_with(%L, 'delete')))$p$, r.tbl, r.module);
  END LOOP;
END $$;

-- Client invitations: staff can see the firm's invitations (pending signups
-- on the dashboard); sending stays with the main account.
DO $$
BEGIN
  IF to_regclass('public.client_invitations') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Firm staff can view" ON public.client_invitations;
    CREATE POLICY "Firm staff can view" ON public.client_invitations FOR SELECT TO authenticated
      USING (user_id IN (SELECT public.firm_ids_with('crm', 'view')));
  END IF;
END $$;

-- Invoice payments: staff with invoice edit rights can record a payment on
-- one of the firm's invoices. The integrity trigger (invoice.user_id must
-- equal payment.user_id, amount > 0) still applies.
DO $$
BEGIN
  IF to_regclass('public.invoice_payments') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Firm staff can view" ON public.invoice_payments;
    DROP POLICY IF EXISTS "Firm staff can add" ON public.invoice_payments;
    CREATE POLICY "Firm staff can view" ON public.invoice_payments FOR SELECT TO authenticated
      USING (user_id IN (SELECT public.firm_ids_with('invoices', 'view')));
    CREATE POLICY "Firm staff can add" ON public.invoice_payments FOR INSERT TO authenticated
      WITH CHECK (
        user_id IN (SELECT public.firm_ids_with('invoices', 'edit'))
        AND EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_id AND i.user_id = invoice_payments.user_id)
      );
  END IF;
END $$;

-- Staff can read the firm's profile (firm name and address on invoices and
-- reports). Colleagues are listed through firm_staff(), which returns names
-- only, so invite tokens on team_members are never exposed to staff.
DROP POLICY IF EXISTS "Firm staff can view firm profile" ON public.profiles;
CREATE POLICY "Firm staff can view firm profile" ON public.profiles FOR SELECT TO authenticated
  USING (public.is_firm_member(id));


-- -----------------------------------------------------------------------------
-- 6. Clients: assigned staff and client type
-- -----------------------------------------------------------------------------
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS assigned_staff_id UUID REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS client_type TEXT;
ALTER TABLE public.clients DROP CONSTRAINT IF EXISTS clients_client_type_length;
ALTER TABLE public.clients ADD CONSTRAINT clients_client_type_length CHECK (client_type IS NULL OR length(client_type) <= 60);
CREATE INDEX IF NOT EXISTS clients_assigned_staff_idx ON public.clients (assigned_staff_id);

-- The assignee must be the firm's main account or one of its staff.
CREATE OR REPLACE FUNCTION public.check_client_assignee()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.assigned_staff_id IS NOT NULL
     AND NEW.assigned_staff_id IS DISTINCT FROM NEW.user_id
     AND NOT EXISTS (SELECT 1 FROM public.team_members tm
                     WHERE tm.owner_id = NEW.user_id AND tm.user_id = NEW.assigned_staff_id AND tm.is_active) THEN
    RAISE EXCEPTION 'Assigned staff member is not part of this firm';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS check_client_assignee ON public.clients;
CREATE TRIGGER check_client_assignee BEFORE INSERT OR UPDATE OF assigned_staff_id, user_id ON public.clients
  FOR EACH ROW EXECUTE FUNCTION public.check_client_assignee();

-- When someone leaves the firm, their clients become unassigned.
CREATE OR REPLACE FUNCTION public.unassign_clients_of_departed_staff()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF OLD.user_id IS NOT NULL AND (TG_OP = 'DELETE' OR NOT NEW.is_active OR NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    UPDATE public.clients SET assigned_staff_id = NULL
    WHERE user_id = OLD.owner_id AND assigned_staff_id = OLD.user_id;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;
DROP TRIGGER IF EXISTS unassign_clients_of_departed_staff ON public.team_members;
CREATE TRIGGER unassign_clients_of_departed_staff AFTER UPDATE OF is_active, user_id OR DELETE ON public.team_members
  FOR EACH ROW EXECUTE FUNCTION public.unassign_clients_of_departed_staff();

-- People a client can be assigned to: the main account and active staff.
CREATE OR REPLACE FUNCTION public.firm_staff()
RETURNS TABLE (user_id UUID, name TEXT, email TEXT, role TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_owner UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  v_owner := public.firm_owner_of(auth.uid());
  RETURN QUERY
  SELECT s.user_id, s.name, s.email, s.role FROM (
    SELECT u.id AS user_id,
           COALESCE(NULLIF(trim(p.full_name), ''), split_part(u.email, '@', 1))::TEXT AS name,
           u.email::TEXT AS email,
           'owner'::TEXT AS role
    FROM auth.users u LEFT JOIN public.profiles p ON p.id = u.id
    WHERE u.id = v_owner
    UNION ALL
    SELECT tm.user_id,
           COALESCE(NULLIF(trim(tm.first_name || ' ' || tm.last_name), ''), tm.email)::TEXT,
           tm.email::TEXT,
           tm.role::TEXT
    FROM public.team_members tm
    WHERE tm.owner_id = v_owner AND tm.is_active AND tm.user_id IS NOT NULL AND tm.user_id <> v_owner
  ) s
  ORDER BY (s.role = 'owner') DESC, s.name;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_staff() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.firm_staff() TO authenticated;


-- -----------------------------------------------------------------------------
-- 7. firm_dashboard(): the shared firm dashboard
--
-- Every figure comes from the firm's own records:
--   * clients                        → clients (user_id = firm)
--   * transactions / income / expense → client_statement_transactions, the
--     bank-statement lines imported and categorised per client
--   * firm's own books (optional)     → transactions + categories
-- Income and expense signs follow src/lib/scheduleC.ts computeSummary: a
-- return (money out on an income line) reduces income and a refund (money in
-- on an expense line) reduces expenses. Expenses include cost of goods sold.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.firm_dashboard(
  p_tax_year INTEGER DEFAULT NULL,
  p_only_mine BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_owner UUID;
  v_year INTEGER;
  v_from DATE;
  v_to DATE;
  v_can_bookkeeping BOOLEAN;
  v_result JSONB;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  v_owner := public.firm_owner_of(v_uid);

  IF v_owner <> v_uid AND v_owner NOT IN (SELECT public.firm_ids_with('crm', 'view')) THEN
    RAISE EXCEPTION 'NO_ACCESS: your firm has not given you access to client records';
  END IF;
  v_can_bookkeeping := v_owner = v_uid OR v_owner IN (SELECT public.firm_ids_with('bookkeeping', 'view'));

  -- Default year: the latest year that has client bank lines, else this year.
  v_year := COALESCE(
    p_tax_year,
    (SELECT extract(year FROM max(t.txn_date))::int
       FROM public.client_statement_transactions t
       JOIN public.clients c ON c.id = t.client_id
      WHERE c.user_id = v_owner),
    extract(year FROM CURRENT_DATE)::int
  );
  IF v_year < 1990 OR v_year > 2100 THEN
    RAISE EXCEPTION 'INVALID_YEAR: choose a tax year between 1990 and 2100';
  END IF;
  v_from := make_date(v_year, 1, 1);
  v_to := make_date(v_year, 12, 31);

  WITH
  firm_clients AS (
    SELECT c.*
    FROM public.clients c
    WHERE c.user_id = v_owner
      AND (NOT p_only_mine OR c.assigned_staff_id = v_uid)
  ),
  lines AS (
    SELECT t.client_id, t.id, t.txn_date, t.description, t.amount, t.direction, t.type,
           COALESCE(NULLIF(trim(t.category), ''), 'Other expenses') AS category,
           CASE
             WHEN t.type = 'income'  THEN CASE WHEN t.direction = 'out' THEN -t.amount ELSE t.amount END
             ELSE 0 END AS income_amt,
           CASE
             WHEN t.type = 'expense' THEN CASE WHEN t.direction = 'in' THEN -t.amount ELSE t.amount END
             ELSE 0 END AS expense_amt,
           t.updated_at
    FROM public.client_statement_transactions t
    JOIN firm_clients c ON c.id = t.client_id
    WHERE v_can_bookkeeping AND t.txn_date BETWEEN v_from AND v_to
  ),
  per_client AS (
    SELECT client_id,
           count(*) AS txn_count,
           count(*) FILTER (WHERE type = 'needs_review') AS needs_review,
           sum(income_amt) AS income,
           sum(expense_amt) AS expenses,
           max(updated_at) AS last_activity
    FROM lines GROUP BY client_id
  ),
  last_import AS (
    SELECT i.client_id, max(i.created_at) AS last_import_at
    FROM public.client_statement_imports i
    JOIN firm_clients c ON c.id = i.client_id
    WHERE v_can_bookkeeping
    GROUP BY i.client_id
  ),
  staff_names AS (
    SELECT tm.user_id, COALESCE(NULLIF(trim(tm.first_name || ' ' || tm.last_name), ''), tm.email) AS name
    FROM public.team_members tm
    WHERE tm.owner_id = v_owner AND tm.user_id IS NOT NULL
    UNION ALL
    SELECT p.id, COALESCE(NULLIF(trim(p.full_name), ''), split_part(p.email, '@', 1))
    FROM public.profiles p WHERE p.id = v_owner
  ),
  expense_cats AS (
    SELECT category, sum(expense_amt) AS amount
    FROM lines WHERE type = 'expense'
    GROUP BY category
    HAVING sum(expense_amt) <> 0
  ),
  own_books AS (
    SELECT
      count(*) AS txn_count,
      COALESCE(sum(CASE WHEN tr.type = 'income' THEN tr.amount END), 0) AS income,
      COALESCE(sum(CASE WHEN tr.type = 'expense' THEN tr.amount END), 0) AS expenses
    FROM public.transactions tr
    WHERE v_can_bookkeeping AND NOT p_only_mine
      AND tr.user_id = v_owner AND tr.date BETWEEN v_from AND v_to
  ),
  years AS (
    SELECT DISTINCT extract(year FROM t.txn_date)::int AS y
    FROM public.client_statement_transactions t
    JOIN public.clients c ON c.id = t.client_id
    WHERE v_can_bookkeeping AND c.user_id = v_owner
  )
  SELECT jsonb_build_object(
    'tax_year', v_year,
    'only_mine', p_only_mine,
    'can_view_bookkeeping', v_can_bookkeeping,
    'available_years', (SELECT COALESCE(jsonb_agg(y ORDER BY y DESC), '[]'::jsonb) FROM years),
    'totals', jsonb_build_object(
      'clients', (SELECT count(*) FROM firm_clients),
      'active_clients', (SELECT count(*) FROM firm_clients WHERE status = 'active'),
      'assigned_to_me', (SELECT count(*) FROM public.clients c WHERE c.user_id = v_owner AND c.assigned_staff_id = v_uid),
      'unassigned', (SELECT count(*) FROM firm_clients WHERE assigned_staff_id IS NULL),
      'clients_with_activity', (SELECT count(*) FROM per_client),
      'transactions', (SELECT count(*) FROM lines),
      'income', (SELECT COALESCE(sum(income_amt), 0) FROM lines),
      'expenses', (SELECT COALESCE(sum(expense_amt), 0) FROM lines),
      'net_profit', (SELECT COALESCE(sum(income_amt) - sum(expense_amt), 0) FROM lines),
      'needs_review', (SELECT count(*) FROM lines WHERE type = 'needs_review'),
      'transfers', (SELECT count(*) FROM lines WHERE type = 'transfer'),
      'personal', (SELECT count(*) FROM lines WHERE type = 'personal')
    ),
    'expense_breakdown', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('category', category, 'amount', amount) ORDER BY amount DESC, category), '[]'::jsonb)
      FROM (SELECT * FROM expense_cats ORDER BY amount DESC, category LIMIT 8) e
    ),
    'other_expenses', (SELECT COALESCE(sum(amount), 0) FROM (SELECT amount FROM expense_cats ORDER BY amount DESC, category OFFSET 8) e),
    'recent', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'id', l.id, 'client_id', l.client_id, 'client_name', c.client_name,
               'date', l.txn_date, 'description', l.description, 'amount', l.amount,
               'direction', l.direction, 'type', l.type, 'category', l.category)
             ORDER BY l.txn_date DESC, l.updated_at DESC), '[]'::jsonb)
      FROM (SELECT * FROM lines ORDER BY txn_date DESC, updated_at DESC LIMIT 10) l
      JOIN firm_clients c ON c.id = l.client_id
    ),
    'review_queue', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'client_id', c.id, 'client_name', c.client_name, 'needs_review', pc.needs_review,
               'assigned_staff_id', c.assigned_staff_id, 'assigned_staff_name', s.name)
             ORDER BY pc.needs_review DESC, c.client_name), '[]'::jsonb)
      FROM per_client pc
      JOIN firm_clients c ON c.id = pc.client_id
      LEFT JOIN LATERAL (SELECT name FROM staff_names sn WHERE sn.user_id = c.assigned_staff_id LIMIT 1) s ON true
      WHERE pc.needs_review > 0
    ),
    'clients', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'id', c.id, 'client_name', c.client_name, 'client_number', c.client_number,
               'business_name', c.business_name, 'email', c.email, 'status', c.status,
               'client_type', c.client_type, 'tax_prep_status', c.tax_prep_status,
               'assigned_staff_id', c.assigned_staff_id, 'assigned_staff_name', s.name,
               'transactions', COALESCE(pc.txn_count, 0), 'needs_review', COALESCE(pc.needs_review, 0),
               'income', COALESCE(pc.income, 0), 'expenses', COALESCE(pc.expenses, 0),
               'net_profit', COALESCE(pc.income, 0) - COALESCE(pc.expenses, 0),
               'last_import_at', li.last_import_at, 'last_activity_at', pc.last_activity)
             ORDER BY c.client_name), '[]'::jsonb)
      FROM firm_clients c
      LEFT JOIN per_client pc ON pc.client_id = c.id
      LEFT JOIN last_import li ON li.client_id = c.id
      LEFT JOIN LATERAL (SELECT name FROM staff_names sn WHERE sn.user_id = c.assigned_staff_id LIMIT 1) s ON true
    ),
    'own_books', (SELECT jsonb_build_object('transactions', txn_count, 'income', income, 'expenses', expenses,
                                            'net_profit', income - expenses) FROM own_books)
  ) INTO v_result;

  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.firm_dashboard(INTEGER, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.firm_dashboard(INTEGER, BOOLEAN) TO authenticated;
