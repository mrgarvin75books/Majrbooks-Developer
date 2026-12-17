-- =============================================================================
-- ONE-TIME INSTALL for production: accounting step C (financial reports).
-- Paste the whole file into the SQL Editor and run it once, after
-- 2026-12-18_bank_line_posting.sql. Same content as
-- supabase/migrations/20261219100000_ledger_reports.sql, in one transaction:
-- if anything fails, nothing is saved. It adds functions only and changes no
-- data. The check at the end should show report_functions = 7; any books it
-- counts as unbalanced hold old (legacy) entries that don't balance, which
-- the reports will show as a validation error.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Accounting modules, step C: financial reports read the ledger
--
-- Every report here is computed from public.ledger_lines (posted entries and
-- voided entries with their mirror entries), so a report for a past period
-- never changes when something is voided later. Nothing is stored: reports
-- are calculated when asked for.
--
--   report_profit_loss     P&L, one column per period (comparisons, months)
--   report_balance_sheet   one column per as-of date; retained earnings and
--                          current year earnings are calculated; an
--                          out-of-balance row is always returned
--   report_cash_flow       direct method from cash-account movements, with
--                          beginning + net change = ending checked against
--                          the ledger
--   report_trial_balance   debit / credit balance of every account
--   report_general_ledger  every line per account with a running balance
--   report_context         firm, client and books names for report headers
--   report_basis_notes     what the cash-basis footnote has to say
--
-- Basis: 'accrual' reads the ledger as posted. 'cash' converts at report time:
--   * invoice entries are left out;
--   * each customer payment recognises the paid invoice's income and sales
--     tax lines in proportion to the amount paid, on the payment date (in
--     place of the Accounts Receivable line);
--   * everything else is reported as posted (bank-line postings already are
--     cash). Manual entries that touch Accounts Receivable / Payable are kept
--     as posted, and report_basis_notes counts them for a footnote.
-- Leaving out basis uses the books' accounting method.
--
-- Access: anyone who can see the books (is_business_member: firm staff with
-- bookkeeping access, employees only for their assigned clients). Other
-- firms get NOT_FOUND.
--
-- Needs 20261217100000_client_books.sql. Adds functions only; changes no data.
-- =============================================================================

DO $$
BEGIN
  IF to_regclass('public.coa_report_groups') IS NULL
     OR to_regprocedure('public.default_cash_flow_activity(text,text,boolean)') IS NULL
     OR to_regclass('public.ledger_lines') IS NULL THEN
    RAISE EXCEPTION 'ledger_reports: install 20261217100000_client_books.sql first'
      USING HINT = 'Nothing was changed.';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Internal helpers
-- -----------------------------------------------------------------------------

-- Access check and basis: returns 'cash' or 'accrual'.
CREATE OR REPLACE FUNCTION public._report_basis(p_business_id UUID, p_basis TEXT)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_method TEXT;
BEGIN
  IF auth.uid() IS NULL OR p_business_id IS NULL OR NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;
  IF p_basis IS NOT NULL AND p_basis NOT IN ('cash', 'accrual') THEN
    RAISE EXCEPTION 'INVALID_BASIS: basis must be cash or accrual';
  END IF;
  SELECT accounting_method INTO v_method FROM public.businesses WHERE id = p_business_id;
  RETURN COALESCE(p_basis, v_method, 'accrual');
END;
$$;

-- Report periods: same number of start and end dates, each start <= end.
CREATE OR REPLACE FUNCTION public._report_check_periods(p_from DATE[], p_to DATE[])
RETURNS void LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_to IS NULL OR cardinality(p_to) = 0 THEN
    RAISE EXCEPTION 'INVALID_PERIOD: give at least one period';
  END IF;
  IF cardinality(p_to) > 36 THEN
    RAISE EXCEPTION 'INVALID_PERIOD: at most 36 columns';
  END IF;
  IF p_from IS NOT NULL AND cardinality(p_from) <> cardinality(p_to) THEN
    RAISE EXCEPTION 'INVALID_PERIOD: every period needs a start and an end date';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_to) t WHERE t IS NULL)
     OR (p_from IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(p_from, p_to) x(f, t) WHERE f IS NULL OR f > t)) THEN
    RAISE EXCEPTION 'INVALID_PERIOD: a period starts after it ends or has no date';
  END IF;
END;
$$;

-- First day of the fiscal year that contains p_date.
CREATE OR REPLACE FUNCTION public._fiscal_year_start(p_business_id UUID, p_date DATE)
RETURNS DATE LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT make_date(
           extract(year FROM p_date)::int
             - CASE WHEN extract(month FROM p_date)::int < COALESCE(b.fiscal_year_start_month, 1) THEN 1 ELSE 0 END,
           COALESCE(b.fiscal_year_start_month, 1), 1)
  FROM public.businesses b WHERE b.id = p_business_id;
