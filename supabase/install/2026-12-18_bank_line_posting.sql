-- =============================================================================
-- ONE-TIME INSTALL for production: accounting step B (bank line review and
-- posting). Paste the whole file into the SQL Editor and run it once, after
-- 2026-12-17_ledger_and_client_books.sql. Same content as
-- supabase/migrations/20261218100000_bank_line_posting.sql, in one
-- transaction: if anything fails, nothing is saved. Nothing is posted; the
-- check at the end should show posted_from_bank_lines = 0.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Accounting modules, step B: bank lines are reviewed, then posted
--
-- A client's imported bank lines (client_statement_transactions) become the
-- review queue of that client's books:
--   * each line belongs to a ledger bank account and carries a payee, a
--     status (for_review -> approved | excluded | matched) and a suggested
--     category (chart-of-accounts account) with its source and confidence;
--   * nothing posts on its own: a person with bookkeeping edit rights
--     approves (one line or in bulk), which posts a balanced entry through
--     the posting engine in the same database transaction;
--   * approved and matched lines can't be edited or deleted directly; they
--     are recategorized (void + new entry) or unapproved (void) through the
--     functions here, each with an audit-log entry;
--   * suggestions come from vendor rules, then earlier approvals of the same
--     payee, then the line's old Schedule C category (decision D1).
--
-- Needs 20261217100000_client_books.sql. Additive and idempotent: existing
-- lines keep their data and start as for_review; nothing is posted.
-- =============================================================================

DO $$
BEGIN
  IF to_regclass('public.coa_template_accounts') IS NULL
     OR to_regprocedure('public.ensure_client_books(uuid)') IS NULL THEN
    RAISE EXCEPTION 'bank_line_posting: install 20261217100000_client_books.sql first'
      USING HINT = 'Nothing was changed.';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Template: the Schedule C categories the importer uses get accounts
-- -----------------------------------------------------------------------------
INSERT INTO public.coa_template_accounts
  (template, account_number, name, account_class, account_type, detail_type, report_group, cash_flow_activity, tax_line, system_key)
VALUES
  ('standard', '6005', 'Commissions and Fees',          'expense', 'Expense', 'Commissions & fees',    'expense.other',     'operating', '10',  NULL),
  ('standard', '6045', 'Employee Benefit Programs',     'expense', 'Expense', 'Employee benefits',     'expense.wages',     'operating', '14',  NULL),
  ('standard', '6075', 'Pension and Profit-Sharing',    'expense', 'Expense', 'Pension plans',         'expense.wages',     'operating', '19',  NULL),
  ('standard', '6085', 'Rent - Vehicles and Equipment', 'expense', 'Expense', 'Equipment rental',      'expense.rent',      'operating', '20a', NULL),
  ('standard', '6810', 'Software and Subscriptions',    'expense', 'Expense', 'Software',              'expense.office',    'operating', '27a', NULL),
  ('standard', '6820', 'Telephone and Internet',        'expense', 'Expense', 'Telephone & internet',  'expense.utilities', 'operating', '27a', NULL),
  ('standard', '6830', 'Postage and Shipping',          'expense', 'Expense', 'Postage & shipping',    'expense.office',    'operating', '27a', NULL),
  ('standard', '6840', 'Education and Training',        'expense', 'Expense', 'Education & training',  'expense.other',     'operating', '27a', NULL),
  ('standard', '7110', 'Mortgage Interest',             'expense', 'Other Expense', 'Mortgage interest', 'other_expense.interest', 'operating', '16a', NULL)
ON CONFLICT (template, account_number) DO NOTHING;

-- Old free-text categories (Schedule C names from the importer) -> template
-- account. Used only to pre-fill suggestions.
CREATE TABLE IF NOT EXISTS public.bank_category_map (
  category TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out', 'any')),
  account_number TEXT NOT NULL,
  account_name TEXT NOT NULL,
  PRIMARY KEY (category, direction)
);
ALTER TABLE public.bank_category_map ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone signed in can read the category map" ON public.bank_category_map;
CREATE POLICY "Anyone signed in can read the category map" ON public.bank_category_map
  FOR SELECT TO authenticated USING (true);

INSERT INTO public.bank_category_map (category, direction, account_number, account_name) VALUES
  ('Sales / gross receipts',                 'any', '4000', 'Sales Revenue'),
  ('Other business income',                  'any', '4800', 'Other Income'),
  ('Cost of goods sold',                     'any', '5200', 'Other Direct Costs'),
  ('Advertising',                            'any', '6000', 'Advertising'),
  ('Car and truck expenses',                 'any', '6020', 'Car and Truck Expenses'),
  ('Commissions and fees',                   'any', '6005', 'Commissions and Fees'),
  ('Contract labor',                         'any', '6030', 'Contract Labor'),
  ('Depreciation',                           'any', '6040', 'Depreciation'),
  ('Employee benefit programs',              'any', '6045', 'Employee Benefit Programs'),
  ('Insurance (other than health)',          'any', '6050', 'Insurance'),
  ('Mortgage interest',                      'any', '7110', 'Mortgage Interest'),
  ('Other interest',                         'any', '7100', 'Interest Expense'),
  ('Legal and professional services',        'any', '6070', 'Legal and Professional Fees'),
  ('Office expense',                         'any', '6080', 'Office Expenses'),
  ('Pension and profit-sharing plans',       'any', '6075', 'Pension and Profit-Sharing'),
  ('Rent or lease: vehicles and equipment',  'any', '6085', 'Rent - Vehicles and Equipment'),
  ('Rent or lease: business property',       'any', '6090', 'Rent'),
  ('Repairs and maintenance',                'any', '6100', 'Repairs and Maintenance'),
  ('Supplies',                               'any', '6110', 'Supplies'),
  ('Taxes and licenses',                     'any', '6120', 'Taxes and Licenses'),
  ('Travel',                                 'any', '6130', 'Travel'),
  ('Meals',                                  'any', '6140', 'Meals'),
  ('Utilities',                              'any', '6150', 'Utilities'),
  ('Wages',                                  'any', '6160', 'Wages'),
  ('Software and subscriptions',             'any', '6810', 'Software and Subscriptions'),
  ('Bank and merchant fees',                 'any', '6010', 'Bank Charges'),
  ('Telephone and internet',                 'any', '6820', 'Telephone and Internet'),
  ('Postage and shipping',                   'any', '6830', 'Postage and Shipping'),
  ('Education and training',                 'any', '6840', 'Education and Training'),
  ('Other expenses',                         'any', '6800', 'Other Expenses'),
  ('Owner draw or personal',                 'out', '3400', 'Owner Draws'),
  ('Owner draw or personal',                 'in',  '3300', 'Owner Contributions')
