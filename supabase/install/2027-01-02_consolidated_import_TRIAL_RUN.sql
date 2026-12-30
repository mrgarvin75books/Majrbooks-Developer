-- =============================================================================
-- TRIAL RUN: approved lines from a consolidated Excel file. SAVES NOTHING.
--
-- Runs the whole of 2027-01-02_consolidated_import.sql on the real database,
-- checks it, then stops with an error ON PURPOSE so that the database undoes
-- everything. Paste the whole file into a SQL query and run it once.
--
--   TRIAL RUN PASSED  -> nothing was saved; the real installer is safe to run.
--   anything else     -> nothing was saved; don't run the installer. Copy the
--                        message.
-- =============================================================================
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TEMP TABLE _trial_before ON COMMIT DROP AS
SELECT (SELECT count(*) FROM public.client_statement_transactions) AS lines,
       (SELECT md5(COALESCE(string_agg(md5(t::text), '' ORDER BY t.id), '')) FROM public.client_statement_transactions t) AS fingerprint,
       (SELECT count(*) FROM public.journal_entries) AS entries;


-- =============================================================================
-- Approved lines from a consolidated Excel file are posted on import
--
-- Until now an imported file's approval columns were not read at all, and every
-- imported line started as for_review. Also, the firm dashboard counted
-- "needs review" from the line's TYPE, which approving never changed, so a line
-- already in the books could still be counted as needing review.
--
--   * import_approval keeps what the file said about a line, word for word
--     (approval, consolidation, review, ... columns, who approved it, when,
--     the reference and account). It is evidence, not a status.
--   * file_approval is worked out from it by the database: 'approved',
--     'pending', or NULL when the file says nothing about approval. It can't be
--     written, so it can't disagree with the evidence.
--   * status stays the ONLY workflow status. A line the file approves becomes
--     'approved' only through approve_imported_lines(), which posts a balanced
--     entry with the same posting engine, permissions and lock date as pressing
--     Approve. Anything doubtful stays for_review, with the reason.
--
-- Needs 20261218100000_bank_line_posting.sql. Additive and idempotent. No
-- existing line is changed and nothing is posted by installing this.
-- =============================================================================

