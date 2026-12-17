-- =============================================================================
-- ONE-TIME INSTALL for production (paste the whole file into the SQL Editor
-- and run it once). Generated from these migrations, unchanged, in this order:
--   20261105100000_phase2_businesses.sql
--   20261105110000_phase2_ledger_engine.sql
--   20261106100000_phase1_dashboard_permissions.sql
--   20261217090000_firm_books_after_ledger.sql
--   20261217100000_client_books.sql
-- It runs as one transaction: if anything fails, nothing is saved.
-- The result at the end should show accounts_without_books = 0.
-- Not for `supabase db push` (the files above are already in migrations/).
-- =============================================================================
BEGIN;


-- >>>>>>>>>>>>>>>>>>>> 20261105100000_phase2_businesses.sql

-- =============================================================================
-- Phase 2 (blueprint) — part 1: the business is the data boundary
--
-- * businesses: one set of books. Every account owner gets a default
--   business ("Your Books"); client businesses are added in Phase 6.
-- * business_members: who can access which business, with what role.
-- * Ledger tables (chart_of_accounts, journal_entries, journal_entry_lines)
--   gain business_id, are backfilled, and their RLS moves from "my user id"
--   to "a business I am a member of". Team members therefore gain access to
--   their owner's books at the database level.
--
-- Module tables (invoices, bills, bank_transactions, ...) get business_id in
-- their own phases (3 and 4).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.businesses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  client_id UUID UNIQUE REFERENCES public.clients(id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  legal_name TEXT,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),  -- multi-currency is out of scope for v1
  accounting_method TEXT NOT NULL DEFAULT 'accrual' CHECK (accounting_method IN ('accrual', 'cash')),
  fiscal_year_start_month SMALLINT NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  books_start_date DATE,
  lock_date DATE,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at TIMESTAMPTZ
);

-- One default ("Your Books") business per owner.
CREATE UNIQUE INDEX IF NOT EXISTS businesses_one_default_per_owner
  ON public.businesses (owner_user_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS public.business_members (
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- owner: the paying account owner · admin/accountant: firm staff with full
  -- bookkeeping rights · staff: view-only employee · client: portal user
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'accountant', 'staff', 'client')),
  is_lead_accountant BOOLEAN NOT NULL DEFAULT false,
  client_toggles JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, user_id)
);
CREATE INDEX IF NOT EXISTS business_members_user_idx ON public.business_members (user_id);

ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_members ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS update_businesses_updated_at ON public.businesses;
CREATE TRIGGER update_businesses_updated_at
  BEFORE UPDATE ON public.businesses
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

-- -----------------------------------------------------------------------------
-- Membership helpers (SECURITY DEFINER to avoid RLS recursion; always about
-- the *calling* user, so they leak nothing about other users)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.business_role(p_business_id UUID)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT role FROM public.business_members
  WHERE business_id = p_business_id AND user_id = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.is_business_member(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.business_members
    WHERE business_id = p_business_id AND user_id = auth.uid()
  );
$$;

-- Owners, firm admins and accountants may keep the books.
CREATE OR REPLACE FUNCTION public.can_keep_books(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.business_members
    WHERE business_id = p_business_id AND user_id = auth.uid()
      AND role IN ('owner', 'admin', 'accountant')
  );
$$;