ON CONFLICT (category, direction) DO UPDATE
  SET account_number = EXCLUDED.account_number, account_name = EXCLUDED.account_name;

-- Existing client books receive the new template accounts (missing ones only).
DO $$
DECLARE b RECORD;
BEGIN
  FOR b IN SELECT id FROM public.businesses WHERE client_id IS NOT NULL AND archived_at IS NULL LOOP
    PERFORM public._seed_chart_from_template(b.id, 'standard', false);
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Bank lines: new columns
-- -----------------------------------------------------------------------------
ALTER TABLE public.client_statement_transactions
  ADD COLUMN IF NOT EXISTS business_id UUID REFERENCES public.businesses(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS bank_account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payee TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'for_review',
  ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS suggested_account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS suggestion_source TEXT,
  ADD COLUMN IF NOT EXISTS suggestion_confidence NUMERIC(4, 3),
  ADD COLUMN IF NOT EXISTS split JSONB,
  ADD COLUMN IF NOT EXISTS journal_entry_id UUID REFERENCES public.journal_entries(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS exclude_reason TEXT;

ALTER TABLE public.client_statement_transactions DROP CONSTRAINT IF EXISTS cst_status_check;
ALTER TABLE public.client_statement_transactions ADD CONSTRAINT cst_status_check
  CHECK (status IN ('for_review', 'approved', 'excluded', 'matched'));
ALTER TABLE public.client_statement_transactions DROP CONSTRAINT IF EXISTS cst_suggestion_source_check;
ALTER TABLE public.client_statement_transactions ADD CONSTRAINT cst_suggestion_source_check
  CHECK (suggestion_source IS NULL OR suggestion_source IN ('rule', 'history', 'category', 'manual', 'ai'));
ALTER TABLE public.client_statement_transactions DROP CONSTRAINT IF EXISTS cst_suggestion_confidence_check;
ALTER TABLE public.client_statement_transactions ADD CONSTRAINT cst_suggestion_confidence_check
  CHECK (suggestion_confidence IS NULL OR suggestion_confidence BETWEEN 0 AND 1);
ALTER TABLE public.client_statement_transactions DROP CONSTRAINT IF EXISTS cst_payee_length;
ALTER TABLE public.client_statement_transactions ADD CONSTRAINT cst_payee_length
  CHECK (payee IS NULL OR length(payee) <= 200);
ALTER TABLE public.client_statement_transactions DROP CONSTRAINT IF EXISTS cst_exclude_reason_length;
ALTER TABLE public.client_statement_transactions ADD CONSTRAINT cst_exclude_reason_length
  CHECK (exclude_reason IS NULL OR length(exclude_reason) <= 500);
-- Posted lines always point at their entry and category.
ALTER TABLE public.client_statement_transactions DROP CONSTRAINT IF EXISTS cst_posted_has_entry;
ALTER TABLE public.client_statement_transactions ADD CONSTRAINT cst_posted_has_entry
  CHECK ((status IN ('approved', 'matched')) = (journal_entry_id IS NOT NULL));

CREATE INDEX IF NOT EXISTS cst_business_status_idx ON public.client_statement_transactions (business_id, status, txn_date);
CREATE INDEX IF NOT EXISTS cst_bank_account_idx ON public.client_statement_transactions (bank_account_id, txn_date);
CREATE INDEX IF NOT EXISTS cst_entry_idx ON public.client_statement_transactions (journal_entry_id);
-- One bank line per matched entry.
CREATE UNIQUE INDEX IF NOT EXISTS cst_one_line_per_matched_entry
  ON public.client_statement_transactions (journal_entry_id) WHERE status = 'matched';

-- Existing lines of clients that already have books join those books.
UPDATE public.client_statement_transactions t
SET business_id = b.id
FROM public.businesses b
WHERE b.client_id = t.client_id AND t.business_id IS NULL;

-- New client books pick up the client's existing lines.
CREATE OR REPLACE FUNCTION public.attach_client_lines_to_books()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.client_id IS NOT NULL THEN
    UPDATE public.client_statement_transactions
    SET business_id = NEW.id
    WHERE client_id = NEW.client_id AND business_id IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS attach_client_lines_to_books ON public.businesses;
CREATE TRIGGER attach_client_lines_to_books
  AFTER INSERT ON public.businesses
  FOR EACH ROW EXECUTE FUNCTION public.attach_client_lines_to_books();

-- -----------------------------------------------------------------------------
-- 3. Guards: what may be changed directly, and what only through functions
-- -----------------------------------------------------------------------------
-- Validates a split: [{account_id, amount, memo}], >= 2 parts, each > 0 with
-- at most 2 decimals, all in the line's books and not its bank account,
-- summing exactly to the line amount.
CREATE OR REPLACE FUNCTION public._check_bank_split(p_split JSONB, p_business_id UUID, p_bank_account_id UUID, p_amount NUMERIC)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_part JSONB;
  v_amt NUMERIC;
  v_total NUMERIC := 0;
BEGIN
  IF p_split IS NULL THEN RETURN; END IF;
  IF jsonb_typeof(p_split) <> 'array' OR jsonb_array_length(p_split) < 2 OR jsonb_array_length(p_split) > 50 THEN
    RAISE EXCEPTION 'INVALID_SPLIT: a split needs 2 to 50 parts';
  END IF;
  FOR v_part IN SELECT * FROM jsonb_array_elements(p_split) LOOP
    BEGIN
      v_amt := (v_part->>'amount')::numeric;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'INVALID_SPLIT: amounts must be numbers';
    END;
    IF v_amt IS NULL OR v_amt <= 0 OR v_amt <> round(v_amt, 2) THEN
      RAISE EXCEPTION 'INVALID_SPLIT: each part needs an amount greater than zero with at most two decimals';
    END IF;
    IF length(COALESCE(v_part->>'memo', '')) > 200 THEN
      RAISE EXCEPTION 'INVALID_SPLIT: a memo can be at most 200 characters';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.chart_of_accounts a
                   WHERE a.id = NULLIF(v_part->>'account_id', '')::uuid AND a.business_id = p_business_id) THEN
      RAISE EXCEPTION 'INVALID_ACCOUNT: every part needs an account from these books';
    END IF;
    IF (v_part->>'account_id')::uuid = p_bank_account_id THEN
      RAISE EXCEPTION 'INVALID_ACCOUNT: a line can''t be categorized to its own bank account';
    END IF;
    v_total := v_total + v_amt;
  END LOOP;
  IF v_total <> p_amount THEN
    RAISE EXCEPTION 'INVALID_SPLIT: the parts add up to %, the line is %', v_total, p_amount;
  END IF;
END;
$$;

-- Lookups the guard needs, whatever the caller may read.
CREATE OR REPLACE FUNCTION public._client_exists(p_client_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.clients WHERE id = p_client_id);
$$;
CREATE OR REPLACE FUNCTION public._client_books_id(p_client_id UUID)
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT b.id FROM public.businesses b WHERE b.client_id = p_client_id;
$$;
CREATE OR REPLACE FUNCTION public._account_in_books(p_account_id UUID, p_business_id UUID, p_bank_only BOOLEAN)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.chart_of_accounts a
                 WHERE a.id = p_account_id AND a.business_id = p_business_id
                   AND (NOT p_bank_only OR a.is_bank_account));