DO $$
BEGIN
  IF to_regprocedure('public.approve_bank_lines(uuid[], uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION 'consolidated_import: install 20261218100000_bank_line_posting.sql first'
      USING HINT = 'Nothing was changed.';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. What the file says about a line
-- -----------------------------------------------------------------------------
-- 'approved' only when the approval column (or, without one, the transaction
-- status) says so in words from a fixed list AND no other status column in the
-- file disagrees. A blank or unknown word in an approval column is 'pending'.
-- Without an approval column, bank words like "Posted" mean nothing: NULL.
-- src/lib/fileApproval.ts holds the same rule for the preview; both are tested
-- against scripts/db-sim/file-approval-cases.json.
CREATE OR REPLACE FUNCTION public.file_approval_of(p JSONB)
RETURNS TEXT LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = public AS $$
  WITH c AS (
    SELECT e.key, lower(btrim(regexp_replace(COALESCE(e.value, ''), '\s+', ' ', 'g'))) AS v
    FROM jsonb_each_text(CASE WHEN jsonb_typeof(p) = 'object' THEN p ELSE '{}'::jsonb END) e
    WHERE e.key IN ('approval', 'consolidation', 'review', 'transaction', 'processing')
  ), r AS (
    SELECT c.key, c.v,
           c.v ~ '^(approved( ?(and|[&/,+-]) ?consolidated)?|consolidated ?(and|[&/,+-]) ?approved)$' AS says_approved,
           c.v ~ '^(yes|y|true|x|✓|✔|✅)$' AS ticked,
           c.v ~ '^(consolidated|completed?|done|processed|posted|cleared|reviewed|reconciled)$' AS says_done,
           c.v ~ '^(pending|unapproved|unreviewed|unverified|rejected|declined|draft|open|incomplete|on hold|hold|in progress|in review|under review|(needs?|for|to) (review|approval)|not [a-z ]+|no)\M' AS says_pending
    FROM c
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM r) THEN NULL
    WHEN EXISTS (SELECT 1 FROM r WHERE key = 'approval') THEN
      CASE WHEN (SELECT says_approved OR ticked FROM r WHERE key = 'approval')
            AND NOT EXISTS (SELECT 1 FROM r WHERE key <> 'approval' AND NOT (says_approved OR ticked OR says_done))
           THEN 'approved' ELSE 'pending' END
    WHEN (SELECT says_approved FROM r WHERE key = 'transaction')
     AND NOT EXISTS (SELECT 1 FROM r WHERE key <> 'transaction' AND NOT (says_approved OR ticked OR says_done)) THEN 'approved'
    WHEN EXISTS (SELECT 1 FROM r WHERE says_pending) THEN 'pending'
    ELSE NULL
  END;
$$;

ALTER TABLE public.client_statement_transactions ADD COLUMN IF NOT EXISTS import_approval JSONB;
ALTER TABLE public.client_statement_transactions DROP CONSTRAINT IF EXISTS cst_import_approval_check;
ALTER TABLE public.client_statement_transactions ADD CONSTRAINT cst_import_approval_check
  CHECK (import_approval IS NULL OR (jsonb_typeof(import_approval) = 'object' AND length(import_approval::text) <= 4000));
ALTER TABLE public.client_statement_transactions
  ADD COLUMN IF NOT EXISTS file_approval TEXT GENERATED ALWAYS AS (public.file_approval_of(import_approval)) STORED;
CREATE INDEX IF NOT EXISTS cst_file_approval_idx
  ON public.client_statement_transactions (business_id, file_approval, status) WHERE file_approval IS NOT NULL;

-- Once a line is in the books, what it was approved on can't be rewritten: a
-- later import never changes it.
CREATE OR REPLACE FUNCTION public.keep_import_approval()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') AND OLD.status IN ('approved', 'matched') THEN
    NEW.import_approval := OLD.import_approval;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS keep_import_approval ON public.client_statement_transactions;
CREATE TRIGGER keep_import_approval
  BEFORE UPDATE OF import_approval ON public.client_statement_transactions
  FOR EACH ROW EXECUTE FUNCTION public.keep_import_approval();

-- Same function as in 20261218100000; edits of import_approval are audited too.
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
                           'suggested_account_id', 'split', 'category', 'type', 'import_approval'] LOOP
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

-- -----------------------------------------------------------------------------
-- 2. A line that goes into the books no longer has the type "needs review"
-- -----------------------------------------------------------------------------
-- type/category feed the dashboard and Schedule C. Only the "Needs review"
-- placeholder is replaced; a category someone (or the file) gave is kept.
CREATE OR REPLACE FUNCTION public.sync_posted_line_type()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a RECORD;
  v_n INTEGER;
  v_category TEXT;
BEGIN
  -- The other side of the entry, when it is a single account (not a split).
  SELECT count(DISTINCT l.account_id) INTO v_n FROM public.journal_entry_lines l
  WHERE l.journal_entry_id = NEW.journal_entry_id AND l.account_id IS DISTINCT FROM NEW.bank_account_id;
  IF v_n <> 1 THEN RETURN NEW; END IF;
  SELECT c.* INTO a FROM public.journal_entry_lines l JOIN public.chart_of_accounts c ON c.id = l.account_id
  WHERE l.journal_entry_id = NEW.journal_entry_id AND l.account_id IS DISTINCT FROM NEW.bank_account_id LIMIT 1;

  IF a.is_bank_account THEN
    NEW.type := 'transfer'; NEW.category := 'Transfer between accounts';
    RETURN NEW;
  END IF;
  SELECT m.category INTO v_category FROM public.bank_category_map m
  WHERE m.direction IN (NEW.direction, 'any')
    AND (m.account_number = a.account_number OR lower(m.account_name) = lower(a.name))
  ORDER BY (lower(m.account_name) = lower(a.name)) DESC, m.category LIMIT 1;
  IF a.account_class = 'income' THEN
    NEW.type := 'income';
    NEW.category := CASE WHEN v_category IN ('Sales / gross receipts', 'Other business income') THEN v_category ELSE 'Other business income' END;
  ELSIF a.account_class IN ('expense', 'cogs') THEN
    NEW.type := 'expense';
    NEW.category := COALESCE(v_category, CASE a.account_class WHEN 'cogs' THEN 'Cost of goods sold' ELSE 'Other expenses' END);
  ELSIF v_category = 'Owner draw or personal' THEN
    NEW.type := 'personal'; NEW.category := v_category;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS sync_posted_line_type ON public.client_statement_transactions;
