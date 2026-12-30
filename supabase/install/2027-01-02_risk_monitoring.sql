-- =============================================================================
-- ONE-TIME INSTALL for production: risk monitoring of bank transactions.
-- Open a SQL query (not a Logs query), paste the whole file and run it once,
-- after 2026-12-31_client_receivables_payables.sql. The bank connections file
-- (2027-01-01) is NOT needed.
-- Same content as supabase/migrations/20270102100000_risk_monitoring.sql, in one transaction:
-- if anything fails, nothing is saved.
--
-- It adds no tables and changes nothing in the books. New alerts appear the
-- next time an analysis runs.
--
-- The check at the end should show checks_installed = 4, risk_settings = 6,
-- open_to_signed_out = 0, internal_open = 0.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Financial Intelligence: risk monitoring of bank transactions
--
-- Looks through a client's bank transactions, reviewed or not, for ones worth a
-- second look: possible duplicates, unusual payments and deposits, large
-- payments to new payees, cash withdrawals, bank charges, a payee charging more
-- often, round amounts, and purchases that may be personal.
--
-- These are risk indicators, not conclusions. The wording never says or implies
-- wrongdoing, nothing in the books is changed, and clients see nothing unless
-- staff approve it. Works with or without the bank connections update.
-- Safe to run twice.
-- =============================================================================
DO $$
BEGIN
  IF to_regclass('public.book_documents') IS NULL THEN
    RAISE EXCEPTION 'risk_monitoring: install 20261231100000_client_receivables_payables.sql first';
  END IF;
END $$;

ALTER TABLE public.fi_findings DROP CONSTRAINT IF EXISTS fi_findings_category_check;
ALTER TABLE public.fi_findings ADD CONSTRAINT fi_findings_category_check
  CHECK (category IN ('cash_flow', 'profitability', 'expenses', 'receivables', 'payables', 'books_quality', 'risk'));

