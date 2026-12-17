-- =============================================================================
-- ONE-TIME INSTALL for production: accounting step D (bank reconciliation).
-- Paste the whole file into the SQL Editor and run it once, after
-- 2026-12-19_ledger_reports.sql. Same content as
-- supabase/migrations/20261220100000_bank_reconciliation.sql, in one
-- transaction: if anything fails, nothing is saved. It adds two empty tables,
-- functions and one trigger; it changes no existing data. The check at the
-- end should show reconciliation_functions = 9, tables = 2, guard_trigger = 1.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Accounting step D: bank reconciliation
--
-- Reconciles any bank or credit card account in any set of books (the firm's
-- own or a client's) against the ledger. Every figure is computed here, on the
-- server, from journal lines:
--
--   beginning balance  = ending balance of the last completed reconciliation
--                        of the account (0 for the first one)
--   cleared balance    = beginning + the lines ticked in this reconciliation
--   difference         = statement ending balance - cleared balance
--
-- complete_reconciliation() refuses unless the difference is exactly 0.00, or
-- the user gives a reason, in which case the difference is posted through the
-- ledger engine as a documented adjustment (and cleared with the rest).
--
-- Balances are in the account's own terms: money in the bank for a bank
-- account (debits add), money owed for a credit card (credits add).
--
-- Once a reconciliation is completed its lines are locked: the entries cannot
-- be voided (so bank lines cannot be unapproved or recategorized, payments
-- cannot be deleted) until the reconciliation is undone. Undo is limited to
-- people who keep the books (owner, admin, accountant), needs a reason, works
-- on the most recent reconciliation of an account only, and is audited.
--
-- Read: anyone who can see the books. Write: owner, admin, accountant.
-- Tables have no write policies; all changes go through the functions below.
-- =============================================================================

DO $$
BEGIN
  IF to_regclass('public.coa_report_groups') IS NULL
     OR to_regprocedure('public._post_entry(uuid,date,text,text,jsonb,text,uuid,text,boolean,uuid)') IS NULL
     OR to_regprocedure('public.can_keep_books(uuid)') IS NULL
     OR to_regclass('public.ledger_lines') IS NULL THEN
    RAISE EXCEPTION 'bank_reconciliation: install 20261217100000_client_books.sql first';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.bank_reconciliations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.chart_of_accounts(id) ON DELETE RESTRICT,
  period_start DATE,
  period_end DATE NOT NULL,
  statement_beginning_balance NUMERIC(15,2) NOT NULL DEFAULT 0,
  statement_ending_balance NUMERIC(15,2) NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('not_started', 'in_progress', 'reconciled')),
  adjustment_entry_id UUID REFERENCES public.journal_entries(id) ON DELETE RESTRICT,
  adjustment_reason TEXT,
  completed_by UUID,
  completed_at TIMESTAMPTZ,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_start IS NULL OR period_start <= period_end),
  CHECK (status <> 'reconciled' OR completed_at IS NOT NULL)
);

-- One open reconciliation per account at a time.
CREATE UNIQUE INDEX IF NOT EXISTS bank_reconciliations_one_open
  ON public.bank_reconciliations (account_id) WHERE status <> 'reconciled';
CREATE INDEX IF NOT EXISTS bank_reconciliations_account_idx
  ON public.bank_reconciliations (account_id, period_end DESC);
CREATE INDEX IF NOT EXISTS bank_reconciliations_business_idx
  ON public.bank_reconciliations (business_id);

-- A journal line is cleared in at most one reconciliation, ever.
CREATE TABLE IF NOT EXISTS public.reconciliation_cleared_lines (
  reconciliation_id UUID NOT NULL REFERENCES public.bank_reconciliations(id) ON DELETE CASCADE,
  journal_line_id UUID NOT NULL UNIQUE REFERENCES public.journal_entry_lines(id) ON DELETE RESTRICT,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  cleared_by UUID,
  cleared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (reconciliation_id, journal_line_id)
);
CREATE INDEX IF NOT EXISTS reconciliation_cleared_lines_business_idx
  ON public.reconciliation_cleared_lines (business_id);

ALTER TABLE public.bank_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reconciliation_cleared_lines ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Book members can view reconciliations" ON public.bank_reconciliations;
CREATE POLICY "Book members can view reconciliations" ON public.bank_reconciliations
  FOR SELECT USING (public.is_business_member(business_id));