CREATE TRIGGER sync_posted_line_type
  BEFORE UPDATE OF status ON public.client_statement_transactions
  FOR EACH ROW WHEN (NEW.status IN ('approved', 'matched') AND OLD.status = 'for_review' AND NEW.type = 'needs_review')
  EXECUTE FUNCTION public.sync_posted_line_type();

-- -----------------------------------------------------------------------------
-- 3. Posting the lines a file approves
-- -----------------------------------------------------------------------------
-- Same function as in 20261218100000; the entry now carries the file's reference.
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
    left(COALESCE(NULLIF(btrim(t.payee), ''), t.description), 200),
    left(NULLIF(btrim(t.import_approval->>'reference'), ''), 200),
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

-- Keeps what a later file says about lines imported before it. Runs as the
-- caller, so row access, the guards above and the edit audit all apply. Lines
-- already in the books, or excluded, are left alone.
CREATE OR REPLACE FUNCTION public.save_import_approvals(p_import_id UUID, p_lines JSONB)
RETURNS INTEGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_n INTEGER;
BEGIN
  UPDATE public.client_statement_transactions t
  SET import_approval = x.evidence
  FROM (SELECT (e->>'id')::uuid AS id, e->'evidence' AS evidence FROM jsonb_array_elements(p_lines) e) x,
       public.client_statement_imports i
  WHERE t.id = x.id AND i.id = p_import_id AND i.client_id = t.client_id
    AND t.status = 'for_review' AND t.import_approval IS DISTINCT FROM x.evidence;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- The account the FILE names for a line: its ledger account column (number,
-- name or "number name"), else its category. Never a rule, a payee's history or
-- a guess: those are only suggestions. NULL when the file doesn't settle it.
CREATE OR REPLACE FUNCTION public._file_account(t public.client_statement_transactions)
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_text TEXT;
  v_ids UUID[];
BEGIN
  v_text := COALESCE(NULLIF(btrim(t.import_approval->>'account'), ''), NULLIF(btrim(t.import_approval->>'category'), ''));
  IF v_text IS NOT NULL THEN
    SELECT array_agg(a.id) INTO v_ids FROM public.chart_of_accounts a
    WHERE a.business_id = t.business_id AND a.is_active
      AND (lower(a.account_number) = lower(v_text) OR lower(a.name) = lower(v_text)
           OR lower(regexp_replace(v_text, '^\s*(\S+)\s*[·:–—-]?\s+(.+)$', '\1 \2')) = lower(a.account_number || ' ' || a.name));
    IF cardinality(v_ids) = 1 THEN RETURN v_ids[1]; END IF;
    -- A named ledger account that isn't in the chart is never replaced by another one.
    IF NULLIF(btrim(t.import_approval->>'account'), '') IS NOT NULL THEN RETURN NULL; END IF;
  END IF;
  SELECT array_agg(DISTINCT a.id) INTO v_ids
  FROM public.bank_category_map m
  JOIN public.chart_of_accounts a ON a.business_id = t.business_id AND a.is_active
    AND a.account_number = m.account_number AND lower(a.name) = lower(m.account_name)
  WHERE m.category = t.import_approval->>'category_name' AND m.direction IN (t.direction, 'any');
  RETURN CASE WHEN cardinality(v_ids) = 1 THEN v_ids[1] END;
END;
$$;

