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