$$;

-- Runs as the caller (not SECURITY DEFINER) so current_user tells a write
-- from the browser (authenticated) apart from one made by the review
-- functions below (which run as the owner).
CREATE OR REPLACE FUNCTION public.guard_bank_line()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_direct BOOLEAN := current_user IN ('authenticated', 'anon');
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Allowed only when the whole client is being deleted (its books and
    -- entries are kept); undoing an import or deleting a line is refused.
    IF OLD.status IN ('approved', 'matched')
       AND public._client_exists(OLD.client_id) THEN
      RAISE EXCEPTION 'LINE_POSTED: this line is in the books; unapprove it before deleting it';
    END IF;
    RETURN OLD;
  END IF;

  -- The books always follow the client; the browser can't choose them.
  NEW.business_id := public._client_books_id(NEW.client_id);

  IF v_direct THEN
    IF TG_OP = 'INSERT' THEN
      NEW.status := 'for_review';
      NEW.account_id := NULL;
      NEW.journal_entry_id := NULL;
      NEW.reviewed_by := NULL;
      NEW.reviewed_at := NULL;
      NEW.exclude_reason := NULL;
    ELSE
      -- Status, category and entry change only through the review functions.
      NEW.status := OLD.status;
      NEW.account_id := OLD.account_id;
      NEW.journal_entry_id := OLD.journal_entry_id;
      NEW.reviewed_by := OLD.reviewed_by;
      NEW.reviewed_at := OLD.reviewed_at;
      NEW.exclude_reason := OLD.exclude_reason;
      IF OLD.status IN ('approved', 'matched') AND (
           NEW.txn_date IS DISTINCT FROM OLD.txn_date OR NEW.amount IS DISTINCT FROM OLD.amount
        OR NEW.direction IS DISTINCT FROM OLD.direction OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
        OR NEW.client_id IS DISTINCT FROM OLD.client_id OR NEW.split IS DISTINCT FROM OLD.split
        OR NEW.suggested_account_id IS DISTINCT FROM OLD.suggested_account_id) THEN
        RAISE EXCEPTION 'LINE_POSTED: this line is in the books; recategorize or unapprove it instead';
      END IF;
    END IF;
  END IF;

  IF NEW.bank_account_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id OR NEW.business_id IS DISTINCT FROM OLD.business_id)
     AND NOT public._account_in_books(NEW.bank_account_id, NEW.business_id, true) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: choose a bank or card account from this client''s books';
  END IF;
  IF NEW.suggested_account_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.suggested_account_id IS DISTINCT FROM OLD.suggested_account_id OR NEW.business_id IS DISTINCT FROM OLD.business_id)
     AND NOT public._account_in_books(NEW.suggested_account_id, NEW.business_id, false) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: choose a category from this client''s books';
  END IF;
  IF NEW.suggested_account_id IS NOT NULL AND NEW.suggested_account_id = NEW.bank_account_id THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: a line can''t be categorized to its own bank account';
  END IF;
  IF NEW.split IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.split END) THEN
    PERFORM public._check_bank_split(NEW.split, NEW.business_id, NEW.bank_account_id, NEW.amount);
  END IF;
  IF v_direct AND NEW.suggested_account_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.suggested_account_id IS DISTINCT FROM OLD.suggested_account_id)
     AND NEW.suggestion_source IS DISTINCT FROM 'ai' THEN
    -- A person picked it.
    NEW.suggestion_source := 'manual';
    NEW.suggestion_confidence := 1;
  END IF;
  IF NEW.suggested_account_id IS NULL THEN
    NEW.suggestion_source := NULL;
    NEW.suggestion_confidence := NULL;
  END IF;
  RETURN NEW;
END;
$$;
-- Runs after set_owner (alphabetical: "guard" < "set"), so it reads NEW.client_id
-- as given; set_owner only fills user_id.
DROP TRIGGER IF EXISTS guard_bank_line ON public.client_statement_transactions;
CREATE TRIGGER guard_bank_line
  BEFORE INSERT OR UPDATE OR DELETE ON public.client_statement_transactions
  FOR EACH ROW EXECUTE FUNCTION public.guard_bank_line();

-- Direct edits of a line under review are audited (who changed what).
CREATE OR REPLACE FUNCTION public._audit_bank_line_edit(p_business_id UUID, p_line_id UUID, p_before JSONB, p_after JSONB)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  -- Only for a line the caller may edit (the trigger fires inside their update).
  IF NOT EXISTS (SELECT 1 FROM public.client_statement_transactions t
                 WHERE t.id = p_line_id AND t.business_id = p_business_id
                   AND public.can_access_client_books(t.client_id)) THEN
    RETURN;
  END IF;
  PERFORM public._audit(p_business_id, 'bank_line_edited', 'bank_line', p_line_id,
                        jsonb_build_object('before', p_before, 'after', p_after));
END;
$$;

-- Runs as the caller, for the same reason as guard_bank_line.
CREATE OR REPLACE FUNCTION public.audit_bank_line_edit()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_before JSONB := '{}';
  v_after JSONB := '{}';
  k TEXT;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') OR NEW.business_id IS NULL THEN
    RETURN NEW;
  END IF;
  FOREACH k IN ARRAY ARRAY['txn_date', 'description', 'amount', 'direction', 'payee', 'bank_account_id',
                           'suggested_account_id', 'split', 'category', 'type'] LOOP
    IF (to_jsonb(OLD)->k) IS DISTINCT FROM (to_jsonb(NEW)->k) THEN
      v_before := v_before || jsonb_build_object(k, to_jsonb(OLD)->k);
      v_after := v_after || jsonb_build_object(k, to_jsonb(NEW)->k);
    END IF;
  END LOOP;
  IF v_after <> '{}' THEN
    PERFORM public._audit_bank_line_edit(NEW.business_id, NEW.id, v_before, v_after);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS audit_bank_line_edit ON public.client_statement_transactions;