-- -----------------------------------------------------------------------------
-- 1. The transactions looked at
-- -----------------------------------------------------------------------------
-- generic: the bank's text names no payee ("CHECK 1042", "DEPOSIT"), so it says
-- nothing about who was paid. Those only match when the whole text is the same.
CREATE OR REPLACE FUNCTION public._fi_risk_lines(p_business_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (id UUID, txn_date DATE, direction TEXT, amount NUMERIC, k TEXT, generic BOOLEAN, label TEXT, raw TEXT, kind TEXT, transfer BOOLEAN, waiting BOOLEAN, expense BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.txn_date, t.direction, t.amount, CASE WHEN g.generic THEN lower(btrim(t.description)) ELSE p.k END, g.generic,
         COALESCE(NULLIF(btrim(t.payee), ''), t.description), lower(t.description), t.type,
         CASE WHEN a.id IS NOT NULL THEN COALESCE(a.is_bank_account, false) ELSE t.type = 'transfer' END,
         t.status = 'for_review', COALESCE(a.account_class IN ('expense', 'cogs'), false)
  FROM public.client_statement_transactions t
  LEFT JOIN public.chart_of_accounts a ON a.id = t.account_id
  CROSS JOIN LATERAL (SELECT public.bank_payee_key(t.payee, t.description) AS k) p
  CROSS JOIN LATERAL (SELECT p.k IS NULL OR p.k ~ '^((e|paper |paid )?checks?( paid)?|(mobile |remote |direct |online |customer |cash |atm )?deposits?|(atm |cash |counter |online )?withdrawals?|(online |wire |bank )?(transfer|payment)s?( to| from)?|counter (credit|debit)|(debit|credit)( card)?( purchase)?|pos( purchase| debit)?|ach( debit| credit)?|wire( in| out)?|(zelle|venmo|paypal)( payment| transfer| cashout)?|interest( paid| payment)?|fees?|misc(ellaneous)?)$' AS generic) g
  WHERE t.business_id = p_business_id AND t.status <> 'excluded' AND t.txn_date BETWEEN p_from AND p_to;
$$;

CREATE OR REPLACE FUNCTION public._fi_risk_evidence(p_ids UUID[])
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_agg(x) FROM (
    SELECT 'bank_line' AS kind, t.id AS bank_line_id, COALESCE(NULLIF(btrim(t.payee), ''), t.description) AS label, t.txn_date AS date,
           CASE t.direction WHEN 'in' THEN t.amount ELSE -t.amount END AS amount
    FROM public.client_statement_transactions t WHERE t.id = ANY (p_ids) ORDER BY t.txn_date DESC, t.id LIMIT 12) x;
$$;

-- -----------------------------------------------------------------------------
-- 2. The risk level, with its reasons
--    Points: size next to a usual month of spending (0 to 3), how unusual it is
--    (given by the check, 0 to 4), and the last 30 days (1).
--    7 critical · 5 high · 3 moderate · else low.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_risk_score(p_amount NUMERIC, p_month NUMERIC, p_points INTEGER, p_reason TEXT, p_last DATE, p_as_of DATE, p_max TEXT DEFAULT 'critical')
RETURNS JSONB LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE v INTEGER := p_points; r TEXT[] := ARRAY[p_reason]; v_share NUMERIC; v_level TEXT;
BEGIN
  IF p_month > 0 THEN
    v_share := p_amount / p_month;
    v := v + CASE WHEN v_share >= 0.5 THEN 3 WHEN v_share >= 0.2 THEN 2 WHEN v_share >= 0.05 THEN 1 ELSE 0 END;
    r := r || CASE WHEN v_share >= 0.05 THEN format('%s is %s%% of what usually goes out in a month', public._fi_money(p_amount), round(100 * v_share))
                   ELSE format('%s is small next to what usually goes out in a month', public._fi_money(p_amount)) END;
  ELSE
    v := v + 1; r := r || 'There is not enough history to compare the amount with a usual month'::text;
  END IF;
  IF p_as_of - p_last <= 30 THEN v := v + 1; r := r || 'It is from the last 30 days'::text; END IF;
  v_level := CASE WHEN v >= 7 THEN 'critical' WHEN v >= 5 THEN 'high' WHEN v >= 3 THEN 'moderate' ELSE 'low' END;
  IF public._fi_rank(v_level) > public._fi_rank(p_max) THEN v_level := p_max; END IF;
  RETURN jsonb_build_object('level', v_level, 'score', v, 'reasons', to_jsonb(r));
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. The checks. Returns the ones it had enough history for.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_check_risk(p_run UUID, p_business_id UUID, p_as_of DATE, s JSONB)
RETURNS TEXT[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_done TEXT[] := ARRAY['possible_duplicate', 'cash_withdrawn', 'bank_charges', 'round_payments', 'personal_question'];
  v_first DATE; v_end DATE; v_from DATE; v_back DATE; v_month NUMERIC; v_used UUID[] := '{}'; r RECORD; x JSONB;
  v_min NUMERIC := (s->>'risk_min_amount')::numeric; v_large NUMERIC := (s->>'new_payee_amount')::numeric;
  D CONSTANT TEXT := 'Mon FMDD, YYYY';
BEGIN
  SELECT min(t.txn_date), max(t.txn_date) INTO v_first, v_end FROM public.client_statement_transactions t
  WHERE t.business_id = p_business_id AND t.status <> 'excluded' AND t.txn_date <= p_as_of;
  IF v_end IS NULL THEN RETURN '{}'; END IF;
  -- The latest recorded days, also when the books are behind
  v_from := v_end - (s->>'risk_days')::int; v_back := v_from - 365;

  -- What usually goes out in a month: the six months up to the last transaction
  IF v_end - v_first >= 45 THEN
    SELECT sum(l.amount) / (least(180, v_end - v_first + 1) / 30.4) INTO v_month
    FROM public._fi_risk_lines(p_business_id, v_end - 179, v_end) l WHERE l.direction = 'out' AND NOT l.transfer;
  END IF;

  -- ---- The same amount and payee within a few days --------------------------
  FOR r IN
    WITH l AS MATERIALIZED (SELECT * FROM public._fi_risk_lines(p_business_id, v_back, v_end) z WHERE NOT z.transfer AND z.amount >= v_min),
    g AS (SELECT l.*, CASE WHEN l.txn_date - lag(l.txn_date) OVER w <= (s->>'duplicate_days')::int THEN 0 ELSE 1 END AS starts FROM l
          WINDOW w AS (PARTITION BY l.direction, l.k, l.amount ORDER BY l.txn_date, l.id)),
    c AS (SELECT g.*, sum(g.starts) OVER (PARTITION BY g.direction, g.k, g.amount ORDER BY g.txn_date, g.id) AS grp FROM g),
    y AS (SELECT c.direction, c.k, c.amount, c.grp, count(*) AS n, min(c.txn_date) AS d1, max(c.txn_date) AS d2, max(c.label) AS label, array_agg(c.id) AS ids
          FROM c GROUP BY c.direction, c.k, c.amount, c.grp)
    SELECT y.* FROM y WHERE y.n >= 2 AND y.d2 >= v_from
      -- Happened at least twice before: normal for this payee
      AND (SELECT count(*) FROM y o WHERE o.direction = y.direction AND o.k = y.k AND o.amount = y.amount AND o.grp < y.grp AND o.n >= 2) < 2
      -- Already refunded
      AND NOT (y.direction = 'out' AND EXISTS (SELECT 1 FROM l f WHERE f.direction = 'in' AND f.k = y.k AND f.amount = y.amount AND f.txn_date BETWEEN y.d1 AND y.d2 + 30))
    ORDER BY y.amount * (y.n - 1) DESC, y.d2 DESC LIMIT 25
  LOOP
    x := public._fi_risk_score(r.amount * (r.n - 1), v_month, CASE WHEN r.n > 2 THEN 4 ELSE 2 END,
      format('The same amount appears %s times %s', r.n, CASE WHEN r.d1 = r.d2 THEN 'on one day' ELSE format('in %s days', r.d2 - r.d1 + 1) END), r.d2, p_as_of);
    PERFORM public._fi_detect(p_run, p_business_id, 'possible_duplicate', md5(concat_ws('|', r.direction, r.k, r.amount, r.d1)), date_trunc('month', r.d2)::date, 'risk', x->>'level', r.amount * (r.n - 1), jsonb_build_object(
      'title', left(CASE r.direction WHEN 'out' THEN format('Possible duplicate payment: %s', r.label) ELSE format('Possible duplicate deposit: %s', r.label) END, 200),
      'what', format('%s for %s appears %s times %s.', r.label, public._fi_money(r.amount), r.n, CASE WHEN r.d1 = r.d2 THEN 'on ' || to_char(r.d1, D) ELSE format('between %s and %s', to_char(r.d1, D), to_char(r.d2, D)) END),
      'why', CASE r.direction WHEN 'out' THEN 'It may have been paid or charged twice, or imported twice. It can also be two separate purchases.'
                  ELSE 'It may have been imported twice, which would count the income twice. It can also be two separate payments.' END,
      'impact', CASE r.direction WHEN 'out' THEN format('Up to %s may have been paid twice, or expenses may be too high by that amount.', public._fi_money(r.amount * (r.n - 1)))
                  ELSE format('Income may be too high by up to %s.', public._fi_money(r.amount * (r.n - 1))) END,
      'staff', 'Compare with the bank statement. If one is an extra copy, exclude it. If the bank really shows both, check the receipts or invoices.',
      'client', CASE r.direction WHEN 'out' THEN format('We see %s payments of %s to %s close together. Were these separate purchases? If not, please ask them for a refund and let us know.', r.n, public._fi_money(r.amount), r.label) END),
      x - 'level' || jsonb_build_object('amount', r.amount, 'count', r.n), public._fi_risk_evidence(r.ids));
    v_used := v_used || r.ids;
  END LOOP;

  -- ---- Checks that compare with the past: only with enough of it ------------
  IF v_first <= v_from THEN
    v_done := v_done || ARRAY['unusual_payment', 'new_payee', 'large_withdrawal', 'unusual_deposit', 'frequent_payee'];

    FOR r IN
      WITH l AS MATERIALIZED (SELECT * FROM public._fi_risk_lines(p_business_id, v_back, v_end) z WHERE NOT z.transfer AND z.direction = 'out' AND NOT z.generic)
      SELECT c.*, p.n, p.med, p.top, (SELECT array_agg(i.id) FROM (SELECT o.id FROM l o WHERE o.k = c.k AND o.txn_date < c.txn_date ORDER BY o.txn_date DESC LIMIT 6) i) AS before
      FROM l c CROSS JOIN LATERAL (SELECT count(*) AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY o.amount)::numeric AS med, max(o.amount) AS top
                                   FROM l o WHERE o.k = c.k AND o.txn_date < c.txn_date AND o.txn_date >= c.txn_date - 365) p
      WHERE c.txn_date > v_from AND NOT c.id = ANY (v_used) AND p.n >= 5 AND c.amount >= p.med * (s->>'unusual_times')::numeric AND c.amount > p.top AND c.amount - p.med >= v_min
      ORDER BY c.amount DESC, c.id LIMIT 25
    LOOP
      x := public._fi_risk_score(r.amount - r.med, v_month, CASE WHEN r.amount >= 10 * r.med THEN 3 ELSE 2 END, format('It is %s times the usual amount for this payee', round(r.amount / r.med, 1)), r.txn_date, p_as_of);
      PERFORM public._fi_detect(p_run, p_business_id, 'unusual_payment', md5(concat_ws('|', r.k, r.amount, r.txn_date)), date_trunc('month', r.txn_date)::date, 'risk', x->>'level', r.amount, jsonb_build_object(
        'title', left(format('Unusual amount paid: %s', r.label), 200),
        'what', format('%s was paid to %s on %s. The %s payments in the year before were usually about %s, and never more than %s.', public._fi_money(r.amount), r.label, to_char(r.txn_date, D), r.n, public._fi_money(r.med), public._fi_money(r.top)),
        'why', 'A payment far above the usual can be a one-time purchase, a typing mistake or a charge nobody agreed to.',
        'impact', format('%s more than usual.', public._fi_money(r.amount - r.med)),
        'staff', 'Ask for the invoice or receipt and check the amount. If it is a large item such as equipment, check its category too.',
        'client', format('Your payment of %s to %s on %s was higher than usual. Please send us the invoice or tell us what it was for.', public._fi_money(r.amount), r.label, to_char(r.txn_date, D))),
        x - 'level' || jsonb_build_object('amount', r.amount, 'usual', round(r.med, 2), 'highest_before', r.top), public._fi_risk_evidence(r.id || r.before));
      v_used := v_used || r.id;
    END LOOP;

    FOR r IN
      WITH l AS MATERIALIZED (SELECT * FROM public._fi_risk_lines(p_business_id, v_back, v_end) z WHERE NOT z.transfer AND z.direction = 'out' AND NOT z.generic)
      SELECT l.k, max(l.label) AS label, min(l.txn_date) AS d1, max(l.txn_date) AS d2, count(*) AS n, sum(l.amount) AS total, max(l.amount) AS top, array_agg(l.id) AS ids FROM l GROUP BY l.k
      HAVING min(l.txn_date) > v_from AND min(l.txn_date) >= v_first + 90 AND max(l.amount) >= v_large
      ORDER BY 6 DESC, 1 LIMIT 25
    LOOP
      IF r.ids <@ v_used THEN CONTINUE; END IF;
      x := public._fi_risk_score(r.total, v_month, 1, 'There is no earlier payment to this payee in the past year', r.d2, p_as_of);
      PERFORM public._fi_detect(p_run, p_business_id, 'new_payee', md5(r.k), date_trunc('month', r.d1)::date, 'risk', x->>'level', r.total, jsonb_build_object(
        'title', left(format('Large payment to a new payee: %s', r.label), 200),
        'what', format('%s was paid to %s, starting %s. The books show no payment to them in the year before.', public._fi_money(r.total), r.label, to_char(r.d1, D)),
        'why', 'Most new payees are fine. The first large payment is the best moment to confirm who they are and what was bought.',
        'impact', format('%s has no history to compare it with.', public._fi_money(r.total)),
        'staff', 'Get the invoice or contract and check the category. If this is a contractor, ask for a W-9 now.',
        'client', format('We see a first payment to %s for %s. Please send us the invoice and tell us what it was for.', r.label, public._fi_money(r.top))),
        x - 'level' || jsonb_build_object('amount', r.total, 'count', r.n), public._fi_risk_evidence(r.ids));
      v_used := v_used || r.ids;
    END LOOP;

    -- Larger than anything in the year before, in or out
    FOR r IN
      WITH l AS MATERIALIZED (SELECT * FROM public._fi_risk_lines(p_business_id, v_back, v_end) z WHERE NOT z.transfer)
      SELECT c.*, p.n, p.top, p.usual FROM l c CROSS JOIN LATERAL (SELECT count(*) AS n, max(o.amount) AS top, percentile_cont(0.5) WITHIN GROUP (ORDER BY o.amount)::numeric AS usual
                                                     FROM l o WHERE o.direction = c.direction AND o.txn_date < c.txn_date AND o.txn_date >= c.txn_date - 365) p
      WHERE c.txn_date > v_from AND NOT c.id = ANY (v_used) AND p.n >= CASE c.direction WHEN 'out' THEN 20 ELSE 6 END AND c.amount >= 1.5 * p.top AND c.amount >= v_large
      ORDER BY c.amount DESC, c.id LIMIT 25
    LOOP
      -- Money coming in is a question about its source, so never critical
      x := public._fi_risk_score(r.amount, v_month, CASE WHEN r.amount >= 3 * r.top THEN 3 ELSE 2 END, format('It is %s times the largest one in the year before', round(r.amount / r.top, 1)), r.txn_date, p_as_of,
        CASE r.direction WHEN 'out' THEN 'critical' ELSE 'high' END);
      IF r.direction = 'out' THEN
        PERFORM public._fi_detect(p_run, p_business_id, 'large_withdrawal', md5(concat_ws('|', r.k, r.amount, r.txn_date)), date_trunc('month', r.txn_date)::date, 'risk', x->>'level', r.amount, jsonb_build_object(
          'title', left(format('Unusually large withdrawal: %s', r.label), 200),
          'what', format('%s left the bank on %s (%s). The largest payment in the year before was %s.', public._fi_money(r.amount), to_char(r.txn_date, D), r.label, public._fi_money(r.top)),
          'why', 'It can be a planned purchase, a loan payoff or money the owner took out. Each is recorded differently.',
          'impact', format('%s less cash. Recorded in the wrong place, it would change profit by the same amount.', public._fi_money(r.amount)),
          'staff', 'Confirm what it was for and who approved it, then check its category.',
          'client', format('%s left your account on %s (%s). Please tell us what it was for and send any paperwork.', public._fi_money(r.amount), to_char(r.txn_date, D), r.label)),
          x - 'level' || jsonb_build_object('amount', r.amount, 'highest_before', r.top), public._fi_risk_evidence(ARRAY[r.id]));
      ELSE
        PERFORM public._fi_detect(p_run, p_business_id, 'unusual_deposit', md5(concat_ws('|', r.k, r.amount, r.txn_date)), date_trunc('month', r.txn_date)::date, 'risk', x->>'level', r.amount, jsonb_build_object(
          'title', left(format('Unusually large deposit: %s', r.label), 200),
          'what', format('%s came in on %s (%s). The largest deposit in the year before was %s.', public._fi_money(r.amount), to_char(r.txn_date, D), r.label, public._fi_money(r.top)),
          'why', 'It may be a good sale, but also a loan, money the owner put in, or the sale of equipment. Those are not regular income.',
          'impact', format('If it is not a sale, recording it as income would overstate income by up to %s.', public._fi_money(r.amount)),
          'staff', 'Find out where the money came from before choosing a category.',
          'client', format('%s came into your account on %s. Was this a customer payment, a loan, or your own money?', public._fi_money(r.amount), to_char(r.txn_date, D))),
          x - 'level' || jsonb_build_object('amount', r.amount, 'highest_before', r.top), public._fi_risk_evidence(ARRAY[r.id]));
      END IF;
      v_used := v_used || r.id;
    END LOOP;

    -- Someone charging much more often than before
    IF v_end - v_first >= 210 THEN
      FOR r IN
        WITH l AS MATERIALIZED (SELECT * FROM public._fi_risk_lines(p_business_id, v_end - 209, v_end) z WHERE NOT z.transfer AND z.direction = 'out' AND NOT z.generic)
        SELECT l.k, max(l.label) AS label, count(*) FILTER (WHERE l.txn_date > v_end - 30) AS n, count(*) FILTER (WHERE l.txn_date <= v_end - 30) / 6.0 AS usual,
               sum(l.amount) FILTER (WHERE l.txn_date > v_end - 30) AS total, array_agg(l.id) FILTER (WHERE l.txn_date > v_end - 30) AS ids
        FROM l GROUP BY l.k
        HAVING count(*) FILTER (WHERE l.txn_date > v_end - 30) >= 5 AND count(*) FILTER (WHERE l.txn_date <= v_end - 30) >= 3
           AND count(*) FILTER (WHERE l.txn_date > v_end - 30) >= 3 * count(*) FILTER (WHERE l.txn_date <= v_end - 30) / 6.0 AND sum(l.amount) FILTER (WHERE l.txn_date > v_end - 30) >= v_min
        ORDER BY 5 DESC, 1 LIMIT 25
      LOOP
        x := public._fi_risk_score(r.total, v_month, 2, format('%s payments in 30 days, against about %s a month before', r.n, round(r.usual, 1)), v_end, p_as_of, 'moderate');
        PERFORM public._fi_detect(p_run, p_business_id, 'frequent_payee', md5(r.k), NULL, 'risk', x->>'level', r.n, jsonb_build_object(
          'title', left(format('Paid much more often than usual: %s', r.label), 200),
          'what', format('%s was paid %s times in the 30 days to %s, %s in total. Before that it was about %s a month.', r.label, r.n, to_char(v_end, D), public._fi_money(r.total), round(r.usual, 1)),
          'why', 'Many payments in a short time can be a busy period, repeated charges by mistake, or a card someone else is using.',
          'impact', format('%s in 30 days.', public._fi_money(r.total)),
          'staff', 'Look through the payments for ones nobody recognizes, and check whether the client knows why there are more.',
          'client', format('%s charged you %s times in the last month, more than usual. Do you recognize all of these?', r.label, r.n)),
          x - 'level' || jsonb_build_object('amount', r.total, 'count', r.n, 'usual', round(r.usual, 1)), public._fi_risk_evidence(r.ids));
      END LOOP;
    END IF;
  END IF;

  -- ---- Cash taken out --------------------------------------------------------
  SELECT count(*) AS n, sum(l.amount) AS total, max(l.txn_date) AS d2, array_agg(l.id) AS ids INTO r FROM public._fi_risk_lines(p_business_id, v_from + 1, v_end) l
  WHERE l.direction = 'out' AND NOT l.transfer AND l.raw ~ '(\matm\M|cash (withdrawal|w/?d)|(counter|teller) withdrawal|withdrawal cash|cash advance)' AND l.raw !~ 'atm.*\mfee\M';
  IF r.total >= (s->>'cash_amount')::numeric THEN
    x := public._fi_risk_score(r.total, v_month, CASE WHEN r.n >= 5 THEN 2 ELSE 1 END, format('%s cash withdrawal(s) in %s days', r.n, s->>'risk_days'), r.d2, p_as_of);
    PERFORM public._fi_detect(p_run, p_business_id, 'cash_withdrawn', NULL, NULL, 'risk', x->>'level', r.total, jsonb_build_object(
      'title', 'Cash taken out of the bank',
      'what', format('%s was taken out in cash in %s withdrawal(s) in the %s days to %s.', public._fi_money(r.total), r.n, s->>'risk_days', to_char(v_end, D)),
      'why', 'The bank only shows that cash was taken, not what it was used for. Without receipts it can''t be claimed as an expense.',
      'impact', format('Up to %s may have no support as a business expense.', public._fi_money(r.total)),
      'staff', 'Ask for receipts. Record the part without them as money the owner took out, if that is what it was.',
      'client', format('You took out %s in cash over the last few months. Please send us receipts for what was spent on the business, and tell us how much was for yourself.', public._fi_money(r.total))),
      x - 'level' || jsonb_build_object('amount', r.total, 'count', r.n), public._fi_risk_evidence(r.ids));
  END IF;

  -- ---- Overdrafts and returned payments ---------------------------------------
  SELECT count(*) AS n, sum(l.amount) AS total, max(l.txn_date) AS d2, array_agg(l.id) AS ids INTO r FROM public._fi_risk_lines(p_business_id, v_from + 1, v_end) l
  WHERE l.raw ~ '(overdraft|over draft|\mnsf\M|insufficient fund|non.?sufficient|returned (item|check|payment|deposit|ach)|return(ed)? item|\mod fee\M|uncollected fund)';
  IF r.n > 0 THEN
    x := public._fi_risk_score(r.total, v_month, CASE WHEN r.n >= 6 THEN 4 WHEN r.n >= 3 THEN 3 ELSE 1 END, format('%s in %s days', r.n, s->>'risk_days'), r.d2, p_as_of);
    PERFORM public._fi_detect(p_run, p_business_id, 'bank_charges', NULL, NULL, 'risk', x->>'level', r.n, jsonb_build_object(
      'title', 'Overdrafts or returned payments',
      'what', format('The bank shows %s overdraft or returned payment line(s) in the %s days to %s, %s in total.', r.n, s->>'risk_days', to_char(v_end, D), public._fi_money(r.total)),
      'why', 'They show that the account ran short, or that a customer''s payment did not clear. Banks and lenders look at this too.',
      'impact', format('%s in charges or returned amounts.', public._fi_money(r.total)),
      'staff', 'Check which payment caused each one. If a customer''s payment came back, put the invoice back to unpaid.',
      'client', 'Your bank charged for an overdraft or returned a payment. Keeping a small reserve in the account, or moving payment dates, can prevent this. We can help you plan it.'),
      x - 'level' || jsonb_build_object('amount', r.total, 'count', r.n), public._fi_risk_evidence(r.ids));
  END IF;

  -- ---- Different round amounts to one payee ------------------------------------
  FOR r IN
    SELECT l.k, max(l.label) AS label, count(*) AS n, sum(l.amount) AS total, max(l.txn_date) AS d2, array_agg(l.id) AS ids
    FROM public._fi_risk_lines(p_business_id, v_from + 1, v_end) l
    WHERE l.direction = 'out' AND NOT l.transfer AND NOT l.generic AND l.amount >= 500 AND l.amount % 100 = 0
    GROUP BY l.k HAVING count(*) >= 3 AND count(DISTINCT l.amount) >= 2 ORDER BY 4 DESC, 1 LIMIT 25
  LOOP
    x := public._fi_risk_score(r.total, v_month, 0, format('%s payments in round amounts that differ', r.n), r.d2, p_as_of, 'moderate');
    PERFORM public._fi_detect(p_run, p_business_id, 'round_payments', md5(r.k), NULL, 'risk', x->>'level', r.total, jsonb_build_object(
      'title', left(format('Round amounts paid: %s', r.label), 200),
      'what', format('%s was paid %s times in round amounts in the %s days to %s, %s in total.', r.label, r.n, s->>'risk_days', to_char(v_end, D), public._fi_money(r.total)),
      'why', 'Invoices rarely come to round amounts. These are often deposits, loans, or payments to a person without an invoice.',
      'impact', format('%s may need an invoice or a different category.', public._fi_money(r.total)),
      'staff', 'Ask for the invoices. If this is a person doing work, check whether a 1099 will be needed.',
      'client', format('We need the invoices or a short note for your payments to %s, %s in total.', r.label, public._fi_money(r.total))),
      x - 'level' || jsonb_build_object('amount', r.total, 'count', r.n), public._fi_risk_evidence(r.ids));
  END LOOP;

  -- ---- Purchases that may be personal ------------------------------------------
  SELECT count(*) AS n, sum(l.amount) AS total, max(l.txn_date) AS d2, array_agg(l.id ORDER BY l.amount DESC) AS ids INTO r FROM public._fi_risk_lines(p_business_id, v_from + 1, v_end) l
  WHERE l.direction = 'out' AND NOT l.transfer AND ((l.expense AND l.kind = 'personal')
    OR ((l.expense OR l.waiting) AND l.raw ~ '\m(netflix|spotify|hulu|disney ?plus|hbo ?max|paramount\+?|playstation|xbox|nintendo|steam ?games|steampowered|tinder|bumble|hinge|petco|petsmart|chewy|sephora|ulta|victorias? secret|casino|draftkings|fanduel|lottery|day ?care|tuition)\M'));
  IF r.total >= v_min THEN
    x := public._fi_risk_score(r.total, v_month, CASE WHEN r.n >= 5 THEN 2 ELSE 1 END, format('%s purchase(s) of a kind that is often personal', r.n), r.d2, p_as_of, 'moderate');
    PERFORM public._fi_detect(p_run, p_business_id, 'personal_question', NULL, NULL, 'risk', x->>'level', r.total, jsonb_build_object(
      'title', 'Purchases that may be personal',
      'what', format('%s purchase(s) in the %s days to %s, %s in total, are of a kind that is often personal and are recorded, or waiting to be recorded, as business spending.', r.n, s->>'risk_days', to_char(v_end, D), public._fi_money(r.total)),
      'why', 'Personal spending is not deductible. Some businesses do have a good reason for these, so it is worth asking.',
      'impact', format('Expenses may be too high by up to %s.', public._fi_money(r.total)),
      'staff', 'Ask the client about each one. Move the personal ones to owner draws.',
      'client', 'A few purchases could be either business or personal. Please tell us which were for the business. We will send you the list.'),
      x - 'level' || jsonb_build_object('amount', r.total, 'count', r.n), public._fi_risk_evidence(r.ids));
  END IF;
  RETURN v_done;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Settings, the analysis and the overview: same as before, plus the above
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_setting_defs()
RETURNS TABLE (key TEXT, val NUMERIC, lo NUMERIC, hi NUMERIC) LANGUAGE sql IMMUTABLE AS $$
  VALUES ('min_amount', 250, 0, 1000000),          -- smaller differences are ignored
         ('cash_days_moderate', 60, 1, 730), ('cash_days_high', 30, 1, 730), ('cash_days_critical', 14, 0, 730),
         ('outflow_spike_ratio', 1.5, 1.05, 20), ('category_spike_ratio', 1.5, 1.05, 20),
         ('revenue_drop_pct', 15, 1, 100), ('expense_rise_pct', 15, 1, 1000),
         ('margin_drop_points', 5, 1, 100), ('payee_rise_pct', 20, 1, 1000),
         ('books_behind_days', 45, 10, 365), ('review_days', 30, 1, 365),
         ('undeposited_days', 30, 1, 365), ('reconcile_days', 60, 15, 730),
         ('late_payer_days', 15, 1, 365), ('customer_share_pct', 50, 10, 100), ('bills_ahead_days', 14, 1, 90),
         ('risk_days', 90, 30, 365), ('risk_min_amount', 100, 0, 1000000), ('duplicate_days', 3, 1, 30), ('unusual_times', 3, 1.5, 50),
         ('new_payee_amount', 1000, 0, 1000000), ('cash_amount', 1000, 0, 1000000);
$$;

CREATE OR REPLACE FUNCTION public._fi_analyze(p_business_id UUID, p_as_of DATE, p_trigger TEXT, p_user UUID)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_run UUID;
  s JSONB := public._fi_thresholds(p_business_id);
  v_min NUMERIC := (s->>'min_amount')::numeric;
  w RECORD; r RECORD;
  n INTEGER := 0;                       -- months of history used; index n = the month being looked at
  v_from DATE; v_eval_end DATE; v_mon TEXT; v_period3 TEXT; v_prior3 TEXT;
  m DATE[]; rev NUMERIC[]; ex NUMERIC[]; net NUMERIC[]; cin NUMERIC[]; cout NUMERIC[]; op NUMERIC[];
  v_done TEXT[] := ARRAY[]::TEXT[];
  v_cash NUMERIC; v_a NUMERIC; v_b NUMERIC; v_c NUMERIC; v_days NUMERIC; v_pct NUMERIC;
  v_sev TEXT; v_n INTEGER; v_ev JSONB; v_series JSONB; v_d DATE;
  v_pending INTEGER; v_pending_amt NUMERIC;
  v_ca NUMERIC; v_cl NUMERIC; v_debt NUMERIC; v_ar NUMERIC; v_ap NUMERIC;
BEGIN
  INSERT INTO public.fi_runs (business_id, as_of, trigger, requested_by)
  VALUES (p_business_id, p_as_of, p_trigger, p_user) RETURNING id INTO v_run;

  SELECT * INTO w FROM public._fi_window(p_business_id, p_as_of);
  SELECT count(*), COALESCE(sum(t.amount), 0) INTO v_pending, v_pending_amt
  FROM public.client_statement_transactions t
  WHERE t.business_id = p_business_id AND t.status = 'for_review' AND t.txn_date <= p_as_of;

  -- ---- Bank lines nobody has reviewed (works even with nothing posted) ------
  v_done := v_done || 'unreviewed_lines'::text;
  v_d := p_as_of - (s->>'review_days')::int;
  SELECT count(*) AS count, sum(t.amount) FILTER (WHERE t.direction = 'in') AS money_in, sum(t.amount) FILTER (WHERE t.direction = 'out') AS money_out, min(t.txn_date) AS oldest
    INTO r FROM public.client_statement_transactions t
    WHERE t.business_id = p_business_id AND t.status = 'for_review' AND t.txn_date < v_d;
  IF r.count > 0 THEN
    SELECT jsonb_agg(x) INTO v_ev FROM (
      SELECT 'bank_line' AS kind, t.id AS bank_line_id, COALESCE(NULLIF(t.payee, ''), t.description) AS label, t.txn_date AS date,
             CASE t.direction WHEN 'in' THEN t.amount ELSE -t.amount END AS amount
      FROM public.client_statement_transactions t
      WHERE t.business_id = p_business_id AND t.status = 'for_review' AND t.txn_date < v_d
      ORDER BY t.amount DESC, t.id LIMIT 8) x;
    PERFORM public._fi_detect(v_run, p_business_id, 'unreviewed_lines', NULL, NULL, 'books_quality',
      CASE WHEN r.count >= 100 THEN 'high' WHEN r.count >= 10 THEN 'moderate' ELSE 'low' END, r.count, jsonb_build_object(
      'title', 'Bank transactions waiting for review',
      'what', format('%s bank transaction(s) older than %s days have not been reviewed. The oldest is dated %s.', r.count, s->>'review_days', to_char(r.oldest, 'Mon FMDD, YYYY')),
      'why', 'Until they are reviewed they are not in the books, so reports, balances and this analysis leave them out.',
      'impact', format('%s of money in and %s of money out are missing from the figures.', public._fi_money(r.money_in), public._fi_money(r.money_out)),
      'staff', 'Review and approve these transactions, or exclude the ones that do not belong. Then run the analysis again.'),
      jsonb_build_object('count', r.count, 'oldest', r.oldest), v_ev);
  END IF;

  -- ---- Customer invoices and vendor bills (don't need a ledger) -------------
  -- ---- Checks of the other updates, where installed (in any order) ---------
  IF to_regprocedure('public._fi_check_bank(uuid,uuid)') IS NOT NULL THEN
    EXECUTE 'SELECT $1 || public._fi_check_bank($2, $3)' INTO v_done USING v_done, v_run, p_business_id;
  END IF;
  IF to_regprocedure('public._fi_check_risk(uuid,uuid,date,jsonb)') IS NOT NULL THEN
    EXECUTE 'SELECT $1 || public._fi_check_risk($2, $3, $4, $5)' INTO v_done USING v_done, v_run, p_business_id, p_as_of, s;
  END IF;

  v_done := v_done || public._fi_check_arap(v_run, p_business_id, p_as_of, s, w.books_through);

  IF w.books_through IS NULL THEN
    UPDATE public.fi_findings SET cleared_at = now()
      WHERE business_id = p_business_id AND check_key = ANY (v_done) AND last_run_id IS DISTINCT FROM v_run AND cleared_at IS NULL;
    UPDATE public.fi_runs SET status = 'no_data', checks_done = v_done, finished_at = clock_timestamp(),
      completeness = jsonb_build_object('months', 0, 'pending_lines', v_pending, 'pending_amount', v_pending_amt) WHERE id = v_run;
    RETURN v_run;
  END IF;

  -- ---- Balances -------------------------------------------------------------
  SELECT COALESCE(sum(b.balance) FILTER (WHERE b.is_cash), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.is_cash OR b.report_group IN ('asset.receivable', 'asset.inventory', 'asset.other_current')), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.report_group IN ('liability.payable', 'liability.credit_card', 'liability.other_current')), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.report_group IN ('liability.loan', 'liability.credit_card', 'liability.other')), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.report_group = 'asset.receivable'), 0),
         COALESCE(sum(b.balance) FILTER (WHERE b.report_group = 'liability.payable'), 0)
    INTO v_cash, v_ca, v_cl, v_debt, v_ar, v_ap
  FROM public._fi_balances(p_business_id, p_as_of) b;

  v_done := v_done || 'negative_cash'::text;
  FOR r IN SELECT * FROM public._fi_balances(p_business_id, p_as_of) b WHERE b.is_cash AND b.balance < 0 ORDER BY b.balance LOOP
    PERFORM public._fi_detect(v_run, p_business_id, 'negative_cash', r.account_id::text, NULL, 'cash_flow',
      CASE WHEN v_cash < 0 THEN 'critical' ELSE 'high' END, -r.balance, jsonb_build_object(
      'title', format('%s has a negative balance', r.account_name),
      'what', format('The books show %s in %s on %s.', public._fi_money(r.balance), r.account_name, to_char(p_as_of, 'Mon FMDD, YYYY')),
      'why', 'Either the account is overdrawn, or deposits or transfers are missing from the books. Both need attention.',
      'impact', format('If the account is really overdrawn, %s is needed to bring it back to zero, before any bank fees.', public._fi_money(-r.balance)),
      'staff', 'Compare the balance with the latest bank statement. Look for missing deposits, transfers recorded once instead of twice, and duplicate payments.',
      'client', format('Our records show %s below zero. Please send us the latest statement for this account so we can confirm the balance, and hold non-urgent payments from it until we do.', r.account_name)),
      jsonb_build_object('balance', r.balance, 'total_cash', v_cash),
      jsonb_build_array(jsonb_build_object('kind', 'account', 'account_id', r.account_id, 'label', r.account_name, 'date', p_as_of, 'amount', r.balance)));
  END LOOP;

  -- ---- Books quality --------------------------------------------------------
  v_done := v_done || ARRAY['books_behind', 'uncategorized', 'undeposited', 'unclassified', 'unreconciled'];
  v_n := p_as_of - w.books_through;
  IF v_n > (s->>'books_behind_days')::int THEN
    PERFORM public._fi_detect(v_run, p_business_id, 'books_behind', NULL, NULL, 'books_quality',
      CASE WHEN v_n > 2 * (s->>'books_behind_days')::int THEN 'high' ELSE 'moderate' END, v_n, jsonb_build_object(
      'title', 'The books are behind',
      'what', format('The last recorded activity is from %s, %s days ago.', to_char(w.books_through, 'Mon FMDD, YYYY'), v_n),
      'why', 'Newer problems cannot be seen until the books catch up. This analysis only covers the period that is recorded.',
      'impact', 'Cash, profit and tax estimates may be out of date. The amount cannot be estimated until the missing activity is recorded.',
      'staff', 'Import the missing bank statements and approve the transactions.',
      'client', format('We have your records up to %s. Please send us the bank and credit card statements since then so we can bring your books up to date.', to_char(w.books_through, 'Mon FMDD, YYYY'))),
      jsonb_build_object('books_through', w.books_through, 'days', v_n));
  END IF;

  v_d := (date_trunc('month', p_as_of) - interval '11 months')::date;
  SELECT COALESCE(sum(abs(x.amount)), 0) INTO v_a FROM public._fi_account_months(p_business_id, v_d, p_as_of) x
    WHERE x.system_key IN ('uncategorized_income', 'uncategorized_expense');
  SELECT COALESCE(sum(abs(x.amount)), 0) INTO v_b FROM public._fi_account_months(p_business_id, v_d, p_as_of) x;
  IF v_a > 0 AND v_a >= v_min THEN
    SELECT jsonb_agg(x) INTO v_ev FROM (
      SELECT 'entry' AS kind, l.entry_id, COALESCE(NULLIF(l.description, ''), l.memo) AS label, l.entry_date AS date, l.debit + l.credit AS amount
      FROM public.ledger_lines l JOIN public._fi_entries(p_business_id, v_d, p_as_of) e ON e.entry_id = l.entry_id
      JOIN public.chart_of_accounts a ON a.id = l.account_id AND a.system_key IN ('uncategorized_income', 'uncategorized_expense')
      ORDER BY l.debit + l.credit DESC, l.line_id LIMIT 8) x;
    PERFORM public._fi_detect(v_run, p_business_id, 'uncategorized', NULL, NULL, 'books_quality',
      CASE WHEN v_a > 0.05 * v_b THEN 'moderate' ELSE 'low' END, v_a, jsonb_build_object(
      'title', 'Uncategorized income or expenses',
      'what', format('%s recorded since %s is in an "Uncategorized" account.', public._fi_money(v_a), to_char(v_d, 'FMMonth YYYY')),
      'why', 'Uncategorized amounts make category reports unreliable and can cause deductions to be missed at tax time.',
      'impact', format('Up to %s of deductions or income could end up on the wrong line.', public._fi_money(v_a)),
      'staff', 'Open each transaction and choose the right category. Ask the client where the purpose is not clear.',
      'client', 'A few of your transactions need more detail before we can categorize them. We will send you a short list; a one-line note on what each was for is enough.'),
      jsonb_build_object('amount', v_a, 'since', v_d), v_ev);
  END IF;

  v_d := p_as_of - (s->>'undeposited_days')::int;
  SELECT greatest(0, COALESCE(sum(l.debit - l.credit) FILTER (WHERE l.entry_date <= v_d), 0) - COALESCE(sum(l.credit) FILTER (WHERE l.entry_date > v_d), 0))
    INTO v_a FROM public.ledger_lines l JOIN public.chart_of_accounts a ON a.id = l.account_id AND a.system_key = 'undeposited_funds'
    WHERE l.business_id = p_business_id AND l.entry_date <= p_as_of;
  IF v_a > 0 AND v_a >= v_min THEN
    PERFORM public._fi_detect(v_run, p_business_id, 'undeposited', NULL, NULL, 'books_quality', 'moderate', v_a, jsonb_build_object(
      'title', 'Old balance in Undeposited Funds',
      'what', format('%s has been in Undeposited Funds for more than %s days.', public._fi_money(v_a), s->>'undeposited_days'),
      'why', 'Customer payments wait here until they are matched to a bank deposit. Old amounts usually mean the deposit was recorded separately, which can count income twice, or that a payment was never deposited.',
      'impact', format('Income could be overstated, or cash missing, by up to %s.', public._fi_money(v_a)),
      'staff', 'Match these payments to the bank deposits they were part of. If the deposit was posted as income, correct it so the income counts once.'),
      jsonb_build_object('amount', v_a));
  END IF;

  SELECT count(*) AS count, sum(abs(b.balance)) AS sum, jsonb_agg(jsonb_build_object('kind', 'account', 'account_id', b.account_id, 'label', b.account_name, 'date', p_as_of, 'amount', b.balance)) AS ev
    INTO r FROM public._fi_balances(p_business_id, p_as_of) b WHERE b.account_class IS NULL AND b.balance <> 0;
  IF r.count > 0 THEN
    PERFORM public._fi_detect(v_run, p_business_id, 'unclassified', NULL, NULL, 'books_quality', 'high', r.sum, jsonb_build_object(
      'title', 'Accounts without a type',
      'what', format('%s account(s) with a balance have no account type.', r.count),
      'why', 'They are left out of every total, so the balance sheet will not balance.',
      'impact', format('%s is missing from the financial statements.', public._fi_money(r.sum)),
      'staff', 'Set the type of these accounts in the chart of accounts.'), jsonb_build_object('count', r.count, 'amount', r.sum), r.ev);
  END IF;

  v_d := p_as_of - (s->>'reconcile_days')::int;
  SELECT count(*) AS count, jsonb_agg(jsonb_build_object('kind', 'account', 'account_id', x.id, 'label', x.name || CASE WHEN x.last IS NULL THEN ' (never reconciled)' ELSE ' (last reconciled ' || to_char(x.last, 'Mon FMDD, YYYY') || ')' END) ORDER BY x.last NULLS FIRST, x.name) AS ev
    INTO r FROM (
      SELECT a.id, a.name, (SELECT max(br.period_end) FROM public.bank_reconciliations br WHERE br.account_id = a.id AND br.status = 'reconciled') AS last
      FROM public.chart_of_accounts a
      WHERE a.business_id = p_business_id AND a.is_bank_account AND a.is_active AND a.name <> 'Cash on Hand'
        AND EXISTS (SELECT 1 FROM public.ledger_lines l WHERE l.account_id = a.id AND l.entry_date < v_d)) x
    WHERE x.last IS NULL OR x.last < v_d;
  IF r.count > 0 THEN
    PERFORM public._fi_detect(v_run, p_business_id, 'unreconciled', NULL, NULL, 'books_quality', 'low', r.count, jsonb_build_object(
      'title', 'Bank accounts not reconciled',
      'what', format('%s account(s) have not been reconciled in the last %s days.', r.count, s->>'reconcile_days'),
      'why', 'Reconciling proves the books agree with the bank. Until then, missing or duplicate transactions can go unnoticed.',
      'impact', 'Unknown until the accounts are reconciled.',
      'staff', 'Reconcile these accounts to their latest statements.'), jsonb_build_object('count', r.count), r.ev);
  END IF;

  -- ---- Trends over complete months -----------------------------------------
  n := least(w.months, 24);
  IF n >= 1 THEN
    v_from := (w.eval_month - make_interval(months => n - 1))::date;
    v_eval_end := (w.eval_month + interval '1 month - 1 day')::date;
    v_mon := to_char(w.eval_month, 'FMMonth YYYY');
    SELECT array_agg(x.month ORDER BY x.month), array_agg(x.revenue ORDER BY x.month), array_agg(x.expenses ORDER BY x.month),
           array_agg(x.net_profit ORDER BY x.month), array_agg(x.cash_in ORDER BY x.month), array_agg(x.cash_out ORDER BY x.month),
           array_agg(x.operating_cash ORDER BY x.month)
      INTO m, rev, ex, net, cin, cout, op
    FROM public._fi_monthly(p_business_id, v_from, v_eval_end) x;
  END IF;

  IF n >= 3 THEN
    v_period3 := to_char(m[n-2], 'Mon YYYY') || ' to ' || to_char(m[n], 'Mon YYYY');

    v_done := v_done || 'cash_runway'::text;
    v_a := public._fi_avg(cout, n-2, n);
    IF v_cash > 0 AND v_a > 0 AND v_a >= v_min THEN
      v_days := floor(v_cash / (v_a * 12 / 365));
      v_sev := CASE WHEN v_days < (s->>'cash_days_critical')::numeric THEN 'critical'
                    WHEN v_days < (s->>'cash_days_high')::numeric THEN 'high'
                    WHEN v_days < (s->>'cash_days_moderate')::numeric THEN 'moderate' END;
      IF v_sev IS NOT NULL THEN
        SELECT jsonb_agg(jsonb_build_object('kind', 'account', 'account_id', b.account_id, 'label', b.account_name, 'date', p_as_of, 'amount', b.balance) ORDER BY b.balance DESC)
          INTO v_ev FROM public._fi_balances(p_business_id, p_as_of) b WHERE b.is_cash AND b.balance <> 0;
        PERFORM public._fi_detect(v_run, p_business_id, 'cash_runway', NULL, NULL, 'cash_flow', v_sev, 365 / greatest(v_days, 1), jsonb_build_object(
          'title', 'Low cash cushion',
          'what', format('Cash on hand is %s. Money going out averaged %s a month (%s), so cash covers about %s days of spending.', public._fi_money(v_cash), public._fi_money(v_a), v_period3, v_days),
          'why', 'A small cushion leaves little room for a late customer payment or an unexpected bill.',
          'impact', format('If no money came in, cash would run out in about %s days. Money coming in averaged %s a month over the same period.', v_days, public._fi_money(public._fi_avg(cin, n-2, n))),
          'staff', 'Check the cash balance against the bank, then list the bills, payroll and taxes due in the next 30 days and the income expected.',
          'client', format('Your cash covers about %s days of typical spending. We suggest going over the next month''s bills with us, following up on unpaid invoices, and putting off spending that can wait.', v_days)),
          jsonb_build_object('cash', v_cash, 'average_monthly_out', v_a, 'days', v_days), v_ev);
      END IF;
    END IF;

    v_done := v_done || 'operating_cash_negative'::text;
    SELECT jsonb_agg(jsonb_build_object('month', to_char(m[i], 'YYYY-MM'), 'amount', op[i]) ORDER BY i) INTO v_series FROM generate_series(greatest(1, n-5), n) i;
    v_a := op[n-2] + op[n-1] + op[n];
    IF op[n-2] < 0 AND op[n-1] < 0 AND op[n] < 0 AND -v_a >= v_min THEN
      PERFORM public._fi_detect(v_run, p_business_id, 'operating_cash_negative', NULL, NULL, 'cash_flow',
        CASE WHEN v_cash <= 0 OR -v_a > v_cash THEN 'high' ELSE 'moderate' END, -v_a, jsonb_build_object(
        'title', 'Operations are using cash',
        'what', format('Day-to-day operations used more cash than they brought in for three months in a row: %s in total (%s).', public._fi_money(-v_a), v_period3),
        'why', 'A business that spends more than it collects has to rely on savings, loans or the owner to keep going.',
        'impact', format('At this rate, cash falls by about %s a month. Cash on hand is %s.', public._fi_money(-v_a / 3), public._fi_money(v_cash)),
        'staff', 'Find out whether customers are paying slower, costs have gone up or sales are down. The cash flow page shows each month.',
        'client', format('Over the last three months your day-to-day operations used about %s more cash than they brought in. Let''s look at when customers pay and which costs could be reduced.', public._fi_money(-v_a))),
        jsonb_build_object('total', v_a, 'series', v_series));
    END IF;

    v_done := v_done || 'net_loss'::text;
    v_a := net[n-2] + net[n-1] + net[n]; v_b := rev[n-2] + rev[n-1] + rev[n];
    SELECT jsonb_agg(jsonb_build_object('month', to_char(m[i], 'YYYY-MM'), 'amount', net[i]) ORDER BY i) INTO v_series FROM generate_series(greatest(1, n-5), n) i;
    IF v_a < 0 AND -v_a >= v_min THEN
      PERFORM public._fi_detect(v_run, p_business_id, 'net_loss', NULL, NULL, 'profitability',
        CASE WHEN -v_a > 0.10 * v_b THEN 'high' ELSE 'moderate' END, -v_a, jsonb_build_object(
        'title', 'Loss over the last three months',
        'what', format('Expenses were %s more than revenue for %s: revenue %s, expenses %s.', public._fi_money(-v_a), v_period3, public._fi_money(v_b), public._fi_money(v_b - v_a)),
        'why', 'Continued losses use up cash and make it harder to borrow.',
        'impact', format('About %s a month at the current pace.', public._fi_money(-v_a / 3)),
        'staff', 'Rule out timing first: missing income, annual bills paid at once, or personal spending recorded as business expense. Then review the largest expense categories.',
        'client', format('For %s your expenses were %s more than your revenue. We would like to go over pricing and your largest costs with you.', v_period3, public._fi_money(-v_a))),
        jsonb_build_object('revenue', v_b, 'loss', -v_a, 'series', v_series));
    END IF;
  END IF;

  IF n >= 6 THEN
    v_prior3 := to_char(m[n-5], 'Mon YYYY') || ' to ' || to_char(m[n-3], 'Mon YYYY');
    v_done := v_done || ARRAY['revenue_decline', 'expense_increase', 'margin_decline'];

    v_a := public._fi_avg(rev, n-2, n); v_b := public._fi_avg(rev, n-5, n-3);
    v_pct := CASE WHEN v_b > 0 THEN round(100 * (v_b - v_a) / v_b, 1) ELSE 0 END;
    -- With a year of earlier history, a normal seasonal dip is not reported.
    IF v_b >= v_min AND v_b - v_a >= v_min AND v_pct >= (s->>'revenue_drop_pct')::numeric
       AND NOT (n >= 15 AND public._fi_avg(rev, n-14, n-12) > 0 AND v_a >= 0.95 * public._fi_avg(rev, n-14, n-12)) THEN
      SELECT jsonb_agg(jsonb_build_object('month', to_char(m[i], 'YYYY-MM'), 'amount', rev[i]) ORDER BY i) INTO v_series FROM generate_series(n-5, n) i;
      PERFORM public._fi_detect(v_run, p_business_id, 'revenue_decline', NULL, NULL, 'profitability',
        CASE WHEN v_pct >= 2 * (s->>'revenue_drop_pct')::numeric THEN 'high' ELSE 'moderate' END, v_pct, jsonb_build_object(
        'title', 'Revenue is falling',
        'what', format('Revenue averaged %s a month in %s, down %s%% from %s a month in %s.', public._fi_money(v_a), v_period3, v_pct, public._fi_money(v_b), v_prior3),
        'why', 'Most costs do not fall with sales, so a drop in revenue reaches profit and cash quickly.',
        'impact', format('About %s less revenue each month than before.', public._fi_money(v_b - v_a)),
        'staff', format('First confirm that all income for %s is recorded. Then compare sales by customer to see where the change comes from.%s', v_period3, CASE WHEN n < 15 THEN ' There is not enough history yet to tell whether this is seasonal.' ELSE '' END),
        'client', format('Your revenue averaged %s a month recently, compared with %s a month before that. Is this expected for the season, or has something changed with your customers?', public._fi_money(v_a), public._fi_money(v_b))),
        jsonb_build_object('recent_average', v_a, 'earlier_average', v_b, 'change_pct', -v_pct, 'series', v_series));
    END IF;

    v_a := public._fi_avg(ex, n-2, n); v_b := public._fi_avg(ex, n-5, n-3);
    v_pct := CASE WHEN v_b > 0 THEN round(100 * (v_a - v_b) / v_b, 1) ELSE 0 END;
    v_c := public._fi_avg(rev, n-5, n-3);
    v_c := CASE WHEN v_c > 0 THEN round(100 * (public._fi_avg(rev, n-2, n) - v_c) / v_c, 1) ELSE 0 END;
    -- Costs that grow no faster than sales are normal growth.
    IF v_b >= v_min AND v_a - v_b >= v_min AND v_pct >= (s->>'expense_rise_pct')::numeric AND v_pct > v_c
       AND NOT (n >= 15 AND public._fi_avg(ex, n-14, n-12) > 0 AND v_a <= 1.05 * public._fi_avg(ex, n-14, n-12)) THEN
      SELECT jsonb_agg(jsonb_build_object('month', to_char(m[i], 'YYYY-MM'), 'amount', ex[i]) ORDER BY i) INTO v_series FROM generate_series(n-5, n) i;
      PERFORM public._fi_detect(v_run, p_business_id, 'expense_increase', NULL, NULL, 'expenses',
        CASE WHEN v_pct >= 2 * (s->>'expense_rise_pct')::numeric THEN 'high' ELSE 'moderate' END, v_pct, jsonb_build_object(
        'title', 'Expenses are rising faster than revenue',
        'what', format('Expenses averaged %s a month in %s, up %s%% from %s a month in %s. Revenue changed by %s%%.', public._fi_money(v_a), v_period3, v_pct, public._fi_money(v_b), v_prior3, v_c),
        'why', 'When costs grow faster than sales, each sale earns less.',
        'impact', format('About %s more spending each month than before.', public._fi_money(v_a - v_b)),
        'staff', 'Use the expense analysis to see which categories grew, and separate one-time costs from ongoing ones.',
        'client', format('Your expenses averaged %s a month recently, up from %s. We can show you which categories grew and which are worth a closer look.', public._fi_money(v_a), public._fi_money(v_b))),
        jsonb_build_object('recent_average', v_a, 'earlier_average', v_b, 'change_pct', v_pct, 'revenue_change_pct', v_c, 'series', v_series));
    END IF;

    -- Margin: only when revenue is steady, so a drop in sales isn't reported twice.
    v_a := rev[n-2] + rev[n-1] + rev[n]; v_b := rev[n-5] + rev[n-4] + rev[n-3];
    IF v_a >= v_min AND v_b >= v_min AND abs(v_a - v_b) < v_b * (s->>'revenue_drop_pct')::numeric / 100 THEN
      v_c := round(100 * (net[n-5] + net[n-4] + net[n-3]) / v_b, 1);
      v_pct := round(100 * (net[n-2] + net[n-1] + net[n]) / v_a, 1);
      IF v_c - v_pct >= (s->>'margin_drop_points')::numeric THEN
        PERFORM public._fi_detect(v_run, p_business_id, 'margin_decline', NULL, NULL, 'profitability',
          CASE WHEN v_c - v_pct >= 3 * (s->>'margin_drop_points')::numeric THEN 'high' ELSE 'moderate' END, v_c - v_pct, jsonb_build_object(
          'title', 'Profit margin is shrinking',
          'what', format('Net profit was %s%% of revenue in %s, down from %s%% in %s, while revenue stayed about the same.', v_pct, v_period3, v_c, v_prior3),
          'why', 'Sales are holding but less of each dollar is kept, which usually means costs went up without a price change.',
          'impact', format('About %s less profit each month on the same sales.', public._fi_money((v_c - v_pct) / 100 * v_a / 3)),
          'staff', 'Compare cost categories between the two periods, starting with direct costs.',
          'client', format('Your sales are steady, but you kept about %s%% of each sales dollar as profit recently, compared with %s%% before. It may be time to review prices or supplier costs.', v_pct, v_c)),
          jsonb_build_object('margin', v_pct, 'earlier_margin', v_c));
      END IF;
    END IF;
  END IF;

  IF n >= 7 THEN
    v_done := v_done || ARRAY['outflow_spike', 'category_spike', 'payee_increase'];

    v_a := cout[n]; v_b := public._fi_avg(cout, n-6, n-1);
    IF v_b >= v_min AND v_a - v_b >= v_min AND v_a >= v_b * (s->>'outflow_spike_ratio')::numeric THEN
      SELECT jsonb_agg(x) INTO v_ev FROM (
        SELECT 'entry' AS kind, e.entry_id, e.memo AS label, e.entry_date AS date, sum(l.debit - l.credit) AS amount
        FROM public._fi_entries(p_business_id, w.eval_month, v_eval_end) e
        JOIN public.journal_entry_lines l ON l.journal_entry_id = e.entry_id
        JOIN public._report_accounts(p_business_id) a ON a.id = l.account_id AND a.is_cash
        GROUP BY 2, 3, 4 HAVING sum(l.debit - l.credit) < 0 ORDER BY 5, 2 LIMIT 6) x;
      PERFORM public._fi_detect(v_run, p_business_id, 'outflow_spike', NULL, w.eval_month, 'cash_flow',
        CASE WHEN v_a >= 2.5 * v_b THEN 'high' ELSE 'moderate' END, v_a / v_b, jsonb_build_object(
        'title', format('Unusually high cash out in %s', v_mon),
        'what', format('%s went out in %s, compared with an average of %s a month over the six months before.', public._fi_money(v_a), v_mon, public._fi_money(v_b)),
        'why', 'A sudden increase can be a planned purchase, or a payment that was duplicated or not expected.',
        'impact', format('%s more than usual left the accounts in the month.', public._fi_money(v_a - v_b)),
        'staff', 'Review the largest payments listed below and confirm each one was expected.',
        'client', format('Your payments in %s were higher than usual (%s). Please confirm the larger ones were planned.', v_mon, public._fi_money(v_a))),
        jsonb_build_object('amount', v_a, 'average', v_b), v_ev);
    END IF;

    FOR r IN
      SELECT x.account_id, x.account_name, sum(x.amount) FILTER (WHERE x.month = w.eval_month) AS now_amt,
             COALESCE(sum(x.amount) FILTER (WHERE x.month < w.eval_month), 0) / 6 AS avg_amt
      FROM public._fi_account_months(p_business_id, m[n-6], v_eval_end) x
      WHERE x.section IN ('cogs', 'expense', 'other_expense') AND x.system_key IS DISTINCT FROM 'uncategorized_expense'
      GROUP BY 1, 2
      HAVING sum(x.amount) FILTER (WHERE x.month < w.eval_month) > 0
         AND sum(x.amount) FILTER (WHERE x.month = w.eval_month) >= (s->>'category_spike_ratio')::numeric * sum(x.amount) FILTER (WHERE x.month < w.eval_month) / 6
         AND sum(x.amount) FILTER (WHERE x.month = w.eval_month) - sum(x.amount) FILTER (WHERE x.month < w.eval_month) / 6 >= greatest(v_min, 0.05 * ex[n])
      ORDER BY 3 DESC LIMIT 5
    LOOP
      SELECT jsonb_agg(x) INTO v_ev FROM (
        SELECT 'entry' AS kind, l.entry_id, COALESCE(NULLIF(l.description, ''), l.memo) AS label, l.entry_date AS date, l.debit - l.credit AS amount
        FROM public.ledger_lines l JOIN public._fi_entries(p_business_id, w.eval_month, v_eval_end) e ON e.entry_id = l.entry_id
        WHERE l.account_id = r.account_id ORDER BY l.debit - l.credit DESC, l.line_id LIMIT 6) x;
      PERFORM public._fi_detect(v_run, p_business_id, 'category_spike', r.account_id::text, w.eval_month, 'expenses',
        CASE WHEN r.now_amt >= 2 * (s->>'category_spike_ratio')::numeric * r.avg_amt THEN 'high' ELSE 'moderate' END, r.now_amt / r.avg_amt, jsonb_build_object(
        'title', format('%s was higher than usual in %s', r.account_name, v_mon),
        'what', format('%s was %s in %s. The average for the six months before was %s.', r.account_name, public._fi_money(r.now_amt), v_mon, public._fi_money(r.avg_amt)),
        'why', 'A jump in one category can be a one-time purchase, a price increase, or a transaction in the wrong category.',
        'impact', format('%s above the usual amount for the month.', public._fi_money(r.now_amt - r.avg_amt)),
        'staff', 'Check the transactions below: right category, not entered twice, and a business expense.',
        'client', format('Your spending on %s was %s in %s, compared with about %s in a usual month. Was this a one-time cost?', lower(r.account_name), public._fi_money(r.now_amt), v_mon, public._fi_money(r.avg_amt))),
        jsonb_build_object('amount', r.now_amt, 'average', r.avg_amt), v_ev);
    END LOOP;

    -- Regular charges (paid in at least 4 of the 6 months before, always about
    -- the same) that went up.
    FOR r IN
      WITH lines AS (
        SELECT public.bank_payee_key(t.payee, t.description) AS k, COALESCE(NULLIF(btrim(t.payee), ''), t.description) AS label,
               date_trunc('month', t.txn_date)::date AS mo, t.amount
        FROM public.client_statement_transactions t JOIN public.chart_of_accounts a ON a.id = t.account_id AND a.account_class IN ('expense', 'cogs')
        WHERE t.business_id = p_business_id AND t.status IN ('approved', 'matched') AND t.direction = 'out'
          AND t.txn_date BETWEEN m[n-6] AND v_eval_end
      ), per_month AS (SELECT k, max(label) AS label, mo, sum(amount) AS amt FROM lines WHERE k IS NOT NULL GROUP BY k, mo)
      SELECT p.k, max(p.label) AS label, max(p.amt) FILTER (WHERE p.mo = w.eval_month) AS now_amt, avg(p.amt) FILTER (WHERE p.mo < w.eval_month) AS avg_amt
      FROM per_month p GROUP BY p.k
      HAVING count(*) FILTER (WHERE p.mo < w.eval_month) >= 4
         AND max(p.amt) FILTER (WHERE p.mo < w.eval_month) <= 1.3 * min(p.amt) FILTER (WHERE p.mo < w.eval_month)
         AND max(p.amt) FILTER (WHERE p.mo = w.eval_month) >= avg(p.amt) FILTER (WHERE p.mo < w.eval_month) * (1 + (s->>'payee_rise_pct')::numeric / 100)
         AND max(p.amt) FILTER (WHERE p.mo = w.eval_month) - avg(p.amt) FILTER (WHERE p.mo < w.eval_month) >= v_min / 5
      ORDER BY 3 DESC LIMIT 5
    LOOP
      v_pct := round(100 * (r.now_amt - r.avg_amt) / r.avg_amt, 1);
      SELECT jsonb_agg(x) INTO v_ev FROM (
        SELECT 'bank_line' AS kind, t.id AS bank_line_id, COALESCE(NULLIF(btrim(t.payee), ''), t.description) AS label, t.txn_date AS date, -t.amount AS amount
        FROM public.client_statement_transactions t
        WHERE t.business_id = p_business_id AND t.status IN ('approved', 'matched') AND t.direction = 'out'
          AND t.txn_date BETWEEN m[n-6] AND v_eval_end AND public.bank_payee_key(t.payee, t.description) = r.k
        ORDER BY t.txn_date DESC, t.id LIMIT 7) x;
      PERFORM public._fi_detect(v_run, p_business_id, 'payee_increase', md5(r.k), w.eval_month, 'expenses',
        CASE WHEN v_pct >= 50 THEN 'moderate' ELSE 'low' END, v_pct, jsonb_build_object(
        'title', left(format('Regular payment to %s went up', r.label), 200),
        'what', format('Payments to %s were %s in %s, up %s%% from a usual %s a month.', r.label, public._fi_money(r.now_amt), v_mon, v_pct, public._fi_money(r.avg_amt)),
        'why', 'Small increases in regular charges are easy to miss and repeat every month.',
        'impact', format('About %s more a year if it stays at the new amount.', public._fi_money((r.now_amt - r.avg_amt) * 12)),
        'staff', 'Check that it was not charged twice, then ask the client whether they agreed to the new price.',
        'client', format('What you pay %s went from about %s to %s a month. Did you agree to this change? If not, it may be worth calling them.', r.label, public._fi_money(r.avg_amt), public._fi_money(r.now_amt))),
        jsonb_build_object('amount', r.now_amt, 'average', r.avg_amt, 'change_pct', v_pct), v_ev);
    END LOOP;
  END IF;

  -- ---- Findings this analysis looked for and did not find any more ----------
  FOR r IN
    UPDATE public.fi_findings f SET cleared_at = now()
    WHERE f.business_id = p_business_id AND f.check_key = ANY (v_done) AND f.last_run_id IS DISTINCT FROM v_run
      AND f.cleared_at IS NULL AND (f.period IS NULL OR f.period >= w.eval_month)
    RETURNING f.id
  LOOP
    PERFORM public._fi_event(r.id, 'cleared');
  END LOOP;

  UPDATE public.fi_runs SET
    status = CASE WHEN n >= 7 THEN 'ok' ELSE 'limited' END, checks_done = v_done, finished_at = clock_timestamp(),
    completeness = jsonb_build_object('books_through', w.books_through, 'eval_month', w.eval_month, 'months', w.months,
      'pending_lines', v_pending, 'pending_amount', v_pending_amt),
    metrics = jsonb_build_object('cash', v_cash, 'receivable', v_ar, 'payable', v_ap,
      'current_assets', v_ca, 'current_liabilities', v_cl, 'debt', v_debt)
      || CASE WHEN n >= 1 THEN jsonb_build_object('revenue', rev[n], 'expenses', ex[n], 'net_profit', net[n]) ELSE '{}'::jsonb END
      || CASE WHEN n >= 3 THEN jsonb_build_object(
           'revenue_3m', rev[n-2] + rev[n-1] + rev[n], 'net_profit_3m', net[n-2] + net[n-1] + net[n],
           'cash_out_avg', round(public._fi_avg(cout, n-2, n), 2), 'operating_cash_3m', op[n-2] + op[n-1] + op[n],
           'cash_days', CASE WHEN v_cash > 0 AND public._fi_avg(cout, n-2, n) > 0
                             THEN floor(v_cash / (public._fi_avg(cout, n-2, n) * 12 / 365)) END) ELSE '{}'::jsonb END
  WHERE id = v_run;
  RETURN v_run;