DROP POLICY IF EXISTS "Book members can view cleared lines" ON public.reconciliation_cleared_lines;
CREATE POLICY "Book members can view cleared lines" ON public.reconciliation_cleared_lines
  FOR SELECT USING (public.is_business_member(business_id));

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.bank_reconciliations FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.reconciliation_cleared_lines FROM anon, authenticated;
REVOKE ALL ON public.bank_reconciliations FROM anon;
REVOKE ALL ON public.reconciliation_cleared_lines FROM anon;
GRANT SELECT ON public.bank_reconciliations TO authenticated;
GRANT SELECT ON public.reconciliation_cleared_lines TO authenticated;

-- -----------------------------------------------------------------------------
-- 2. Internal helpers (not callable from the API)
-- -----------------------------------------------------------------------------

-- +1 when debits increase the account's balance (bank, cash), -1 when credits
-- do (credit card). NULL when the account cannot be reconciled.
CREATE OR REPLACE FUNCTION public._recon_sign(p_account_id UUID)
RETURNS INTEGER LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE a.account_class WHEN 'asset' THEN 1 WHEN 'liability' THEN -1 END
  FROM public.chart_of_accounts a
  WHERE a.id = p_account_id
    AND a.account_class IN ('asset', 'liability')
    AND (a.is_bank_account OR a.report_group IN ('asset.cash', 'liability.credit_card'));
$$;

-- Entries that are not real bank activity: voided entries and the mirror
-- entries that void them (the pair nets to zero).
CREATE OR REPLACE FUNCTION public._recon_void_pair(p_entry_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.journal_entries e WHERE e.id = p_entry_id AND e.status <> 'posted')
      OR EXISTS (SELECT 1 FROM public.journal_entries o WHERE o.voided_by_entry_id = p_entry_id);
$$;

-- Last completed reconciliation of an account before a date (NULL date: the
-- latest).
CREATE OR REPLACE FUNCTION public._recon_previous(p_account_id UUID, p_before DATE)
RETURNS public.bank_reconciliations LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT r.* FROM public.bank_reconciliations r
  WHERE r.account_id = p_account_id AND r.status = 'reconciled'
    AND (p_before IS NULL OR r.period_end < p_before)
  ORDER BY r.period_end DESC, r.completed_at DESC
  LIMIT 1;
$$;