-- Posts the lines whose imported file says they are approved. The caller needs
-- the same right as for approving by hand. A line stays under review, and is
-- reported with the reason, when the file doesn't approve it, a person already
-- decided otherwise, the file doesn't say which account, it may be a duplicate,
-- or the posting engine refuses it (closed period, inactive account).
CREATE OR REPLACE FUNCTION public.approve_imported_lines(p_line_ids UUID[], p_bank_account_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id UUID;
  t public.client_statement_transactions;
  v_account UUID;
  v_reason TEXT;
  v_file TEXT;
  v_approved INTEGER := 0;
  v_skipped JSONB := '[]';
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF cardinality(p_line_ids) > 1000 THEN
    RAISE EXCEPTION 'TOO_MANY: approve at most 1,000 lines at a time';
  END IF;

  FOR v_id IN SELECT DISTINCT unnest(p_line_ids) ORDER BY 1 LOOP
    t := public._lock_bank_line(v_id);
    v_reason := NULL; v_account := NULL;
    v_file := t.import_approval->>'import_id';

    IF t.status <> 'for_review' THEN
      v_reason := 'not under review (' || t.status || ')';
    ELSIF public.file_approval_of(t.import_approval) IS DISTINCT FROM 'approved' THEN
      v_reason := 'not approved in the file';
    ELSIF EXISTS (SELECT 1 FROM public.audit_logs g WHERE g.entity_type = 'bank_line' AND g.entity_id = t.id
                  AND g.action IN ('bank_line_unapproved', 'bank_line_unmatched', 'bank_line_included')) THEN
      v_reason := 'a person put it back under review';
    END IF;

    IF v_reason IS NULL AND t.bank_account_id IS NULL AND p_bank_account_id IS NOT NULL THEN
      UPDATE public.client_statement_transactions SET bank_account_id = p_bank_account_id WHERE id = v_id RETURNING * INTO t;
    END IF;
    IF v_reason IS NULL THEN
      v_account := public._file_account(t);
      v_reason := CASE
        WHEN t.bank_account_id IS NULL THEN 'no bank account'
        WHEN t.split IS NOT NULL THEN 'a person split it'
        WHEN v_account IS NULL THEN 'the file''s category or account isn''t in the chart of accounts'
        WHEN v_account = t.bank_account_id THEN 'category is its own bank account'
        WHEN t.suggestion_source = 'manual' AND t.suggested_account_id IS DISTINCT FROM v_account THEN 'a person chose another category'
        -- The same money already here: a bank-feed line, or a line from another
        -- file whose description differs.
        WHEN EXISTS (
          SELECT 1 FROM public.client_statement_transactions o
          WHERE o.business_id = t.business_id AND o.direction = t.direction AND o.amount = t.amount AND o.id <> t.id
            AND o.status <> 'excluded' AND (o.bank_account_id = t.bank_account_id OR o.bank_account_id IS NULL)
            AND ((o.fingerprint LIKE 'plaid:%' AND abs(o.txn_date - t.txn_date) <= 4)
              OR (o.txn_date = t.txn_date AND o.import_id::text IS DISTINCT FROM v_file
                  AND o.import_approval->>'import_id' IS DISTINCT FROM v_file))
        ) THEN 'possible duplicate of another line'
        WHEN EXISTS (SELECT 1 FROM public.bank_line_match_candidates(t.id)) THEN 'an entry in the books already looks like this; match it instead'
      END;
    END IF;

    IF v_reason IS NULL THEN
      BEGIN
        PERFORM public._post_bank_line(t, v_account, NULL, 'bank_line_approved');
        PERFORM public._audit(t.business_id, 'bank_line_consolidated', 'bank_line', t.id,
                              jsonb_build_object('file', t.import_approval, 'account_id', v_account));
        v_approved := v_approved + 1;
      EXCEPTION WHEN raise_exception THEN
        -- Only this line is undone; it stays under review.
        v_reason := regexp_replace(SQLERRM, '^[A-Z_]+: ', '');
      END;
    END IF;
    IF v_reason IS NOT NULL THEN
      v_skipped := v_skipped || jsonb_build_object('id', v_id, 'reason', v_reason);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('approved', v_approved, 'skipped', v_skipped);
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Counts
-- -----------------------------------------------------------------------------
-- Same function as in 20261218100000, with the file-approval counts added.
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
    'consolidated', (SELECT count(*) FROM l WHERE status IN ('approved', 'matched') AND file_approval = 'approved'),
    'file_approved_waiting', (SELECT count(*) FROM l WHERE status = 'for_review' AND file_approval = 'approved'),
    'file_approved_without_bank_account', (SELECT count(*) FROM l WHERE status = 'for_review' AND file_approval = 'approved' AND bank_account_id IS NULL),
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

-- Same function as in 20261217100000. "Needs review" now follows the line's
-- status, and recent lines carry their status.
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
           -- Waiting for a person: no category yet, or the imported file itself
           -- says it isn't approved. Never a line that is already in the books.
           (t.status = 'for_review' AND (t.type = 'needs_review' OR t.file_approval = 'pending')) IS TRUE AS to_review,
           t.status, t.file_approval,
           t.updated_at
    FROM public.client_statement_transactions t
    JOIN firm_clients c ON c.id = t.client_id
    WHERE v_can_bookkeeping AND c.books_ok AND t.txn_date BETWEEN v_from AND v_to
  ),
  per_client AS (
    SELECT client_id,
           count(*) AS txn_count,
           count(*) FILTER (WHERE to_review) AS needs_review,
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
      'needs_review', (SELECT count(*) FROM lines WHERE to_review),
      'categorised', (SELECT count(*) FROM lines WHERE type IN ('income', 'expense') AND NOT to_review),
      'consolidated', (SELECT count(*) FROM lines WHERE status IN ('approved', 'matched') AND file_approval = 'approved'),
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
               'direction', l.direction, 'type', l.type, 'category', l.category,
               'status', l.status, 'file_approval', l.file_approval)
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