REVOKE ALL ON FUNCTION public.business_role(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_business_member(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_keep_books(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.business_role(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_business_member(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_keep_books(UUID) TO authenticated;

-- -----------------------------------------------------------------------------
-- RLS for the new tables
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Members can view their businesses" ON public.businesses;
CREATE POLICY "Members can view their businesses"
  ON public.businesses FOR SELECT
  USING (public.is_business_member(id));

-- Settings (name, method, fiscal year) — owner/admin only. The lock date is
-- changed only through set_lock_date() so every change is logged.
DROP POLICY IF EXISTS "Owners can update their businesses" ON public.businesses;
CREATE POLICY "Owners can update their businesses"
  ON public.businesses FOR UPDATE
  USING (public.business_role(id) IN ('owner', 'admin'))
  WITH CHECK (public.business_role(id) IN ('owner', 'admin'));

DROP POLICY IF EXISTS "Members can view co-members" ON public.business_members;
CREATE POLICY "Members can view co-members"
  ON public.business_members FOR SELECT
  USING (public.is_business_member(business_id));

-- Protected business columns: only SECURITY DEFINER code may change them.
CREATE OR REPLACE FUNCTION public.protect_business_columns()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    NEW.owner_user_id := OLD.owner_user_id;
    NEW.client_id := OLD.client_id;
    NEW.is_default := OLD.is_default;
    NEW.lock_date := OLD.lock_date;
    NEW.currency := OLD.currency;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS protect_business_columns ON public.businesses;
CREATE TRIGGER protect_business_columns
  BEFORE UPDATE ON public.businesses
  FOR EACH ROW EXECUTE FUNCTION public.protect_business_columns();

-- -----------------------------------------------------------------------------
-- Default business resolution
-- -----------------------------------------------------------------------------
-- The business a user works in when no business is named explicitly:
-- their own default business, else (team member) their owner's.
CREATE OR REPLACE FUNCTION public.default_business_id(p_user_id UUID)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT b.id FROM public.businesses b
      WHERE b.owner_user_id = p_user_id AND b.is_default AND b.archived_at IS NULL),
    (SELECT b.id FROM public.team_members tm
       JOIN public.businesses b ON b.owner_user_id = tm.owner_id AND b.is_default
      WHERE tm.user_id = p_user_id AND tm.is_active
      ORDER BY tm.created_at LIMIT 1)
  );
$$;
REVOKE ALL ON FUNCTION public.default_business_id(UUID) FROM PUBLIC, anon, authenticated;

-- Creates the owner's default business on first use. Invited clients never
-- get one (they work inside their firm's books).
CREATE OR REPLACE FUNCTION public.ensure_default_business(p_user_id UUID)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id UUID := public.default_business_id(p_user_id);
  v_name TEXT;
BEGIN
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_user_roles WHERE user_id = p_user_id AND role = 'client') THEN
    RAISE EXCEPTION 'NO_BUSINESS: client accounts do not have their own books';
  END IF;

  SELECT COALESCE(NULLIF(trim(p.business_name), ''), NULLIF(trim(p.full_name), ''), 'My Business')
    INTO v_name FROM public.profiles p WHERE p.id = p_user_id;

  INSERT INTO public.businesses (owner_user_id, name, is_default)
  VALUES (p_user_id, COALESCE(v_name, 'My Business'), true)
  ON CONFLICT (owner_user_id) WHERE is_default DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN  -- created concurrently
    v_id := public.default_business_id(p_user_id);
  END IF;

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (v_id, p_user_id, 'owner')
  ON CONFLICT DO NOTHING;

  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.ensure_default_business(UUID) FROM PUBLIC, anon, authenticated;

-- The business the signed-in user is working in (frontend entry point until
-- the Phase 1 business switcher exists).
CREATE OR REPLACE FUNCTION public.current_business()
RETURNS TABLE (business_id UUID, name TEXT, role TEXT, lock_date DATE, accounting_method TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  v_id := public.default_business_id(auth.uid());
  IF v_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.app_user_roles ar WHERE ar.user_id = auth.uid() AND ar.role = 'client'
  ) THEN
    v_id := public.ensure_default_business(auth.uid());
  END IF;
  RETURN QUERY
    SELECT b.id, b.name, m.role, b.lock_date, b.accounting_method
    FROM public.businesses b
    JOIN public.business_members m ON m.business_id = b.id AND m.user_id = auth.uid()
    WHERE b.id = v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.current_business() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_business() TO authenticated;

-- -----------------------------------------------------------------------------
-- Keep team-member access in sync with team_members
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_team_member_business_access()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_business UUID;
  v_role TEXT;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.user_id IS NOT NULL THEN
    DELETE FROM public.business_members m
    USING public.businesses b
    WHERE m.business_id = b.id AND b.owner_user_id = OLD.owner_id
      AND m.user_id = OLD.user_id AND m.role <> 'owner';
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.user_id IS NOT NULL AND NEW.is_active THEN
    v_business := public.ensure_default_business(NEW.owner_id);
    v_role := CASE NEW.role::text
                WHEN 'admin' THEN 'admin'
                WHEN 'accountant' THEN 'accountant'
                ELSE 'staff'
              END;
    INSERT INTO public.business_members (business_id, user_id, role)
    VALUES (v_business, NEW.user_id, v_role)
    ON CONFLICT (business_id, user_id) DO UPDATE SET role = EXCLUDED.role
      WHERE public.business_members.role <> 'owner';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS sync_team_member_business_access ON public.team_members;
CREATE TRIGGER sync_team_member_business_access
  AFTER INSERT OR UPDATE OF user_id, is_active, role OR DELETE ON public.team_members
  FOR EACH ROW EXECUTE FUNCTION public.sync_team_member_business_access();

-- -----------------------------------------------------------------------------
-- business_id on the ledger tables
-- -----------------------------------------------------------------------------
ALTER TABLE public.chart_of_accounts   ADD COLUMN IF NOT EXISTS business_id UUID REFERENCES public.businesses(id);
ALTER TABLE public.journal_entries     ADD COLUMN IF NOT EXISTS business_id UUID REFERENCES public.businesses(id);
ALTER TABLE public.journal_entry_lines ADD COLUMN IF NOT EXISTS business_id UUID REFERENCES public.businesses(id);

-- Backfill: a default business for every owner who has ledger data or is a
-- non-client account; then memberships for active team members.
DO $$
BEGIN
  -- Anyone who already has ledger data owns those books (even if they are now
  -- a client or team member); every other non-client, non-team account gets
  -- an empty default business.
  INSERT INTO public.businesses (owner_user_id, name, is_default)
  SELECT u.user_id,
         COALESCE(NULLIF(trim(p.business_name), ''), NULLIF(trim(p.full_name), ''), 'My Business'),
         true
  FROM (
    SELECT user_id FROM public.chart_of_accounts
    UNION SELECT user_id FROM public.journal_entries
    UNION SELECT user_id FROM public.invoices
    UNION SELECT p2.id FROM public.profiles p2
      WHERE NOT EXISTS (SELECT 1 FROM public.app_user_roles ar WHERE ar.user_id = p2.id AND ar.role = 'client')
        AND NOT EXISTS (SELECT 1 FROM public.team_members tm WHERE tm.user_id = p2.id AND tm.is_active)
  ) u
  JOIN auth.users au ON au.id = u.user_id
  LEFT JOIN public.profiles p ON p.id = u.user_id
  ON CONFLICT (owner_user_id) WHERE is_default DO NOTHING;

  INSERT INTO public.business_members (business_id, user_id, role)
  SELECT b.id, b.owner_user_id, 'owner' FROM public.businesses b
  ON CONFLICT DO NOTHING;

  INSERT INTO public.business_members (business_id, user_id, role)
  SELECT b.id, tm.user_id,
         CASE tm.role::text WHEN 'admin' THEN 'admin' WHEN 'accountant' THEN 'accountant' ELSE 'staff' END
  FROM public.team_members tm
  JOIN public.businesses b ON b.owner_user_id = tm.owner_id AND b.is_default
  WHERE tm.user_id IS NOT NULL AND tm.is_active
  ON CONFLICT DO NOTHING;
END $$;

UPDATE public.chart_of_accounts a SET business_id = b.id
FROM public.businesses b
WHERE a.business_id IS NULL AND b.owner_user_id = a.user_id AND b.is_default;

UPDATE public.journal_entries e SET business_id = b.id
FROM public.businesses b
WHERE e.business_id IS NULL AND b.owner_user_id = e.user_id AND b.is_default;

UPDATE public.journal_entry_lines l SET business_id = e.business_id
FROM public.journal_entries e
WHERE l.business_id IS NULL AND l.journal_entry_id = e.id;

-- Fill business_id on new rows from the row's user (keeps existing screens,
-- which only send user_id, working until the business switcher ships).
CREATE OR REPLACE FUNCTION public.fill_business_id()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.business_id IS NULL THEN
    IF TG_TABLE_NAME = 'journal_entry_lines' THEN
      SELECT business_id INTO NEW.business_id FROM public.journal_entries WHERE id = NEW.journal_entry_id;
    ELSE
      NEW.business_id := public.ensure_default_business(NEW.user_id);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a_fill_business_id ON public.chart_of_accounts;
CREATE TRIGGER a_fill_business_id BEFORE INSERT ON public.chart_of_accounts
  FOR EACH ROW EXECUTE FUNCTION public.fill_business_id();
DROP TRIGGER IF EXISTS a_fill_business_id ON public.journal_entries;
CREATE TRIGGER a_fill_business_id BEFORE INSERT ON public.journal_entries
  FOR EACH ROW EXECUTE FUNCTION public.fill_business_id();
DROP TRIGGER IF EXISTS a_fill_business_id ON public.journal_entry_lines;
CREATE TRIGGER a_fill_business_id BEFORE INSERT ON public.journal_entry_lines
  FOR EACH ROW EXECUTE FUNCTION public.fill_business_id();

-- Required for every new row. NOT VALID so rows left over from deleted user
-- accounts (which cannot be given a business) do not block the migration;
-- such rows were already invisible and stay so. Run
--   SELECT count(*) FROM chart_of_accounts WHERE business_id IS NULL;
-- (and the same for journal_entries) to see whether any exist.
ALTER TABLE public.chart_of_accounts   DROP CONSTRAINT IF EXISTS chart_of_accounts_business_required;
ALTER TABLE public.chart_of_accounts   ADD CONSTRAINT chart_of_accounts_business_required CHECK (business_id IS NOT NULL) NOT VALID;
ALTER TABLE public.journal_entries     DROP CONSTRAINT IF EXISTS journal_entries_business_required;
ALTER TABLE public.journal_entries     ADD CONSTRAINT journal_entries_business_required CHECK (business_id IS NOT NULL) NOT VALID;
ALTER TABLE public.journal_entry_lines DROP CONSTRAINT IF EXISTS journal_entry_lines_business_required;
ALTER TABLE public.journal_entry_lines ADD CONSTRAINT journal_entry_lines_business_required CHECK (business_id IS NOT NULL) NOT VALID;

CREATE INDEX IF NOT EXISTS chart_of_accounts_business_idx ON public.chart_of_accounts (business_id);
CREATE INDEX IF NOT EXISTS journal_entries_business_date_idx ON public.journal_entries (business_id, entry_date);
CREATE INDEX IF NOT EXISTS journal_entry_lines_business_account_idx ON public.journal_entry_lines (business_id, account_id);
CREATE INDEX IF NOT EXISTS journal_entry_lines_entry_idx ON public.journal_entry_lines (journal_entry_id);

-- -----------------------------------------------------------------------------
-- RLS: membership-based. Journal tables are read-only through the API —
-- every write goes through the posting functions (next migration).
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view own accounts" ON public.chart_of_accounts;
DROP POLICY IF EXISTS "Users can create own accounts" ON public.chart_of_accounts;
DROP POLICY IF EXISTS "Users can update own accounts" ON public.chart_of_accounts;
DROP POLICY IF EXISTS "Users can delete own accounts" ON public.chart_of_accounts;
DROP POLICY IF EXISTS "Members can view accounts" ON public.chart_of_accounts;
DROP POLICY IF EXISTS "Bookkeepers can create accounts" ON public.chart_of_accounts;
DROP POLICY IF EXISTS "Bookkeepers can update accounts" ON public.chart_of_accounts;
DROP POLICY IF EXISTS "Bookkeepers can delete accounts" ON public.chart_of_accounts;

CREATE POLICY "Members can view accounts" ON public.chart_of_accounts
  FOR SELECT USING (public.is_business_member(business_id));
CREATE POLICY "Bookkeepers can create accounts" ON public.chart_of_accounts
  FOR INSERT WITH CHECK (public.can_keep_books(business_id));
CREATE POLICY "Bookkeepers can update accounts" ON public.chart_of_accounts
  FOR UPDATE USING (public.can_keep_books(business_id)) WITH CHECK (public.can_keep_books(business_id));
CREATE POLICY "Bookkeepers can delete accounts" ON public.chart_of_accounts
  FOR DELETE USING (public.can_keep_books(business_id));

DROP POLICY IF EXISTS "Users can view own journal entries" ON public.journal_entries;
DROP POLICY IF EXISTS "Users can create own journal entries" ON public.journal_entries;
DROP POLICY IF EXISTS "Users can update own journal entries" ON public.journal_entries;
DROP POLICY IF EXISTS "Users can delete own journal entries" ON public.journal_entries;
DROP POLICY IF EXISTS "Members can view journal entries" ON public.journal_entries;
CREATE POLICY "Members can view journal entries" ON public.journal_entries
  FOR SELECT USING (public.is_business_member(business_id));

DROP POLICY IF EXISTS "Users can view own journal entry lines" ON public.journal_entry_lines;
DROP POLICY IF EXISTS "Users can create own journal entry lines" ON public.journal_entry_lines;
DROP POLICY IF EXISTS "Users can update own journal entry lines" ON public.journal_entry_lines;
DROP POLICY IF EXISTS "Users can delete own journal entry lines" ON public.journal_entry_lines;
DROP POLICY IF EXISTS "Members can view journal entry lines" ON public.journal_entry_lines;
CREATE POLICY "Members can view journal entry lines" ON public.journal_entry_lines
  FOR SELECT USING (public.is_business_member(business_id));

-- Audit trail: attach events to a business.
ALTER TABLE public.audit_logs ADD COLUMN IF NOT EXISTS business_id UUID REFERENCES public.businesses(id);
CREATE INDEX IF NOT EXISTS audit_logs_business_idx ON public.audit_logs (business_id, created_at DESC);


-- >>>>>>>>>>>>>>>>>>>> 20261105110000_phase2_ledger_engine.sql

-- =============================================================================
-- Phase 2 (blueprint) — part 2: chart of accounts + posting engine
--
-- One posting path writes journal lines: _post_entry(). It enforces the
-- blueprint's validation rules (V-numbers below). Journal tables have no
-- write policies, so the API cannot bypass it.
--
-- Ledger definition used by every report: lines of entries whose status is
-- 'posted' or 'voided'. A voided entry stays in the ledger and is cancelled
-- by its (posted) reversing entry, so history for past periods never changes.
-- Drafts are not in the ledger. See view public.ledger_lines.
--
-- Existing journal entries are kept untouched and flagged is_legacy.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Chart of accounts
-- -----------------------------------------------------------------------------
ALTER TABLE public.chart_of_accounts
  ADD COLUMN IF NOT EXISTS account_number TEXT,
  ADD COLUMN IF NOT EXISTS account_class TEXT
    CHECK (account_class IN ('asset', 'liability', 'equity', 'income', 'cogs', 'expense')),
  ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS is_system BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS system_key TEXT,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

ALTER TABLE public.chart_of_accounts
  ADD COLUMN IF NOT EXISTS normal_balance TEXT GENERATED ALWAYS AS (
    CASE
      WHEN account_class IN ('asset', 'cogs', 'expense') THEN 'debit'
      WHEN account_class IN ('liability', 'equity', 'income') THEN 'credit'
    END
  ) STORED;

CREATE UNIQUE INDEX IF NOT EXISTS chart_of_accounts_number_per_business
  ON public.chart_of_accounts (business_id, account_number) WHERE account_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS chart_of_accounts_system_key_per_business
  ON public.chart_of_accounts (business_id, system_key) WHERE system_key IS NOT NULL;

-- Map the free-text account_type the app has used (two vocabularies:
-- "Asset/Liability/..." and QuickBooks-style "Bank/Other Current Assets/...")
-- onto the six blueprint classes.
CREATE OR REPLACE FUNCTION public.classify_account_type(p_type TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_type IS NULL THEN NULL
    WHEN lower(p_type) ~ '(cost of goods|cogs|cost of sales)' THEN 'cogs'
    WHEN lower(p_type) ~ '(expense)' THEN 'expense'
    WHEN lower(p_type) ~ '(income|revenue|sales)' THEN 'income'
    WHEN lower(p_type) ~ '(equity|capital|retained)' THEN 'equity'
    WHEN lower(p_type) ~ '(liabilit|payable|credit card|loan)' THEN 'liability'
    WHEN lower(p_type) ~ '(asset|bank|cash|receivable|inventory|checking|savings)' THEN 'asset'
    ELSE NULL
  END;
$$;

UPDATE public.chart_of_accounts
SET account_class = public.classify_account_type(account_type)
WHERE account_class IS NULL;

-- Runs as the caller (not SECURITY DEFINER) so current_user tells API writes
-- apart from internal engine writes.
CREATE OR REPLACE FUNCTION public.guard_chart_of_accounts()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_has_lines BOOLEAN;
  v_internal BOOLEAN := current_user NOT IN ('authenticated', 'anon');
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system THEN
      RAISE EXCEPTION 'SYSTEM_ACCOUNT: "%" is a system account and cannot be deleted', OLD.name;
    END IF;
    IF EXISTS (SELECT 1 FROM public.journal_entry_lines WHERE account_id = OLD.id) THEN
      RAISE EXCEPTION 'ACCOUNT_IN_USE: "%" has transactions; make it inactive instead of deleting it', OLD.name;
    END IF;
    RETURN OLD;
  END IF;

  -- Derive the class from the free-text type when the caller doesn't send one.
  IF NEW.account_class IS NULL
     OR (TG_OP = 'UPDATE' AND NEW.account_type IS DISTINCT FROM OLD.account_type
         AND NEW.account_class IS NOT DISTINCT FROM OLD.account_class) THEN
    NEW.account_class := COALESCE(public.classify_account_type(NEW.account_type), NEW.account_class);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NOT v_internal THEN
      NEW.is_system := false;
      NEW.system_key := NULL;
    END IF;
    IF NEW.parent_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.chart_of_accounts p WHERE p.id = NEW.parent_id AND p.business_id = NEW.business_id
    ) THEN
      RAISE EXCEPTION 'CROSS_BUSINESS_REFERENCE: parent account belongs to another business';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  NEW.business_id := OLD.business_id;
  IF NOT v_internal THEN
    NEW.is_system := OLD.is_system;
    NEW.system_key := OLD.system_key;
  END IF;

  IF NEW.parent_id IS NOT NULL AND (NEW.parent_id = NEW.id OR NOT EXISTS (
    SELECT 1 FROM public.chart_of_accounts p WHERE p.id = NEW.parent_id AND p.business_id = NEW.business_id
  )) THEN
    RAISE EXCEPTION 'CROSS_BUSINESS_REFERENCE: invalid parent account';
  END IF;

  IF OLD.is_system THEN  -- V16
    IF NEW.account_class IS DISTINCT FROM OLD.account_class THEN
      RAISE EXCEPTION 'SYSTEM_ACCOUNT: the type of "%" cannot be changed', OLD.name;
    END IF;
    IF NEW.is_active = false OR NEW.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'SYSTEM_ACCOUNT: "%" cannot be made inactive', OLD.name;
    END IF;
  END IF;

  -- An account with postings cannot move between balance sheet and P&L.
  IF NEW.account_class IS DISTINCT FROM OLD.account_class AND OLD.account_class IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM public.journal_entry_lines WHERE account_id = OLD.id) INTO v_has_lines;
    IF v_has_lines AND
       ((OLD.account_class IN ('asset', 'liability', 'equity')) <> (NEW.account_class IN ('asset', 'liability', 'equity'))) THEN
      RAISE EXCEPTION 'ACCOUNT_IN_USE: "%" has transactions, so it cannot move between the balance sheet and profit and loss', OLD.name;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS b_guard_chart_of_accounts ON public.chart_of_accounts;
CREATE TRIGGER b_guard_chart_of_accounts
  BEFORE INSERT OR UPDATE OR DELETE ON public.chart_of_accounts
  FOR EACH ROW EXECUTE FUNCTION public.guard_chart_of_accounts();

-- Deleting an account used to silently delete its bank transactions.
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN
    SELECT con.conname FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'public.bank_transactions'::regclass AND con.contype = 'f'
      AND att.attname = 'account_id'
  LOOP
    EXECUTE format('ALTER TABLE public.bank_transactions DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE public.bank_transactions
  ADD CONSTRAINT bank_transactions_account_id_fkey
  FOREIGN KEY (account_id) REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT;

-- -----------------------------------------------------------------------------
-- 2. System accounts
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.system_account_spec(p_key TEXT,
  OUT name TEXT, OUT account_class TEXT, OUT account_type TEXT, OUT detail_type TEXT, OUT account_number TEXT)
LANGUAGE sql IMMUTABLE AS $$
  SELECT s.name, s.account_class, s.account_type, s.detail_type, s.account_number FROM (VALUES
    ('undeposited_funds',      'Undeposited Funds',      'asset',     'Asset',     'UndepositedFunds',     '1050'),
    ('accounts_receivable',    'Accounts Receivable',    'asset',     'Asset',     'AccountsReceivable',   '1200'),
    ('accounts_payable',       'Accounts Payable',       'liability', 'Liability', 'AccountsPayable',      '2000'),
    ('sales_tax_payable',      'Sales Tax Payable',      'liability', 'Liability', 'SalesTaxPayable',      '2200'),
    ('opening_balance_equity', 'Opening Balance Equity', 'equity',    'Equity',    'OpeningBalanceEquity', '3000'),
    ('retained_earnings',      'Retained Earnings',      'equity',    'Equity',    'RetainedEarnings',     '3100'),
    ('sales',                  'Sales',                  'income',    'Income',    'SalesRevenue',         '4000'),
    ('uncategorized_income',   'Uncategorized Income',   'income',    'Income',    'OtherIncome',          '4900'),
    ('uncategorized_expense',  'Uncategorized Expense',  'expense',   'Expense',   'OtherExpense',         '6900')
  ) AS s(key, name, account_class, account_type, detail_type, account_number)
  WHERE s.key = p_key;
$$;

-- Returns the business's system account for p_key, creating it (or adopting
-- an existing account with the same name and class) if needed.
CREATE OR REPLACE FUNCTION public._system_account(p_business_id UUID, p_key TEXT)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id UUID;
  s RECORD;
  v_owner UUID;
  v_adopt_names TEXT[];
BEGIN
  SELECT id INTO v_id FROM public.chart_of_accounts
  WHERE business_id = p_business_id AND system_key = p_key;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  SELECT * INTO s FROM public.system_account_spec(p_key);
  IF s.name IS NULL THEN
    RAISE EXCEPTION 'Unknown system account %', p_key;
  END IF;
  SELECT owner_user_id INTO v_owner FROM public.businesses WHERE id = p_business_id;

  -- Accounts the old invoice triggers created by name are adopted.
  v_adopt_names := CASE p_key WHEN 'sales' THEN ARRAY['Sales', 'Revenue'] ELSE ARRAY[s.name] END;
  SELECT id INTO v_id FROM public.chart_of_accounts
  WHERE business_id = p_business_id AND system_key IS NULL
    AND name = ANY (v_adopt_names) AND account_class = s.account_class
  ORDER BY array_position(v_adopt_names, name), created_at
  LIMIT 1;

  IF v_id IS NOT NULL THEN
    UPDATE public.chart_of_accounts
    SET system_key = p_key, is_system = true, is_active = true, archived_at = NULL,
        account_number = COALESCE(account_number,
          CASE WHEN EXISTS (SELECT 1 FROM public.chart_of_accounts x
                            WHERE x.business_id = p_business_id AND x.account_number = s.account_number)
               THEN NULL ELSE s.account_number END)
    WHERE id = v_id;
    RETURN v_id;
  END IF;

  INSERT INTO public.chart_of_accounts
    (user_id, business_id, name, account_type, detail_type, account_class, is_system, system_key, account_number, action_type)
  VALUES
    (v_owner, p_business_id, s.name, s.account_type, s.detail_type, s.account_class, true, p_key,
     CASE WHEN EXISTS (SELECT 1 FROM public.chart_of_accounts x
                       WHERE x.business_id = p_business_id AND x.account_number = s.account_number)
          THEN NULL ELSE s.account_number END,
     'register')
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.ensure_system_accounts(p_business_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE k TEXT;
BEGIN
  FOREACH k IN ARRAY ARRAY['undeposited_funds','accounts_receivable','accounts_payable','sales_tax_payable',
                           'opening_balance_equity','retained_earnings','sales',
                           'uncategorized_income','uncategorized_expense'] LOOP
    PERFORM public._system_account(p_business_id, k);
  END LOOP;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Journal entries and lines
-- -----------------------------------------------------------------------------
ALTER TABLE public.journal_entries
  ADD COLUMN IF NOT EXISTS entry_seq BIGINT,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS posted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS posted_by UUID REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS reverses_entry_id UUID REFERENCES public.journal_entries(id),
  ADD COLUMN IF NOT EXISTS voided_by_entry_id UUID REFERENCES public.journal_entries(id),
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS is_legacy BOOLEAN NOT NULL DEFAULT false;

-- Everything recorded before the engine existed.
UPDATE public.journal_entries SET is_legacy = true WHERE entry_seq IS NULL AND NOT is_legacy;

ALTER TABLE public.journal_entries DROP CONSTRAINT IF EXISTS journal_entries_status_check;
ALTER TABLE public.journal_entries
  ADD CONSTRAINT journal_entries_status_check CHECK (status IN ('draft', 'posted', 'voided')) NOT VALID;

CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_seq_per_business
  ON public.journal_entries (business_id, entry_seq) WHERE entry_seq IS NOT NULL;
-- V7: a source document posts at most once.
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_one_posting_per_source
  ON public.journal_entries (business_id, source_type, source_id)
  WHERE status = 'posted' AND source_id IS NOT NULL AND reverses_entry_id IS NULL AND NOT is_legacy;
-- V8: idempotency.
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_idempotency
  ON public.journal_entries (business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS journal_entries_source_idx ON public.journal_entries (source_type, source_id);

ALTER TABLE public.journal_entry_lines ADD COLUMN IF NOT EXISTS line_no INTEGER;

-- V2 / V15 for new lines (existing lines are left as they are).
ALTER TABLE public.journal_entry_lines DROP CONSTRAINT IF EXISTS journal_entry_lines_amounts_check;
ALTER TABLE public.journal_entry_lines
  ADD CONSTRAINT journal_entry_lines_amounts_check CHECK (
    debit >= 0 AND credit >= 0
    AND ((debit > 0) <> (credit > 0))
    AND debit = round(debit, 2) AND credit = round(credit, 2)
  ) NOT VALID;

CREATE TABLE IF NOT EXISTS public.business_sequences (
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  last_value BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, name)
);
ALTER TABLE public.business_sequences ENABLE ROW LEVEL SECURITY;  -- no policies: internal only

CREATE OR REPLACE FUNCTION public._next_sequence(p_business_id UUID, p_name TEXT)
RETURNS BIGINT LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.business_sequences (business_id, name, last_value)
  VALUES (p_business_id, p_name, 1)
  ON CONFLICT (business_id, name) DO UPDATE SET last_value = public.business_sequences.last_value + 1
  RETURNING last_value;
$$;

-- V3, V6 and V4 on lines.
CREATE OR REPLACE FUNCTION public.guard_journal_line()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_entry RECORD;
  v_account RECORD;
BEGIN
  SELECT id, business_id, status INTO v_entry FROM public.journal_entries
  WHERE id = COALESCE(NEW.journal_entry_id, OLD.journal_entry_id);

  IF TG_OP = 'DELETE' THEN
    IF v_entry.id IS NOT NULL AND v_entry.status <> 'draft' THEN
      RAISE EXCEPTION 'ENTRY_IMMUTABLE: lines of a posted entry cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF v_entry.status <> 'draft' OR (TG_OP = 'UPDATE' AND OLD.journal_entry_id <> NEW.journal_entry_id) THEN
    RAISE EXCEPTION 'ENTRY_IMMUTABLE: lines of a posted entry cannot be changed';
  END IF;

  NEW.business_id := v_entry.business_id;

  SELECT id, business_id, name, is_active, archived_at, account_class INTO v_account
  FROM public.chart_of_accounts WHERE id = NEW.account_id;
  IF v_account.id IS NULL OR v_account.business_id <> v_entry.business_id THEN
    RAISE EXCEPTION 'CROSS_BUSINESS_REFERENCE: account does not belong to this business';
  END IF;
  IF NOT v_account.is_active OR v_account.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'ACCOUNT_ARCHIVED: "%" is inactive and cannot receive new transactions', v_account.name;
  END IF;
  IF v_account.account_class IS NULL THEN
    RAISE EXCEPTION 'ACCOUNT_UNCLASSIFIED: set the account type of "%" before posting to it', v_account.name;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS b_guard_journal_line ON public.journal_entry_lines;
CREATE TRIGGER b_guard_journal_line
  BEFORE INSERT OR UPDATE OR DELETE ON public.journal_entry_lines
  FOR EACH ROW EXECUTE FUNCTION public.guard_journal_line();

-- V4 / V5 on entries.
CREATE OR REPLACE FUNCTION public.guard_journal_entry()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_lock DATE;
  v_excluded TEXT[] := ARRAY['status', 'voided_by_entry_id', 'voided_at', 'void_reason', 'updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'ENTRY_IMMUTABLE: posted entries cannot be deleted; void or reverse them instead';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    NEW.business_id := OLD.business_id;
    IF OLD.status IN ('posted', 'voided') THEN
      IF NOT (OLD.status = 'posted' AND NEW.status = 'voided')
         OR (to_jsonb(NEW) - v_excluded) IS DISTINCT FROM (to_jsonb(OLD) - v_excluded) THEN
        RAISE EXCEPTION 'ENTRY_IMMUTABLE: posted entries cannot be changed; void or reverse them instead';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  -- Posting (insert as posted, or draft -> posted): V5 lock date.
  IF NEW.status = 'posted' AND (TG_OP = 'INSERT' OR OLD.status = 'draft') THEN
    SELECT lock_date INTO v_lock FROM public.businesses WHERE id = NEW.business_id;
    IF v_lock IS NOT NULL AND NEW.entry_date <= v_lock THEN
      RAISE EXCEPTION 'PERIOD_LOCKED: the books are closed through %; date the entry after that or ask an accountant to change the lock date', v_lock;
    END IF;
    NEW.posted_at := COALESCE(NEW.posted_at, now());
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS b_guard_journal_entry ON public.journal_entries;
CREATE TRIGGER b_guard_journal_entry
  BEFORE INSERT OR UPDATE OR DELETE ON public.journal_entries
  FOR EACH ROW EXECUTE FUNCTION public.guard_journal_entry();

-- V1 / V2: checked at commit, so an entry can be built line by line inside
-- one transaction but can never be committed as posted while unbalanced.
CREATE OR REPLACE FUNCTION public.check_entry_balanced()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_status TEXT;
  v_legacy BOOLEAN;
  v_count INTEGER;
  v_debit NUMERIC;
  v_credit NUMERIC;
BEGIN
  SELECT status, is_legacy INTO v_status, v_legacy FROM public.journal_entries WHERE id = NEW.id;
  IF v_status IS NULL OR v_status = 'draft' OR v_legacy THEN
    RETURN NULL;
  END IF;
  SELECT count(*), COALESCE(sum(debit), 0), COALESCE(sum(credit), 0)
    INTO v_count, v_debit, v_credit
  FROM public.journal_entry_lines WHERE journal_entry_id = NEW.id;
  IF v_count < 2 THEN
    RAISE EXCEPTION 'INVALID_LINE: a journal entry needs at least two lines';
  END IF;
  IF v_debit <> v_credit OR v_debit = 0 THEN
    RAISE EXCEPTION 'ENTRY_UNBALANCED: debits (%) must equal credits (%)', v_debit, v_credit;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS z_check_entry_balanced ON public.journal_entries;
CREATE CONSTRAINT TRIGGER z_check_entry_balanced
  AFTER INSERT OR UPDATE ON public.journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.check_entry_balanced();

-- The ledger: what every report reads.
CREATE OR REPLACE VIEW public.ledger_lines
WITH (security_invoker = on) AS
SELECT
  l.id AS line_id,
  l.business_id,
  e.id AS entry_id,
  e.entry_number,
  e.entry_date,
  e.status,
  e.description AS memo,
  e.reference,
  e.source_type,
  e.source_id,
  l.line_no,
  l.account_id,
  l.description,
  l.debit,
  l.credit
FROM public.journal_entry_lines l
JOIN public.journal_entries e ON e.id = l.journal_entry_id
WHERE e.status IN ('posted', 'voided');

-- -----------------------------------------------------------------------------
-- 4. Audit
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._audit(p_business_id UUID, p_action TEXT, p_entity_type TEXT,
                                         p_entity_id UUID, p_details JSONB)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.audit_logs (owner_id, user_id, business_id, action, entity_type, entity_id, details)
  SELECT b.owner_user_id, auth.uid(), b.id, p_action, p_entity_type, p_entity_id, p_details
  FROM public.businesses b WHERE b.id = p_business_id;
$$;

-- -----------------------------------------------------------------------------
-- 5. Posting service
-- -----------------------------------------------------------------------------
-- p_lines: JSON array of {account_id, debit, credit, description}; amounts as
-- numbers or decimal strings, in dollars with at most 2 decimals.
CREATE OR REPLACE FUNCTION public._post_entry(
  p_business_id UUID,
  p_entry_date DATE,
  p_memo TEXT,
  p_reference TEXT,
  p_lines JSONB,
  p_source_type TEXT,
  p_source_id UUID,
  p_idempotency_key TEXT DEFAULT NULL,
  p_as_draft BOOLEAN DEFAULT false,
  p_reverses_entry_id UUID DEFAULT NULL
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_business RECORD;
  v_existing UUID;
  v_entry_id UUID;
  v_seq BIGINT;
  v_line JSONB;
  v_n INTEGER := 0;
  v_debit NUMERIC;
  v_credit NUMERIC;
  v_total_debit NUMERIC := 0;
  v_total_credit NUMERIC := 0;
BEGIN
  SELECT id, owner_user_id, lock_date, archived_at INTO v_business
  FROM public.businesses WHERE id = p_business_id;
  IF v_business.id IS NULL OR v_business.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;

  -- V8
  IF p_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_existing FROM public.journal_entries
    WHERE business_id = p_business_id AND idempotency_key = p_idempotency_key;
    IF v_existing IS NOT NULL THEN
      RETURN v_existing;
    END IF;
  END IF;

  IF p_entry_date IS NULL THEN
    RAISE EXCEPTION 'INVALID_DATE: entry date is required';
  END IF;
  -- V5 (also enforced by the entry trigger)
  IF NOT p_as_draft AND v_business.lock_date IS NOT NULL AND p_entry_date <= v_business.lock_date THEN
    RAISE EXCEPTION 'PERIOD_LOCKED: the books are closed through %', v_business.lock_date;
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) < 2 THEN
    RAISE EXCEPTION 'INVALID_LINE: a journal entry needs at least two lines';
  END IF;

  -- Validate amounts before writing anything (V1, V2, V15).
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    BEGIN
      v_debit := COALESCE(NULLIF(v_line->>'debit', '')::numeric, 0);
      v_credit := COALESCE(NULLIF(v_line->>'credit', '')::numeric, 0);
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'INVALID_AMOUNT: amounts must be numbers';
    END;
    IF v_debit < 0 OR v_credit < 0 OR ((v_debit > 0) = (v_credit > 0)) THEN
      RAISE EXCEPTION 'INVALID_LINE: each line needs either a debit or a credit greater than zero, not both';
    END IF;
    IF v_debit <> round(v_debit, 2) OR v_credit <> round(v_credit, 2) THEN
      RAISE EXCEPTION 'INVALID_AMOUNT: amounts can have at most two decimal places';
    END IF;
    IF NULLIF(v_line->>'account_id', '') IS NULL THEN
      RAISE EXCEPTION 'INVALID_LINE: every line needs an account';
    END IF;
    v_total_debit := v_total_debit + v_debit;
    v_total_credit := v_total_credit + v_credit;
  END LOOP;
  IF NOT p_as_draft AND v_total_debit <> v_total_credit THEN
    RAISE EXCEPTION 'ENTRY_UNBALANCED: debits (%) must equal credits (%)', v_total_debit, v_total_credit;
  END IF;

  v_seq := public._next_sequence(p_business_id, 'journal_entry');

  INSERT INTO public.journal_entries
    (user_id, business_id, entry_seq, entry_number, entry_date, description, reference, status,
     source_type, source_id, idempotency_key, created_by, reverses_entry_id)
  VALUES
    (v_business.owner_user_id, p_business_id, v_seq, 'JE-' || lpad(v_seq::text, 6, '0'), p_entry_date,
     NULLIF(trim(p_memo), ''), NULLIF(trim(p_reference), ''), 'draft',
     COALESCE(p_source_type, 'manual'), p_source_id, p_idempotency_key, auth.uid(), p_reverses_entry_id)
  RETURNING id INTO v_entry_id;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_n := v_n + 1;
    INSERT INTO public.journal_entry_lines
      (journal_entry_id, business_id, line_no, account_id, description, debit, credit)
    VALUES
      (v_entry_id, p_business_id, v_n, (v_line->>'account_id')::uuid, NULLIF(trim(v_line->>'description'), ''),
       COALESCE(NULLIF(v_line->>'debit', '')::numeric, 0), COALESCE(NULLIF(v_line->>'credit', '')::numeric, 0));
  END LOOP;

  IF NOT p_as_draft THEN
    UPDATE public.journal_entries
    SET status = 'posted', posted_at = now(), posted_by = auth.uid()
    WHERE id = v_entry_id;
  END IF;

  PERFORM public._audit(p_business_id, CASE WHEN p_as_draft THEN 'journal_entry_drafted' ELSE 'journal_entry_posted' END,
                        'journal_entry', v_entry_id,
                        jsonb_build_object('source_type', COALESCE(p_source_type, 'manual'), 'source_id', p_source_id,
                                           'total', v_total_debit, 'entry_date', p_entry_date));
  RETURN v_entry_id;
END;
$$;

-- Voids a posted entry by posting its mirror. Dated the same day when that
-- period is open; otherwise (locked period) dated p_fallback_date, which is
-- how the blueprint says to correct closed periods. The original stays in
-- the ledger, marked voided.
CREATE OR REPLACE FUNCTION public._void_entry(p_entry_id UUID, p_reason TEXT,
                                              p_fallback_date DATE DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_entry RECORD;
  v_lock DATE;
  v_date DATE;
  v_lines JSONB;
  v_reversal UUID;
BEGIN
  SELECT * INTO v_entry FROM public.journal_entries WHERE id = p_entry_id FOR UPDATE;
  IF v_entry.id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: journal entry not found';
  END IF;
  IF v_entry.status <> 'posted' THEN
    RAISE EXCEPTION 'ENTRY_IMMUTABLE: only posted entries can be voided';
  END IF;

  SELECT lock_date INTO v_lock FROM public.businesses WHERE id = v_entry.business_id;
  v_date := v_entry.entry_date;
  IF v_lock IS NOT NULL AND v_date <= v_lock THEN
    IF p_fallback_date IS NULL OR p_fallback_date <= v_lock THEN
      RAISE EXCEPTION 'PERIOD_LOCKED: the books are closed through %; reverse this entry with a date after that instead', v_lock;
    END IF;
    v_date := p_fallback_date;
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
           'account_id', account_id, 'debit', credit, 'credit', debit,
           'description', description) ORDER BY line_no NULLS LAST, created_at)
    INTO v_lines
  FROM public.journal_entry_lines WHERE journal_entry_id = p_entry_id;

  v_reversal := public._post_entry(
    v_entry.business_id, v_date,
    'Void of ' || v_entry.entry_number || COALESCE(': ' || NULLIF(trim(p_reason), ''), ''),
    v_entry.reference, v_lines, v_entry.source_type, v_entry.source_id,
    NULL, false, p_entry_id);

  UPDATE public.journal_entries
  SET status = 'voided', voided_by_entry_id = v_reversal, voided_at = now(), void_reason = NULLIF(trim(p_reason), '')
  WHERE id = p_entry_id;

  PERFORM public._audit(v_entry.business_id, 'journal_entry_voided', 'journal_entry', p_entry_id,
                        jsonb_build_object('reversal_entry_id', v_reversal, 'reason', p_reason));
  RETURN v_reversal;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Public API (role-checked)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_journal_entry(
  p_business_id UUID,
  p_entry_date DATE,
  p_memo TEXT,
  p_reference TEXT,
  p_lines JSONB,
  p_idempotency_key TEXT DEFAULT NULL,
  p_as_draft BOOLEAN DEFAULT false
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.can_keep_books(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';  -- 404, not 403
  END IF;
  RETURN public._post_entry(p_business_id, p_entry_date, p_memo, p_reference, p_lines,
                            'manual', NULL, p_idempotency_key, p_as_draft, NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.post_draft_entry(p_entry_id UUID)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_entry RECORD;
BEGIN
  SELECT id, business_id, status INTO v_entry FROM public.journal_entries WHERE id = p_entry_id;
  IF v_entry.id IS NULL OR NOT public.can_keep_books(v_entry.business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: journal entry not found';
  END IF;
  IF v_entry.status <> 'draft' THEN
    RAISE EXCEPTION 'ENTRY_IMMUTABLE: this entry is already posted';
  END IF;
  UPDATE public.journal_entries SET status = 'posted', posted_at = now(), posted_by = auth.uid()
  WHERE id = p_entry_id;
  PERFORM public._audit(v_entry.business_id, 'journal_entry_posted', 'journal_entry', p_entry_id, '{}'::jsonb);
  RETURN p_entry_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_draft_entry(p_entry_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_entry RECORD;
BEGIN
  SELECT id, business_id, status, entry_number INTO v_entry FROM public.journal_entries WHERE id = p_entry_id;
  IF v_entry.id IS NULL OR NOT public.can_keep_books(v_entry.business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: journal entry not found';
  END IF;
  IF v_entry.status <> 'draft' THEN
    RAISE EXCEPTION 'ENTRY_IMMUTABLE: posted entries cannot be deleted; void or reverse them instead';
  END IF;
  DELETE FROM public.journal_entries WHERE id = p_entry_id;
  PERFORM public._audit(v_entry.business_id, 'journal_entry_draft_deleted', 'journal_entry', p_entry_id,
                        jsonb_build_object('entry_number', v_entry.entry_number));
END;
$$;

-- Manual entries only; entries created by invoices and payments are
-- corrected through their source document.
CREATE OR REPLACE FUNCTION public.void_journal_entry(p_entry_id UUID, p_reason TEXT)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_entry RECORD;
BEGIN
  SELECT id, business_id, source_type INTO v_entry FROM public.journal_entries WHERE id = p_entry_id;
  IF v_entry.id IS NULL OR NOT public.can_keep_books(v_entry.business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: journal entry not found';
  END IF;
  IF COALESCE(v_entry.source_type, 'manual') <> 'manual' THEN
    RAISE EXCEPTION 'SOURCE_DOCUMENT: this entry was created by a % — change or cancel the % instead', v_entry.source_type, v_entry.source_type;
  END IF;
  IF coalesce(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'REASON_REQUIRED: enter a reason for voiding this entry';
  END IF;
  RETURN public._void_entry(p_entry_id, p_reason, NULL);
END;
$$;

-- Posts the mirror entry on a new date (accrual reversals, corrections after
-- a lock date). The original stays posted.
CREATE OR REPLACE FUNCTION public.reverse_journal_entry(p_entry_id UUID, p_reversal_date DATE, p_memo TEXT DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_entry RECORD;
  v_lines JSONB;
  v_new UUID;
BEGIN
  SELECT * INTO v_entry FROM public.journal_entries WHERE id = p_entry_id;
  IF v_entry.id IS NULL OR NOT public.can_keep_books(v_entry.business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: journal entry not found';
  END IF;
  IF v_entry.status <> 'posted' THEN
    RAISE EXCEPTION 'ENTRY_IMMUTABLE: only posted entries can be reversed';
  END IF;
  IF COALESCE(v_entry.source_type, 'manual') <> 'manual' THEN
    RAISE EXCEPTION 'SOURCE_DOCUMENT: this entry was created by a % — change or cancel the % instead', v_entry.source_type, v_entry.source_type;
  END IF;
  IF EXISTS (SELECT 1 FROM public.journal_entries WHERE reverses_entry_id = p_entry_id AND status = 'posted') THEN
    RAISE EXCEPTION 'ALREADY_REVERSED: this entry has already been reversed';
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
           'account_id', account_id, 'debit', credit, 'credit', debit,
           'description', description) ORDER BY line_no NULLS LAST, created_at)
    INTO v_lines
  FROM public.journal_entry_lines WHERE journal_entry_id = p_entry_id;

  v_new := public._post_entry(v_entry.business_id, p_reversal_date,
                              COALESCE(NULLIF(trim(p_memo), ''), 'Reversal of ' || v_entry.entry_number),
                              v_entry.reference, v_lines, 'manual', NULL, NULL, false, p_entry_id);
  PERFORM public._audit(v_entry.business_id, 'journal_entry_reversed', 'journal_entry', p_entry_id,
                        jsonb_build_object('reversal_entry_id', v_new, 'reversal_date', p_reversal_date));
  RETURN v_new;
END;
$$;

-- Close the books through a date. Moving the lock date earlier (reopening a
-- closed period) requires a reason; every change is logged.
CREATE OR REPLACE FUNCTION public.set_lock_date(p_business_id UUID, p_lock_date DATE, p_reason TEXT DEFAULT NULL)
RETURNS DATE LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_old DATE;
BEGIN
  IF NOT public.can_keep_books(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;
  SELECT lock_date INTO v_old FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  IF (p_lock_date IS NULL AND v_old IS NOT NULL) OR (v_old IS NOT NULL AND p_lock_date < v_old) THEN
    IF coalesce(trim(p_reason), '') = '' THEN
      RAISE EXCEPTION 'REASON_REQUIRED: reopening a closed period requires a reason';
    END IF;
  END IF;
  UPDATE public.businesses SET lock_date = p_lock_date WHERE id = p_business_id;
  PERFORM public._audit(p_business_id, 'lock_date_changed', 'business', p_business_id,
                        jsonb_build_object('from', v_old, 'to', p_lock_date, 'reason', p_reason));
  RETURN p_lock_date;
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. Ledger read functions
-- -----------------------------------------------------------------------------
-- Balance of every account as of a date (or for a date range), signed by the
-- account's normal balance.
CREATE OR REPLACE FUNCTION public.account_balances(p_business_id UUID, p_to DATE, p_from DATE DEFAULT NULL)
RETURNS TABLE (account_id UUID, account_number TEXT, name TEXT, account_class TEXT, normal_balance TEXT,
               total_debit NUMERIC, total_credit NUMERIC, balance NUMERIC)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;
  RETURN QUERY
  SELECT a.id, a.account_number, a.name, a.account_class, a.normal_balance,
         COALESCE(sum(l.debit), 0), COALESCE(sum(l.credit), 0),
         CASE WHEN a.normal_balance = 'credit'
              THEN COALESCE(sum(l.credit), 0) - COALESCE(sum(l.debit), 0)
              ELSE COALESCE(sum(l.debit), 0) - COALESCE(sum(l.credit), 0) END
  FROM public.chart_of_accounts a
  LEFT JOIN public.ledger_lines l
    ON l.account_id = a.id
   AND l.entry_date <= p_to
   AND (p_from IS NULL OR l.entry_date >= p_from)
  WHERE a.business_id = p_business_id
  GROUP BY a.id, a.account_number, a.name, a.account_class, a.normal_balance
  ORDER BY a.account_number NULLS LAST, a.name;
END;
$$;

-- V13: the trial balance nets to zero. Returns any problems found.
CREATE OR REPLACE FUNCTION public.ledger_integrity(p_business_id UUID)
RETURNS TABLE (check_name TEXT, ok BOOLEAN, detail TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_debit NUMERIC;
  v_credit NUMERIC;
  v_bad INTEGER;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;

  SELECT COALESCE(sum(debit), 0), COALESCE(sum(credit), 0) INTO v_debit, v_credit
  FROM public.ledger_lines WHERE business_id = p_business_id;
  RETURN QUERY SELECT 'trial_balance_nets_to_zero'::text, v_debit = v_credit,
                      format('debits %s, credits %s', v_debit, v_credit);

  SELECT count(*) INTO v_bad FROM (
    SELECT e.id FROM public.journal_entries e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE e.business_id = p_business_id AND e.status IN ('posted', 'voided')
    GROUP BY e.id HAVING sum(l.debit) <> sum(l.credit)
  ) x;
  RETURN QUERY SELECT 'every_entry_balanced'::text, v_bad = 0, format('%s unbalanced entries (legacy data)', v_bad);

  SELECT count(*) INTO v_bad FROM public.chart_of_accounts
  WHERE business_id = p_business_id AND account_class IS NULL;
  RETURN QUERY SELECT 'every_account_classified'::text, v_bad = 0, format('%s accounts without a type', v_bad);
END;
$$;

-- Account register: running balance from the ledger (blueprint "register").
CREATE OR REPLACE FUNCTION public.account_register(p_account_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (entry_id UUID, entry_number TEXT, entry_date DATE, memo TEXT, line_description TEXT,
               source_type TEXT, status TEXT, debit NUMERIC, credit NUMERIC, balance NUMERIC, is_opening BOOLEAN)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_account RECORD;
  v_opening NUMERIC;
  v_sign INTEGER;
BEGIN
  SELECT id, business_id, normal_balance INTO v_account FROM public.chart_of_accounts WHERE id = p_account_id;
  IF v_account.id IS NULL OR NOT public.is_business_member(v_account.business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: account not found';
  END IF;
  v_sign := CASE WHEN v_account.normal_balance = 'credit' THEN -1 ELSE 1 END;

  SELECT COALESCE(sum(l.debit - l.credit), 0) * v_sign INTO v_opening
  FROM public.ledger_lines l
  WHERE l.account_id = p_account_id AND l.entry_date < p_from;

  RETURN QUERY
  SELECT NULL::uuid, NULL::text, p_from, 'Opening balance'::text, NULL::text, NULL::text, NULL::text,
         NULL::numeric, NULL::numeric, v_opening, true;

  RETURN QUERY
  SELECT l.entry_id, l.entry_number, l.entry_date, l.memo, l.description, l.source_type, l.status,
         l.debit, l.credit,
         v_opening + v_sign * sum(l.debit - l.credit) OVER (ORDER BY l.entry_date, l.entry_number, l.line_no
                                                           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW),
         false
  FROM public.ledger_lines l
  WHERE l.account_id = p_account_id AND l.entry_date BETWEEN p_from AND p_to
  ORDER BY l.entry_date, l.entry_number, l.line_no;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. Sales documents post through the engine
--    Invoice: Dr Accounts Receivable / Cr Sales, Cr Sales Tax Payable
--    Payment: Dr Undeposited Funds / Cr Accounts Receivable
--    Edits void and re-post; cancelling or deleting voids.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._live_source_entry(p_source_type TEXT, p_source_id UUID)
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM public.journal_entries
  WHERE source_type = p_source_type AND source_id = p_source_id AND status = 'posted'
    AND reverses_entry_id IS NULL
  ORDER BY created_at DESC LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.generate_invoice_journal_entry()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_business UUID;
  v_live UUID;
  v_should_post BOOLEAN;
  v_total NUMERIC;
  v_tax NUMERIC;
  v_sales NUMERIC;
  v_lines JSONB;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_live := public._live_source_entry('invoice', OLD.id);
    IF v_live IS NOT NULL THEN
      PERFORM public._void_entry(v_live, 'Invoice ' || OLD.invoice_number || ' deleted', CURRENT_DATE);
    END IF;
    RETURN OLD;
  END IF;

  v_should_post := NEW.status NOT IN ('draft', 'cancelled');
  v_live := public._live_source_entry('invoice', NEW.id);

  -- Payments already applied keep their credit to Accounts Receivable, so the
  -- invoice they pay must stay at least that large and cannot be cancelled.
  IF TG_OP = 'UPDATE' AND COALESCE(NEW.amount_paid, 0) > 0 THEN
    IF NEW.status IN ('draft', 'cancelled') AND OLD.status NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'INVOICE_HAS_PAYMENTS: delete the payments recorded on invoice % before cancelling it', NEW.invoice_number;
    END IF;
    IF NEW.amount < NEW.amount_paid THEN
      RAISE EXCEPTION 'INVOICE_HAS_PAYMENTS: invoice % cannot be less than the % already paid', NEW.invoice_number, NEW.amount_paid;
    END IF;
  END IF;

  -- Void the posted entry when the invoice is cancelled, returned to draft,
  -- or its amounts/date change (it is re-posted below).
  IF v_live IS NOT NULL AND TG_OP = 'UPDATE' AND (
       NOT v_should_post
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.tax IS DISTINCT FROM OLD.tax
       OR NEW.issue_date IS DISTINCT FROM OLD.issue_date) THEN
    PERFORM public._void_entry(v_live,
      CASE WHEN NOT v_should_post THEN 'Invoice ' || NEW.invoice_number || ' ' || NEW.status
           ELSE 'Invoice ' || NEW.invoice_number || ' changed' END,
      CURRENT_DATE);
    v_live := NULL;
  END IF;

  IF v_should_post AND v_live IS NULL AND COALESCE(NEW.amount, 0) > 0 THEN
    v_business := public.ensure_default_business(NEW.user_id);
    v_total := round(NEW.amount, 2);
    v_tax := LEAST(GREATEST(round(COALESCE(NEW.tax, 0), 2), 0), v_total);
    v_sales := v_total - v_tax;

    v_lines := jsonb_build_array(jsonb_build_object(
      'account_id', public._system_account(v_business, 'accounts_receivable'),
      'debit', v_total, 'description', 'Invoice to ' || NEW.client_name));
    IF v_sales > 0 THEN
      v_lines := v_lines || jsonb_build_object(
        'account_id', public._system_account(v_business, 'sales'),
        'credit', v_sales, 'description', 'Sales');
    END IF;
    IF v_tax > 0 THEN
      v_lines := v_lines || jsonb_build_object(
        'account_id', public._system_account(v_business, 'sales_tax_payable'),
        'credit', v_tax, 'description', 'Sales tax');
    END IF;
    IF jsonb_array_length(v_lines) = 1 THEN  -- defensive: never post a one-line entry
      RETURN NEW;
    END IF;

    PERFORM public._post_entry(
      v_business,
      -- Posting into a closed period is not allowed; such invoices post on today's date.
      GREATEST(COALESCE(NEW.issue_date, CURRENT_DATE),
               COALESCE((SELECT lock_date + 1 FROM public.businesses WHERE id = v_business), '-infinity'::date)),
      'Invoice ' || NEW.invoice_number || ' - ' || NEW.client_name,
      NEW.invoice_number, v_lines, 'invoice', NEW.id);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS invoice_journal_entry_trigger ON public.invoices;
CREATE TRIGGER invoice_journal_entry_trigger
  AFTER INSERT OR UPDATE OR DELETE ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.generate_invoice_journal_entry();

-- V10 + ownership + positive amount (replaces the Phase 0 version).
CREATE OR REPLACE FUNCTION public.enforce_invoice_payment_integrity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_invoice RECORD;
  v_open NUMERIC;
BEGIN
  IF NEW.amount IS NULL OR NEW.amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: payment amount must be greater than zero';
  END IF;
  IF NEW.amount <> round(NEW.amount, 2) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: amounts can have at most two decimal places';
  END IF;
  SELECT id, user_id, amount, COALESCE(amount_paid, 0) AS amount_paid, status INTO v_invoice
  FROM public.invoices WHERE id = NEW.invoice_id;
  IF v_invoice.id IS NULL OR v_invoice.user_id <> NEW.user_id THEN
    RAISE EXCEPTION 'NOT_FOUND: invoice not found';
  END IF;
  IF v_invoice.status = 'cancelled' THEN
    RAISE EXCEPTION 'INVOICE_CANCELLED: payments cannot be recorded on a cancelled invoice';
  END IF;
  v_open := v_invoice.amount - v_invoice.amount_paid
            + CASE WHEN TG_OP = 'UPDATE' AND OLD.invoice_id = NEW.invoice_id THEN OLD.amount ELSE 0 END;
  IF NEW.amount > v_open THEN
    RAISE EXCEPTION 'OVERAPPLIED: payment of % is more than the % still owed on this invoice', NEW.amount, v_open;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public._recalculate_invoice_paid(p_invoice_id UUID)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.invoices i
  SET amount_paid = p.paid,
      status = CASE
        WHEN i.status = 'cancelled' THEN i.status
        WHEN p.paid >= i.amount THEN 'paid'
        WHEN i.status IN ('paid', 'draft') THEN
          CASE WHEN i.due_date < CURRENT_DATE THEN 'overdue' ELSE 'pending' END
        ELSE i.status
      END
  FROM (SELECT COALESCE(sum(amount), 0) AS paid FROM public.invoice_payments WHERE invoice_id = p_invoice_id) p
  WHERE i.id = p_invoice_id;
$$;

CREATE OR REPLACE FUNCTION public.generate_payment_journal_entry()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_business UUID;
  v_live UUID;
  v_invoice RECORD;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    v_live := public._live_source_entry('payment', OLD.id);
    IF v_live IS NOT NULL AND (TG_OP = 'DELETE'
        OR NEW.amount IS DISTINCT FROM OLD.amount
        OR NEW.payment_date IS DISTINCT FROM OLD.payment_date
        OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id) THEN
      PERFORM public._void_entry(v_live,
        CASE WHEN TG_OP = 'DELETE' THEN 'Payment deleted' ELSE 'Payment changed' END, CURRENT_DATE);
      v_live := NULL;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    PERFORM public._recalculate_invoice_paid(OLD.invoice_id);
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' OR v_live IS NULL THEN
    SELECT invoice_number, client_name INTO v_invoice FROM public.invoices WHERE id = NEW.invoice_id;
    v_business := public.ensure_default_business(NEW.user_id);
    PERFORM public._post_entry(
      v_business,
      GREATEST(NEW.payment_date,
               COALESCE((SELECT lock_date + 1 FROM public.businesses WHERE id = v_business), '-infinity'::date)),
      'Payment received for invoice ' || v_invoice.invoice_number,
      v_invoice.invoice_number,
      jsonb_build_array(
        jsonb_build_object('account_id', public._system_account(v_business, 'undeposited_funds'),
                           'debit', round(NEW.amount, 2), 'description', 'Payment via ' || NEW.payment_method),
        jsonb_build_object('account_id', public._system_account(v_business, 'accounts_receivable'),
                           'credit', round(NEW.amount, 2), 'description', 'Payment from ' || v_invoice.client_name)),
      'payment', NEW.id);
  END IF;

  PERFORM public._recalculate_invoice_paid(NEW.invoice_id);
  IF TG_OP = 'UPDATE' AND OLD.invoice_id <> NEW.invoice_id THEN
    PERFORM public._recalculate_invoice_paid(OLD.invoice_id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payment_journal_entry_trigger ON public.invoice_payments;
CREATE TRIGGER payment_journal_entry_trigger
  AFTER INSERT OR UPDATE OR DELETE ON public.invoice_payments
  FOR EACH ROW EXECUTE FUNCTION public.generate_payment_journal_entry();

-- -----------------------------------------------------------------------------
-- 9. Backfill system accounts for every business
-- -----------------------------------------------------------------------------
DO $$
DECLARE b RECORD;
BEGIN
  FOR b IN SELECT id FROM public.businesses LOOP
    PERFORM public.ensure_system_accounts(b.id);
  END LOOP;
END $$;

-- New default businesses get their system accounts immediately.
CREATE OR REPLACE FUNCTION public.on_business_created()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (NEW.id, NEW.owner_user_id, 'owner') ON CONFLICT DO NOTHING;
  PERFORM public.ensure_system_accounts(NEW.id);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS on_business_created ON public.businesses;
CREATE TRIGGER on_business_created
  AFTER INSERT ON public.businesses
  FOR EACH ROW EXECUTE FUNCTION public.on_business_created();

-- -----------------------------------------------------------------------------
-- 10. Grants: internal functions are not callable through the API
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._post_entry(UUID, DATE, TEXT, TEXT, JSONB, TEXT, UUID, TEXT, BOOLEAN, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._void_entry(UUID, TEXT, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._system_account(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ensure_system_accounts(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._next_sequence(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._audit(UUID, TEXT, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._live_source_entry(TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._recalculate_invoice_paid(UUID) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.post_journal_entry(UUID, DATE, TEXT, TEXT, JSONB, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.post_draft_entry(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_draft_entry(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.void_journal_entry(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reverse_journal_entry(UUID, DATE, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_lock_date(UUID, DATE, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.account_balances(UUID, DATE, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ledger_integrity(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.account_register(UUID, DATE, DATE) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.post_journal_entry(UUID, DATE, TEXT, TEXT, JSONB, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.post_draft_entry(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_draft_entry(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.void_journal_entry(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reverse_journal_entry(UUID, DATE, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_lock_date(UUID, DATE, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.account_balances(UUID, DATE, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.ledger_integrity(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.account_register(UUID, DATE, DATE) TO authenticated;


-- >>>>>>>>>>>>>>>>>>>> 20261106100000_phase1_dashboard_permissions.sql

-- =============================================================================
-- Blueprint Phase 1: business dashboard data + server-side permission set
--
-- business_dashboard(): every money figure comes from the ledger
-- (ledger_lines). Counts of work waiting (overdue invoices, bills due,
-- unreviewed bank lines) come from the module tables that hold that work.
--
-- my_permissions(): the blueprint permission matrix as named permission
-- strings for the caller in one business. The frontend uses it only to hide
-- buttons; the database functions enforce the same rules themselves.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.business_dashboard(
  p_business_id UUID,
  p_from DATE,
  p_to DATE,
  p_compare_from DATE DEFAULT NULL,
  p_compare_to DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_owner UUID;
  v_result JSONB;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'INVALID_DATE: choose a start date on or before the end date';
  END IF;
  SELECT owner_user_id INTO v_owner FROM public.businesses WHERE id = p_business_id;

  WITH acct AS (
    SELECT a.id, a.name, a.account_number, a.account_class, a.system_key, a.bank_balance,
           (a.account_class = 'asset' AND (
              a.system_key = 'undeposited_funds'
              OR lower(coalesce(a.detail_type, '') || ' ' || coalesce(a.account_type, '')) ~ '(bank|checking|saving|cash|money market|petty)'
           ) AND coalesce(a.system_key, '') <> 'accounts_receivable') AS is_cash
    FROM public.chart_of_accounts a
    WHERE a.business_id = p_business_id
  ),
  lines AS (
    SELECT l.entry_id, l.entry_date, l.account_id, l.debit, l.credit, a.account_class, a.is_cash, a.system_key
    FROM public.ledger_lines l JOIN acct a ON a.id = l.account_id
    WHERE l.business_id = p_business_id
  ),
  pl AS (
    SELECT
      COALESCE(sum(CASE WHEN account_class = 'income' AND entry_date BETWEEN p_from AND p_to THEN credit - debit END), 0) AS income,
      COALESCE(sum(CASE WHEN account_class IN ('expense', 'cogs') AND entry_date BETWEEN p_from AND p_to THEN debit - credit END), 0) AS expenses,
      COALESCE(sum(CASE WHEN account_class = 'income' AND entry_date BETWEEN p_compare_from AND p_compare_to THEN credit - debit END), 0) AS cmp_income,
      COALESCE(sum(CASE WHEN account_class IN ('expense', 'cogs') AND entry_date BETWEEN p_compare_from AND p_compare_to THEN debit - credit END), 0) AS cmp_expenses,
      COALESCE(sum(CASE WHEN is_cash AND entry_date <= p_to THEN debit - credit END), 0) AS cash,
      COALESCE(sum(CASE WHEN is_cash AND entry_date <= p_compare_to THEN debit - credit END), 0) AS cmp_cash,
      COALESCE(sum(CASE WHEN system_key = 'accounts_receivable' AND entry_date <= p_to THEN debit - credit END), 0) AS ar,
      COALESCE(sum(CASE WHEN system_key = 'accounts_payable' AND entry_date <= p_to THEN credit - debit END), 0) AS ap,
      count(*) AS line_count
    FROM lines
  ),
  months AS (
    SELECT generate_series(date_trunc('month', p_to::timestamp) - interval '11 months',
                           date_trunc('month', p_to::timestamp), interval '1 month')::date AS month_start
  ),
  monthly AS (
    SELECT m.month_start,
           COALESCE(sum(CASE WHEN l.account_class = 'income' THEN l.credit - l.debit END), 0) AS income,
           COALESCE(sum(CASE WHEN l.account_class IN ('expense', 'cogs') THEN l.debit - l.credit END), 0) AS expenses
    FROM months m
    LEFT JOIN lines l ON l.entry_date >= m.month_start AND l.entry_date < (m.month_start + interval '1 month')
                     AND l.entry_date <= p_to
    GROUP BY m.month_start
  ),
  top_expenses AS (
    SELECT a.id, a.name, sum(l.debit - l.credit) AS amount
    FROM lines l JOIN acct a ON a.id = l.account_id
    WHERE l.account_class IN ('expense', 'cogs') AND l.entry_date BETWEEN p_from AND p_to
    GROUP BY a.id, a.name
    HAVING sum(l.debit - l.credit) > 0
    ORDER BY amount DESC
  ),
  banks AS (
    SELECT a.id, a.name, a.account_number, a.system_key, a.bank_balance,
           COALESCE((SELECT sum(l.debit - l.credit) FROM lines l WHERE l.account_id = a.id AND l.entry_date <= p_to), 0) AS book_balance,
           (SELECT max(bt.transaction_date) FROM public.bank_transactions bt WHERE bt.account_id = a.id AND bt.is_reconciled) AS last_reconciled,
           (SELECT count(*) FROM public.bank_transactions bt WHERE bt.account_id = a.id AND NOT bt.is_reconciled) AS unreviewed
    FROM acct a WHERE a.is_cash
  ),
  recent AS (
    SELECT e.id, e.entry_number, e.entry_date, e.description, e.source_type, e.status, e.reverses_entry_id,
           (SELECT COALESCE(sum(debit), 0) FROM public.journal_entry_lines x WHERE x.journal_entry_id = e.id) AS amount
    FROM public.journal_entries e
    WHERE e.business_id = p_business_id AND e.status IN ('posted', 'voided')
    ORDER BY e.entry_date DESC, e.entry_seq DESC NULLS LAST, e.created_at DESC
    LIMIT 10
  ),
  inv AS (
    SELECT
      count(*) FILTER (WHERE status NOT IN ('draft', 'cancelled', 'paid')) AS open_count,
      COALESCE(sum(amount - COALESCE(amount_paid, 0)) FILTER (WHERE status NOT IN ('draft', 'cancelled', 'paid')), 0) AS open_total,
      count(*) FILTER (WHERE status NOT IN ('draft', 'cancelled', 'paid') AND due_date < CURRENT_DATE) AS overdue_count,
      COALESCE(sum(amount - COALESCE(amount_paid, 0)) FILTER (WHERE status NOT IN ('draft', 'cancelled', 'paid') AND due_date < CURRENT_DATE), 0) AS overdue_total
    FROM public.invoices WHERE user_id = v_owner
  ),
  bill AS (
    SELECT
      count(*) FILTER (WHERE status IN ('pending', 'overdue')) AS open_count,
      COALESCE(sum(amount) FILTER (WHERE status IN ('pending', 'overdue')), 0) AS open_total,
      count(*) FILTER (WHERE status IN ('pending', 'overdue') AND due_date <= CURRENT_DATE + 7) AS due_soon_count,
      COALESCE(sum(amount) FILTER (WHERE status IN ('pending', 'overdue') AND due_date <= CURRENT_DATE + 7), 0) AS due_soon_total
    FROM public.bills WHERE user_id = v_owner
  )
  SELECT jsonb_build_object(
    'range', jsonb_build_object('from', p_from, 'to', p_to, 'compare_from', p_compare_from, 'compare_to', p_compare_to),
    'kpis', (SELECT jsonb_build_object(
               'income', income, 'expenses', expenses, 'net_profit', income - expenses, 'cash', cash,
               'compare', CASE WHEN p_compare_from IS NULL THEN NULL ELSE jsonb_build_object(
                 'income', cmp_income, 'expenses', cmp_expenses, 'net_profit', cmp_income - cmp_expenses, 'cash', cmp_cash) END,
               'accounts_receivable', ar, 'accounts_payable', ap, 'has_ledger_activity', line_count > 0)
             FROM pl),
    'monthly', (SELECT jsonb_agg(jsonb_build_object('month', to_char(month_start, 'YYYY-MM'),
                                                    'income', income, 'expenses', expenses) ORDER BY month_start)
                FROM monthly),
    'top_expenses', (SELECT COALESCE(jsonb_agg(jsonb_build_object('account_id', id, 'name', name, 'amount', amount) ORDER BY amount DESC, name), '[]'::jsonb)
                     FROM (SELECT * FROM top_expenses ORDER BY amount DESC, name LIMIT 6) t),
    'other_expenses', (SELECT COALESCE(sum(amount), 0) FROM (SELECT amount FROM top_expenses ORDER BY amount DESC, name OFFSET 6) t),
    'bank_accounts', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                        'account_id', id, 'name', name, 'account_number', account_number, 'is_undeposited', system_key = 'undeposited_funds',
                        'book_balance', book_balance, 'bank_balance', bank_balance,
                        'last_reconciled', last_reconciled, 'unreviewed', unreviewed) ORDER BY system_key NULLS FIRST, name), '[]'::jsonb)
                      FROM banks),
    'recent', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                 'entry_id', id, 'entry_number', entry_number, 'entry_date', entry_date, 'memo', description,
                 'source_type', source_type, 'status', status, 'is_reversal', reverses_entry_id IS NOT NULL, 'amount', amount)
                 ORDER BY entry_date DESC, entry_number DESC), '[]'::jsonb) FROM recent),
    'owed', (SELECT jsonb_build_object(
               'invoices_open_count', i.open_count, 'invoices_open_total', i.open_total,
               'invoices_overdue_count', i.overdue_count, 'invoices_overdue_total', i.overdue_total,
               'bills_open_count', b.open_count, 'bills_open_total', b.open_total,
               'bills_due_soon_count', b.due_soon_count, 'bills_due_soon_total', b.due_soon_total)
             FROM inv i, bill b),
    'tasks', jsonb_build_object(
      'unreviewed_bank_lines', (SELECT COALESCE(sum(unreviewed), 0) FROM banks),
      'stale_reconciliations', (SELECT count(*) FROM banks
                                WHERE NOT (system_key IS NOT DISTINCT FROM 'undeposited_funds')
                                  AND unreviewed > 0
                                  AND (last_reconciled IS NULL OR last_reconciled < CURRENT_DATE - 45)),
      'overdue_invoices', (SELECT overdue_count FROM inv),
      'bills_due_soon', (SELECT due_soon_count FROM bill),
      'draft_entries', (SELECT count(*) FROM public.journal_entries WHERE business_id = p_business_id AND status = 'draft')
    ),
    -- Activity recorded in older single-entry screens that is not in the ledger yet.
    'not_in_ledger', jsonb_build_object(
      'transactions', (SELECT count(*) FROM public.transactions WHERE user_id = v_owner),
      'bills', (SELECT open_count FROM bill)
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.business_dashboard(UUID, DATE, DATE, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.business_dashboard(UUID, DATE, DATE, DATE, DATE) TO authenticated;

-- -----------------------------------------------------------------------------
-- Permission set (blueprint "Permission matrix")
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.my_permissions(p_business_id UUID)
RETURNS TEXT[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_role TEXT;
  v_lead BOOLEAN;
  v_toggles JSONB;
  v_all TEXT[] := ARRAY[
    'dashboard.view', 'reports.view', 'reports.export',
    'bank.categorize', 'bank.connect', 'bank.reconcile', 'bank.reconcile.undo',
    'sales.create', 'expenses.create', 'transactions.edit_posted',
    'journal.create', 'accounts.manage', 'periods.lock',
    'contacts.manage', 'tax.manage', 'documents.manage', 'audit.view',
    'business.users.manage', 'subscription.manage'];
  -- Client defaults (◐ on); toggles in client_toggles can switch any
  -- toggleable permission on or off.
  v_client_default TEXT[] := ARRAY[
    'dashboard.view', 'reports.view', 'reports.export', 'bank.categorize', 'bank.connect',
    'sales.create', 'expenses.create', 'contacts.manage', 'documents.manage'];
  v_client_toggleable TEXT[] := ARRAY[
    'reports.export', 'bank.categorize', 'bank.reconcile', 'sales.create', 'expenses.create',
    'transactions.edit_posted', 'accounts.manage', 'contacts.manage'];
  v_result TEXT[];
  k TEXT;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN ARRAY[]::TEXT[];
  END IF;
  SELECT role, is_lead_accountant, client_toggles INTO v_role, v_lead, v_toggles
  FROM public.business_members WHERE business_id = p_business_id AND user_id = auth.uid();

  IF v_role IS NULL THEN
    RETURN ARRAY[]::TEXT[];
  ELSIF v_role IN ('owner', 'admin') THEN
    RETURN v_all;
  ELSIF v_role = 'accountant' THEN
    v_result := array_remove(array_remove(v_all, 'subscription.manage'), 'business.users.manage');
    IF v_lead THEN v_result := v_result || 'business.users.manage'; END IF;
    RETURN v_result;
  ELSIF v_role = 'staff' THEN
    RETURN ARRAY['dashboard.view', 'reports.view'];
  ELSE -- client
    v_result := v_client_default;
    FOREACH k IN ARRAY v_client_toggleable LOOP
      IF v_toggles ? k THEN
        IF (v_toggles->>k)::boolean THEN
          IF NOT k = ANY (v_result) THEN v_result := v_result || k; END IF;
        ELSE
          v_result := array_remove(v_result, k);
        END IF;
      END IF;
    END LOOP;
    RETURN v_result;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.my_permissions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_permissions(UUID) TO authenticated;


-- >>>>>>>>>>>>>>>>>>>> 20261217090000_firm_books_after_ledger.sql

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


-- >>>>>>>>>>>>>>>>>>>> 20261217100000_client_books.sql

-- =============================================================================
-- Accounting modules, step A: a set of books for every bookkeeping client
--
-- * Each bookkeeping client gets its own business (businesses.client_id),
--   owned by the firm, created on demand by ensure_client_books(). The
--   existing posting engine (double entry, lock date, void/reverse, audit)
--   applies unchanged, because it is keyed to business_id.
-- * Firm staff reach a client's books through the firm permissions that
--   already exist (team_members + module_access "bookkeeping"), not through
--   copied membership rows. Staff with the employee role only reach the
--   books of clients assigned to them (decision D3); admins and accountants
--   reach every firm client. Another firm reaches nothing.
-- * Chart of accounts gains report lines, cash-flow classes, bank-account
--   flag and Schedule C line, plus a standard template seeded into new
--   client books. Categories are accounts, not hardcoded lists.
-- * Bank and credit-card accounts are ledger accounts; add_bank_account()
--   creates one (with an optional opening balance posted through the engine)
--   and links the client's existing bank-account record.
--
-- Additive and idempotent: no existing balance, entry or transaction is
-- changed. Existing accounts only receive the new descriptive columns.
--
-- Needs, in this order: 20261105100000_phase2_businesses.sql,
-- 20261105110000_phase2_ledger_engine.sql,
-- 20261106100000_phase1_dashboard_permissions.sql,
-- 20261212100000_firm_workspace.sql and
-- 20261217090000_firm_books_after_ledger.sql.
-- =============================================================================

-- Stop with a clear message, before changing anything, if those are missing.
DO $$
DECLARE
  v_missing TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF to_regclass('public.businesses') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'chart_of_accounts' AND column_name = 'business_id') THEN
    v_missing := v_missing || '20261105100000_phase2_businesses.sql'::TEXT;
  END IF;
  IF to_regclass('public.business_sequences') IS NULL
     OR to_regprocedure('public._post_entry(uuid,date,text,text,jsonb,text,uuid,text,boolean,uuid)') IS NULL THEN
    v_missing := v_missing || '20261105110000_phase2_ledger_engine.sql'::TEXT;
  END IF;
  IF to_regprocedure('public.business_dashboard(uuid,date,date,date,date)') IS NULL THEN
    v_missing := v_missing || '20261106100000_phase1_dashboard_permissions.sql'::TEXT;
  END IF;
  IF to_regclass('public.client_statement_transactions') IS NULL THEN
    v_missing := v_missing || '20261107100000_client_statement_transactions.sql'::TEXT;
  END IF;
  IF to_regprocedure('public.firm_ids_with(text,text)') IS NULL
     OR to_regprocedure('public.firm_dashboard(integer,boolean)') IS NULL THEN
    v_missing := v_missing || '20261212100000_firm_workspace.sql'::TEXT;
  END IF;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'client_books: install these migrations first, in this order: %', array_to_string(v_missing, ', ')
      USING HINT = 'Nothing was changed. See docs/STEP-A-REPORT.md, "To deploy".';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Report lines (what P&L / Balance Sheet lines an account rolls into)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.coa_report_groups (
  key TEXT PRIMARY KEY,
  statement TEXT NOT NULL CHECK (statement IN ('pl', 'bs')),
  section TEXT NOT NULL CHECK (section IN ('income', 'cogs', 'expense', 'other_income', 'other_expense',
                                           'asset', 'liability', 'equity')),
  account_class TEXT NOT NULL CHECK (account_class IN ('asset', 'liability', 'equity', 'income', 'cogs', 'expense')),
  label TEXT NOT NULL,
  sort INTEGER NOT NULL
);
ALTER TABLE public.coa_report_groups ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone signed in can read report lines" ON public.coa_report_groups;
CREATE POLICY "Anyone signed in can read report lines" ON public.coa_report_groups
  FOR SELECT TO authenticated USING (true);
REVOKE INSERT, UPDATE, DELETE ON public.coa_report_groups FROM authenticated, anon;

INSERT INTO public.coa_report_groups (key, statement, section, account_class, label, sort) VALUES
  ('income.sales',                    'pl', 'income',        'income',    'Sales Revenue', 10),
  ('income.service',                  'pl', 'income',        'income',    'Service Revenue', 20),
  ('income.other',                    'pl', 'income',        'income',    'Other Income', 30),
  ('cogs.materials',                  'pl', 'cogs',          'cogs',      'Materials', 40),
  ('cogs.direct_labor',               'pl', 'cogs',          'cogs',      'Direct Labor', 50),
  ('cogs.other',                      'pl', 'cogs',          'cogs',      'Other Direct Costs', 60),
  ('expense.advertising',             'pl', 'expense',       'expense',   'Advertising', 100),
  ('expense.bank_charges',            'pl', 'expense',       'expense',   'Bank Charges', 105),
  ('expense.car_truck',               'pl', 'expense',       'expense',   'Car and Truck', 110),
  ('expense.contract_labor',          'pl', 'expense',       'expense',   'Contract Labor', 120),
  ('expense.insurance',               'pl', 'expense',       'expense',   'Insurance', 130),
  ('expense.legal_professional',      'pl', 'expense',       'expense',   'Legal and Professional', 140),
  ('expense.office',                  'pl', 'expense',       'expense',   'Office Expenses', 150),
  ('expense.rent',                    'pl', 'expense',       'expense',   'Rent', 160),
  ('expense.repairs',                 'pl', 'expense',       'expense',   'Repairs and Maintenance', 170),
  ('expense.supplies',                'pl', 'expense',       'expense',   'Supplies', 180),
  ('expense.taxes_licenses',          'pl', 'expense',       'expense',   'Taxes and Licenses', 190),
  ('expense.travel',                  'pl', 'expense',       'expense',   'Travel', 200),
  ('expense.meals',                   'pl', 'expense',       'expense',   'Meals', 210),
  ('expense.utilities',               'pl', 'expense',       'expense',   'Utilities', 220),
  ('expense.depreciation',            'pl', 'expense',       'expense',   'Depreciation', 230),
  ('expense.wages',                   'pl', 'expense',       'expense',   'Wages', 240),
  ('expense.other',                   'pl', 'expense',       'expense',   'Other Expenses', 290),
  ('other_income.other',              'pl', 'other_income',  'income',    'Other Income (non-operating)', 300),
  ('other_expense.interest',          'pl', 'other_expense', 'expense',   'Interest Expense', 310),
  ('other_expense.other',             'pl', 'other_expense', 'expense',   'Other Expenses (non-operating)', 320),
  ('asset.cash',                      'bs', 'asset',         'asset',     'Cash and Cash Equivalents', 400),
  ('asset.receivable',                'bs', 'asset',         'asset',     'Accounts Receivable', 410),
  ('asset.inventory',                 'bs', 'asset',         'asset',     'Inventory', 420),
  ('asset.other_current',             'bs', 'asset',         'asset',     'Other Current Assets', 430),
  ('asset.fixed',                     'bs', 'asset',         'asset',     'Equipment and Fixed Assets', 440),
  ('asset.accumulated_depreciation',  'bs', 'asset',         'asset',     'Accumulated Depreciation', 450),
  ('asset.other',                     'bs', 'asset',         'asset',     'Other Assets', 460),
  ('liability.payable',               'bs', 'liability',     'liability', 'Accounts Payable', 500),
  ('liability.credit_card',           'bs', 'liability',     'liability', 'Credit Cards Payable', 510),
  ('liability.other_current',         'bs', 'liability',     'liability', 'Other Current Liabilities', 520),
  ('liability.loan',                  'bs', 'liability',     'liability', 'Loans Payable', 530),
  ('liability.other',                 'bs', 'liability',     'liability', 'Other Liabilities', 540),
  ('equity.owner',                    'bs', 'equity',        'equity',    'Owner''s Equity', 600),
  ('equity.contributions',            'bs', 'equity',        'equity',    'Owner Contributions', 610),
  ('equity.draws',                    'bs', 'equity',        'equity',    'Owner Draws', 620),
  ('equity.opening_balance',          'bs', 'equity',        'equity',    'Opening Balance Equity', 630),
  ('equity.retained_earnings',        'bs', 'equity',        'equity',    'Retained Earnings', 640)
ON CONFLICT (key) DO UPDATE SET statement = EXCLUDED.statement, section = EXCLUDED.section,
  account_class = EXCLUDED.account_class, label = EXCLUDED.label, sort = EXCLUDED.sort;

-- -----------------------------------------------------------------------------
-- 2. New chart-of-accounts columns
-- -----------------------------------------------------------------------------
ALTER TABLE public.chart_of_accounts
  ADD COLUMN IF NOT EXISTS report_group TEXT REFERENCES public.coa_report_groups(key) ON UPDATE CASCADE,
  ADD COLUMN IF NOT EXISTS cash_flow_activity TEXT,
  ADD COLUMN IF NOT EXISTS is_bank_account BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_line TEXT;

ALTER TABLE public.chart_of_accounts DROP CONSTRAINT IF EXISTS chart_of_accounts_cash_flow_activity_check;
ALTER TABLE public.chart_of_accounts ADD CONSTRAINT chart_of_accounts_cash_flow_activity_check
  CHECK (cash_flow_activity IS NULL OR cash_flow_activity IN ('cash', 'operating', 'investing', 'financing'));
ALTER TABLE public.chart_of_accounts DROP CONSTRAINT IF EXISTS chart_of_accounts_tax_line_check;
ALTER TABLE public.chart_of_accounts ADD CONSTRAINT chart_of_accounts_tax_line_check
  CHECK (tax_line IS NULL OR length(tax_line) <= 10);

CREATE INDEX IF NOT EXISTS chart_of_accounts_bank_idx
  ON public.chart_of_accounts (business_id) WHERE is_bank_account;

-- Cash-flow class an account gets when none is chosen.
CREATE OR REPLACE FUNCTION public.default_cash_flow_activity(p_class TEXT, p_report_group TEXT, p_is_bank BOOLEAN)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_class = 'asset' AND (p_is_bank OR p_report_group = 'asset.cash') THEN 'cash'
    WHEN p_class IN ('income', 'cogs', 'expense') THEN 'operating'
    WHEN p_report_group IN ('asset.fixed', 'asset.accumulated_depreciation', 'asset.other') THEN 'investing'
    WHEN p_report_group IN ('liability.loan', 'liability.other') OR p_class = 'equity' THEN 'financing'
    WHEN p_class IN ('asset', 'liability') THEN 'operating'
    ELSE NULL
  END;
$$;

-- Runs after b_guard_chart_of_accounts (which settles account_class).
CREATE OR REPLACE FUNCTION public.check_chart_account_reporting()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_group_class TEXT;
  v_owner UUID;
BEGIN
  -- Rows always belong to the books' owner (the firm), whoever adds them.
  IF TG_OP = 'INSERT' AND NEW.business_id IS NOT NULL THEN
    SELECT owner_user_id INTO v_owner FROM public.businesses WHERE id = NEW.business_id;
    IF v_owner IS NOT NULL THEN
      NEW.user_id := v_owner;
    END IF;
  END IF;

  IF NEW.report_group IS NOT NULL THEN
    SELECT account_class INTO v_group_class FROM public.coa_report_groups WHERE key = NEW.report_group;
    IF NEW.account_class IS NOT NULL AND v_group_class IS DISTINCT FROM NEW.account_class THEN
      RAISE EXCEPTION 'REPORT_GROUP_MISMATCH: report line "%" is for % accounts, not %',
        NEW.report_group, v_group_class, NEW.account_class;
    END IF;
  END IF;

  IF NEW.is_bank_account AND NEW.account_class IS DISTINCT FROM 'asset' AND NEW.account_class IS DISTINCT FROM 'liability' THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: only asset (bank, cash) or liability (credit card) accounts can be bank accounts';
  END IF;

  IF NEW.cash_flow_activity IS NULL THEN
    NEW.cash_flow_activity := public.default_cash_flow_activity(NEW.account_class, NEW.report_group, NEW.is_bank_account);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS c_check_chart_account_reporting ON public.chart_of_accounts;
CREATE TRIGGER c_check_chart_account_reporting
  BEFORE INSERT OR UPDATE ON public.chart_of_accounts
  FOR EACH ROW EXECUTE FUNCTION public.check_chart_account_reporting();

-- Backfill descriptive columns on existing accounts (no balances change).
UPDATE public.chart_of_accounts SET report_group = CASE system_key
    WHEN 'undeposited_funds' THEN 'asset.other_current'
    WHEN 'accounts_receivable' THEN 'asset.receivable'
    WHEN 'accounts_payable' THEN 'liability.payable'
    WHEN 'sales_tax_payable' THEN 'liability.other_current'
    WHEN 'opening_balance_equity' THEN 'equity.opening_balance'
    WHEN 'retained_earnings' THEN 'equity.retained_earnings'
    WHEN 'sales' THEN 'income.sales'
    WHEN 'uncategorized_income' THEN 'income.other'
    WHEN 'uncategorized_expense' THEN 'expense.other'
  END
WHERE system_key IS NOT NULL AND report_group IS NULL;

UPDATE public.chart_of_accounts
SET is_bank_account = true, report_group = COALESCE(report_group, 'asset.cash')
WHERE NOT is_bank_account AND system_key IS NULL AND account_class = 'asset'
  AND (account_type ~* '\mbank\M' OR detail_type ~* '(checking|savings|cash on hand|money market)');

UPDATE public.chart_of_accounts
SET is_bank_account = true, report_group = COALESCE(report_group, 'liability.credit_card')
WHERE NOT is_bank_account AND system_key IS NULL AND account_class = 'liability'
  AND (account_type ~* 'credit card' OR detail_type ~* 'credit card');

UPDATE public.chart_of_accounts
SET cash_flow_activity = public.default_cash_flow_activity(account_class, report_group, is_bank_account)
WHERE cash_flow_activity IS NULL AND account_class IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 3. Chart-of-accounts template (copied into new client books)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.coa_template_accounts (
  template TEXT NOT NULL,
  account_number TEXT NOT NULL,
  name TEXT NOT NULL,
  account_class TEXT NOT NULL CHECK (account_class IN ('asset', 'liability', 'equity', 'income', 'cogs', 'expense')),
  account_type TEXT NOT NULL,
  detail_type TEXT NOT NULL,
  report_group TEXT NOT NULL REFERENCES public.coa_report_groups(key) ON UPDATE CASCADE,
  cash_flow_activity TEXT NOT NULL CHECK (cash_flow_activity IN ('cash', 'operating', 'investing', 'financing')),
  tax_line TEXT,
  system_key TEXT,
  PRIMARY KEY (template, account_number)
);
ALTER TABLE public.coa_template_accounts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone signed in can read templates" ON public.coa_template_accounts;
CREATE POLICY "Anyone signed in can read templates" ON public.coa_template_accounts
  FOR SELECT TO authenticated USING (true);
REVOKE INSERT, UPDATE, DELETE ON public.coa_template_accounts FROM authenticated, anon;

INSERT INTO public.coa_template_accounts
  (template, account_number, name, account_class, account_type, detail_type, report_group, cash_flow_activity, tax_line, system_key)
VALUES
  -- Assets (bank accounts are added per real account with add_bank_account)
  ('standard', '1000', 'Cash on Hand',               'asset',     'Bank',          'Cash on hand',          'asset.cash',                     'cash',      NULL, NULL),
  ('standard', '1050', 'Undeposited Funds',          'asset',     'Asset',         'UndepositedFunds',      'asset.other_current',            'operating', NULL, 'undeposited_funds'),
  ('standard', '1200', 'Accounts Receivable',        'asset',     'Asset',         'AccountsReceivable',    'asset.receivable',               'operating', NULL, 'accounts_receivable'),
  ('standard', '1300', 'Inventory',                  'asset',     'Asset',         'Inventory',             'asset.inventory',                'operating', NULL, NULL),
  ('standard', '1500', 'Equipment',                  'asset',     'Fixed Asset',   'Machinery & equipment', 'asset.fixed',                    'investing', NULL, NULL),
  ('standard', '1510', 'Furniture and Fixtures',     'asset',     'Fixed Asset',   'Furniture & fixtures',  'asset.fixed',                    'investing', NULL, NULL),
  ('standard', '1590', 'Accumulated Depreciation',   'asset',     'Fixed Asset',   'Accumulated depreciation', 'asset.accumulated_depreciation', 'investing', NULL, NULL),
  ('standard', '1900', 'Other Assets',               'asset',     'Other Asset',   'Other assets',          'asset.other',                    'investing', NULL, NULL),
  -- Liabilities
  ('standard', '2000', 'Accounts Payable',           'liability', 'Liability',     'AccountsPayable',       'liability.payable',              'operating', NULL, 'accounts_payable'),
  ('standard', '2100', 'Credit Cards Payable',       'liability', 'Credit Card',   'Credit card',           'liability.credit_card',          'operating', NULL, NULL),
  ('standard', '2200', 'Sales Tax Payable',          'liability', 'Liability',     'SalesTaxPayable',       'liability.other_current',        'operating', NULL, 'sales_tax_payable'),
  ('standard', '2500', 'Loans Payable',              'liability', 'Long Term Liability', 'Notes payable',   'liability.loan',                 'financing', NULL, NULL),
  ('standard', '2900', 'Other Liabilities',          'liability', 'Liability',     'Other liabilities',     'liability.other',                'financing', NULL, NULL),
  -- Equity
  ('standard', '3000', 'Opening Balance Equity',     'equity',    'Equity',        'OpeningBalanceEquity',  'equity.opening_balance',         'financing', NULL, 'opening_balance_equity'),
  ('standard', '3100', 'Retained Earnings',          'equity',    'Equity',        'RetainedEarnings',      'equity.retained_earnings',       'financing', NULL, 'retained_earnings'),
  ('standard', '3200', 'Owner''s Equity',            'equity',    'Equity',        'Owner''s equity',       'equity.owner',                   'financing', NULL, NULL),
  ('standard', '3300', 'Owner Contributions',        'equity',    'Equity',        'Owner contributions',   'equity.contributions',           'financing', NULL, NULL),
  ('standard', '3400', 'Owner Draws',                'equity',    'Equity',        'Owner draws',           'equity.draws',                   'financing', NULL, NULL),
  -- Income
  ('standard', '4000', 'Sales Revenue',              'income',    'Income',        'SalesRevenue',          'income.sales',                   'operating', '1',  'sales'),
  ('standard', '4100', 'Service Revenue',            'income',    'Income',        'Service revenue',       'income.service',                 'operating', '1',  NULL),
  ('standard', '4800', 'Other Income',               'income',    'Income',        'Other income',          'income.other',                   'operating', '6',  NULL),
  ('standard', '4900', 'Uncategorized Income',       'income',    'Income',        'OtherIncome',           'income.other',                   'operating', '6',  'uncategorized_income'),
  -- Cost of goods sold
  ('standard', '5000', 'Materials',                  'cogs',      'Cost of Goods Sold', 'Materials',        'cogs.materials',                 'operating', '4',  NULL),
  ('standard', '5100', 'Direct Labor',               'cogs',      'Cost of Goods Sold', 'Direct labor',     'cogs.direct_labor',              'operating', '4',  NULL),
  ('standard', '5200', 'Other Direct Costs',         'cogs',      'Cost of Goods Sold', 'Other direct costs', 'cogs.other',                   'operating', '4',  NULL),
  -- Expenses (Schedule C lines)
  ('standard', '6000', 'Advertising',                'expense',   'Expense',       'Advertising',           'expense.advertising',            'operating', '8',   NULL),
  ('standard', '6010', 'Bank Charges',               'expense',   'Expense',       'Bank charges',          'expense.bank_charges',           'operating', '27a', NULL),
  ('standard', '6020', 'Car and Truck Expenses',     'expense',   'Expense',       'Auto',                  'expense.car_truck',              'operating', '9',   NULL),
  ('standard', '6030', 'Contract Labor',             'expense',   'Expense',       'Contract labor',        'expense.contract_labor',         'operating', '11',  NULL),
  ('standard', '6040', 'Depreciation',               'expense',   'Expense',       'Depreciation',          'expense.depreciation',           'operating', '13',  NULL),
  ('standard', '6050', 'Insurance',                  'expense',   'Expense',       'Insurance',             'expense.insurance',              'operating', '15',  NULL),
  ('standard', '6070', 'Legal and Professional Fees','expense',   'Expense',       'Legal & professional fees', 'expense.legal_professional', 'operating', '17',  NULL),
  ('standard', '6080', 'Office Expenses',            'expense',   'Expense',       'Office expenses',       'expense.office',                 'operating', '18',  NULL),
  ('standard', '6090', 'Rent',                       'expense',   'Expense',       'Rent or lease',         'expense.rent',                   'operating', '20b', NULL),
  ('standard', '6100', 'Repairs and Maintenance',    'expense',   'Expense',       'Repair & maintenance',  'expense.repairs',                'operating', '21',  NULL),
  ('standard', '6110', 'Supplies',                   'expense',   'Expense',       'Supplies',              'expense.supplies',               'operating', '22',  NULL),
  ('standard', '6120', 'Taxes and Licenses',         'expense',   'Expense',       'Taxes & licenses',      'expense.taxes_licenses',         'operating', '23',  NULL),
  ('standard', '6130', 'Travel',                     'expense',   'Expense',       'Travel',                'expense.travel',                 'operating', '24a', NULL),
  ('standard', '6140', 'Meals',                      'expense',   'Expense',       'Meals',                 'expense.meals',                  'operating', '24b', NULL),
  ('standard', '6150', 'Utilities',                  'expense',   'Expense',       'Utilities',             'expense.utilities',              'operating', '25',  NULL),
  ('standard', '6160', 'Wages',                      'expense',   'Expense',       'Payroll expenses',      'expense.wages',                  'operating', '26',  NULL),
  ('standard', '6800', 'Other Expenses',             'expense',   'Expense',       'Other expenses',        'expense.other',                  'operating', '27a', NULL),
  ('standard', '6900', 'Uncategorized Expense',      'expense',   'Expense',       'OtherExpense',          'expense.other',                  'operating', '27a', 'uncategorized_expense'),
  -- Other income and expenses (below operating income)
  ('standard', '7000', 'Interest Income',            'income',    'Other Income',  'Interest earned',       'other_income.other',             'operating', '6',   NULL),
  ('standard', '7100', 'Interest Expense',           'expense',   'Other Expense', 'Interest paid',         'other_expense.interest',         'operating', '16b', NULL)
ON CONFLICT (template, account_number) DO UPDATE SET
  name = EXCLUDED.name, account_class = EXCLUDED.account_class, account_type = EXCLUDED.account_type,
  detail_type = EXCLUDED.detail_type, report_group = EXCLUDED.report_group,
  cash_flow_activity = EXCLUDED.cash_flow_activity, tax_line = EXCLUDED.tax_line, system_key = EXCLUDED.system_key;

-- Copies the template into a business. Accounts that already exist (same
-- name, or the same system account) are kept; their report line, cash-flow
-- class and tax line are filled in only where empty. Returns accounts added.
CREATE OR REPLACE FUNCTION public._seed_chart_from_template(p_business_id UUID, p_template TEXT, p_rename_system BOOLEAN)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  t RECORD;
  v_id UUID;
  v_owner UUID;
  v_added INTEGER := 0;
BEGIN
  SELECT owner_user_id INTO v_owner FROM public.businesses WHERE id = p_business_id;
  FOR t IN SELECT * FROM public.coa_template_accounts WHERE template = p_template ORDER BY account_number LOOP
    IF t.system_key IS NOT NULL THEN
      v_id := public._system_account(p_business_id, t.system_key);
      UPDATE public.chart_of_accounts
      SET name = CASE WHEN p_rename_system THEN t.name ELSE name END,
          report_group = COALESCE(report_group, t.report_group),
          cash_flow_activity = COALESCE(cash_flow_activity, t.cash_flow_activity),
          tax_line = COALESCE(tax_line, t.tax_line)
      WHERE id = v_id;
      CONTINUE;
    END IF;

    SELECT id INTO v_id FROM public.chart_of_accounts
    WHERE business_id = p_business_id AND lower(name) = lower(t.name)
    ORDER BY created_at LIMIT 1;
    IF v_id IS NOT NULL THEN
      UPDATE public.chart_of_accounts
      SET report_group = COALESCE(report_group,
            CASE WHEN account_class = t.account_class THEN t.report_group END),
          tax_line = COALESCE(tax_line, CASE WHEN account_class = t.account_class THEN t.tax_line END)
      WHERE id = v_id;
      CONTINUE;
    END IF;

    INSERT INTO public.chart_of_accounts
      (user_id, business_id, name, account_type, detail_type, account_class, account_number,
       report_group, cash_flow_activity, tax_line, is_bank_account, action_type)
    VALUES
      (v_owner, p_business_id, t.name, t.account_type, t.detail_type, t.account_class,
       CASE WHEN EXISTS (SELECT 1 FROM public.chart_of_accounts x
                         WHERE x.business_id = p_business_id AND x.account_number = t.account_number)
            THEN NULL ELSE t.account_number END,
       t.report_group, t.cash_flow_activity, t.tax_line, t.report_group = 'asset.cash',
       CASE WHEN t.account_class IN ('asset', 'liability', 'equity') THEN 'register' ELSE 'report' END);
    v_added := v_added + 1;
  END LOOP;
  RETURN v_added;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Who can reach a client's financial data
-- -----------------------------------------------------------------------------
-- The firm's main account, its admins and accountants, and employees the
-- client is assigned to (D3). Used for client bank lines and client books.
CREATE OR REPLACE FUNCTION public.can_access_client_books(p_client_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.clients c
    WHERE c.id = p_client_id
      AND (
        c.user_id = auth.uid()
        OR EXISTS (
          SELECT 1 FROM public.team_members tm
          WHERE tm.owner_id = c.user_id AND tm.user_id = auth.uid() AND tm.is_active
            AND tm.owner_id <> auth.uid()
            AND (tm.role::text IN ('admin', 'accountant') OR c.assigned_staff_id = auth.uid())
        )
      )
  );
$$;
REVOKE ALL ON FUNCTION public.can_access_client_books(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_client_books(UUID) TO authenticated;

-- The caller's role in a client's books, or NULL:
--   owner      the firm's main account
--   admin      firm admin
--   accountant staff with Bookkeeping edit permission
--   staff      staff with Bookkeeping view permission (read only)
CREATE OR REPLACE FUNCTION public._client_books_role(p_client_id UUID)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT CASE
    WHEN c.user_id = auth.uid() THEN 'owner'
    WHEN NOT public.can_access_client_books(c.id) THEN NULL
    WHEN EXISTS (SELECT 1 FROM public.team_members tm
                 WHERE tm.owner_id = c.user_id AND tm.user_id = auth.uid() AND tm.is_active
                   AND tm.role::text = 'admin') THEN 'admin'
    WHEN c.user_id IN (SELECT public.firm_ids_with('bookkeeping', 'edit')) THEN 'accountant'
    WHEN c.user_id IN (SELECT public.firm_ids_with('bookkeeping', 'view')) THEN 'staff'
    ELSE NULL
  END
  FROM public.clients c
  WHERE c.id = p_client_id AND auth.uid() IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION public._client_books_role(UUID) FROM PUBLIC, anon, authenticated;

-- Membership helpers now also cover client books. A business_members row
-- (owner, firm books staff) still wins; otherwise a client business grants
-- the role above, as long as it still belongs to the client's firm.
CREATE OR REPLACE FUNCTION public.business_role(p_business_id UUID)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT m.role FROM public.business_members m
      WHERE m.business_id = p_business_id AND m.user_id = auth.uid()),
    (SELECT public._client_books_role(b.client_id)
       FROM public.businesses b
       JOIN public.clients c ON c.id = b.client_id AND c.user_id = b.owner_user_id
      WHERE b.id = p_business_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.is_business_member(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.business_role(p_business_id) IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.can_keep_books(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT COALESCE(public.business_role(p_business_id) IN ('owner', 'admin', 'accountant'), false);
$$;

-- Client bank lines follow the same rule (employees: assigned clients only).
DROP POLICY IF EXISTS "Firm can view client imports" ON public.client_statement_imports;
DROP POLICY IF EXISTS "Firm can add client imports" ON public.client_statement_imports;
DROP POLICY IF EXISTS "Firm can update client imports" ON public.client_statement_imports;
DROP POLICY IF EXISTS "Firm can delete client imports" ON public.client_statement_imports;
CREATE POLICY "Firm can view client imports" ON public.client_statement_imports
  FOR SELECT USING (public.can_access_client_books(client_id));
CREATE POLICY "Firm can add client imports" ON public.client_statement_imports
  FOR INSERT WITH CHECK (public.can_access_client_books(client_id));
CREATE POLICY "Firm can update client imports" ON public.client_statement_imports
  FOR UPDATE USING (public.can_access_client_books(client_id)) WITH CHECK (public.can_access_client_books(client_id));
CREATE POLICY "Firm can delete client imports" ON public.client_statement_imports
  FOR DELETE USING (public.can_access_client_books(client_id));

DROP POLICY IF EXISTS "Firm can view client statement lines" ON public.client_statement_transactions;
DROP POLICY IF EXISTS "Firm can add client statement lines" ON public.client_statement_transactions;
DROP POLICY IF EXISTS "Firm can update client statement lines" ON public.client_statement_transactions;
DROP POLICY IF EXISTS "Firm can delete client statement lines" ON public.client_statement_transactions;
CREATE POLICY "Firm can view client statement lines" ON public.client_statement_transactions
  FOR SELECT USING (public.can_access_client_books(client_id));
CREATE POLICY "Firm can add client statement lines" ON public.client_statement_transactions
  FOR INSERT WITH CHECK (public.can_access_client_books(client_id));
CREATE POLICY "Firm can update client statement lines" ON public.client_statement_transactions
  FOR UPDATE USING (public.can_access_client_books(client_id)) WITH CHECK (public.can_access_client_books(client_id));
CREATE POLICY "Firm can delete client statement lines" ON public.client_statement_transactions
  FOR DELETE USING (public.can_access_client_books(client_id));

-- my_permissions(): fall back to the client-books role.
CREATE OR REPLACE FUNCTION public.my_permissions(p_business_id UUID)
RETURNS TEXT[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_role TEXT;
  v_lead BOOLEAN;
  v_toggles JSONB;
  v_all TEXT[] := ARRAY[
    'dashboard.view', 'reports.view', 'reports.export',
    'bank.categorize', 'bank.connect', 'bank.reconcile', 'bank.reconcile.undo',
    'sales.create', 'expenses.create', 'transactions.edit_posted',
    'journal.create', 'accounts.manage', 'periods.lock',
    'contacts.manage', 'tax.manage', 'documents.manage', 'audit.view',
    'business.users.manage', 'subscription.manage'];
  v_client_default TEXT[] := ARRAY[
    'dashboard.view', 'reports.view', 'reports.export', 'bank.categorize', 'bank.connect',
    'sales.create', 'expenses.create', 'contacts.manage', 'documents.manage'];
  v_client_toggleable TEXT[] := ARRAY[
    'reports.export', 'bank.categorize', 'bank.reconcile', 'sales.create', 'expenses.create',
    'transactions.edit_posted', 'accounts.manage', 'contacts.manage'];
  v_result TEXT[];
  k TEXT;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN ARRAY[]::TEXT[];
  END IF;
  SELECT role, is_lead_accountant, client_toggles INTO v_role, v_lead, v_toggles
  FROM public.business_members WHERE business_id = p_business_id AND user_id = auth.uid();
  IF v_role IS NULL THEN
    v_role := public.business_role(p_business_id);
    v_lead := false;
    v_toggles := '{}'::jsonb;
  END IF;

  IF v_role IS NULL THEN
    RETURN ARRAY[]::TEXT[];
  ELSIF v_role IN ('owner', 'admin') THEN
    RETURN v_all;
  ELSIF v_role = 'accountant' THEN
    v_result := array_remove(array_remove(v_all, 'subscription.manage'), 'business.users.manage');
    IF v_lead THEN v_result := v_result || 'business.users.manage'; END IF;
    RETURN v_result;
  ELSIF v_role = 'staff' THEN
    RETURN ARRAY['dashboard.view', 'reports.view'];
  ELSE -- client
    v_result := v_client_default;
    FOREACH k IN ARRAY v_client_toggleable LOOP
      IF v_toggles ? k THEN
        IF (v_toggles->>k)::boolean THEN
          IF NOT k = ANY (v_result) THEN v_result := v_result || k; END IF;
        ELSE
          v_result := array_remove(v_result, k);
        END IF;
      END IF;
    END LOOP;
    RETURN v_result;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.my_permissions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_permissions(UUID) TO authenticated;

-- -----------------------------------------------------------------------------
-- 5. Creating and listing books
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ensure_client_books(p_client_id UUID)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id UUID;
  c RECORD;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF public._client_books_role(p_client_id) IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: client not found';
  END IF;

  SELECT id INTO v_id FROM public.businesses WHERE client_id = p_client_id;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  SELECT id, user_id, client_name, business_name INTO c FROM public.clients WHERE id = p_client_id;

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
REVOKE ALL ON FUNCTION public.ensure_client_books(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ensure_client_books(UUID) TO authenticated;

-- Adds the standard accounts a business is missing (e.g. the firm's own
-- books, which were not created from the template). Never renames.
CREATE OR REPLACE FUNCTION public.add_template_accounts(p_business_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_added INTEGER;
BEGIN
  IF auth.uid() IS NULL OR NOT public.can_keep_books(p_business_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: you do not have permission to change this chart of accounts';
  END IF;
  v_added := public._seed_chart_from_template(p_business_id, 'standard', false);
  PERFORM public._audit(p_business_id, 'template_accounts_added', 'business', p_business_id,
                        jsonb_build_object('added', v_added));
  RETURN v_added;
END;
$$;
REVOKE ALL ON FUNCTION public.add_template_accounts(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_template_accounts(UUID) TO authenticated;

-- Every set of books the caller can open: the firm's own books first, then
-- each client they may reach (business_id is NULL until its books exist).
DROP FUNCTION IF EXISTS public.list_my_books();
CREATE OR REPLACE FUNCTION public.list_my_books()
RETURNS TABLE (business_id UUID, client_id UUID, name TEXT, kind TEXT, role TEXT,
               client_number TEXT, client_status TEXT, accounting_method TEXT, lock_date DATE)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_firm UUID;
  v_firm_books UUID;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_user_roles r WHERE r.user_id = v_uid AND r.role = 'client') THEN
    RETURN;
  END IF;
  v_firm := public.firm_owner_of(v_uid);
  v_firm_books := public.default_business_id(v_uid);

  RETURN QUERY
  SELECT b.id, NULL::UUID, b.name, 'firm'::TEXT, public.business_role(b.id),
         NULL::TEXT, NULL::TEXT, b.accounting_method, b.lock_date
  FROM public.businesses b
  WHERE b.id = v_firm_books AND public.business_role(b.id) IS NOT NULL;

  RETURN QUERY
  SELECT x.business_id, x.client_id, x.name, 'client'::TEXT, x.role,
         x.client_number, x.status, x.accounting_method, x.lock_date
  FROM (
    SELECT b.id AS business_id, c.id AS client_id,
           COALESCE(b.name, NULLIF(trim(c.business_name), ''), c.client_name) AS name,
           public._client_books_role(c.id) AS role,
           c.client_number, c.status, b.accounting_method, b.lock_date
    FROM public.clients c
    LEFT JOIN public.businesses b ON b.client_id = c.id AND b.owner_user_id = c.user_id AND b.archived_at IS NULL
    WHERE c.user_id = v_firm
  ) x
  WHERE x.role IS NOT NULL
  ORDER BY lower(x.name);
END;
$$;
REVOKE ALL ON FUNCTION public.list_my_books() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_my_books() TO authenticated;

-- -----------------------------------------------------------------------------
-- 6. Bank and credit-card accounts
-- -----------------------------------------------------------------------------
ALTER TABLE public.client_bank_accounts
  ADD COLUMN IF NOT EXISTS ledger_account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS client_bank_accounts_ledger_account_uidx
  ON public.client_bank_accounts (ledger_account_id) WHERE ledger_account_id IS NOT NULL;

-- p_kind: checking | savings | cash | credit_card
-- p_opening_balance: what the statement showed on p_opening_date (for a
-- credit card, the amount owed). Posted against Opening Balance Equity.
DROP FUNCTION IF EXISTS public.add_bank_account(UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, DATE, UUID);
CREATE OR REPLACE FUNCTION public.add_bank_account(
  p_business_id UUID,
  p_name TEXT,
  p_kind TEXT,
  p_institution TEXT DEFAULT NULL,
  p_last4 TEXT DEFAULT NULL,
  p_opening_balance NUMERIC DEFAULT 0,
  p_opening_date DATE DEFAULT NULL,
  p_client_bank_account_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_business RECORD;
  v_is_card BOOLEAN;
  v_name TEXT := trim(COALESCE(p_name, ''));
  v_number TEXT;
  v_account UUID;
  v_obe UUID;
  v_amount NUMERIC := COALESCE(p_opening_balance, 0);
  v_lines JSONB;
  v_link RECORD;
BEGIN
  IF auth.uid() IS NULL OR NOT public.can_keep_books(p_business_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: you do not have permission to add accounts to these books';
  END IF;
  SELECT id, owner_user_id, client_id, lock_date INTO v_business FROM public.businesses WHERE id = p_business_id;

  IF p_kind NOT IN ('checking', 'savings', 'cash', 'credit_card') THEN
    RAISE EXCEPTION 'INVALID_INPUT: account kind must be checking, savings, cash or credit_card';
  END IF;
  IF length(v_name) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'INVALID_INPUT: enter an account name (up to 100 characters)';
  END IF;
  IF p_last4 IS NOT NULL AND p_last4 <> '' AND p_last4 !~ '^[0-9]{4}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT: last 4 digits must be exactly four digits';
  END IF;
  IF v_amount <> round(v_amount, 2) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: amounts can have at most two decimal places';
  END IF;
  IF v_amount <> 0 AND p_opening_date IS NULL THEN
    RAISE EXCEPTION 'INVALID_DATE: choose the date of the opening balance';
  END IF;
  IF EXISTS (SELECT 1 FROM public.chart_of_accounts
             WHERE business_id = p_business_id AND lower(name) = lower(v_name)) THEN
    RAISE EXCEPTION 'DUPLICATE_ACCOUNT: an account named "%" already exists in these books', v_name;
  END IF;

  IF p_client_bank_account_id IS NOT NULL THEN
    SELECT id, client_id, ledger_account_id INTO v_link
    FROM public.client_bank_accounts WHERE id = p_client_bank_account_id;
    IF v_link.id IS NULL OR v_business.client_id IS NULL OR v_link.client_id <> v_business.client_id THEN
      RAISE EXCEPTION 'NOT_FOUND: bank account record not found for this client';
    END IF;
    IF v_link.ledger_account_id IS NOT NULL THEN
      RAISE EXCEPTION 'ALREADY_LINKED: that bank account is already in the books';
    END IF;
  END IF;

  v_is_card := p_kind = 'credit_card';
  SELECT n::text INTO v_number
  FROM generate_series(CASE WHEN v_is_card THEN 2110 ELSE 1010 END,
                       CASE WHEN v_is_card THEN 2199 ELSE 1049 END) n
  WHERE NOT EXISTS (SELECT 1 FROM public.chart_of_accounts x
                    WHERE x.business_id = p_business_id AND x.account_number = n::text)
  ORDER BY n LIMIT 1;

  INSERT INTO public.chart_of_accounts
    (user_id, business_id, name, account_type, detail_type, account_class, account_number,
     report_group, cash_flow_activity, is_bank_account, action_type)
  VALUES
    (v_business.owner_user_id, p_business_id, v_name,
     CASE WHEN v_is_card THEN 'Credit Card' ELSE 'Bank' END,
     CASE p_kind WHEN 'checking' THEN 'Checking' WHEN 'savings' THEN 'Savings'
                 WHEN 'cash' THEN 'Cash on hand' ELSE 'Credit card' END,
     CASE WHEN v_is_card THEN 'liability' ELSE 'asset' END,
     v_number,
     CASE WHEN v_is_card THEN 'liability.credit_card' ELSE 'asset.cash' END,
     CASE WHEN v_is_card THEN 'operating' ELSE 'cash' END,
     true, 'register')
  RETURNING id INTO v_account;

  IF v_amount <> 0 THEN
    v_obe := public._system_account(p_business_id, 'opening_balance_equity');
    -- Asset: a positive balance is a debit. Card: a positive balance owed is a credit.
    IF (v_amount > 0) <> v_is_card THEN
      v_lines := jsonb_build_array(
        jsonb_build_object('account_id', v_account, 'debit', abs(v_amount), 'description', 'Opening balance'),
        jsonb_build_object('account_id', v_obe, 'credit', abs(v_amount), 'description', 'Opening balance'));
    ELSE
      v_lines := jsonb_build_array(
        jsonb_build_object('account_id', v_obe, 'debit', abs(v_amount), 'description', 'Opening balance'),
        jsonb_build_object('account_id', v_account, 'credit', abs(v_amount), 'description', 'Opening balance'));
    END IF;
    PERFORM public._post_entry(p_business_id, p_opening_date, 'Opening balance - ' || v_name, NULL,
                               v_lines, 'opening_balance', v_account);
  END IF;

  IF v_business.client_id IS NOT NULL THEN
    IF p_client_bank_account_id IS NOT NULL THEN
      UPDATE public.client_bank_accounts SET ledger_account_id = v_account, updated_at = now()
      WHERE id = p_client_bank_account_id;
    ELSE
      INSERT INTO public.client_bank_accounts
        (client_id, user_id, institution_name, account_name, account_number_last4, account_type,
         balance, status, ledger_account_id)
      VALUES
        (v_business.client_id, v_business.owner_user_id,
         COALESCE(NULLIF(trim(p_institution), ''), 'Not specified'), v_name,
         NULLIF(p_last4, ''), p_kind, 0, 'manual', v_account);
    END IF;
  END IF;

  PERFORM public._audit(p_business_id, 'bank_account_added', 'chart_of_accounts', v_account,
                        jsonb_build_object('name', v_name, 'kind', p_kind, 'opening_balance', v_amount,
                                           'opening_date', p_opening_date));
  RETURN v_account;
END;
$$;
REVOKE ALL ON FUNCTION public.add_bank_account(UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, DATE, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_bank_account(UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, DATE, UUID) TO authenticated;

REVOKE ALL ON FUNCTION public._seed_chart_from_template(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_chart_account_reporting() FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 7. Firm dashboard: employees only see figures for their assigned clients
--    (same function as 20261212100000_firm_workspace.sql; the only change is
--    the can_access_client_books() checks on client bank lines and imports).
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
      WHERE c.user_id = v_owner AND public.can_access_client_books(c.id)),
    extract(year FROM CURRENT_DATE)::int
  );
  IF v_year < 1990 OR v_year > 2100 THEN
    RAISE EXCEPTION 'INVALID_YEAR: choose a tax year between 1990 and 2100';
  END IF;
  v_from := make_date(v_year, 1, 1);
  v_to := make_date(v_year, 12, 31);

  WITH
  firm_clients AS (
    SELECT c.*, public.can_access_client_books(c.id) AS books_ok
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
    WHERE v_can_bookkeeping AND c.books_ok AND t.txn_date BETWEEN v_from AND v_to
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
    WHERE v_can_bookkeeping AND c.books_ok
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
    WHERE v_can_bookkeeping AND c.user_id = v_owner AND public.can_access_client_books(c.id)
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


COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM public.businesses WHERE is_default)                   AS firm_books,
  (SELECT count(*) FROM public.chart_of_accounts WHERE business_id IS NULL)    AS accounts_without_books,
  (SELECT count(*) FROM public.journal_entries WHERE is_legacy)                AS legacy_entries,
  (SELECT count(*) FROM public.chart_of_accounts WHERE system_key IS NOT NULL) AS system_accounts,
  (SELECT count(*) FROM public.coa_report_groups)                              AS report_lines,
  (SELECT count(*) FROM public.coa_template_accounts)                          AS template_accounts;