CREATE TRIGGER audit_bank_line_edit
  AFTER UPDATE ON public.client_statement_transactions
  FOR EACH ROW EXECUTE FUNCTION public.audit_bank_line_edit();

-- An entry a line was matched to gets voided elsewhere: the line goes back
-- to review instead of pointing at a voided entry.
CREATE OR REPLACE FUNCTION public.release_matched_bank_lines()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r RECORD;
BEGIN
  IF NEW.status = 'voided' AND OLD.status = 'posted' THEN
    FOR r IN SELECT id, business_id FROM public.client_statement_transactions
             WHERE journal_entry_id = NEW.id AND status = 'matched' LOOP
      UPDATE public.client_statement_transactions
      SET status = 'for_review', journal_entry_id = NULL, account_id = NULL, reviewed_by = NULL, reviewed_at = NULL
      WHERE id = r.id;
      PERFORM public._audit(r.business_id, 'bank_line_unmatched', 'bank_line', r.id,
                            jsonb_build_object('journal_entry_id', NEW.id, 'reason', 'the matched entry was voided'));
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS release_matched_bank_lines ON public.journal_entries;
CREATE TRIGGER release_matched_bank_lines
  AFTER UPDATE OF status ON public.journal_entries
  FOR EACH ROW EXECUTE FUNCTION public.release_matched_bank_lines();

-- -----------------------------------------------------------------------------
-- 4. Vendor rules (suggestions only; never post)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.bank_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  match_field TEXT NOT NULL DEFAULT 'description' CHECK (match_field IN ('description', 'payee')),
  match_type TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('contains', 'equals', 'starts_with')),
  match_text TEXT NOT NULL CHECK (length(btrim(match_text)) BETWEEN 1 AND 200),
  direction TEXT NOT NULL DEFAULT 'any' CHECK (direction IN ('in', 'out', 'any')),
  amount_min NUMERIC(14, 2) CHECK (amount_min IS NULL OR amount_min >= 0),
  amount_max NUMERIC(14, 2) CHECK (amount_max IS NULL OR amount_max >= 0),
  account_id UUID NOT NULL REFERENCES public.chart_of_accounts(id) ON DELETE CASCADE,
  set_payee TEXT CHECK (set_payee IS NULL OR length(set_payee) <= 200),
  priority INTEGER NOT NULL DEFAULT 0 CHECK (priority BETWEEN -1000 AND 1000),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (amount_min IS NULL OR amount_max IS NULL OR amount_min <= amount_max)
);
CREATE INDEX IF NOT EXISTS bank_rules_business_idx ON public.bank_rules (business_id, is_active, priority DESC);

CREATE OR REPLACE FUNCTION public.check_bank_rule()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.business_id := OLD.business_id;
    NEW.created_by := OLD.created_by;
    NEW.created_at := OLD.created_at;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.chart_of_accounts a
                 WHERE a.id = NEW.account_id AND a.business_id = NEW.business_id) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: choose a category from these books';
  END IF;
  NEW.name := btrim(NEW.name);
  NEW.match_text := btrim(NEW.match_text);
  NEW.set_payee := NULLIF(btrim(NEW.set_payee), '');
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS check_bank_rule ON public.bank_rules;
CREATE TRIGGER check_bank_rule BEFORE INSERT OR UPDATE ON public.bank_rules
  FOR EACH ROW EXECUTE FUNCTION public.check_bank_rule();

CREATE OR REPLACE FUNCTION public.audit_bank_rule()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._audit(COALESCE(NEW.business_id, OLD.business_id),
    'bank_rule_' || lower(TG_OP), 'bank_rule', COALESCE(NEW.id, OLD.id),
    jsonb_build_object('before', CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
                       'after', CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END));
  RETURN COALESCE(NEW, OLD);
END;
$$;
DROP TRIGGER IF EXISTS audit_bank_rule ON public.bank_rules;
CREATE TRIGGER audit_bank_rule AFTER INSERT OR UPDATE OR DELETE ON public.bank_rules
  FOR EACH ROW EXECUTE FUNCTION public.audit_bank_rule();

ALTER TABLE public.bank_rules ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Members can view rules" ON public.bank_rules;
DROP POLICY IF EXISTS "Bookkeepers can add rules" ON public.bank_rules;
DROP POLICY IF EXISTS "Bookkeepers can update rules" ON public.bank_rules;
DROP POLICY IF EXISTS "Bookkeepers can delete rules" ON public.bank_rules;
CREATE POLICY "Members can view rules" ON public.bank_rules FOR SELECT TO authenticated
  USING (public.is_business_member(business_id));
CREATE POLICY "Bookkeepers can add rules" ON public.bank_rules FOR INSERT TO authenticated
  WITH CHECK (public.can_keep_books(business_id));
CREATE POLICY "Bookkeepers can update rules" ON public.bank_rules FOR UPDATE TO authenticated
  USING (public.can_keep_books(business_id)) WITH CHECK (public.can_keep_books(business_id));