-- -----------------------------------------------------------------------------
-- 5. Grants
-- -----------------------------------------------------------------------------
-- file_approval_of only reads the value it is given; the generated column runs
-- it for whoever writes a line.
REVOKE ALL ON FUNCTION public.file_approval_of(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.file_approval_of(JSONB) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public._file_account(public.client_statement_transactions) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_posted_line_type() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_import_approvals(UUID, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_import_approvals(UUID, JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.approve_imported_lines(UUID[], UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_imported_lines(UUID[], UUID) TO authenticated;


DO $trial$
DECLARE
  c RECORD;
  b RECORD;
  v_same BOOLEAN;
BEGIN
  SELECT * INTO b FROM _trial_before;
  SELECT * INTO c FROM (
SELECT
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'client_statement_transactions'
     AND column_name IN ('import_approval', 'file_approval')) AS new_columns,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('approve_imported_lines', 'save_import_approvals')
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS app_functions,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('_file_account', '_post_bank_line')
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS internal_open,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
     AND p.proname IN ('approve_imported_lines', 'save_import_approvals', 'file_approval_of', '_file_account', 'bank_lines_summary', 'firm_dashboard')
     AND has_function_privilege('anon', p.oid, 'EXECUTE')) AS open_to_signed_out,
  (SELECT count(*) FROM public.client_statement_transactions WHERE import_approval IS NOT NULL) AS lines_changed
  ) x;
  -- The same lines, compared without the two new columns.
  ALTER TABLE public.client_statement_transactions DROP COLUMN file_approval, DROP COLUMN import_approval CASCADE;
  SELECT b.lines = (SELECT count(*) FROM public.client_statement_transactions)
     AND b.entries = (SELECT count(*) FROM public.journal_entries)
     AND b.fingerprint = (SELECT md5(COALESCE(string_agg(md5(t::text), '' ORDER BY t.id), '')) FROM public.client_statement_transactions t)
    INTO v_same;
  IF c.new_columns = 2 AND c.app_functions = 2 AND c.internal_open = 0 AND c.open_to_signed_out = 0 AND c.lines_changed = 0 AND v_same THEN
    RAISE EXCEPTION 'TRIAL RUN PASSED. Nothing was saved. % bank lines and % journal entries checked, none changed. This message shows as an error on purpose.', b.lines, b.entries;
  END IF;
  RAISE EXCEPTION 'TRIAL RUN FAILED. Nothing was saved. Do not run the installer. Checks: %, existing data unchanged: %', row_to_json(c), v_same;
END $trial$;

ROLLBACK;