$$;

-- Accounts of the books with the report line each rolls into. Accounts
-- without a report line fall back on their class; accounts without a class
-- are 'unclassified' (they surface as a Balance Sheet validation error).
CREATE OR REPLACE FUNCTION public._report_accounts(p_business_id UUID)
RETURNS TABLE (id UUID, account_number TEXT, name TEXT, account_class TEXT, system_key TEXT,
               report_group TEXT, group_label TEXT, group_sort INTEGER, section TEXT, statement TEXT,
               cash_flow_activity TEXT, is_cash BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH a AS (
    SELECT c.id, c.account_number, c.name, c.account_class, c.system_key, c.is_bank_account, c.cash_flow_activity,
           COALESCE(c.report_group, CASE c.account_class
             WHEN 'income' THEN 'income.other'
             WHEN 'cogs' THEN 'cogs.other'
             WHEN 'expense' THEN 'expense.other'
             WHEN 'asset' THEN CASE WHEN c.is_bank_account THEN 'asset.cash' ELSE 'asset.other' END
             WHEN 'liability' THEN CASE WHEN c.is_bank_account THEN 'liability.credit_card' ELSE 'liability.other' END
             WHEN 'equity' THEN 'equity.owner'
           END) AS grp
    FROM public.chart_of_accounts c
    WHERE c.business_id = p_business_id
  )
  SELECT a.id, a.account_number, a.name, a.account_class, a.system_key,
         a.grp, COALESCE(g.label, 'Unclassified'), COALESCE(g.sort, 9000),
         COALESCE(g.section, 'unclassified'), COALESCE(g.statement, 'bs'),
         COALESCE(a.cash_flow_activity, public.default_cash_flow_activity(a.account_class, a.grp, a.is_bank_account)),
         COALESCE(a.cash_flow_activity, public.default_cash_flow_activity(a.account_class, a.grp, a.is_bank_account)) = 'cash'
  FROM a LEFT JOIN public.coa_report_groups g ON g.key = a.grp;
$$;

-- The ledger lines a report reads, on the basis asked for. p_from NULL means
-- from the beginning. Lines produced by the cash-basis conversion carry the
-- payment entry's id, number and date, and converted = true.
CREATE OR REPLACE FUNCTION public._report_lines(p_business_id UUID, p_from DATE, p_to DATE, p_basis TEXT)
RETURNS TABLE (entry_id UUID, entry_number TEXT, entry_date DATE, memo TEXT, reference TEXT,
               source_type TEXT, source_id UUID, line_no INTEGER, account_id UUID, description TEXT,
               debit NUMERIC, credit NUMERIC, converted BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH base AS (
    SELECT l.*
    FROM public.ledger_lines l
    WHERE l.business_id = p_business_id
      AND l.entry_date <= p_to
      AND (p_from IS NULL OR l.entry_date >= p_from)
  ),
  arap AS (
    SELECT a.id FROM public.chart_of_accounts a
    WHERE a.business_id = p_business_id
      AND (a.report_group IN ('asset.receivable', 'liability.payable')
           OR a.system_key IN ('accounts_receivable', 'accounts_payable'))
  ),
  kept AS (
    SELECT b.entry_id, b.entry_number, b.entry_date, b.memo, b.reference, b.source_type, b.source_id,
           b.line_no, b.account_id, b.description, b.debit, b.credit, false AS converted
    FROM base b
    WHERE p_basis IS DISTINCT FROM 'cash'
       OR (b.source_type IS DISTINCT FROM 'invoice'
           AND NOT (b.source_type = 'payment' AND b.account_id IN (SELECT id FROM arap)))
  ),
  -- Cash basis: the Accounts Receivable side of each payment (and of a
  -- payment's void mirror), with the invoice entry it pays.
  pay AS (
    SELECT b.line_id, b.entry_id, b.entry_number, b.entry_date, b.memo, b.reference, b.source_type,
           b.source_id, b.line_no, b.account_id, b.description, b.debit, b.credit,
           b.debit - b.credit AS net,
           COALESCE(
             (SELECT je.id
              FROM public.invoice_payments ip
              JOIN public.journal_entries je ON je.source_type = 'invoice' AND je.source_id = ip.invoice_id
              WHERE ip.id = b.source_id AND je.business_id = p_business_id
                AND je.reverses_entry_id IS NULL AND je.status IN ('posted', 'voided')
              ORDER BY (je.status = 'posted') DESC, je.created_at DESC LIMIT 1),
             -- The payment row is gone (deleted payment or invoice): find the
             -- invoice entry by the invoice number the payment entry carries.
             (SELECT je.id
              FROM public.journal_entries je
              WHERE je.business_id = p_business_id AND je.source_type = 'invoice'
                AND je.reference = b.reference
                AND je.reverses_entry_id IS NULL AND je.status IN ('posted', 'voided')
              ORDER BY (je.status = 'posted') DESC, je.created_at DESC LIMIT 1)
           ) AS invoice_entry_id
    FROM base b
    WHERE p_basis = 'cash' AND b.source_type = 'payment' AND b.account_id IN (SELECT id FROM arap)
  ),
  inv AS (
    SELECT p.line_id, p.net, il.account_id, il.description, il.debit - il.credit AS m,
           sum(il.debit - il.credit) OVER (PARTITION BY p.line_id) AS total_m,
           row_number() OVER (PARTITION BY p.line_id
                              ORDER BY abs(il.debit - il.credit) DESC, il.line_no NULLS LAST, il.id) AS rn
    FROM pay p
    JOIN public.journal_entry_lines il ON il.journal_entry_id = p.invoice_entry_id
    WHERE il.account_id NOT IN (SELECT id FROM arap)
  ),
  alloc AS (
    SELECT i.line_id, i.account_id, i.description, i.rn,
           round(i.net * i.m / i.total_m, 2) AS amt,
           i.net - sum(round(i.net * i.m / i.total_m, 2)) OVER (PARTITION BY i.line_id) AS residual
    FROM inv i
    WHERE i.total_m <> 0
  ),
  converted AS (
    SELECT p.entry_id, p.entry_number, p.entry_date, p.memo, p.reference, p.source_type, p.source_id,
           p.line_no, a.account_id, COALESCE(a.description, p.description) AS description,
           GREATEST(a.amt + CASE WHEN a.rn = 1 THEN a.residual ELSE 0 END, 0) AS debit,
           GREATEST(-(a.amt + CASE WHEN a.rn = 1 THEN a.residual ELSE 0 END), 0) AS credit,
           true AS converted
    FROM pay p JOIN alloc a ON a.line_id = p.line_id
  ),
  -- No invoice entry to follow: the payment is income in full.
  fallback AS (
    SELECT p.entry_id, p.entry_number, p.entry_date, p.memo, p.reference, p.source_type, p.source_id,
           p.line_no,
           COALESCE((SELECT c.id FROM public.chart_of_accounts c
                     WHERE c.business_id = p_business_id AND c.system_key IN ('sales', 'uncategorized_income')
                     ORDER BY (c.system_key = 'sales') DESC LIMIT 1), p.account_id) AS account_id,
           p.description, p.debit, p.credit, true AS converted
    FROM pay p
    WHERE NOT EXISTS (SELECT 1 FROM alloc a WHERE a.line_id = p.line_id)
  )
  SELECT * FROM kept
  UNION ALL
  SELECT * FROM converted WHERE debit <> 0 OR credit <> 0
  UNION ALL
  SELECT * FROM fallback;
$$;

-- -----------------------------------------------------------------------------
-- 2. Report header and footnotes
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.report_context(p_business_id UUID)
RETURNS TABLE (business_id UUID, books_name TEXT, firm_name TEXT, client_id UUID, client_name TEXT,
               accounting_method TEXT, fiscal_year_start_month INTEGER, lock_date DATE)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._report_basis(p_business_id, NULL);
  RETURN QUERY
  SELECT b.id, b.name,
         COALESCE(NULLIF(trim(p.business_name), ''), NULLIF(trim(p.full_name), ''), b.name),
         b.client_id,
         CASE WHEN b.client_id IS NOT NULL THEN COALESCE(NULLIF(trim(c.business_name), ''), c.client_name) END,
         b.accounting_method, b.fiscal_year_start_month::int, b.lock_date
  FROM public.businesses b
  LEFT JOIN public.profiles p ON p.id = b.owner_user_id
  LEFT JOIN public.clients c ON c.id = b.client_id
  WHERE b.id = p_business_id;
END;
$$;

-- What a cash-basis report should footnote for the period: entries that touch
-- Accounts Receivable / Payable and were kept as posted, and payments whose
-- invoice could not be found (recognised in full as income).
CREATE OR REPLACE FUNCTION public.report_basis_notes(p_business_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (arap_entries_as_posted INTEGER, payments_without_invoice INTEGER)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._report_basis(p_business_id, NULL);
  RETURN QUERY
  WITH arap AS (
    SELECT a.id FROM public.chart_of_accounts a
    WHERE a.business_id = p_business_id
      AND (a.report_group IN ('asset.receivable', 'liability.payable')
           OR a.system_key IN ('accounts_receivable', 'accounts_payable'))
  )
  SELECT
    (SELECT count(DISTINCT l.entry_id)::int FROM public.ledger_lines l
     WHERE l.business_id = p_business_id AND l.entry_date <= p_to AND (p_from IS NULL OR l.entry_date >= p_from)
       AND l.account_id IN (SELECT id FROM arap)
       AND l.source_type IS DISTINCT FROM 'invoice' AND l.source_type IS DISTINCT FROM 'payment'),
    (SELECT count(DISTINCT l.entry_id)::int FROM public.ledger_lines l
     WHERE l.business_id = p_business_id AND l.entry_date <= p_to AND (p_from IS NULL OR l.entry_date >= p_from)
       AND l.source_type = 'payment'
       AND NOT EXISTS (
         SELECT 1 FROM public.journal_entries je
         WHERE je.business_id = p_business_id AND je.source_type = 'invoice'
           AND je.reverses_entry_id IS NULL AND je.status IN ('posted', 'voided')
           AND (je.reference = l.reference
                OR je.source_id IN (SELECT ip.invoice_id FROM public.invoice_payments ip WHERE ip.id = l.source_id))));
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Profit and Loss
--    One column per period. Amounts are positive for normal activity: income
--    is credit - debit, cost of goods sold and expenses are debit - credit.
--    Only accounts with activity in at least one column are returned, with a
--    row (possibly 0) for every column.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.report_profit_loss(
  p_business_id UUID, p_from DATE[], p_to DATE[], p_basis TEXT DEFAULT NULL)
RETURNS TABLE (col INTEGER, section TEXT, report_group TEXT, group_label TEXT, group_sort INTEGER,
               account_id UUID, account_number TEXT, account_name TEXT, amount NUMERIC)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  v_basis TEXT := public._report_basis(p_business_id, p_basis);
BEGIN
  PERFORM public._report_check_periods(p_from, p_to);
  IF p_from IS NULL THEN
    RAISE EXCEPTION 'INVALID_PERIOD: every period needs a start and an end date';
  END IF;
  RETURN QUERY
  WITH cols AS (
    SELECT c.f, c.t, c.n::int AS n FROM unnest(p_from, p_to) WITH ORDINALITY AS c(f, t, n)
  ),
  accts AS (
    SELECT * FROM public._report_accounts(p_business_id) a WHERE a.account_class IN ('income', 'cogs', 'expense')
  ),
  amounts AS (
    SELECT c.n, r.account_id, sum(r.credit - r.debit) AS cr
    FROM cols c CROSS JOIN LATERAL public._report_lines(p_business_id, c.f, c.t, v_basis) r
    WHERE r.account_id IN (SELECT id FROM accts)
    GROUP BY c.n, r.account_id
  ),
  active AS (SELECT DISTINCT account_id FROM amounts WHERE cr <> 0)
  SELECT c.n, a.section, a.report_group, a.group_label, a.group_sort, a.id, a.account_number, a.name,
         CASE WHEN a.account_class = 'income' THEN COALESCE(am.cr, 0) ELSE -COALESCE(am.cr, 0) END
  FROM cols c
  CROSS JOIN accts a
  JOIN active x ON x.account_id = a.id
  LEFT JOIN amounts am ON am.n = c.n AND am.account_id = a.id
  ORDER BY a.group_sort, a.account_number NULLS LAST, a.name, c.n;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Balance Sheet
--    One column per as-of date. Assets are debit - credit; liabilities and
--    equity are credit - debit. Calculated rows (account_id NULL):
--      equity.retained_earnings / 'prior_earnings': net income of every
--        fiscal year before the one the date falls in
--      equity.current_year_earnings: net income from the fiscal year start
--      check.out_of_balance: assets - liabilities - equity (must be 0)
--    Accounts without a class come back in section 'unclassified' (debit -
--    credit) and are not in any total, so they show up as out of balance.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.report_balance_sheet(
  p_business_id UUID, p_as_of DATE[], p_basis TEXT DEFAULT NULL)
RETURNS TABLE (col INTEGER, section TEXT, report_group TEXT, group_label TEXT, group_sort INTEGER,
               account_id UUID, account_number TEXT, account_name TEXT, amount NUMERIC, kind TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  v_basis TEXT := public._report_basis(p_business_id, p_basis);
BEGIN
  PERFORM public._report_check_periods(NULL, p_as_of);
  RETURN QUERY
  WITH cols AS (
    SELECT c.t, c.n::int AS n, public._fiscal_year_start(p_business_id, c.t) AS fy
    FROM unnest(p_as_of) WITH ORDINALITY AS c(t, n)
  ),
  accts AS (SELECT * FROM public._report_accounts(p_business_id)),
  lines AS (
    SELECT c.n, c.fy, r.entry_date, r.account_id, r.debit, r.credit
    FROM cols c CROSS JOIN LATERAL public._report_lines(p_business_id, NULL, c.t, v_basis) r
  ),
  bal AS (
    SELECT l.n, l.account_id, sum(l.debit - l.credit) AS dr
    FROM lines l JOIN accts a ON a.id = l.account_id
    WHERE a.account_class IS NULL OR a.account_class IN ('asset', 'liability', 'equity')
    GROUP BY l.n, l.account_id
  ),
  earnings AS (
    SELECT c.n,
           COALESCE(sum(l.credit - l.debit) FILTER (WHERE l.entry_date < c.fy), 0) AS prior,
           COALESCE(sum(l.credit - l.debit) FILTER (WHERE l.entry_date >= c.fy), 0) AS current
    FROM cols c
    LEFT JOIN (lines l JOIN accts a ON a.id = l.account_id AND a.account_class IN ('income', 'cogs', 'expense'))
      ON l.n = c.n
    GROUP BY c.n
  ),
  active AS (SELECT DISTINCT account_id FROM bal WHERE dr <> 0),
  account_rows AS (
    SELECT c.n, a.section, a.report_group, a.group_label, a.group_sort, a.id, a.account_number, a.name,
           CASE WHEN a.account_class IN ('liability', 'equity') THEN -COALESCE(b.dr, 0) ELSE COALESCE(b.dr, 0) END AS amount,
           a.account_class
    FROM cols c
    CROSS JOIN accts a
    JOIN active x ON x.account_id = a.id
    LEFT JOIN bal b ON b.n = c.n AND b.account_id = a.id
  ),
  computed AS (
    SELECT e.n, 'equity'::text AS section, 'equity.retained_earnings'::text AS report_group,
           'Retained Earnings'::text AS group_label, 640 AS group_sort,
           'Net income from prior years'::text AS name, e.prior AS amount
    FROM earnings e
    UNION ALL
    SELECT e.n, 'equity', 'equity.current_year_earnings', 'Current Year Earnings', 650,
           'Current year earnings', e.current
    FROM earnings e
  ),
  totals AS (
    SELECT c.n,
           COALESCE((SELECT sum(r.amount) FROM account_rows r WHERE r.n = c.n AND r.account_class = 'asset'), 0)
         - COALESCE((SELECT sum(r.amount) FROM account_rows r WHERE r.n = c.n AND r.account_class IN ('liability', 'equity')), 0)
         - COALESCE((SELECT sum(x.amount) FROM computed x WHERE x.n = c.n), 0) AS out_of_balance
    FROM cols c
  )
  SELECT r.n, r.section, r.report_group, r.group_label, r.group_sort, r.id, r.account_number, r.name, r.amount, 'account'::text
  FROM account_rows r
  UNION ALL
  SELECT x.n, x.section, x.report_group, x.group_label, x.group_sort, NULL::uuid, NULL::text, x.name, x.amount, 'computed'
  FROM computed x
  UNION ALL
  SELECT t.n, 'check', 'check.out_of_balance', 'Out of balance', 9999, NULL::uuid, NULL::text,
         'Assets - (Liabilities + Equity)', t.out_of_balance, 'check'
  FROM totals t
  ORDER BY 5, 7 NULLS LAST, 8, 1;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Cash Flow (direct method)
--    Cash accounts are those with cash_flow_activity 'cash'. For every entry
--    that moves cash, each of its other lines is the cash it explains
--    (credit - debit), filed under a line by that account. Cash-to-cash
--    transfers explain nothing and drop out. Every line key comes back for
--    every column, 0 when nothing moved.
--    Section 'summary': beginning, net_change, ending (beginning + net
--    change), ledger_ending (balance of the cash accounts in the ledger) and
--    difference (ledger_ending - ending, 0 when the statement reconciles).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._cash_flow_line(p_section TEXT, p_group TEXT, p_class TEXT, p_system_key TEXT,
                                                  p_activity TEXT, p_amount NUMERIC)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_activity = 'investing' THEN
      CASE WHEN p_group = 'asset.fixed' THEN CASE WHEN p_amount < 0 THEN 'investing.equipment_purchases' ELSE 'investing.asset_sales' END
           ELSE 'investing.other' END
    WHEN p_activity = 'financing' THEN
      CASE WHEN p_class = 'equity' THEN CASE WHEN p_amount < 0 THEN 'financing.owner_distributions' ELSE 'financing.owner_contributions' END
           WHEN p_class = 'liability' THEN CASE WHEN p_amount < 0 THEN 'financing.loan_repayments' ELSE 'financing.loan_proceeds' END
           ELSE 'financing.other' END
    WHEN p_section = 'income' OR p_group = 'asset.receivable' OR p_system_key = 'undeposited_funds' THEN 'operating.customers'
    WHEN p_group IN ('expense.wages', 'cogs.direct_labor') THEN 'operating.employees'
    WHEN p_section IN ('cogs', 'expense')
      OR p_group IN ('liability.payable', 'liability.credit_card', 'asset.inventory', 'asset.other_current') THEN 'operating.vendors'
    ELSE 'operating.other'
  END;
$$;

CREATE OR REPLACE FUNCTION public.report_cash_flow(
  p_business_id UUID, p_from DATE[], p_to DATE[], p_basis TEXT DEFAULT NULL)
RETURNS TABLE (col INTEGER, section TEXT, line_key TEXT, line_label TEXT, line_sort INTEGER, amount NUMERIC)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  v_basis TEXT := public._report_basis(p_business_id, p_basis);
BEGIN
  PERFORM public._report_check_periods(p_from, p_to);
  IF p_from IS NULL THEN
    RAISE EXCEPTION 'INVALID_PERIOD: every period needs a start and an end date';
  END IF;
  RETURN QUERY
  WITH cols AS (
    SELECT c.f, c.t, c.n::int AS n FROM unnest(p_from, p_to) WITH ORDINALITY AS c(f, t, n)
  ),
  keys (section, line_key, line_label, line_sort) AS (VALUES
    ('operating', 'operating.customers', 'Cash received from customers', 10),
    ('operating', 'operating.vendors', 'Payments to vendors', 20),
    ('operating', 'operating.employees', 'Employee payments', 30),
    ('operating', 'operating.other', 'Other operating cash flows', 40),
    ('investing', 'investing.equipment_purchases', 'Equipment purchases', 110),
    ('investing', 'investing.asset_sales', 'Asset sales', 120),
    ('investing', 'investing.other', 'Other investing activities', 130),
    ('financing', 'financing.loan_proceeds', 'Loan proceeds', 210),
    ('financing', 'financing.loan_repayments', 'Loan repayments', 220),
    ('financing', 'financing.owner_contributions', 'Owner contributions', 230),
    ('financing', 'financing.owner_distributions', 'Owner distributions', 240),
    ('financing', 'financing.other', 'Other financing activities', 250)
  ),
  accts AS (SELECT * FROM public._report_accounts(p_business_id)),
  lines AS (
    SELECT c.n, r.entry_id, r.account_id, r.debit, r.credit, COALESCE(a.is_cash, false) AS is_cash,
           a.section, a.report_group, a.account_class, a.system_key, a.cash_flow_activity
    FROM cols c
    CROSS JOIN LATERAL public._report_lines(p_business_id, c.f, c.t, v_basis) r
    LEFT JOIN accts a ON a.id = r.account_id
  ),
  cash_entries AS (SELECT DISTINCT n, entry_id FROM lines WHERE is_cash),
  explained AS (
    SELECT l.n,
           public._cash_flow_line(l.section, l.report_group, l.account_class, l.system_key,
                                  l.cash_flow_activity, l.credit - l.debit) AS line_key,
           l.credit - l.debit AS amount
    FROM lines l JOIN cash_entries ce ON ce.n = l.n AND ce.entry_id = l.entry_id
    WHERE NOT l.is_cash
  ),
  by_key AS (SELECT n, line_key, sum(amount) AS amount FROM explained GROUP BY n, line_key),
  cash_ids AS (SELECT id FROM accts WHERE is_cash),
  summary AS (
    SELECT c.n,
           COALESCE((SELECT sum(l.debit - l.credit) FROM public.ledger_lines l
                     WHERE l.business_id = p_business_id AND l.entry_date < c.f
                       AND l.account_id IN (SELECT id FROM cash_ids)), 0) AS beginning,
           COALESCE((SELECT sum(b.amount) FROM by_key b WHERE b.n = c.n), 0) AS net_change,
           COALESCE((SELECT sum(l.debit - l.credit) FROM public.ledger_lines l
                     WHERE l.business_id = p_business_id AND l.entry_date <= c.t
                       AND l.account_id IN (SELECT id FROM cash_ids)), 0) AS ledger_ending
    FROM cols c
  )
  SELECT c.n, k.section, k.line_key, k.line_label, k.line_sort, COALESCE(b.amount, 0)
  FROM cols c CROSS JOIN keys k
  LEFT JOIN by_key b ON b.n = c.n AND b.line_key = k.line_key
  UNION ALL
  SELECT s.n, 'summary', x.line_key, x.line_label, x.line_sort, x.amount
  FROM summary s
  CROSS JOIN LATERAL (VALUES
    ('summary.beginning', 'Beginning cash balance', 900, s.beginning),
    ('summary.net_change', 'Net change in cash', 910, s.net_change),
    ('summary.ending', 'Ending cash balance', 920, s.beginning + s.net_change),
    ('summary.ledger_ending', 'Cash balance in the ledger', 930, s.ledger_ending),
    ('summary.difference', 'Difference', 940, s.ledger_ending - s.beginning - s.net_change)
  ) AS x(line_key, line_label, line_sort, amount)
  ORDER BY 5, 1;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Trial Balance
--    One column per as-of date. Balance sheet accounts are cumulative; income
--    and expense accounts cover the fiscal year to date, and earlier years'
--    net income is one calculated row ('prior_earnings') beside Retained
--    Earnings. Each row's balance is on its debit or credit side.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.report_trial_balance(
  p_business_id UUID, p_as_of DATE[], p_basis TEXT DEFAULT NULL)
RETURNS TABLE (col INTEGER, account_id UUID, account_number TEXT, account_name TEXT, account_class TEXT,
               report_group TEXT, debit NUMERIC, credit NUMERIC, kind TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  v_basis TEXT := public._report_basis(p_business_id, p_basis);
BEGIN
  PERFORM public._report_check_periods(NULL, p_as_of);
  RETURN QUERY
  WITH cols AS (
    SELECT c.t, c.n::int AS n, public._fiscal_year_start(p_business_id, c.t) AS fy
    FROM unnest(p_as_of) WITH ORDINALITY AS c(t, n)
  ),
  accts AS (SELECT * FROM public._report_accounts(p_business_id)),
  lines AS (
    SELECT c.n, c.fy, r.entry_date, r.account_id, r.debit, r.credit,
           a.account_class IN ('income', 'cogs', 'expense') AS is_pl
    FROM cols c
    CROSS JOIN LATERAL public._report_lines(p_business_id, NULL, c.t, v_basis) r
    JOIN accts a ON a.id = r.account_id
  ),
  bal AS (
    SELECT l.n, l.account_id, sum(l.debit - l.credit) AS dr
    FROM lines l
    WHERE NOT COALESCE(l.is_pl, false) OR l.entry_date >= l.fy
    GROUP BY l.n, l.account_id
  ),
  prior AS (
    SELECT c.n, COALESCE(sum(l.debit - l.credit), 0) AS dr
    FROM cols c LEFT JOIN lines l ON l.n = c.n AND l.is_pl AND l.entry_date < l.fy
    GROUP BY c.n
  ),
  active AS (SELECT DISTINCT account_id FROM bal WHERE dr <> 0)
  SELECT c.n, a.id, a.account_number, a.name, a.account_class, a.report_group,
         GREATEST(COALESCE(b.dr, 0), 0), GREATEST(-COALESCE(b.dr, 0), 0), 'account'::text
  FROM cols c CROSS JOIN accts a
  JOIN active x ON x.account_id = a.id
  LEFT JOIN bal b ON b.n = c.n AND b.account_id = a.id
  UNION ALL
  SELECT p.n, NULL::uuid, NULL::text, 'Net income from prior years', 'equity', 'equity.retained_earnings',
         GREATEST(p.dr, 0), GREATEST(-p.dr, 0), 'computed'
  FROM prior p
  WHERE EXISTS (SELECT 1 FROM prior p2 WHERE p2.dr <> 0)
  ORDER BY 3 NULLS LAST, 4, 1;
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. General Ledger
--    Per account: an opening row, then every line in the period with a
--    running balance signed by the account's normal balance. Balance sheet
--    accounts open with their balance before p_from; income and expense
--    accounts with their fiscal-year-to-date balance before p_from. A search
--    narrows the lines shown; balances still count every line. Accounts with
--    no opening balance and no lines are left out.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.report_general_ledger(
  p_business_id UUID, p_from DATE, p_to DATE, p_basis TEXT DEFAULT NULL,
  p_account_ids UUID[] DEFAULT NULL, p_search TEXT DEFAULT NULL)
RETURNS TABLE (account_id UUID, account_number TEXT, account_name TEXT, account_class TEXT, row_kind TEXT,
               entry_id UUID, entry_number TEXT, entry_date DATE, memo TEXT, description TEXT, reference TEXT,
               source_type TEXT, source_id UUID, debit NUMERIC, credit NUMERIC, balance NUMERIC, converted BOOLEAN)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  v_basis TEXT := public._report_basis(p_business_id, p_basis);
  v_fy DATE;
  v_search TEXT := NULLIF(trim(COALESCE(p_search, '')), '');
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'INVALID_PERIOD: a period starts after it ends or has no date';
  END IF;
  v_fy := public._fiscal_year_start(p_business_id, p_from);
  RETURN QUERY
  WITH accts AS (
    SELECT a.*, CASE WHEN a.account_class IN ('liability', 'equity', 'income') THEN -1 ELSE 1 END AS sign,
           a.account_class IN ('income', 'cogs', 'expense') AS is_pl
    FROM public._report_accounts(p_business_id) a
    WHERE p_account_ids IS NULL OR a.id = ANY (p_account_ids)
  ),
  before AS (
    SELECT r.account_id, sum(r.debit - r.credit) AS dr
    FROM public._report_lines(p_business_id, NULL, p_from - 1, v_basis) r
    JOIN accts a ON a.id = r.account_id
    WHERE NOT a.is_pl OR r.entry_date >= v_fy
    GROUP BY r.account_id
  ),
  period AS (
    SELECT r.*, a.sign,
           a.sign * (COALESCE(bf.dr, 0) + sum(r.debit - r.credit) OVER (
             PARTITION BY r.account_id ORDER BY r.entry_date, r.entry_number, r.debit DESC, r.credit, r.line_no
             ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)) AS running
    FROM public._report_lines(p_business_id, p_from, p_to, v_basis) r
    JOIN accts a ON a.id = r.account_id
    LEFT JOIN before bf ON bf.account_id = r.account_id
  ),
  shown AS (
    SELECT * FROM period p
    WHERE v_search IS NULL
       OR p.memo ILIKE '%' || v_search || '%'
       OR p.description ILIKE '%' || v_search || '%'
       OR p.reference ILIKE '%' || v_search || '%'
       OR p.entry_number ILIKE '%' || v_search || '%'
  ),
  listed AS (
    SELECT a.id FROM accts a
    WHERE (v_search IS NULL AND EXISTS (SELECT 1 FROM before b WHERE b.account_id = a.id AND b.dr <> 0))
       OR EXISTS (SELECT 1 FROM shown s WHERE s.account_id = a.id)
  )
  SELECT a.id, a.account_number, a.name, a.account_class, 'opening'::text,
         NULL::uuid, NULL::text, p_from, 'Opening balance'::text, NULL::text, NULL::text, NULL::text, NULL::uuid,
         NULL::numeric, NULL::numeric, a.sign * COALESCE(b.dr, 0), false
  FROM accts a JOIN listed l ON l.id = a.id
  LEFT JOIN before b ON b.account_id = a.id
  UNION ALL
  SELECT a.id, a.account_number, a.name, a.account_class, 'line',
         s.entry_id, s.entry_number, s.entry_date, s.memo, s.description, s.reference, s.source_type, s.source_id,
         s.debit, s.credit, s.running, s.converted
  FROM shown s JOIN accts a ON a.id = s.account_id
  ORDER BY 2 NULLS LAST, 3, 1, 5 DESC, 8, 7, 14 DESC NULLS FIRST, 15;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. Grants
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._report_basis(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._report_check_periods(DATE[], DATE[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._fiscal_year_start(UUID, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._report_accounts(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._report_lines(UUID, DATE, DATE, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._cash_flow_line(TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.report_context(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.report_basis_notes(UUID, DATE, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.report_profit_loss(UUID, DATE[], DATE[], TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.report_balance_sheet(UUID, DATE[], TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.report_cash_flow(UUID, DATE[], DATE[], TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.report_trial_balance(UUID, DATE[], TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.report_general_ledger(UUID, DATE, DATE, TEXT, UUID[], TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.report_context(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.report_basis_notes(UUID, DATE, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.report_profit_loss(UUID, DATE[], DATE[], TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.report_balance_sheet(UUID, DATE[], TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.report_cash_flow(UUID, DATE[], DATE[], TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.report_trial_balance(UUID, DATE[], TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.report_general_ledger(UUID, DATE, DATE, TEXT, UUID[], TEXT) TO authenticated;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname IN ('report_context', 'report_basis_notes', 'report_profit_loss', 'report_balance_sheet',
                     'report_cash_flow', 'report_trial_balance', 'report_general_ledger'))       AS report_functions,
  (SELECT count(*) FROM public.businesses)                                                      AS books,
  (SELECT count(*) FROM public.businesses b
   WHERE (SELECT COALESCE(sum(r.debit - r.credit), 0)
          FROM public._report_lines(b.id, NULL, '9999-12-31', 'accrual') r) <> 0)              AS books_unbalanced_accrual,
  (SELECT count(*) FROM public.businesses b
   WHERE (SELECT COALESCE(sum(r.debit - r.credit), 0)
          FROM public._report_lines(b.id, NULL, '9999-12-31', 'cash') r) <> 0)                 AS books_unbalanced_cash,
  (SELECT count(*) FROM public.journal_entries WHERE status IN ('posted', 'voided'))            AS ledger_entries;