CREATE POLICY "Bookkeepers can delete rules" ON public.bank_rules FOR DELETE TO authenticated
  USING (public.can_keep_books(business_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.bank_rules TO authenticated;

-- -----------------------------------------------------------------------------
-- 5. Suggestions
-- -----------------------------------------------------------------------------
-- Normalized payee used to learn from earlier approvals.
CREATE OR REPLACE FUNCTION public.bank_payee_key(p_payee TEXT, p_description TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT NULLIF(btrim(regexp_replace(lower(COALESCE(NULLIF(btrim(p_payee), ''), p_description, '')),
                                     '[^a-z]+', ' ', 'g')), '');
$$;

CREATE OR REPLACE FUNCTION public._rule_matches(r public.bank_rules, t public.client_statement_transactions)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT (r.direction = 'any' OR r.direction = t.direction)
     AND (r.amount_min IS NULL OR t.amount >= r.amount_min)
     AND (r.amount_max IS NULL OR t.amount <= r.amount_max)
     AND CASE r.match_type
           WHEN 'equals' THEN lower(btrim(CASE r.match_field WHEN 'payee' THEN COALESCE(t.payee, '') ELSE t.description END)) = lower(r.match_text)
           WHEN 'starts_with' THEN lower(CASE r.match_field WHEN 'payee' THEN COALESCE(t.payee, '') ELSE t.description END) LIKE replace(replace(replace(lower(r.match_text), '\', '\\'), '%', '\%'), '_', '\_') || '%'
           ELSE strpos(lower(CASE r.match_field WHEN 'payee' THEN COALESCE(t.payee, '') ELSE t.description END), lower(r.match_text)) > 0
         END;
$$;

-- Fills suggested_account_id for lines under review that a person hasn't
-- categorized: vendor rule (0.95), else the account used last time for the
-- same payee (0.80), else the old Schedule C category (0.60). Returns how
-- many lines got a new suggestion. Never posts.
CREATE OR REPLACE FUNCTION public._suggest_bank_lines(p_business_id UUID, p_line_ids UUID[] DEFAULT NULL)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  t public.client_statement_transactions;
  r public.bank_rules;
  v_account UUID;
  v_source TEXT;
  v_conf NUMERIC;
  v_payee TEXT;
  v_n INTEGER := 0;
BEGIN
  FOR t IN
    SELECT * FROM public.client_statement_transactions
    WHERE business_id = p_business_id AND status = 'for_review'
      AND COALESCE(suggestion_source, '') NOT IN ('manual', 'ai') AND split IS NULL
      AND (p_line_ids IS NULL OR id = ANY (p_line_ids))
    FOR UPDATE
  LOOP
    v_account := NULL; v_source := NULL; v_conf := NULL; v_payee := t.payee;

    SELECT * INTO r FROM public.bank_rules br
    WHERE br.business_id = p_business_id AND br.is_active AND public._rule_matches(br, t)
      AND br.account_id IS DISTINCT FROM t.bank_account_id
    ORDER BY br.priority DESC, br.created_at
    LIMIT 1;
    IF r.id IS NOT NULL THEN
      v_account := r.account_id; v_source := 'rule'; v_conf := 0.95;
      v_payee := COALESCE(r.set_payee, t.payee);
    END IF;

    IF v_account IS NULL THEN
      SELECT h.account_id INTO v_account
      FROM public.client_statement_transactions h
      JOIN public.chart_of_accounts a ON a.id = h.account_id AND a.is_active
      WHERE h.business_id = p_business_id AND h.status = 'approved' AND h.split IS NULL
        AND h.direction = t.direction
        AND public.bank_payee_key(h.payee, h.description) = public.bank_payee_key(t.payee, t.description)
        AND h.account_id IS DISTINCT FROM t.bank_account_id
      ORDER BY h.reviewed_at DESC NULLS LAST
      LIMIT 1;
      IF v_account IS NOT NULL THEN v_source := 'history'; v_conf := 0.80; END IF;
    END IF;

    IF v_account IS NULL THEN
      SELECT a.id INTO v_account
      FROM public.bank_category_map m
      JOIN public.chart_of_accounts a ON a.business_id = p_business_id AND a.is_active
        AND (a.account_number = m.account_number OR lower(a.name) = lower(m.account_name))
      WHERE m.category = t.category AND m.direction IN (t.direction, 'any')
      ORDER BY (m.direction = t.direction) DESC, (a.account_number = m.account_number) DESC
      LIMIT 1;
      IF v_account IS NOT NULL THEN v_source := 'category'; v_conf := 0.60; END IF;
    END IF;

    IF v_account IS DISTINCT FROM t.suggested_account_id OR v_payee IS DISTINCT FROM t.payee THEN
      UPDATE public.client_statement_transactions
      SET suggested_account_id = v_account, suggestion_source = v_source, suggestion_confidence = v_conf,
          payee = v_payee
      WHERE id = t.id;
      v_n := v_n + 1;
    END IF;
  END LOOP;
  RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION public.suggest_bank_lines(p_business_id UUID, p_line_ids UUID[] DEFAULT NULL)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;
  RETURN public._suggest_bank_lines(p_business_id, p_line_ids);
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Posting: approve, recategorize, unapprove, exclude, include, match
-- -----------------------------------------------------------------------------
-- The journal lines for a bank line: money out debits the category and
-- credits the bank; money in debits the bank and credits the category.
CREATE OR REPLACE FUNCTION public._bank_line_journal(t public.client_statement_transactions, p_account_id UUID, p_split JSONB)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_memo TEXT := left(COALESCE(NULLIF(btrim(t.payee), ''), t.description), 200);
  v_parts JSONB;
  v_lines JSONB;
BEGIN
  v_parts := COALESCE(p_split, jsonb_build_array(jsonb_build_object('account_id', p_account_id, 'amount', t.amount, 'memo', NULL)));
  SELECT jsonb_agg(CASE WHEN t.direction = 'out'
           THEN jsonb_build_object('account_id', p->>'account_id', 'debit', (p->>'amount')::numeric, 'credit', 0,
                                   'description', COALESCE(NULLIF(btrim(p->>'memo'), ''), v_memo))
           ELSE jsonb_build_object('account_id', p->>'account_id', 'debit', 0, 'credit', (p->>'amount')::numeric,
                                   'description', COALESCE(NULLIF(btrim(p->>'memo'), ''), v_memo))
         END)
    INTO v_lines FROM jsonb_array_elements(v_parts) p;
  RETURN v_lines || jsonb_build_array(CASE WHEN t.direction = 'out'
    THEN jsonb_build_object('account_id', t.bank_account_id, 'debit', 0, 'credit', t.amount, 'description', v_memo)
    ELSE jsonb_build_object('account_id', t.bank_account_id, 'debit', t.amount, 'credit', 0, 'description', v_memo)
  END);
END;
$$;

-- Locks one line and checks the caller may post in its books.
CREATE OR REPLACE FUNCTION public._lock_bank_line(p_line_id UUID)
RETURNS public.client_statement_transactions LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t public.client_statement_transactions;
BEGIN
  SELECT * INTO t FROM public.client_statement_transactions WHERE id = p_line_id FOR UPDATE;
  IF t.id IS NULL OR NOT public.can_access_client_books(t.client_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: bank line not found';
  END IF;
  IF t.business_id IS NULL THEN
    RAISE EXCEPTION 'NO_BOOKS: open this client''s books before reviewing their bank lines';
  END IF;
  IF NOT public.can_keep_books(t.business_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: you can view this client''s books but not post to them';
  END IF;
  RETURN t;
END;
$$;

-- Posts one line (already locked, status for_review). Internal.
CREATE OR REPLACE FUNCTION public._post_bank_line(t public.client_statement_transactions, p_account_id UUID, p_split JSONB, p_action TEXT)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_entry UUID;
  v_account UUID := CASE WHEN p_split IS NULL THEN p_account_id END;
BEGIN
  IF t.bank_account_id IS NULL THEN
    RAISE EXCEPTION 'NO_BANK_ACCOUNT: choose which bank account this line belongs to';
  END IF;
  IF p_split IS NULL AND p_account_id IS NULL THEN
    RAISE EXCEPTION 'NO_CATEGORY: choose a category';
  END IF;
  IF p_split IS NOT NULL THEN
    PERFORM public._check_bank_split(p_split, t.business_id, t.bank_account_id, t.amount);
  ELSE
    IF NOT EXISTS (SELECT 1 FROM public.chart_of_accounts a WHERE a.id = p_account_id AND a.business_id = t.business_id) THEN
      RAISE EXCEPTION 'INVALID_ACCOUNT: choose a category from this client''s books';
    END IF;
    IF p_account_id = t.bank_account_id THEN
      RAISE EXCEPTION 'INVALID_ACCOUNT: a line can''t be categorized to its own bank account';
    END IF;
  END IF;

  v_entry := public._post_entry(t.business_id, t.txn_date,
    left(COALESCE(NULLIF(btrim(t.payee), ''), t.description), 200), NULL,
    public._bank_line_journal(t, p_account_id, p_split), 'bank_line', t.id);

  UPDATE public.client_statement_transactions
  SET status = 'approved', account_id = v_account, split = p_split, journal_entry_id = v_entry,
      reviewed_by = auth.uid(), reviewed_at = now(), exclude_reason = NULL
  WHERE id = t.id;

  PERFORM public._audit(t.business_id, p_action, 'bank_line', t.id, jsonb_build_object(
    'journal_entry_id', v_entry, 'account_id', v_account, 'split', p_split, 'amount', t.amount,
    'direction', t.direction, 'suggested_account_id', t.suggested_account_id,
    'suggestion_source', t.suggestion_source, 'suggestion_confidence', t.suggestion_confidence));
  RETURN v_entry;
END;
$$;

-- Approves lines under review. Each line posts with, in order: p_account_id
-- (the category chosen for the whole batch), its split, or its suggested
-- category. p_bank_account_id fills lines that have no bank account yet.
-- Lines that can't be posted (no category, no bank account, not under review)
-- are skipped and reported; posting errors (closed period, inactive account)
-- stop the whole batch, so nothing is half done.
CREATE OR REPLACE FUNCTION public.approve_bank_lines(
  p_line_ids UUID[],
  p_account_id UUID DEFAULT NULL,
  p_bank_account_id UUID DEFAULT NULL
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id UUID;
  t public.client_statement_transactions;
  v_approved INTEGER := 0;
  v_skipped JSONB := '[]';
  v_account UUID;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_line_ids IS NULL OR cardinality(p_line_ids) = 0 THEN
    RETURN jsonb_build_object('approved', 0, 'skipped', v_skipped);
  END IF;
  IF cardinality(p_line_ids) > 1000 THEN
    RAISE EXCEPTION 'TOO_MANY: approve at most 1,000 lines at a time';
  END IF;

  -- Lock in a fixed order so two people approving overlapping batches can't deadlock.
  FOR v_id IN SELECT DISTINCT unnest(p_line_ids) ORDER BY 1 LOOP
    t := public._lock_bank_line(v_id);
    IF t.status <> 'for_review' THEN
      v_skipped := v_skipped || jsonb_build_object('id', v_id, 'reason', 'not under review (' || t.status || ')');
      CONTINUE;
    END IF;
    IF t.bank_account_id IS NULL AND p_bank_account_id IS NOT NULL THEN
      UPDATE public.client_statement_transactions SET bank_account_id = p_bank_account_id WHERE id = v_id
      RETURNING * INTO t;
    END IF;
    IF t.bank_account_id IS NULL THEN
      v_skipped := v_skipped || jsonb_build_object('id', v_id, 'reason', 'no bank account');
      CONTINUE;
    END IF;
    v_account := COALESCE(p_account_id, CASE WHEN t.split IS NULL THEN t.suggested_account_id END);
    IF v_account IS NULL AND t.split IS NULL THEN
      v_skipped := v_skipped || jsonb_build_object('id', v_id, 'reason', 'no category');
      CONTINUE;
    END IF;
    IF v_account IS NOT NULL AND v_account = t.bank_account_id THEN
      v_skipped := v_skipped || jsonb_build_object('id', v_id, 'reason', 'category is its own bank account');
      CONTINUE;
    END IF;
    PERFORM public._post_bank_line(t, v_account, CASE WHEN p_account_id IS NULL THEN t.split END, 'bank_line_approved');
    v_approved := v_approved + 1;
  END LOOP;
  RETURN jsonb_build_object('approved', v_approved, 'skipped', v_skipped);
END;
$$;

-- Changes the category of an approved line: voids its entry and posts a new
-- one, so the ledger keeps both. A reason is required.
CREATE OR REPLACE FUNCTION public.recategorize_bank_line(
  p_line_id UUID,
  p_account_id UUID,
  p_reason TEXT,
  p_split JSONB DEFAULT NULL
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  t public.client_statement_transactions;
  v_old_entry UUID;
  v_old_account UUID;
  v_old_split JSONB;
  v_entry UUID;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF NULLIF(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'REASON_REQUIRED: say why the category is changing';
  END IF;
  t := public._lock_bank_line(p_line_id);
  IF t.status <> 'approved' THEN
    RAISE EXCEPTION 'INVALID_STATUS: only approved lines can be recategorized';
  END IF;
  IF p_split IS NULL AND p_account_id IS NOT DISTINCT FROM t.account_id THEN
    RAISE EXCEPTION 'NO_CHANGE: the line already has that category';
  END IF;
  v_old_entry := t.journal_entry_id; v_old_account := t.account_id; v_old_split := t.split;

  PERFORM public._void_entry(v_old_entry, 'Recategorized: ' || btrim(p_reason));
  UPDATE public.client_statement_transactions
  SET status = 'for_review', journal_entry_id = NULL, account_id = NULL, split = NULL
  WHERE id = t.id RETURNING * INTO t;
  v_entry := public._post_bank_line(t, p_account_id, p_split, 'bank_line_recategorized');

  PERFORM public._audit(t.business_id, 'bank_line_category_changed', 'bank_line', t.id, jsonb_build_object(
    'reason', btrim(p_reason),
    'before', jsonb_build_object('account_id', v_old_account, 'split', v_old_split, 'journal_entry_id', v_old_entry),
    'after', jsonb_build_object('account_id', CASE WHEN p_split IS NULL THEN p_account_id END, 'split', p_split,
                                'journal_entry_id', v_entry)));
  RETURN v_entry;
END;
$$;

-- Takes an approved or matched line out of the books and back to review.
-- Approved: its entry is voided (reason required). Matched: the link is
-- removed; the matched entry belongs to something else and stays.
CREATE OR REPLACE FUNCTION public.unapprove_bank_line(p_line_id UUID, p_reason TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  t public.client_statement_transactions;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF NULLIF(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'REASON_REQUIRED: say why this line is coming out of the books';
  END IF;
  t := public._lock_bank_line(p_line_id);
  IF t.status NOT IN ('approved', 'matched') THEN
    RAISE EXCEPTION 'INVALID_STATUS: only approved or matched lines can be unapproved';
  END IF;
  IF t.status = 'approved' THEN
    PERFORM public._void_entry(t.journal_entry_id, 'Unapproved: ' || btrim(p_reason));
  END IF;
  UPDATE public.client_statement_transactions
  SET status = 'for_review', journal_entry_id = NULL, account_id = NULL,
      -- Keep what was chosen as the suggestion, so re-approving is one click.
      suggested_account_id = COALESCE(t.account_id, suggested_account_id),
      suggestion_source = CASE WHEN t.account_id IS NOT NULL THEN 'manual' ELSE suggestion_source END,
      suggestion_confidence = CASE WHEN t.account_id IS NOT NULL THEN 1 ELSE suggestion_confidence END,
      reviewed_by = NULL, reviewed_at = NULL
  WHERE id = t.id;
  PERFORM public._audit(t.business_id, CASE t.status WHEN 'approved' THEN 'bank_line_unapproved' ELSE 'bank_line_unmatched' END,
    'bank_line', t.id, jsonb_build_object('reason', btrim(p_reason), 'journal_entry_id', t.journal_entry_id,
                                          'account_id', t.account_id, 'split', t.split));
END;
$$;

-- Excludes lines under review (duplicates, personal lines not kept in these
-- books). Nothing is posted.
CREATE OR REPLACE FUNCTION public.exclude_bank_lines(p_line_ids UUID[], p_reason TEXT)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id UUID;
  t public.client_statement_transactions;
  v_n INTEGER := 0;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF length(COALESCE(p_reason, '')) > 500 THEN RAISE EXCEPTION 'INVALID_REASON: at most 500 characters'; END IF;
  FOR v_id IN SELECT DISTINCT unnest(p_line_ids) ORDER BY 1 LOOP
    t := public._lock_bank_line(v_id);
    IF t.status <> 'for_review' THEN CONTINUE; END IF;
    UPDATE public.client_statement_transactions
    SET status = 'excluded', exclude_reason = NULLIF(btrim(p_reason), ''), reviewed_by = auth.uid(), reviewed_at = now()
    WHERE id = v_id;
    PERFORM public._audit(t.business_id, 'bank_line_excluded', 'bank_line', v_id,
                          jsonb_build_object('reason', NULLIF(btrim(p_reason), '')));
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION public.include_bank_lines(p_line_ids UUID[])
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id UUID;
  t public.client_statement_transactions;
  v_n INTEGER := 0;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  FOR v_id IN SELECT DISTINCT unnest(p_line_ids) ORDER BY 1 LOOP
    t := public._lock_bank_line(v_id);
    IF t.status <> 'excluded' THEN CONTINUE; END IF;
    UPDATE public.client_statement_transactions
    SET status = 'for_review', exclude_reason = NULL, reviewed_by = NULL, reviewed_at = NULL
    WHERE id = v_id;
    PERFORM public._audit(t.business_id, 'bank_line_included', 'bank_line', v_id, '{}'::jsonb);
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- Entries already in the books that a line could be matched to: posted, in
-- the same books, moving the same amount through the line's bank account in
-- the same direction, within p_days of the line's date, not already matched
-- and not posted from another line of the same bank account. (The other side
-- of a transfer, posted from the other account's line, is a candidate.)
CREATE OR REPLACE FUNCTION public.bank_line_match_candidates(p_line_id UUID, p_days INTEGER DEFAULT 10)
RETURNS TABLE (journal_entry_id UUID, entry_number TEXT, entry_date DATE, memo TEXT, reference TEXT,
               source_type TEXT, amount NUMERIC, day_gap INTEGER)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE t public.client_statement_transactions;
BEGIN
  SELECT * INTO t FROM public.client_statement_transactions WHERE id = p_line_id;
  IF t.id IS NULL OR NOT public.can_access_client_books(t.client_id) OR t.business_id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: bank line not found';
  END IF;
  IF t.bank_account_id IS NULL THEN RETURN; END IF;
  RETURN QUERY
  SELECT e.id, e.entry_number, e.entry_date, e.description, e.reference, e.source_type,
         t.amount, abs(e.entry_date - t.txn_date)::int
  FROM public.journal_entries e
  WHERE e.business_id = t.business_id AND e.status = 'posted'
    AND e.reverses_entry_id IS NULL
    -- An entry posted from a line of this same bank account is that line's, not a match.
    AND NOT EXISTS (SELECT 1 FROM public.client_statement_transactions s
                    WHERE s.journal_entry_id = e.id AND s.status = 'approved' AND s.bank_account_id = t.bank_account_id)
    AND abs(e.entry_date - t.txn_date) <= LEAST(GREATEST(COALESCE(p_days, 10), 0), 60)
    AND EXISTS (SELECT 1 FROM public.journal_entry_lines l
                WHERE l.journal_entry_id = e.id AND l.account_id = t.bank_account_id
                  AND CASE WHEN t.direction = 'in' THEN l.debit ELSE l.credit END = t.amount)
    AND NOT EXISTS (SELECT 1 FROM public.client_statement_transactions m
                    WHERE m.journal_entry_id = e.id AND m.status = 'matched')
  ORDER BY abs(e.entry_date - t.txn_date), e.entry_date DESC
  LIMIT 20;
END;
$$;

-- Matches a line to an entry already in the books instead of posting it a
-- second time (e.g. a transfer already recorded from the other account, or a
-- journal entry entered by hand).
CREATE OR REPLACE FUNCTION public.match_bank_line(p_line_id UUID, p_journal_entry_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t public.client_statement_transactions;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  t := public._lock_bank_line(p_line_id);
  IF t.status <> 'for_review' THEN
    RAISE EXCEPTION 'INVALID_STATUS: only lines under review can be matched';
  END IF;
  IF t.bank_account_id IS NULL THEN
    RAISE EXCEPTION 'NO_BANK_ACCOUNT: choose which bank account this line belongs to';
  END IF;
  PERFORM 1 FROM public.journal_entries WHERE id = p_journal_entry_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.bank_line_match_candidates(p_line_id, 60) c
                 WHERE c.journal_entry_id = p_journal_entry_id) THEN
    RAISE EXCEPTION 'NO_MATCH: that entry doesn''t move this amount through this bank account, or is already matched';
  END IF;
  UPDATE public.client_statement_transactions
  SET status = 'matched', journal_entry_id = p_journal_entry_id, account_id = NULL,
      reviewed_by = auth.uid(), reviewed_at = now()
  WHERE id = t.id;
  PERFORM public._audit(t.business_id, 'bank_line_matched', 'bank_line', t.id,
                        jsonb_build_object('journal_entry_id', p_journal_entry_id, 'amount', t.amount));
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. Reading: summary and history
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bank_lines_summary(p_business_id UUID, p_from DATE DEFAULT NULL, p_to DATE DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v JSONB;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;
  WITH l AS (
    SELECT * FROM public.client_statement_transactions
    WHERE business_id = p_business_id
      AND (p_from IS NULL OR txn_date >= p_from) AND (p_to IS NULL OR txn_date <= p_to)
  )
  SELECT jsonb_build_object(
    'count', (SELECT count(*) FROM l),
    'money_in', (SELECT COALESCE(sum(amount), 0) FROM l WHERE direction = 'in' AND status <> 'excluded'),
    'money_out', (SELECT COALESCE(sum(amount), 0) FROM l WHERE direction = 'out' AND status <> 'excluded'),
    'by_status', (SELECT COALESCE(jsonb_object_agg(status, n), '{}') FROM (SELECT status, count(*) n FROM l GROUP BY status) s),
    'for_review_with_suggestion', (SELECT count(*) FROM l WHERE status = 'for_review' AND (suggested_account_id IS NOT NULL OR split IS NOT NULL)),
    'for_review_without_bank_account', (SELECT count(*) FROM l WHERE status = 'for_review' AND bank_account_id IS NULL),
    'by_bank_account', (SELECT COALESCE(jsonb_agg(x ORDER BY x->>'name'), '[]') FROM (
        SELECT jsonb_build_object('account_id', l.bank_account_id, 'name', COALESCE(a.name, 'No bank account'),
               'count', count(*), 'for_review', count(*) FILTER (WHERE l.status = 'for_review'),
               'last_date', max(l.txn_date)) x
        FROM l LEFT JOIN public.chart_of_accounts a ON a.id = l.bank_account_id
        GROUP BY l.bank_account_id, a.name) q)
  ) INTO v;
  RETURN v;
END;
$$;

-- Who did what to a line, newest first.
CREATE OR REPLACE FUNCTION public.bank_line_history(p_line_id UUID)
RETURNS TABLE (created_at TIMESTAMPTZ, action TEXT, user_name TEXT, details JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE t public.client_statement_transactions;
BEGIN
  SELECT * INTO t FROM public.client_statement_transactions WHERE id = p_line_id;
  IF t.id IS NULL OR NOT public.can_access_client_books(t.client_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: bank line not found';
  END IF;
  RETURN QUERY
  SELECT a.created_at, a.action,
         COALESCE(NULLIF(btrim(p.full_name), ''), p.email, 'System'), a.details
  FROM public.audit_logs a
  LEFT JOIN public.profiles p ON p.id = a.user_id
  WHERE a.entity_type = 'bank_line' AND a.entity_id = p_line_id
  ORDER BY a.created_at DESC
  LIMIT 200;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. Grants
-- -----------------------------------------------------------------------------
-- Called by the caller-run triggers, so signed-in users may execute them;
-- each only answers about one id it is given.
REVOKE ALL ON FUNCTION public._check_bank_split(JSONB, UUID, UUID, NUMERIC) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._client_books_id(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._client_exists(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._account_in_books(UUID, UUID, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._audit_bank_line_edit(UUID, UUID, JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._check_bank_split(JSONB, UUID, UUID, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public._client_books_id(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public._client_exists(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public._account_in_books(UUID, UUID, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public._audit_bank_line_edit(UUID, UUID, JSONB, JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.release_matched_bank_lines() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attach_client_lines_to_books() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_bank_rule() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.audit_bank_rule() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._bank_line_journal(public.client_statement_transactions, UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._lock_bank_line(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._suggest_bank_lines(UUID, UUID[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._rule_matches(public.bank_rules, public.client_statement_transactions) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._post_bank_line(public.client_statement_transactions, UUID, JSONB, TEXT) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.suggest_bank_lines(UUID, UUID[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.approve_bank_lines(UUID[], UUID, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.recategorize_bank_line(UUID, UUID, TEXT, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.unapprove_bank_line(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.exclude_bank_lines(UUID[], TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.include_bank_lines(UUID[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.bank_line_match_candidates(UUID, INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.match_bank_line(UUID, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.bank_lines_summary(UUID, DATE, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.bank_line_history(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.suggest_bank_lines(UUID, UUID[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.approve_bank_lines(UUID[], UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.recategorize_bank_line(UUID, UUID, TEXT, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.unapprove_bank_line(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.exclude_bank_lines(UUID[], TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.include_bank_lines(UUID[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.bank_line_match_candidates(UUID, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.match_bank_line(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.bank_lines_summary(UUID, DATE, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.bank_line_history(UUID) TO authenticated;

-- Suggestions for lines already in client books (only fills suggestions).
DO $$
DECLARE b RECORD;
BEGIN
  FOR b IN SELECT DISTINCT business_id FROM public.client_statement_transactions
           WHERE business_id IS NOT NULL AND status = 'for_review' LOOP
    PERFORM public._suggest_bank_lines(b.business_id);
  END LOOP;
END $$;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM public.client_statement_transactions)                               AS bank_lines,
  (SELECT count(*) FROM public.client_statement_transactions WHERE status = 'for_review')   AS for_review,
  (SELECT count(*) FROM public.client_statement_transactions WHERE business_id IS NOT NULL) AS in_client_books,
  (SELECT count(*) FROM public.journal_entries WHERE source_type = 'bank_line')             AS posted_from_bank_lines,
  (SELECT count(*) FROM public.bank_category_map)                                           AS category_map_rows,
  (SELECT count(*) FROM public.coa_template_accounts)                                       AS template_accounts;