-- Lines of a reconciliation: the ones it cleared, plus every line of the
-- account up to its statement date that was not cleared at that time (not
-- cleared at all, or cleared by a later reconciliation).
CREATE OR REPLACE FUNCTION public._recon_lines(p_reconciliation_id UUID)
RETURNS TABLE (
  line_id UUID, entry_id UUID, entry_number TEXT, entry_date DATE, memo TEXT, reference TEXT,
  description TEXT, source_type TEXT, source_id UUID, debit NUMERIC, credit NUMERIC,
  amount NUMERIC, cleared BOOLEAN
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH r AS (
    SELECT rc.*, public._recon_sign(rc.account_id) AS sign
    FROM public.bank_reconciliations rc WHERE rc.id = p_reconciliation_id
  )
  SELECT l.id, e.id, e.entry_number, e.entry_date, e.description, e.reference,
         l.description, e.source_type, e.source_id, l.debit, l.credit,
         (l.debit - l.credit) * COALESCE(r.sign, 1),
         COALESCE(c.reconciliation_id = r.id, false)
  FROM r
  JOIN public.journal_entry_lines l ON l.account_id = r.account_id AND l.business_id = r.business_id
  JOIN public.journal_entries e ON e.id = l.journal_entry_id
  LEFT JOIN public.reconciliation_cleared_lines c ON c.journal_line_id = l.id
  LEFT JOIN public.bank_reconciliations cr ON cr.id = c.reconciliation_id
  WHERE e.status IN ('posted', 'voided')
    AND (
      c.reconciliation_id = r.id
      OR (e.entry_date <= r.period_end
          AND NOT public._recon_void_pair(e.id)
          AND (c.reconciliation_id IS NULL
               OR (cr.status = 'reconciled' AND r.status = 'reconciled'
                   AND (cr.period_end > r.period_end
                        OR (cr.period_end = r.period_end AND cr.completed_at > r.completed_at)))))
    );
$$;

-- -----------------------------------------------------------------------------
-- 3. Guard: completed reconciliations lock their entries
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_reconciled_entry()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_rec RECORD;
BEGIN
  IF OLD.status = 'posted' AND NEW.status = 'voided' THEN
    SELECT r.period_end, a.name INTO v_rec
    FROM public.journal_entry_lines l
    JOIN public.reconciliation_cleared_lines c ON c.journal_line_id = l.id
    JOIN public.bank_reconciliations r ON r.id = c.reconciliation_id AND r.status = 'reconciled'
    JOIN public.chart_of_accounts a ON a.id = r.account_id
    WHERE l.journal_entry_id = OLD.id
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'RECONCILED: % is part of the % reconciliation of "%"; undo that reconciliation first',
        OLD.entry_number, to_char(v_rec.period_end, 'YYYY-MM-DD'), v_rec.name;
    END IF;
    -- Ticked in a reconciliation still in progress: untick it.
    DELETE FROM public.reconciliation_cleared_lines c
    USING public.journal_entry_lines l
    WHERE l.journal_entry_id = OLD.id AND c.journal_line_id = l.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS c_guard_reconciled_entry ON public.journal_entries;
CREATE TRIGGER c_guard_reconciled_entry
  BEFORE UPDATE OF status ON public.journal_entries
  FOR EACH ROW EXECUTE FUNCTION public.guard_reconciled_entry();

-- -----------------------------------------------------------------------------
-- 4. Read API
-- -----------------------------------------------------------------------------

-- Figures for one reconciliation, all computed from the ledger.
CREATE OR REPLACE FUNCTION public.reconciliation_summary(p_reconciliation_id UUID)
RETURNS TABLE (
  id UUID, business_id UUID, account_id UUID, account_name TEXT, account_class TEXT,
  period_start DATE, period_end DATE, status TEXT,
  statement_beginning_balance NUMERIC, statement_ending_balance NUMERIC,
  cleared_increases NUMERIC, cleared_decreases NUMERIC, cleared_count INTEGER,
  cleared_balance NUMERIC, difference NUMERIC,
  uncleared_increases NUMERIC, uncleared_decreases NUMERIC, uncleared_count INTEGER,
  register_balance NUMERIC,
  adjustment_entry_id UUID, adjustment_reason TEXT,
  completed_at TIMESTAMPTZ, completed_by UUID, completed_by_name TEXT,
  created_at TIMESTAMPTZ, can_undo BOOLEAN
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE
  r public.bank_reconciliations;
  v_sign INTEGER;
  v_begin NUMERIC;
BEGIN
  SELECT * INTO r FROM public.bank_reconciliations WHERE bank_reconciliations.id = p_reconciliation_id;
  IF r.id IS NULL OR NOT public.is_business_member(r.business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: reconciliation not found';
  END IF;
  v_sign := COALESCE(public._recon_sign(r.account_id), 1);
  -- In progress: always the latest completed ending balance (it may have
  -- changed if an earlier reconciliation was undone and redone).
  v_begin := CASE WHEN r.status = 'reconciled' THEN r.statement_beginning_balance
                  ELSE COALESCE((public._recon_previous(r.account_id, NULL)).statement_ending_balance, 0) END;

  RETURN QUERY
  WITH l AS (SELECT * FROM public._recon_lines(r.id))
  SELECT r.id, r.business_id, r.account_id, a.name, a.account_class,
         r.period_start, r.period_end, r.status,
         v_begin, r.statement_ending_balance,
         COALESCE(sum(l.amount) FILTER (WHERE l.cleared AND l.amount > 0), 0),
         COALESCE(-sum(l.amount) FILTER (WHERE l.cleared AND l.amount < 0), 0),
         (count(*) FILTER (WHERE l.cleared))::int,
         v_begin + COALESCE(sum(l.amount) FILTER (WHERE l.cleared), 0),
         r.statement_ending_balance - (v_begin + COALESCE(sum(l.amount) FILTER (WHERE l.cleared), 0)),
         COALESCE(sum(l.amount) FILTER (WHERE NOT l.cleared AND l.amount > 0), 0),
         COALESCE(-sum(l.amount) FILTER (WHERE NOT l.cleared AND l.amount < 0), 0),
         (count(*) FILTER (WHERE NOT l.cleared))::int,
         (SELECT COALESCE(sum(ll.debit - ll.credit), 0) * v_sign FROM public.ledger_lines ll
           WHERE ll.account_id = r.account_id AND ll.entry_date <= r.period_end),
         r.adjustment_entry_id, r.adjustment_reason,
         r.completed_at, r.completed_by,
         (SELECT COALESCE(NULLIF(trim(p.full_name), ''), p.email) FROM public.profiles p WHERE p.id = r.completed_by),
         r.created_at,
         (r.status = 'reconciled' AND public.can_keep_books(r.business_id)
          AND NOT EXISTS (SELECT 1 FROM public.bank_reconciliations x
                          WHERE x.account_id = r.account_id AND x.id <> r.id
                            AND (x.status <> 'reconciled' OR x.period_end > r.period_end
                                 OR (x.period_end = r.period_end AND x.completed_at > r.completed_at))))
  FROM public.chart_of_accounts a
  LEFT JOIN l ON true
  WHERE a.id = r.account_id
  GROUP BY a.name, a.account_class;
END;
$$;

CREATE OR REPLACE FUNCTION public.reconciliation_lines(p_reconciliation_id UUID)
RETURNS TABLE (
  line_id UUID, entry_id UUID, entry_number TEXT, entry_date DATE, memo TEXT, reference TEXT,
  description TEXT, source_type TEXT, source_id UUID, debit NUMERIC, credit NUMERIC,
  amount NUMERIC, cleared BOOLEAN
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_biz UUID;
BEGIN
  SELECT r.business_id INTO v_biz FROM public.bank_reconciliations r WHERE r.id = p_reconciliation_id;
  IF v_biz IS NULL OR NOT public.is_business_member(v_biz) THEN
    RAISE EXCEPTION 'NOT_FOUND: reconciliation not found';
  END IF;
  RETURN QUERY SELECT * FROM public._recon_lines(p_reconciliation_id) x
               ORDER BY x.entry_date, x.entry_number, x.line_id;
END;
$$;

-- The accounts of a set of books that can be reconciled, with where each
-- stands.
CREATE OR REPLACE FUNCTION public.reconciliation_accounts(p_business_id UUID)
RETURNS TABLE (
  account_id UUID, account_name TEXT, account_number TEXT, account_class TEXT, is_active BOOLEAN,
  register_balance NUMERIC, last_reconciled_date DATE, last_statement_balance NUMERIC,
  reconciliations INTEGER, open_reconciliation_id UUID, open_period_end DATE,
  uncleared_count INTEGER
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;
  RETURN QUERY
  SELECT a.id, a.name, a.account_number, a.account_class, (a.is_active AND a.archived_at IS NULL),
         (SELECT COALESCE(sum(ll.debit - ll.credit), 0) * public._recon_sign(a.id)
            FROM public.ledger_lines ll WHERE ll.account_id = a.id),
         last.period_end, last.statement_ending_balance,
         (SELECT count(*)::int FROM public.bank_reconciliations x WHERE x.account_id = a.id AND x.status = 'reconciled'),
         op.id, op.period_end,
         (SELECT count(*)::int
            FROM public.journal_entry_lines l
            JOIN public.journal_entries e ON e.id = l.journal_entry_id AND e.status = 'posted'
           WHERE l.account_id = a.id
             AND NOT EXISTS (SELECT 1 FROM public.reconciliation_cleared_lines c
                             JOIN public.bank_reconciliations cr ON cr.id = c.reconciliation_id AND cr.status = 'reconciled'
                             WHERE c.journal_line_id = l.id)
             AND NOT public._recon_void_pair(e.id))
  FROM public.chart_of_accounts a
  LEFT JOIN LATERAL (SELECT * FROM public._recon_previous(a.id, NULL)) last ON last.id IS NOT NULL
  LEFT JOIN public.bank_reconciliations op ON op.account_id = a.id AND op.status <> 'reconciled'
  WHERE a.business_id = p_business_id
    AND public._recon_sign(a.id) IS NOT NULL
    AND ((a.is_active AND a.archived_at IS NULL)
         OR EXISTS (SELECT 1 FROM public.journal_entry_lines l WHERE l.account_id = a.id))
  ORDER BY a.account_class, a.account_number NULLS LAST, a.name;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Write API
-- -----------------------------------------------------------------------------

-- Locks a reconciliation for change; the caller must keep the books.
CREATE OR REPLACE FUNCTION public._recon_for_update(p_reconciliation_id UUID, p_need_open BOOLEAN)
RETURNS public.bank_reconciliations LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.bank_reconciliations;
BEGIN
  SELECT * INTO r FROM public.bank_reconciliations WHERE id = p_reconciliation_id FOR UPDATE;
  IF r.id IS NULL OR NOT public.can_keep_books(r.business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: reconciliation not found';
  END IF;
  IF p_need_open AND r.status = 'reconciled' THEN
    RAISE EXCEPTION 'RECONCILED: this reconciliation is completed; undo it to make changes';
  END IF;
  RETURN r;
END;
$$;

CREATE OR REPLACE FUNCTION public._recon_check_dates(p_account_id UUID, p_period_start DATE, p_period_end DATE,
                                                     p_exclude UUID)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_last DATE;
BEGIN
  IF p_period_end IS NULL THEN
    RAISE EXCEPTION 'INVALID_PERIOD: enter the statement ending date';
  END IF;
  IF p_period_start IS NOT NULL AND p_period_start > p_period_end THEN
    RAISE EXCEPTION 'INVALID_PERIOD: the statement start date is after its ending date';
  END IF;
  SELECT max(period_end) INTO v_last FROM public.bank_reconciliations
  WHERE account_id = p_account_id AND status = 'reconciled' AND id IS DISTINCT FROM p_exclude;
  IF v_last IS NOT NULL AND p_period_end <= v_last THEN
    RAISE EXCEPTION 'INVALID_PERIOD: this account is reconciled through %; the statement must end after that',
      to_char(v_last, 'YYYY-MM-DD');
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.start_reconciliation(
  p_business_id UUID,
  p_account_id UUID,
  p_period_end DATE,
  p_statement_ending_balance NUMERIC,
  p_period_start DATE DEFAULT NULL
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_prev public.bank_reconciliations;
  v_open UUID;
  v_id UUID;
BEGIN
  IF NOT public.can_keep_books(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: business not found';
  END IF;
  -- Serialize per account.
  PERFORM 1 FROM public.chart_of_accounts WHERE id = p_account_id AND business_id = p_business_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: account not found';
  END IF;
  IF public._recon_sign(p_account_id) IS NULL THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: only bank, cash and credit card accounts can be reconciled';
  END IF;
  IF p_statement_ending_balance IS NULL OR p_statement_ending_balance <> round(p_statement_ending_balance, 2) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: enter the statement ending balance in dollars and cents';
  END IF;
  SELECT id INTO v_open FROM public.bank_reconciliations WHERE account_id = p_account_id AND status <> 'reconciled';
  IF v_open IS NOT NULL THEN
    RAISE EXCEPTION 'RECONCILIATION_OPEN: this account already has a reconciliation in progress (%)', v_open;
  END IF;
  PERFORM public._recon_check_dates(p_account_id, p_period_start, p_period_end, NULL);

  v_prev := public._recon_previous(p_account_id, NULL);
  INSERT INTO public.bank_reconciliations
    (business_id, account_id, period_start, period_end, statement_beginning_balance,
     statement_ending_balance, status, created_by)
  VALUES
    (p_business_id, p_account_id, COALESCE(p_period_start, v_prev.period_end + 1), p_period_end,
     COALESCE(v_prev.statement_ending_balance, 0), p_statement_ending_balance, 'in_progress', auth.uid())
  RETURNING id INTO v_id;

  PERFORM public._audit(p_business_id, 'reconciliation_started', 'bank_reconciliation', v_id,
    jsonb_build_object('account_id', p_account_id, 'period_end', p_period_end,
                       'statement_ending_balance', p_statement_ending_balance,
                       'beginning_balance', COALESCE(v_prev.statement_ending_balance, 0)));
  RETURN v_id;
END;
$$;

-- Change the statement date or ending balance of an open reconciliation.
-- Ticked lines dated after a new, earlier statement date are unticked.
CREATE OR REPLACE FUNCTION public.update_reconciliation(
  p_reconciliation_id UUID,
  p_period_end DATE,
  p_statement_ending_balance NUMERIC,
  p_period_start DATE DEFAULT NULL
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r public.bank_reconciliations;
  v_dropped INTEGER;
BEGIN
  r := public._recon_for_update(p_reconciliation_id, true);
  IF p_statement_ending_balance IS NULL OR p_statement_ending_balance <> round(p_statement_ending_balance, 2) THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: enter the statement ending balance in dollars and cents';
  END IF;
  PERFORM public._recon_check_dates(r.account_id, p_period_start, p_period_end, r.id);

  WITH gone AS (
    DELETE FROM public.reconciliation_cleared_lines c
    USING public.journal_entry_lines l, public.journal_entries e
    WHERE c.reconciliation_id = r.id AND l.id = c.journal_line_id AND e.id = l.journal_entry_id
      AND e.entry_date > p_period_end
    RETURNING 1)
  SELECT count(*) INTO v_dropped FROM gone;

  UPDATE public.bank_reconciliations
  SET period_end = p_period_end, period_start = p_period_start,
      statement_ending_balance = p_statement_ending_balance, updated_at = now()
  WHERE id = r.id;

  PERFORM public._audit(r.business_id, 'reconciliation_updated', 'bank_reconciliation', r.id,
    jsonb_build_object('from', jsonb_build_object('period_end', r.period_end, 'statement_ending_balance', r.statement_ending_balance),
                       'to', jsonb_build_object('period_end', p_period_end, 'statement_ending_balance', p_statement_ending_balance),
                       'lines_unticked', v_dropped));
  RETURN r.id;
END;
$$;

-- Tick (p_cleared true) or untick lines. All or nothing: one invalid line
-- rejects the whole call.
CREATE OR REPLACE FUNCTION public.set_reconciliation_lines(
  p_reconciliation_id UUID,
  p_line_ids UUID[],
  p_cleared BOOLEAN
)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r public.bank_reconciliations;
  v_bad UUID;
  v_n INTEGER;
BEGIN
  r := public._recon_for_update(p_reconciliation_id, true);
  IF p_line_ids IS NULL OR cardinality(p_line_ids) = 0 THEN
    RETURN 0;
  END IF;
  IF cardinality(p_line_ids) > 5000 THEN
    RAISE EXCEPTION 'TOO_MANY_LINES: tick at most 5000 lines at a time';
  END IF;

  IF NOT COALESCE(p_cleared, false) THEN
    DELETE FROM public.reconciliation_cleared_lines
    WHERE reconciliation_id = r.id AND journal_line_id = ANY (p_line_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
  END IF;

  SELECT x.id INTO v_bad
  FROM unnest(p_line_ids) AS x(id)
  LEFT JOIN public.journal_entry_lines l ON l.id = x.id
  LEFT JOIN public.journal_entries e ON e.id = l.journal_entry_id
  LEFT JOIN public.reconciliation_cleared_lines c ON c.journal_line_id = x.id
  WHERE l.id IS NULL OR l.account_id <> r.account_id OR l.business_id <> r.business_id
     OR e.status <> 'posted' OR public._recon_void_pair(e.id)
     OR e.entry_date > r.period_end
     OR (c.reconciliation_id IS NOT NULL AND c.reconciliation_id <> r.id)
  LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_LINE: line % cannot be cleared in this reconciliation (wrong account, voided, dated after the statement, or already reconciled)', v_bad;
  END IF;

  INSERT INTO public.reconciliation_cleared_lines (reconciliation_id, journal_line_id, business_id, cleared_by)
  SELECT DISTINCT r.id, x.id, r.business_id, auth.uid() FROM unnest(p_line_ids) AS x(id)
  ON CONFLICT (journal_line_id) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  UPDATE public.bank_reconciliations SET updated_at = now() WHERE id = r.id;
  RETURN v_n;
END;
$$;

-- An expense account for documented reconciliation differences.
CREATE OR REPLACE FUNCTION public._recon_discrepancy_account(p_business_id UUID)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id UUID;
BEGIN
  SELECT id INTO v_id FROM public.chart_of_accounts
  WHERE business_id = p_business_id AND name = 'Reconciliation Discrepancies' AND account_class = 'expense'
    AND is_active AND archived_at IS NULL
  ORDER BY created_at LIMIT 1;
  IF v_id IS NULL THEN
    INSERT INTO public.chart_of_accounts
      (user_id, business_id, name, account_type, detail_type, account_class, report_group, action_type)
    SELECT b.owner_user_id, b.id, 'Reconciliation Discrepancies', 'Expense', 'OtherExpense', 'expense',
           'expense.other', 'register'
    FROM public.businesses b WHERE b.id = p_business_id
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$$;

-- Completes a reconciliation. The difference is recomputed here; it must be
-- exactly zero unless p_adjustment_reason is given, in which case the
-- difference is posted (dated the statement date) against
-- p_adjustment_account_id, or "Reconciliation Discrepancies" when NULL.
CREATE OR REPLACE FUNCTION public.complete_reconciliation(
  p_reconciliation_id UUID,
  p_adjustment_reason TEXT DEFAULT NULL,
  p_adjustment_account_id UUID DEFAULT NULL
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r public.bank_reconciliations;
  v_sign INTEGER;
  v_begin NUMERIC;
  v_cleared NUMERIC;
  v_diff NUMERIC;
  v_d NUMERIC;
  v_other UUID;
  v_entry UUID;
  v_bank_line UUID;
  v_count INTEGER;
BEGIN
  r := public._recon_for_update(p_reconciliation_id, true);
  v_sign := public._recon_sign(r.account_id);
  IF v_sign IS NULL THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: this account can no longer be reconciled';
  END IF;
  PERFORM public._recon_check_dates(r.account_id, r.period_start, r.period_end, r.id);

  -- Drop ticks that are no longer valid (entry voided, or dated after).
  DELETE FROM public.reconciliation_cleared_lines c
  USING public.journal_entry_lines l, public.journal_entries e
  WHERE c.reconciliation_id = r.id AND l.id = c.journal_line_id AND e.id = l.journal_entry_id
    AND (e.status <> 'posted' OR e.entry_date > r.period_end OR l.account_id <> r.account_id);

  v_begin := COALESCE((public._recon_previous(r.account_id, NULL)).statement_ending_balance, 0);
  SELECT COALESCE(sum(l.debit - l.credit), 0) * v_sign, count(*)
    INTO v_cleared, v_count
  FROM public.reconciliation_cleared_lines c
  JOIN public.journal_entry_lines l ON l.id = c.journal_line_id
  WHERE c.reconciliation_id = r.id;
  v_diff := r.statement_ending_balance - (v_begin + v_cleared);

  IF v_diff <> 0 THEN
    IF coalesce(trim(p_adjustment_reason), '') = '' THEN
      RAISE EXCEPTION 'DIFFERENCE_NOT_ZERO: the difference is % — tick or untick transactions until it is 0.00, or enter a reason to post an adjustment',
        to_char(v_diff, 'FM999999999990.00');
    END IF;
    IF p_adjustment_account_id IS NULL THEN
      v_other := public._recon_discrepancy_account(r.business_id);
    ELSE
      SELECT id INTO v_other FROM public.chart_of_accounts
      WHERE id = p_adjustment_account_id AND business_id = r.business_id AND id <> r.account_id;
      IF v_other IS NULL THEN
        RAISE EXCEPTION 'INVALID_ACCOUNT: choose another account of these books for the adjustment';
      END IF;
    END IF;
    -- v_d > 0: the bank side is debited.
    v_d := v_diff * v_sign;
    v_entry := public._post_entry(
      r.business_id, r.period_end,
      'Reconciliation adjustment: ' || trim(p_adjustment_reason), NULL,
      jsonb_build_array(
        jsonb_build_object('account_id', r.account_id, 'debit', greatest(v_d, 0), 'credit', greatest(-v_d, 0),
                           'description', 'Reconciliation adjustment'),
        jsonb_build_object('account_id', v_other, 'debit', greatest(-v_d, 0), 'credit', greatest(v_d, 0),
                           'description', 'Reconciliation adjustment')),
      'reconciliation', r.id, NULL, false, NULL);
    SELECT id INTO v_bank_line FROM public.journal_entry_lines
    WHERE journal_entry_id = v_entry AND account_id = r.account_id;
    INSERT INTO public.reconciliation_cleared_lines (reconciliation_id, journal_line_id, business_id, cleared_by)
    VALUES (r.id, v_bank_line, r.business_id, auth.uid());
    v_cleared := v_cleared + v_diff;
    v_count := v_count + 1;
  END IF;

  -- Belt and braces: never mark a reconciliation complete that does not tie.
  IF r.statement_ending_balance - (v_begin + v_cleared) <> 0 THEN
    RAISE EXCEPTION 'DIFFERENCE_NOT_ZERO: internal check failed';
  END IF;

  UPDATE public.bank_reconciliations
  SET status = 'reconciled', statement_beginning_balance = v_begin,
      adjustment_entry_id = v_entry, adjustment_reason = NULLIF(trim(p_adjustment_reason), ''),
      completed_by = auth.uid(), completed_at = now(), updated_at = now()
  WHERE id = r.id;

  PERFORM public._audit(r.business_id, 'reconciliation_completed', 'bank_reconciliation', r.id,
    jsonb_build_object('account_id', r.account_id, 'period_end', r.period_end,
                       'beginning_balance', v_begin, 'statement_ending_balance', r.statement_ending_balance,
                       'cleared_lines', v_count, 'adjustment', CASE WHEN v_entry IS NULL THEN NULL ELSE v_diff END,
                       'adjustment_entry_id', v_entry, 'adjustment_reason', NULLIF(trim(p_adjustment_reason), '')));
  RETURN r.id;
END;
$$;

-- Reopens the most recent completed reconciliation of an account. Its ticks
-- are kept; an adjustment it posted is voided (dated today if its period is
-- closed).
CREATE OR REPLACE FUNCTION public.undo_reconciliation(p_reconciliation_id UUID, p_reason TEXT)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r public.bank_reconciliations;
  v_void UUID;
BEGIN
  r := public._recon_for_update(p_reconciliation_id, false);
  IF r.status <> 'reconciled' THEN
    RAISE EXCEPTION 'NOT_RECONCILED: this reconciliation is not completed';
  END IF;
  IF coalesce(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'REASON_REQUIRED: enter a reason for undoing this reconciliation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.bank_reconciliations x
             WHERE x.account_id = r.account_id AND x.id <> r.id
               AND (x.status <> 'reconciled' OR x.period_end > r.period_end
                    OR (x.period_end = r.period_end AND x.completed_at > r.completed_at))) THEN
    RAISE EXCEPTION 'UNDO_ORDER: a later reconciliation of this account exists; undo or delete it first';
  END IF;

  UPDATE public.bank_reconciliations
  SET status = 'in_progress', completed_at = NULL, completed_by = NULL,
      adjustment_entry_id = NULL, adjustment_reason = NULL, updated_at = now()
  WHERE id = r.id;

  IF r.adjustment_entry_id IS NOT NULL THEN
    -- The void's guard unticks the adjustment's line (the reconciliation is
    -- open again).
    v_void := public._void_entry(r.adjustment_entry_id, 'Reconciliation undone: ' || trim(p_reason), current_date);
  END IF;

  PERFORM public._audit(r.business_id, 'reconciliation_undone', 'bank_reconciliation', r.id,
    jsonb_build_object('account_id', r.account_id, 'period_end', r.period_end, 'reason', trim(p_reason),
                       'statement_ending_balance', r.statement_ending_balance,
                       'completed_at', r.completed_at, 'completed_by', r.completed_by,
                       'adjustment_entry_id', r.adjustment_entry_id, 'adjustment_void_entry_id', v_void));
  RETURN r.id;
END;
$$;

-- Discards a reconciliation that is still in progress.
CREATE OR REPLACE FUNCTION public.delete_reconciliation(p_reconciliation_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.bank_reconciliations;
BEGIN
  r := public._recon_for_update(p_reconciliation_id, true);
  DELETE FROM public.bank_reconciliations WHERE id = r.id;
  PERFORM public._audit(r.business_id, 'reconciliation_deleted', 'bank_reconciliation', r.id,
    jsonb_build_object('account_id', r.account_id, 'period_end', r.period_end,
                       'statement_ending_balance', r.statement_ending_balance));
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._recon_sign(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._recon_void_pair(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._recon_previous(UUID, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._recon_lines(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._recon_for_update(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._recon_check_dates(UUID, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._recon_discrepancy_account(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_reconciled_entry() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.reconciliation_summary(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reconciliation_lines(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reconciliation_accounts(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.start_reconciliation(UUID, UUID, DATE, NUMERIC, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_reconciliation(UUID, DATE, NUMERIC, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_reconciliation_lines(UUID, UUID[], BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.complete_reconciliation(UUID, TEXT, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.undo_reconciliation(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_reconciliation(UUID) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.reconciliation_summary(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reconciliation_lines(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reconciliation_accounts(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.start_reconciliation(UUID, UUID, DATE, NUMERIC, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_reconciliation(UUID, DATE, NUMERIC, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_reconciliation_lines(UUID, UUID[], BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.complete_reconciliation(UUID, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.undo_reconciliation(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_reconciliation(UUID) TO authenticated;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname IN ('reconciliation_summary', 'reconciliation_lines', 'reconciliation_accounts',
                     'start_reconciliation', 'update_reconciliation', 'set_reconciliation_lines',
                     'complete_reconciliation', 'undo_reconciliation', 'delete_reconciliation'))   AS reconciliation_functions,
  (SELECT count(*) FROM pg_class
   WHERE relnamespace = 'public'::regnamespace
     AND relname IN ('bank_reconciliations', 'reconciliation_cleared_lines') AND relrowsecurity)   AS tables,
  (SELECT count(*) FROM pg_trigger WHERE tgname = 'c_guard_reconciled_entry')                      AS guard_trigger,
  (SELECT count(*) FROM public.chart_of_accounts a WHERE public._recon_sign(a.id) IS NOT NULL)    AS reconcilable_accounts,
  (SELECT count(*) FROM public.bank_reconciliations)                                               AS reconciliations;