END;
$$;

CREATE OR REPLACE FUNCTION public.fi_overview(p_business_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_role TEXT := public._fi_require(p_business_id, 'view');
  v_run public.fi_runs%ROWTYPE;
  w RECORD;
BEGIN
  SELECT * INTO v_run FROM public.fi_runs r WHERE r.business_id = p_business_id AND r.status <> 'failed' ORDER BY r.started_at DESC LIMIT 1;
  SELECT * INTO w FROM public._fi_window(p_business_id, current_date);
  RETURN jsonb_build_object(
    'role', v_role,
    'run', CASE WHEN v_run.id IS NOT NULL THEN jsonb_build_object('at', v_run.started_at, 'status', v_run.status,
             'completeness', v_run.completeness, 'metrics', v_run.metrics) END,
    'last_failed_at', (SELECT max(r.started_at) FROM public.fi_runs r WHERE r.business_id = p_business_id AND r.status = 'failed'
                       AND r.started_at > COALESCE(v_run.started_at, '-infinity')),
    'books_changed', v_run.id IS NOT NULL AND EXISTS (SELECT 1 FROM public.journal_entries e
                       WHERE e.business_id = p_business_id AND greatest(e.created_at, e.updated_at) > v_run.finished_at
                       UNION ALL SELECT 1 FROM public.book_documents d WHERE d.business_id = p_business_id AND d.updated_at > v_run.finished_at
                       UNION ALL SELECT 1 FROM public.client_statement_transactions t WHERE t.business_id = p_business_id AND t.created_at > v_run.finished_at),
    'window', jsonb_build_object('books_through', w.books_through, 'eval_month', w.eval_month, 'first_month', w.first_month, 'months', w.months),
    'cash_accounts', COALESCE((SELECT jsonb_agg(jsonb_build_object('account_id', b.account_id, 'name', b.account_name, 'balance', b.balance) ORDER BY b.balance DESC)
                       FROM public._fi_balances(p_business_id, current_date) b
                       JOIN public.chart_of_accounts a ON a.id = b.account_id
                       WHERE b.is_cash AND (a.is_active OR b.balance <> 0)), '[]'::jsonb),
    -- Tracked invoices and bills; null = none have ever been entered
    'arap', (SELECT jsonb_object_agg(k.kind, (SELECT CASE WHEN count(*) > 0 THEN jsonb_build_object(
                 'open', COALESCE(sum(d.open), 0), 'overdue', COALESCE(sum(d.open) FILTER (WHERE d.due_date < current_date), 0)) END
               FROM public._arap_docs(p_business_id, k.kind) d))
             FROM (VALUES ('invoice'), ('bill')) AS k(kind)),
    -- Ledger balances; null = these books don't track it
    'receivable', (SELECT sum(b.balance) FROM public._fi_balances(p_business_id, current_date) b WHERE b.report_group = 'asset.receivable'),
    'payable', (SELECT sum(b.balance) FROM public._fi_balances(p_business_id, current_date) b WHERE b.report_group = 'liability.payable'),
    'areas', (SELECT jsonb_agg(jsonb_build_object('key', a.key, 'status', CASE
                 WHEN a.worst = 4 THEN 'critical' WHEN a.worst = 3 THEN 'warning' WHEN a.worst = 2 THEN 'attention'
                 WHEN NOT a.enough THEN 'not_enough_data' ELSE 'healthy' END, 'open', a.open) ORDER BY a.sort)
              FROM (SELECT d.key, d.sort, COALESCE(v_run.checks_done @> d.needs, false) AND (w.books_through IS NOT NULL OR d.key IN ('receivables', 'payables', 'risk')) AS enough,
                           (SELECT max(public._fi_rank(f.severity)) FROM public.fi_findings f WHERE f.business_id = p_business_id AND f.category = d.key
                              AND f.status NOT IN ('resolved', 'dismissed') AND f.cleared_at IS NULL) AS worst,
                           (SELECT count(*) FROM public.fi_findings f WHERE f.business_id = p_business_id AND f.category = d.key
                              AND f.status NOT IN ('resolved', 'dismissed')) AS open
                    FROM (VALUES ('cash_flow', 1, ARRAY['cash_runway', 'operating_cash_negative']), ('profitability', 2, ARRAY['net_loss', 'revenue_decline']),
                                 ('expenses', 3, ARRAY['expense_increase', 'category_spike']), ('receivables', 4, ARRAY['ar_overdue']), ('payables', 5, ARRAY['ap_overdue']),
                                 ('risk', 6, ARRAY['possible_duplicate', 'unusual_payment']), ('books_quality', 7, ARRAY['uncategorized'])) AS d(key, sort, needs)) a),
    'counts', (SELECT jsonb_build_object(
                 'open', count(*) FILTER (WHERE f.status NOT IN ('resolved', 'dismissed')),
                 'new', count(*) FILTER (WHERE f.status = 'new'),
                 'critical', count(*) FILTER (WHERE f.severity = 'critical' AND f.status NOT IN ('resolved', 'dismissed')),
                 'high', count(*) FILTER (WHERE f.severity = 'high' AND f.status NOT IN ('resolved', 'dismissed')),
                 'drafts', (SELECT count(*) FROM public.fi_recommendations q JOIN public.fi_findings g ON g.id = q.finding_id
                            WHERE q.business_id = p_business_id AND q.status = 'draft' AND g.status NOT IN ('resolved', 'dismissed')))
               FROM public.fi_findings f WHERE f.business_id = p_business_id));
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Internal functions stay internal
-- -----------------------------------------------------------------------------
DO $$
DECLARE f RECORD;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE '\_fi\_%' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
  END LOOP;
END $$;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('_fi_risk_lines', '_fi_risk_evidence', '_fi_risk_score', '_fi_check_risk')) AS checks_installed,
  (SELECT count(*) FROM public._fi_setting_defs() d WHERE d.key IN ('risk_days', 'risk_min_amount', 'duplicate_days', 'unusual_times', 'new_payee_amount', 'cash_amount')) AS risk_settings,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^_?fi_' AND has_function_privilege('anon', p.oid, 'EXECUTE')) AS open_to_signed_out,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND (p.proname ~ '^_fi_' OR p.proname = 'fi_run_due') AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS internal_open;
