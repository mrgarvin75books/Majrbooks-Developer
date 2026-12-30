-- =============================================================================
-- ONE-TIME INSTALL for production: customer invoices and vendor bills in
-- client books, with their alerts. Open a SQL query (not a Logs query), paste
-- the whole file and run it once, after 2026-12-30_financial_intelligence.sql.
-- Same content as supabase/migrations/20261231100000_client_receivables_payables.sql,
-- in one transaction: if anything fails, nothing is saved.
--
-- It adds three tables and changes nothing in the books.
--
-- The check at the end should show new_tables = 3, tables_without_rls = 0,
-- app_functions = 7, open_to_signed_out = 0, internal_open = 0.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Financial Intelligence: customer invoices and vendor bills in client books
--
-- A list of what a client's customers owe and what the client owes vendors,
-- entered by hand or imported, so overdue invoices, late payers and upcoming
-- bills can be tracked.
--
-- It never posts to the ledger. Client books are built from bank lines, so a
-- customer's payment is usually already in them as income; posting the invoice
-- too would count that income twice. A payment here can point to the bank line
-- it arrived in, which changes nothing about that line.
--
--   book_parties            customers and vendors of one set of books
--   book_documents          invoices and bills
--   book_document_payments  payments, credits and what was settled earlier
--
-- The firm's own books keep using Invoices and Bills; they are read here, never
-- copied or changed. Reads follow book access; writes go through the functions
-- and need bookkeeping rights. Clients see none of this. Safe to run twice.
-- =============================================================================
DO $$
BEGIN
  IF to_regclass('public.fi_findings') IS NULL THEN
    RAISE EXCEPTION 'client_receivables_payables: install 20261230100000_financial_intelligence.sql first';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.book_parties (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('customer', 'vendor')),
  name TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS book_parties_name ON public.book_parties (business_id, kind, lower(name));

CREATE TABLE IF NOT EXISTS public.book_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  party_id UUID NOT NULL REFERENCES public.book_parties(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('invoice', 'bill')),
  number TEXT CHECK (length(number) <= 60),
  doc_date DATE NOT NULL,
  due_date DATE,                         -- unknown is allowed: never counted as overdue
  amount NUMERIC(15,2) NOT NULL CHECK (amount > 0),
  memo TEXT CHECK (length(memo) <= 1000),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'import')),
  voided_at TIMESTAMPTZ, voided_by UUID, void_reason TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (due_date IS NULL OR due_date >= doc_date)
);
CREATE INDEX IF NOT EXISTS book_documents_business_idx ON public.book_documents (business_id, kind, due_date);
CREATE INDEX IF NOT EXISTS book_documents_party_idx ON public.book_documents (party_id);
CREATE UNIQUE INDEX IF NOT EXISTS book_documents_number ON public.book_documents (business_id, kind, party_id, lower(number))
  WHERE number IS NOT NULL AND voided_at IS NULL;

CREATE TABLE IF NOT EXISTS public.book_document_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES public.book_documents(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  -- payment: money that moved on paid_on · credit: credited or written off ·
  -- earlier: an import showed less open; when it was paid is not known, so it
  -- is left out of payment timing
  kind TEXT NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment', 'credit', 'earlier')),
  paid_on DATE NOT NULL,
  amount NUMERIC(15,2) NOT NULL CHECK (amount > 0),
  bank_line_id UUID REFERENCES public.client_statement_transactions(id) ON DELETE SET NULL,
  note TEXT CHECK (length(note) <= 500),
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS book_document_payments_doc_idx ON public.book_document_payments (document_id);
CREATE INDEX IF NOT EXISTS book_document_payments_line_idx ON public.book_document_payments (bank_line_id) WHERE bank_line_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS client_lines_amount_idx ON public.client_statement_transactions (business_id, direction, amount);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['book_parties', 'book_documents', 'book_document_payments'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS "Book members can view" ON public.%I', t);
    EXECUTE format('CREATE POLICY "Book members can view" ON public.%I FOR SELECT TO authenticated USING (public.is_business_member(business_id))', t);
  END LOOP;
END $$;

-- New alert categories, and invoices or bills as supporting records
ALTER TABLE public.fi_findings DROP CONSTRAINT IF EXISTS fi_findings_category_check;
ALTER TABLE public.fi_findings ADD CONSTRAINT fi_findings_category_check
  CHECK (category IN ('cash_flow', 'profitability', 'expenses', 'receivables', 'payables', 'books_quality'));
ALTER TABLE public.fi_finding_evidence ADD COLUMN IF NOT EXISTS document_id UUID;
ALTER TABLE public.fi_finding_evidence DROP CONSTRAINT IF EXISTS fi_finding_evidence_kind_check;
ALTER TABLE public.fi_finding_evidence ADD CONSTRAINT fi_finding_evidence_kind_check CHECK (kind IN ('entry', 'bank_line', 'account', 'document'));

-- -----------------------------------------------------------------------------
-- 2. Reading (internal: no permission check)
-- -----------------------------------------------------------------------------
-- Every invoice or bill of a set of books that isn't void. paid_on is the day
-- it was fully paid, only when that day is known.
CREATE OR REPLACE FUNCTION public._arap_docs(p_business_id UUID, p_kind TEXT)
RETURNS TABLE (id UUID, source TEXT, party TEXT, number TEXT, doc_date DATE, due_date DATE, amount NUMERIC, open NUMERIC, paid_on DATE)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT d.id, 'books', p.name, d.number, d.doc_date, d.due_date, d.amount, d.amount - COALESCE(s.settled, 0),
         CASE WHEN d.amount = s.settled AND NOT s.unknown THEN s.last_paid END
  FROM public.book_documents d JOIN public.book_parties p ON p.id = d.party_id
  LEFT JOIN LATERAL (SELECT sum(x.amount) AS settled, bool_or(x.kind = 'earlier') AS unknown,
                            max(x.paid_on) FILTER (WHERE x.kind = 'payment') AS last_paid
                     FROM public.book_document_payments x WHERE x.document_id = d.id) s ON true
  WHERE d.business_id = p_business_id AND d.kind = p_kind AND d.voided_at IS NULL
  UNION ALL
  -- The firm's own invoices and bills
  SELECT i.id, 'firm', i.client_name, i.invoice_number, i.issue_date, i.due_date, i.amount, greatest(i.amount - COALESCE(i.amount_paid, 0), 0),
         CASE WHEN COALESCE(i.amount_paid, 0) >= i.amount THEN
           (SELECT max(ip.payment_date) FROM public.invoice_payments ip WHERE ip.invoice_id = i.id AND to_jsonb(ip)->>'voided_at' IS NULL) END
  FROM public.businesses b JOIN public.invoices i ON i.user_id = b.owner_user_id
  WHERE b.id = p_business_id AND b.client_id IS NULL AND b.id = public.default_business_id(b.owner_user_id)
    AND p_kind = 'invoice' AND i.status NOT IN ('draft', 'cancelled')
  UNION ALL
  SELECT l.id, 'firm', l.vendor_name, l.bill_number, NULL, l.due_date, l.amount, CASE WHEN l.status = 'paid' THEN 0 ELSE l.amount END, NULL
  FROM public.businesses b JOIN public.bills l ON l.user_id = b.owner_user_id
  WHERE b.id = p_business_id AND b.client_id IS NULL AND b.id = public.default_business_id(b.owner_user_id)
    AND p_kind = 'bill' AND l.status <> 'cancelled';
$$;

-- Per customer or vendor. Lateness comes from documents fully paid in the last
-- 12 months whose payment day is known (paid early counts as 0 days late).
CREATE OR REPLACE FUNCTION public._arap_parties(p_business_id UUID, p_kind TEXT, p_as_of DATE)
RETURNS TABLE (party TEXT, open NUMERIC, overdue NUMERIC, open_count INTEGER, paid_count INTEGER, days_late INTEGER)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT max(d.party), sum(d.open), COALESCE(sum(d.open) FILTER (WHERE d.due_date < p_as_of), 0), (count(*) FILTER (WHERE d.open > 0))::int,
         (count(*) FILTER (WHERE d.late IS NOT NULL))::int, round(avg(d.late))::int
  FROM (SELECT x.*, CASE WHEN x.paid_on > p_as_of - 365 AND x.paid_on <= p_as_of THEN greatest(0, x.paid_on - x.due_date) END AS late
        FROM public._arap_docs(p_business_id, p_kind) x) d
  GROUP BY lower(btrim(d.party));
$$;

-- Bank lines that may be the payment of a document: right direction, not
-- excluded, money left to use, on or after its date, and the same amount or a
-- name or number in common.
CREATE OR REPLACE FUNCTION public._arap_matches(p_business_id UUID, p_kind TEXT, p_party TEXT, p_number TEXT, p_doc_date DATE, p_open NUMERIC)
RETURNS TABLE (bank_line_id UUID, line_date DATE, label TEXT, amount NUMERIC, available NUMERIC, same_amount BOOLEAN, same_name BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM (
    SELECT t.id, t.txn_date, COALESCE(NULLIF(btrim(t.payee), ''), t.description) AS label, t.amount,
           t.amount - COALESCE((SELECT sum(x.amount) FROM public.book_document_payments x WHERE x.bank_line_id = t.id), 0) AS available,
           t.amount = p_open AS same_amount,
           EXISTS (SELECT 1 FROM regexp_split_to_table(lower(p_party), '[^a-z0-9]+') w
                   WHERE length(w) >= 4 AND w NOT IN ('corp', 'company', 'group', 'services', 'service', 'solutions', 'holdings', 'enterprises', 'partners')
                     AND position(w IN lower(concat_ws(' ', t.payee, t.description))) > 0)
             OR (length(p_number) >= 3 AND lower(concat_ws(' ', t.payee, t.description)) ~ ('(^|[^a-z0-9])' || regexp_replace(lower(p_number), '([^a-z0-9])', '\\\1', 'g') || '($|[^a-z0-9])')) AS same_name
    FROM public.client_statement_transactions t
    WHERE t.business_id = p_business_id AND t.status <> 'excluded' AND t.direction = CASE p_kind WHEN 'invoice' THEN 'in' ELSE 'out' END
      AND t.txn_date >= p_doc_date) c
  WHERE c.available > 0 AND (c.same_amount OR c.same_name);
$$;

-- -----------------------------------------------------------------------------
-- 3. The app's functions
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._arap_require(p_business_id UUID, p_edit BOOLEAN)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR p_business_id IS NULL OR NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: these books were not found';
  END IF;
  IF p_edit THEN
    IF NOT public.can_keep_books(p_business_id) THEN
      RAISE EXCEPTION 'FORBIDDEN: you can view these books but not change them';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.client_id IS NOT NULL AND b.archived_at IS NULL) THEN
      RAISE EXCEPTION 'FIRM_BOOKS: your firm''s own invoices and bills are kept in Invoices and Expenses';
    END IF;
  END IF;
END;
$$;

-- Open documents, plus those settled or voided when asked, with totals per
-- customer or vendor. One JSON value, so a long list is never cut short.
CREATE OR REPLACE FUNCTION public.arap_list(p_business_id UUID, p_kind TEXT, p_closed BOOLEAN DEFAULT false)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._arap_require(p_business_id, false);
  IF p_kind IS NULL OR p_kind NOT IN ('invoice', 'bill') THEN RAISE EXCEPTION 'INVALID_KIND: choose invoices or bills'; END IF;
  RETURN jsonb_build_object(
    'can_edit', public.can_keep_books(p_business_id) AND EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.client_id IS NOT NULL),
    'firm', EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.client_id IS NULL),
    'updated_at', (SELECT max(d.updated_at) FROM public.book_documents d WHERE d.business_id = p_business_id AND d.kind = p_kind),
    'ledger_balance', (SELECT sum(b.balance) FROM public._fi_balances(p_business_id, current_date) b
                       WHERE b.report_group = CASE p_kind WHEN 'invoice' THEN 'asset.receivable' ELSE 'liability.payable' END),
    'documents', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'source', d.source, 'party', d.party, 'number', d.number, 'doc_date', d.doc_date,
        'due_date', d.due_date, 'amount', d.amount, 'open', d.open, 'paid_on', d.paid_on, 'void', false,
        'maybe_paid', d.source = 'books' AND d.open > 0 AND EXISTS (SELECT 1 FROM public._arap_matches(p_business_id, p_kind, d.party, d.number, d.doc_date, d.open) m WHERE m.same_amount AND m.same_name))
        ORDER BY d.due_date NULLS LAST, d.party, d.number)
      FROM public._arap_docs(p_business_id, p_kind) d WHERE d.open > 0 OR p_closed), '[]'::jsonb)
      || CASE WHEN p_closed THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'source', 'books', 'party', p.name, 'number', d.number,
        'doc_date', d.doc_date, 'due_date', d.due_date, 'amount', d.amount, 'open', 0, 'paid_on', NULL, 'void', true, 'maybe_paid', false) ORDER BY d.voided_at DESC)
      FROM public.book_documents d JOIN public.book_parties p ON p.id = d.party_id
      WHERE d.business_id = p_business_id AND d.kind = p_kind AND d.voided_at IS NOT NULL), '[]'::jsonb) ELSE '[]'::jsonb END,
    'parties', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.open DESC, x.party) FROM public._arap_parties(p_business_id, p_kind, current_date) x), '[]'::jsonb));
END;
$$;

-- One document with its payments and the bank lines that may have paid it.
CREATE OR REPLACE FUNCTION public.arap_document(p_document_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE d public.book_documents%ROWTYPE; v_party TEXT; v_open NUMERIC;
BEGIN
  SELECT * INTO d FROM public.book_documents x WHERE x.id = p_document_id;
  IF d.id IS NULL OR auth.uid() IS NULL OR NOT public.is_business_member(d.business_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: this document was not found';
  END IF;
  SELECT p.name INTO v_party FROM public.book_parties p WHERE p.id = d.party_id;
  v_open := CASE WHEN d.voided_at IS NOT NULL THEN 0 ELSE d.amount - COALESCE((SELECT sum(x.amount) FROM public.book_document_payments x WHERE x.document_id = d.id), 0) END;
  RETURN jsonb_build_object('id', d.id, 'business_id', d.business_id, 'kind', d.kind, 'party', v_party, 'number', d.number, 'doc_date', d.doc_date,
    'due_date', d.due_date, 'amount', d.amount, 'open', v_open, 'memo', d.memo, 'source', d.source, 'void_reason', d.void_reason, 'void', d.voided_at IS NOT NULL,
    'can_edit', public.can_keep_books(d.business_id),
    'payments', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind, 'paid_on', x.paid_on, 'amount', x.amount, 'note', x.note,
        'bank_line', (SELECT COALESCE(NULLIF(btrim(t.payee), ''), t.description) FROM public.client_statement_transactions t WHERE t.id = x.bank_line_id)) ORDER BY x.paid_on, x.created_at)
      FROM public.book_document_payments x WHERE x.document_id = d.id), '[]'::jsonb),
    'matches', CASE WHEN v_open > 0 THEN COALESCE((SELECT jsonb_agg(to_jsonb(m)) FROM (
        SELECT * FROM public._arap_matches(d.business_id, d.kind, v_party, d.number, d.doc_date, v_open) c
        ORDER BY (c.same_amount AND c.same_name) DESC, c.same_amount DESC, c.line_date DESC LIMIT 8) m), '[]'::jsonb) ELSE '[]'::jsonb END);
END;
$$;

CREATE OR REPLACE FUNCTION public._arap_party(p_business_id UUID, p_kind TEXT, p_name TEXT)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id UUID; v_name TEXT := regexp_replace(btrim(COALESCE(p_name, '')), '\s+', ' ', 'g'); v_kind TEXT := CASE p_kind WHEN 'invoice' THEN 'customer' ELSE 'vendor' END;
BEGIN
  IF v_name = '' OR length(v_name) > 200 THEN RAISE EXCEPTION 'INVALID_NAME: enter the % name (up to 200 characters)', v_kind; END IF;
  INSERT INTO public.book_parties (business_id, kind, name) VALUES (p_business_id, v_kind, v_name) ON CONFLICT DO NOTHING;
  SELECT p.id INTO v_id FROM public.book_parties p WHERE p.business_id = p_business_id AND p.kind = v_kind AND lower(p.name) = lower(v_name);
  RETURN v_id;
END;
$$;

-- What is wrong with a document's values, or NULL.
CREATE OR REPLACE FUNCTION public._arap_problem(p_number TEXT, p_doc_date DATE, p_due_date DATE, p_amount NUMERIC)
RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_doc_date IS NULL OR p_doc_date < DATE '2000-01-01' OR p_doc_date > current_date + 366 THEN 'the date is missing or not valid'
    WHEN p_due_date < p_doc_date THEN 'the due date is before the date'
    WHEN p_due_date > p_doc_date + 3660 THEN 'the due date is too far away'
    WHEN p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) OR p_amount > 999999999 THEN 'the amount must be more than zero, with at most two decimals'
    WHEN length(p_number) > 60 THEN 'the number is too long'
  END;
$$;

-- Adds an invoice or bill, or corrects one (p_document_id).
CREATE OR REPLACE FUNCTION public.arap_save(p_business_id UUID, p_kind TEXT, p_party TEXT, p_number TEXT, p_doc_date DATE, p_due_date DATE,
                                            p_amount NUMERIC, p_memo TEXT DEFAULT NULL, p_document_id UUID DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  d public.book_documents%ROWTYPE;
  v_number TEXT := NULLIF(btrim(p_number), ''); v_party UUID; v_settled NUMERIC; v_problem TEXT; v_id UUID;
BEGIN
  PERFORM public._arap_require(p_business_id, true);
  IF p_kind IS NULL OR p_kind NOT IN ('invoice', 'bill') THEN RAISE EXCEPTION 'INVALID_KIND: choose invoices or bills'; END IF;
  v_problem := public._arap_problem(v_number, p_doc_date, p_due_date, p_amount);
  IF v_problem IS NOT NULL THEN RAISE EXCEPTION 'INVALID_DOCUMENT: %', v_problem; END IF;
  IF length(p_memo) > 1000 THEN RAISE EXCEPTION 'INVALID_DOCUMENT: the note is too long'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('arap'), hashtext(p_business_id::text));
  IF p_document_id IS NOT NULL THEN
    SELECT * INTO d FROM public.book_documents x WHERE x.id = p_document_id AND x.business_id = p_business_id AND x.kind = p_kind FOR UPDATE;
    IF d.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: this document was not found'; END IF;
    IF d.voided_at IS NOT NULL THEN RAISE EXCEPTION 'VOID: a void document can''t be changed'; END IF;
    SELECT COALESCE(sum(x.amount), 0) INTO v_settled FROM public.book_document_payments x WHERE x.document_id = d.id;
    IF p_amount < v_settled THEN RAISE EXCEPTION 'INVALID_DOCUMENT: % is already recorded as paid, so the amount can''t be lower', public._fi_money(v_settled); END IF;
  END IF;
  v_party := public._arap_party(p_business_id, p_kind, p_party);
  IF v_number IS NOT NULL AND EXISTS (SELECT 1 FROM public.book_documents x WHERE x.business_id = p_business_id AND x.kind = p_kind AND x.party_id = v_party
       AND lower(x.number) = lower(v_number) AND x.voided_at IS NULL AND x.id IS DISTINCT FROM p_document_id) THEN
    RAISE EXCEPTION 'DUPLICATE: % % is already recorded for this %', p_kind, v_number, CASE p_kind WHEN 'invoice' THEN 'customer' ELSE 'vendor' END;
  END IF;
  IF p_document_id IS NULL THEN
    INSERT INTO public.book_documents (business_id, party_id, kind, number, doc_date, due_date, amount, memo, created_by)
    VALUES (p_business_id, v_party, p_kind, v_number, p_doc_date, p_due_date, p_amount, NULLIF(btrim(p_memo), ''), auth.uid()) RETURNING id INTO v_id;
    PERFORM public._audit(p_business_id, 'arap_added', p_kind, v_id, jsonb_build_object('amount', p_amount, 'due_date', p_due_date));
  ELSE
    UPDATE public.book_documents SET party_id = v_party, number = v_number, doc_date = p_doc_date, due_date = p_due_date, amount = p_amount,
      memo = NULLIF(btrim(p_memo), ''), updated_at = now() WHERE id = p_document_id;
    v_id := p_document_id;
    PERFORM public._audit(p_business_id, 'arap_changed', p_kind, v_id, jsonb_build_object(
      'before', jsonb_build_object('party_id', d.party_id, 'number', d.number, 'doc_date', d.doc_date, 'due_date', d.due_date, 'amount', d.amount),
      'after', jsonb_build_object('party_id', v_party, 'number', v_number, 'doc_date', p_doc_date, 'due_date', p_due_date, 'amount', p_amount)));
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public._arap_lock(p_document_id UUID)
RETURNS public.book_documents LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d public.book_documents;
BEGIN
  SELECT * INTO d FROM public.book_documents x WHERE x.id = p_document_id;
  IF d.id IS NULL OR auth.uid() IS NULL OR NOT public.is_business_member(d.business_id) THEN RAISE EXCEPTION 'NOT_FOUND: this document was not found'; END IF;
  PERFORM public._arap_require(d.business_id, true);
  PERFORM pg_advisory_xact_lock(hashtext('arap'), hashtext(d.business_id::text));
  SELECT * INTO d FROM public.book_documents x WHERE x.id = p_document_id FOR UPDATE;
  IF d.voided_at IS NOT NULL THEN RAISE EXCEPTION 'VOID: a void document can''t be changed'; END IF;
  RETURN d;
END;
$$;

-- Takes a mistake off the list. It stays on record with the reason.
CREATE OR REPLACE FUNCTION public.arap_void(p_document_id UUID, p_reason TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d public.book_documents;
BEGIN
  d := public._arap_lock(p_document_id);
  IF NULLIF(btrim(p_reason), '') IS NULL OR length(p_reason) > 500 THEN RAISE EXCEPTION 'REASON_REQUIRED: say why this is being voided (up to 500 characters)'; END IF;
  IF EXISTS (SELECT 1 FROM public.book_document_payments x WHERE x.document_id = d.id AND x.kind = 'payment') THEN
    RAISE EXCEPTION 'HAS_PAYMENTS: remove its payments before voiding it';
  END IF;
  UPDATE public.book_documents SET voided_at = now(), voided_by = auth.uid(), void_reason = btrim(p_reason), updated_at = now() WHERE id = d.id;
  PERFORM public._audit(d.business_id, 'arap_voided', d.kind, d.id, jsonb_build_object('reason', btrim(p_reason), 'amount', d.amount));
END;
$$;

-- Records money received or paid, or a credit. With a bank line the date is
-- the line's. Nothing is posted and the bank line isn't changed.
CREATE OR REPLACE FUNCTION public.arap_add_payment(p_document_id UUID, p_amount NUMERIC, p_paid_on DATE DEFAULT NULL, p_kind TEXT DEFAULT 'payment',
                                                   p_bank_line_id UUID DEFAULT NULL, p_note TEXT DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d public.book_documents; t public.client_statement_transactions; v_open NUMERIC; v_left NUMERIC; v_id UUID; v_date DATE := p_paid_on;
BEGIN
  d := public._arap_lock(p_document_id);
  IF p_kind IS NULL OR p_kind NOT IN ('payment', 'credit') OR length(p_note) > 500 THEN RAISE EXCEPTION 'INVALID_PAYMENT: choose a payment or a credit'; END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) THEN RAISE EXCEPTION 'INVALID_AMOUNT: enter an amount above zero with at most two decimals'; END IF;
  SELECT d.amount - COALESCE(sum(x.amount), 0) INTO v_open FROM public.book_document_payments x WHERE x.document_id = d.id;
  IF p_amount > v_open THEN RAISE EXCEPTION 'OVERAPPLIED: only % is still open', public._fi_money(v_open); END IF;
  IF p_bank_line_id IS NOT NULL THEN
    SELECT * INTO t FROM public.client_statement_transactions x WHERE x.id = p_bank_line_id AND x.business_id = d.business_id;
    IF t.id IS NULL OR p_kind <> 'payment' OR t.status = 'excluded' OR t.direction <> (CASE d.kind WHEN 'invoice' THEN 'in' ELSE 'out' END) THEN
      RAISE EXCEPTION 'NO_MATCH: that bank transaction can''t be this payment';
    END IF;
    SELECT t.amount - COALESCE(sum(x.amount), 0) INTO v_left FROM public.book_document_payments x WHERE x.bank_line_id = t.id;
    IF p_amount > v_left THEN RAISE EXCEPTION 'OVERAPPLIED: only % of that bank transaction is not used yet', public._fi_money(v_left); END IF;
    v_date := t.txn_date;
  END IF;
  IF v_date IS NULL OR v_date > current_date + 1 OR v_date < DATE '2000-01-01' THEN RAISE EXCEPTION 'INVALID_DATE: enter the date it was paid'; END IF;
  INSERT INTO public.book_document_payments (document_id, business_id, kind, paid_on, amount, bank_line_id, note, created_by)
  VALUES (d.id, d.business_id, p_kind, v_date, p_amount, p_bank_line_id, NULLIF(btrim(p_note), ''), auth.uid()) RETURNING id INTO v_id;
  UPDATE public.book_documents SET updated_at = now() WHERE id = d.id;
  PERFORM public._audit(d.business_id, 'arap_payment_added', d.kind, d.id, jsonb_build_object('payment_id', v_id, 'kind', p_kind, 'amount', p_amount, 'paid_on', v_date, 'bank_line_id', p_bank_line_id));
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.arap_remove_payment(p_payment_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE x public.book_document_payments%ROWTYPE; d public.book_documents;
BEGIN
  SELECT * INTO x FROM public.book_document_payments y WHERE y.id = p_payment_id;
  IF x.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: this payment was not found'; END IF;
  d := public._arap_lock(x.document_id);
  DELETE FROM public.book_document_payments WHERE id = x.id;
  UPDATE public.book_documents SET updated_at = now() WHERE id = d.id;
  PERFORM public._audit(d.business_id, 'arap_payment_removed', d.kind, d.id, jsonb_build_object('kind', x.kind, 'amount', x.amount, 'paid_on', x.paid_on, 'bank_line_id', x.bank_line_id));
END;
$$;

-- Imports a list, such as an open-invoices or unpaid-bills report. p_rows:
-- [{row, party, number, doc_date, due_date, amount, open}]; open may be left
-- out (= not paid). A document already recorded is matched by its number (or
-- date and amount without one); if the file shows less open, the difference is
-- marked as settled earlier. Nothing is ever deleted. With p_dry_run nothing
-- is saved and the same summary comes back.
CREATE OR REPLACE FUNCTION public.arap_import(p_business_id UUID, p_kind TEXT, p_rows JSONB, p_dry_run BOOLEAN DEFAULT true)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r JSONB; d RECORD; v_party TEXT; v_number TEXT; v_date DATE; v_due DATE; v_amount NUMERIC; v_open NUMERIC; v_now NUMERIC; v_problem TEXT; v_key TEXT; v_id UUID;
  v_keys TEXT[] := '{}'; v_seen UUID[] := '{}'; v_skipped JSONB := '[]';
  v_added INTEGER := 0; v_added_open NUMERIC := 0; v_updated INTEGER := 0; v_same INTEGER := 0; v_missing INTEGER;
BEGIN
  PERFORM public._arap_require(p_business_id, true);
  IF p_kind IS NULL OR p_kind NOT IN ('invoice', 'bill') THEN RAISE EXCEPTION 'INVALID_KIND: choose invoices or bills'; END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 3000 THEN
    RAISE EXCEPTION 'INVALID_FILE: import between 1 and 3,000 rows at a time';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('arap'), hashtext(p_business_id::text));
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    v_problem := NULL;
    BEGIN
      v_party := regexp_replace(btrim(COALESCE(r->>'party', '')), '\s+', ' ', 'g'); v_number := NULLIF(btrim(r->>'number'), '');
      v_date := (r->>'doc_date')::date; v_due := NULLIF(r->>'due_date', '')::date; v_amount := (r->>'amount')::numeric;
      v_open := COALESCE(NULLIF(r->>'open', '')::numeric, v_amount);
      v_problem := public._arap_problem(v_number, v_date, v_due, v_amount);
      IF v_party = '' OR length(v_party) > 200 THEN v_problem := 'the name is missing or too long';
      ELSIF v_problem IS NULL AND (v_open < 0 OR v_open > v_amount OR v_open <> round(v_open, 2)) THEN v_problem := 'the open balance must be between zero and the amount'; END IF;
    EXCEPTION WHEN OTHERS THEN v_problem := 'a date or an amount could not be read';
    END;
    IF v_problem IS NULL THEN
      v_key := concat_ws('|', lower(v_party), COALESCE(lower(v_number), v_date || '|' || v_amount));
      IF v_key = ANY (v_keys) THEN v_problem := 'the same document is in the file twice'; ELSE v_keys := v_keys || v_key; END IF;
    END IF;
    IF v_problem IS NULL THEN
      SELECT x.id, x.amount INTO d FROM public.book_documents x JOIN public.book_parties p ON p.id = x.party_id
      WHERE x.business_id = p_business_id AND x.kind = p_kind AND x.voided_at IS NULL AND lower(p.name) = lower(v_party)
        AND CASE WHEN v_number IS NOT NULL THEN lower(x.number) = lower(v_number) ELSE x.number IS NULL AND x.doc_date = v_date AND x.amount = v_amount END
      ORDER BY x.created_at LIMIT 1;
      IF FOUND THEN
        v_seen := v_seen || d.id;
        IF d.amount <> v_amount THEN v_problem := format('already recorded with a different amount (%s)', public._fi_money(d.amount));
        ELSE
          SELECT d.amount - COALESCE(sum(x.amount), 0) INTO v_now FROM public.book_document_payments x WHERE x.document_id = d.id;
          IF v_open < v_now THEN
            v_updated := v_updated + 1;
            IF NOT p_dry_run THEN
              INSERT INTO public.book_document_payments (document_id, business_id, kind, paid_on, amount, note, created_by)
              VALUES (d.id, p_business_id, 'earlier', current_date, v_now - v_open, 'From an imported file', auth.uid());
              UPDATE public.book_documents SET updated_at = now() WHERE id = d.id;
            END IF;
          ELSE v_same := v_same + 1; END IF;
        END IF;
      ELSE
        v_added := v_added + 1; v_added_open := v_added_open + v_open;
        IF NOT p_dry_run THEN
          INSERT INTO public.book_documents (business_id, party_id, kind, number, doc_date, due_date, amount, source, created_by)
          VALUES (p_business_id, public._arap_party(p_business_id, p_kind, v_party), p_kind, v_number, v_date, v_due, v_amount, 'import', auth.uid()) RETURNING id INTO v_id;
          v_seen := v_seen || v_id;
          IF v_open < v_amount THEN
            INSERT INTO public.book_document_payments (document_id, business_id, kind, paid_on, amount, note, created_by)
            VALUES (v_id, p_business_id, 'earlier', current_date, v_amount - v_open, 'From an imported file', auth.uid());
          END IF;
        END IF;
      END IF;
    END IF;
    IF v_problem IS NOT NULL THEN v_skipped := v_skipped || jsonb_build_object('row', r->'row', 'party', v_party, 'number', v_number, 'reason', v_problem); END IF;
  END LOOP;
  SELECT count(*) INTO v_missing FROM public._arap_docs(p_business_id, p_kind) x WHERE x.open > 0 AND NOT x.id = ANY (v_seen);
  IF NOT p_dry_run THEN
    PERFORM public._audit(p_business_id, 'arap_imported', p_kind, NULL, jsonb_build_object('added', v_added, 'updated', v_updated, 'unchanged', v_same, 'skipped', jsonb_array_length(v_skipped)));
  END IF;
  RETURN jsonb_build_object('added', v_added, 'added_open', v_added_open, 'updated', v_updated, 'unchanged', v_same, 'skipped', v_skipped, 'not_in_file', v_missing);
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Checks. Returns the ones that were made: none for a side with nothing
--    entered, so it shows "not enough data" and never "healthy".
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_check_arap(p_run UUID, p_business_id UUID, p_as_of DATE, s JSONB, p_books_through DATE)
RETURNS TEXT[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_min NUMERIC := (s->>'min_amount')::numeric;
  v_done TEXT[] := ARRAY[]::TEXT[];
  k RECORD; r RECORD; v_ev JSONB; v_total NUMERIC; v_cash NUMERIC; v_ahead INTEGER := (s->>'bills_ahead_days')::int; v_days INTEGER; v_list TEXT;
BEGIN
  FOR k IN SELECT * FROM (VALUES ('invoice', 'ar_overdue', 'receivables', 'ar_list_old', 'customer'), ('bill', 'ap_overdue', 'payables', 'ap_list_old', 'vendor')) AS x(kind, chk, cat, stale, who) LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM public.book_documents d WHERE d.business_id = p_business_id AND d.kind = k.kind)
              AND NOT EXISTS (SELECT 1 FROM public._arap_docs(p_business_id, k.kind));

    -- Past due
    v_done := v_done || ARRAY[k.chk, k.stale];
    SELECT count(*)::int AS n, COALESCE(sum(d.open), 0) AS total, max(p_as_of - d.due_date) AS oldest, count(DISTINCT lower(d.party)) AS parties,
           (count(*) FILTER (WHERE d.source = 'books' AND EXISTS (SELECT 1 FROM public._arap_matches(p_business_id, k.kind, d.party, d.number, d.doc_date, d.open) m WHERE m.same_amount AND m.same_name)))::int AS maybe
      INTO r FROM public._arap_docs(p_business_id, k.kind) d WHERE d.open > 0 AND d.due_date < p_as_of;
    IF r.n > 0 AND r.total >= v_min THEN
      SELECT jsonb_agg(jsonb_build_object('kind', 'document', 'document_id', x.id, 'label', concat_ws(' ', x.party, x.number), 'date', x.due_date, 'amount', x.open) ORDER BY x.due_date)
        INTO v_ev FROM (SELECT * FROM public._arap_docs(p_business_id, k.kind) d WHERE d.open > 0 AND d.due_date < p_as_of ORDER BY d.due_date, d.open DESC LIMIT 12) x;
      SELECT string_agg(x.party || ' (' || public._fi_money(x.overdue) || ')', ', ' ORDER BY x.overdue DESC) INTO v_list
        FROM (SELECT * FROM public._arap_parties(p_business_id, k.kind, p_as_of) p WHERE p.overdue > 0 ORDER BY p.overdue DESC LIMIT 3) x;
      PERFORM public._fi_detect(p_run, p_business_id, k.chk, NULL, NULL, k.cat,
        CASE WHEN r.oldest > 90 THEN 'high' WHEN r.oldest > 30 THEN 'moderate' ELSE 'low' END, r.total,
        CASE k.kind WHEN 'invoice' THEN jsonb_build_object(
          'title', 'Customer invoices are past due',
          'what', format('%s invoice(s) from %s customer(s) are past due, %s in total. The oldest is %s days late. Largest: %s.', r.n, r.parties, public._fi_money(r.total), r.oldest, v_list),
          'why', 'The longer an invoice stays unpaid, the harder it usually is to collect, and the business has to cover its costs in the meantime.',
          'impact', format('%s that should already have been received.', public._fi_money(r.total)),
          'staff', CASE WHEN r.maybe > 0 THEN format('%s of these may already be paid: a deposit with the same amount and name was found. Open them and confirm. ', r.maybe) ELSE '' END
                   || 'Make sure recent payments are recorded, then agree with the client who follows up on the rest.',
          'client', format('Our records show %s of customer invoices past their due date. The largest balances are %s. We suggest contacting these customers now. If any have already paid, please let us know.', public._fi_money(r.total), v_list))
        ELSE jsonb_build_object(
          'title', 'Vendor bills are past due',
          'what', format('%s bill(s) from %s vendor(s) are past due, %s in total. The oldest is %s days late. Largest: %s.', r.n, r.parties, public._fi_money(r.total), r.oldest, v_list),
          'why', 'Late bills can bring fees and strain the relationship with a vendor. They can also be a sign that cash is short.',
          'impact', format('%s is owed now, before any late fees.', public._fi_money(r.total)),
          'staff', CASE WHEN r.maybe > 0 THEN format('%s of these may already be paid: a bank payment with the same amount and name was found. Open them and confirm. ', r.maybe) ELSE '' END
                   || 'Make sure recent payments are recorded, then ask the client whether the rest are disputed or waiting for cash.',
          'client', format('Our records show %s of vendor bills past their due date. The largest are %s. Please let us know which have been paid, and which you plan to pay first.', public._fi_money(r.total), v_list)) END,
        jsonb_build_object('count', r.n, 'total', r.total, 'oldest_days', r.oldest, 'maybe_paid', r.maybe), v_ev);
    END IF;

    -- A list nobody updates gives wrong answers
    SELECT p_as_of - max(d.updated_at)::date INTO v_days FROM public.book_documents d WHERE d.business_id = p_business_id AND d.kind = k.kind;
    IF v_days > (s->>'books_behind_days')::int AND EXISTS (SELECT 1 FROM public._arap_docs(p_business_id, k.kind) d WHERE d.source = 'books' AND d.open > 0) THEN
      PERFORM public._fi_detect(p_run, p_business_id, k.stale, NULL, NULL, 'books_quality', 'low', v_days, jsonb_build_object(
        'title', format('The %s list may be out of date', CASE k.kind WHEN 'invoice' THEN 'customer invoice' ELSE 'vendor bill' END),
        'what', format('No %s or payment has been recorded in this list for %s days.', k.kind, v_days),
        'why', format('Overdue amounts are only right when new %ss and payments are recorded.', k.kind),
        'impact', 'Some alerts may be about amounts that are already settled, and newer ones may be missing.',
        'staff', format('Ask the client for a current %s report and import it.', CASE k.kind WHEN 'invoice' THEN 'open invoices' ELSE 'unpaid bills' END)),
        jsonb_build_object('days', v_days));
    END IF;
  END LOOP;

  IF 'ar_overdue' = ANY (v_done) THEN
    -- Customers who regularly pay late
    v_done := v_done || ARRAY['ar_slow_payer', 'ar_concentration'];
    FOR r IN SELECT * FROM public._arap_parties(p_business_id, 'invoice', p_as_of) p WHERE p.paid_count >= 3 AND p.days_late >= (s->>'late_payer_days')::int ORDER BY p.days_late DESC, p.party LIMIT 10 LOOP
      SELECT jsonb_agg(jsonb_build_object('kind', 'document', 'document_id', x.id, 'label', format('%s, %s days late', COALESCE(x.number, 'No number'), greatest(0, x.paid_on - x.due_date)), 'date', x.paid_on, 'amount', x.amount) ORDER BY x.paid_on DESC)
        INTO v_ev FROM (SELECT * FROM public._arap_docs(p_business_id, 'invoice') d WHERE lower(btrim(d.party)) = lower(btrim(r.party)) AND d.paid_on > p_as_of - 365 AND d.paid_on <= p_as_of AND d.due_date IS NOT NULL ORDER BY d.paid_on DESC LIMIT 8) x;
      PERFORM public._fi_detect(p_run, p_business_id, 'ar_slow_payer', md5(lower(btrim(r.party))), NULL, 'receivables',
        CASE WHEN r.days_late >= 45 AND r.open > 0 THEN 'moderate' ELSE 'low' END, r.days_late, jsonb_build_object(
        'title', format('%s usually pays late', r.party),
        'what', format('The last %s invoices %s paid were %s days late on average. %s is open now.', r.paid_count, r.party, r.days_late, public._fi_money(r.open)),
        'why', 'Money that regularly arrives late makes cash hard to plan.',
        'impact', CASE WHEN r.open > 0 THEN format('%s may arrive about %s days after it is due.', public._fi_money(r.open), r.days_late) ELSE 'Nothing is open today, so there is no effect right now.' END,
        'staff', 'Plan cash using the days this customer really takes. Discuss terms, a deposit or reminders with the client.',
        'client', format('%s has been paying about %s days late on average. For new work, consider a deposit, shorter terms or a reminder before the due date.', r.party, r.days_late)),
        jsonb_build_object('days_late', r.days_late, 'paid_count', r.paid_count, 'open', r.open), v_ev);
    END LOOP;

    -- One customer owes most of it
    SELECT COALESCE(sum(d.open), 0) INTO v_total FROM public._arap_docs(p_business_id, 'invoice') d;
    SELECT p.*, (SELECT count(*) FROM public._arap_parties(p_business_id, 'invoice', p_as_of) q WHERE q.open > 0) AS customers INTO r
      FROM public._arap_parties(p_business_id, 'invoice', p_as_of) p ORDER BY p.open DESC, p.party LIMIT 1;
    IF r.customers >= 3 AND r.open >= v_min AND 100 * r.open >= (s->>'customer_share_pct')::numeric * v_total THEN
      PERFORM public._fi_detect(p_run, p_business_id, 'ar_concentration', NULL, NULL, 'receivables', CASE WHEN r.overdue > 0 THEN 'moderate' ELSE 'low' END, round(100 * r.open / v_total), jsonb_build_object(
        'title', 'One customer owes most of the open invoices',
        'what', format('%s owes %s, %s%% of the %s customers owe in total.', r.party, public._fi_money(r.open), round(100 * r.open / v_total), public._fi_money(v_total)),
        'why', 'If this customer pays late or disputes an invoice, most of the expected money is held up.',
        'impact', format('Up to %s depends on one customer.', public._fi_money(r.open)),
        'staff', 'Check when payment is expected and whether cash covers the bills if it comes late.',
        'client', format('%s of the money customers owe you is from %s. Please confirm when you expect it, so we can plan around it.', round(100 * r.open / v_total) || '%', r.party)),
        jsonb_build_object('party', r.party, 'open', r.open, 'total', v_total),
        (SELECT jsonb_agg(jsonb_build_object('kind', 'document', 'document_id', x.id, 'label', concat_ws(' ', x.party, x.number), 'date', x.due_date, 'amount', x.open) ORDER BY x.open DESC)
         FROM (SELECT * FROM public._arap_docs(p_business_id, 'invoice') d WHERE d.open > 0 AND lower(btrim(d.party)) = lower(btrim(r.party)) ORDER BY d.open DESC LIMIT 8) x));
    END IF;
  END IF;

  -- Bills due soon against cash. Only when the books are current enough for
  -- the cash figure to mean something.
  IF 'ap_overdue' = ANY (v_done) AND p_books_through >= p_as_of - (s->>'books_behind_days')::int
     AND EXISTS (SELECT 1 FROM public._fi_balances(p_business_id, p_as_of) b WHERE b.is_cash) THEN
    v_done := v_done || 'ap_cash_short'::text;
    SELECT COALESCE(sum(b.balance), 0) INTO v_cash FROM public._fi_balances(p_business_id, p_as_of) b WHERE b.is_cash;
    SELECT count(*)::int AS n, COALESCE(sum(d.open), 0) AS total INTO r FROM public._arap_docs(p_business_id, 'bill') d WHERE d.open > 0 AND d.due_date <= p_as_of + v_ahead;
    IF r.total > greatest(v_cash, 0) AND r.total >= v_min THEN
      SELECT jsonb_agg(jsonb_build_object('kind', 'document', 'document_id', x.id, 'label', concat_ws(' ', x.party, x.number), 'date', x.due_date, 'amount', x.open) ORDER BY x.due_date)
        INTO v_ev FROM (SELECT * FROM public._arap_docs(p_business_id, 'bill') d WHERE d.open > 0 AND d.due_date <= p_as_of + v_ahead ORDER BY d.due_date, d.open DESC LIMIT 12) x;
      PERFORM public._fi_detect(p_run, p_business_id, 'ap_cash_short', NULL, NULL, 'payables', 'high', r.total - v_cash, jsonb_build_object(
        'title', 'Bills due soon are more than the cash on hand',
        'what', format('%s bill(s) totaling %s are due by %s, including any past due. The books show %s in cash.', r.n, public._fi_money(r.total), to_char(p_as_of + v_ahead, 'Mon FMDD, YYYY'), public._fi_money(v_cash)),
        'why', 'Without new money coming in, some of these bills cannot be paid on time.',
        'impact', format('Short by %s, before any customer payments.', public._fi_money(r.total - v_cash)),
        'staff', 'Confirm the bank balance and which of these bills are still open. Compare with the customer payments expected in the same days.',
        'client', format('Bills due by %s add up to %s, more than the %s in your accounts according to our records. Please talk to us about which to pay first and what money you expect.', to_char(p_as_of + v_ahead, 'Mon FMDD'), public._fi_money(r.total), public._fi_money(v_cash))),
        jsonb_build_object('due', r.total, 'cash', v_cash), v_ev);
    END IF;
  END IF;
  RETURN v_done;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Functions of 20261230100000 that change
-- -----------------------------------------------------------------------------
-- Same as before, plus which invoice or bill a record is.
CREATE OR REPLACE FUNCTION public._fi_detect(
  p_run UUID, p_business_id UUID, p_check TEXT, p_suffix TEXT, p_period DATE, p_category TEXT, p_severity TEXT,
  p_measure NUMERIC, p_text JSONB, p_facts JSONB, p_evidence JSONB DEFAULT '[]'::jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_key TEXT := concat_ws(':', p_check, p_suffix, to_char(p_period, 'YYYY-MM'));
  v_client TEXT := NULLIF(p_text->>'client', '');
  f public.fi_findings%ROWTYPE;
  v_id UUID;
BEGIN
  SELECT * INTO f FROM public.fi_findings WHERE business_id = p_business_id AND dedupe_key = v_key FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.fi_findings (business_id, client_id, check_key, dedupe_key, period, category, severity, title,
      what_detected, why_it_matters, possible_impact, staff_action, facts, measure, last_run_id)
    SELECT b.id, b.client_id, p_check, v_key, p_period, p_category, p_severity, p_text->>'title',
      p_text->>'what', p_text->>'why', p_text->>'impact', p_text->>'staff', p_facts, p_measure, p_run
    FROM public.businesses b WHERE b.id = p_business_id
    RETURNING id INTO v_id;
    PERFORM public._fi_event(v_id, 'detected', NULL, p_severity);
  ELSE
    v_id := f.id;
    IF f.status IN ('resolved', 'dismissed') THEN
      IF NOT (public._fi_rank(p_severity) > public._fi_rank(f.closed_severity)
              OR p_measure > f.closed_measure * 1.25
              OR (f.status = 'resolved' AND f.cleared_at IS NOT NULL)) THEN
        UPDATE public.fi_findings SET last_run_id = p_run, last_detected_at = now(), cleared_at = NULL WHERE id = v_id;
        RETURN;
      END IF;
      PERFORM public._fi_event(v_id, 'reopened', f.status, 'new',
        CASE WHEN f.status = 'resolved' AND f.cleared_at IS NOT NULL THEN 'Detected again after it had gone away'
             ELSE 'Clearly worse than when it was closed' END);
      f.status := 'new';
    ELSE
      IF f.cleared_at IS NOT NULL THEN PERFORM public._fi_event(v_id, 'detected_again'); END IF;
      IF f.severity <> p_severity THEN PERFORM public._fi_event(v_id, 'risk_changed', f.severity, p_severity); END IF;
    END IF;
    UPDATE public.fi_findings SET
      severity = p_severity, title = p_text->>'title', what_detected = p_text->>'what', why_it_matters = p_text->>'why',
      possible_impact = p_text->>'impact', staff_action = p_text->>'staff', facts = p_facts, measure = p_measure,
      last_run_id = p_run, last_detected_at = now(), cleared_at = NULL, status = f.status,
      closed_by = NULL, closed_at = NULL, closed_reason = NULL, closed_measure = NULL, closed_severity = NULL,
      reviewed_by = CASE WHEN f.status = 'new' THEN NULL ELSE reviewed_by END,
      reviewed_at = CASE WHEN f.status = 'new' THEN NULL ELSE reviewed_at END
    WHERE id = v_id;
    DELETE FROM public.fi_finding_evidence WHERE finding_id = v_id;
  END IF;

  INSERT INTO public.fi_finding_evidence (finding_id, business_id, kind, entry_id, bank_line_id, account_id, document_id, label, item_date, amount, sort)
  SELECT v_id, p_business_id, x->>'kind', (x->>'entry_id')::uuid, (x->>'bank_line_id')::uuid, (x->>'account_id')::uuid, (x->>'document_id')::uuid,
         left(COALESCE(NULLIF(x->>'label', ''), 'No description'), 300), (x->>'date')::date, (x->>'amount')::numeric, i::int
  FROM jsonb_array_elements(COALESCE(p_evidence, '[]'::jsonb)) WITH ORDINALITY AS t(x, i);

  -- Client wording: refresh an untouched draft; never touch one a person has
  -- edited, approved or rejected.
  IF v_client IS NOT NULL THEN
    UPDATE public.fi_recommendations SET body = v_client WHERE finding_id = v_id AND status = 'draft' AND NOT edited AND source = 'rule';
    -- One draft per time the finding is opened (or reopened).
    IF NOT EXISTS (SELECT 1 FROM public.fi_recommendations q WHERE q.finding_id = v_id AND q.created_at >= COALESCE(
                     (SELECT max(e.created_at) FROM public.fi_finding_events e WHERE e.finding_id = v_id AND e.kind = 'reopened'), '-infinity')) THEN
      INSERT INTO public.fi_recommendations (finding_id, business_id, body, created_at)
      VALUES (v_id, p_business_id, v_client, clock_timestamp()) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
END;
$$;

-- Same as before, plus three settings.
CREATE OR REPLACE FUNCTION public._fi_setting_defs()
RETURNS TABLE (key TEXT, val NUMERIC, lo NUMERIC, hi NUMERIC) LANGUAGE sql IMMUTABLE AS $$
  VALUES ('min_amount', 250, 0, 1000000),          -- smaller differences are ignored
         ('cash_days_moderate', 60, 1, 730), ('cash_days_high', 30, 1, 730), ('cash_days_critical', 14, 0, 730),
         ('outflow_spike_ratio', 1.5, 1.05, 20), ('category_spike_ratio', 1.5, 1.05, 20),
         ('revenue_drop_pct', 15, 1, 100), ('expense_rise_pct', 15, 1, 1000),
         ('margin_drop_points', 5, 1, 100), ('payee_rise_pct', 20, 1, 1000),
         ('books_behind_days', 45, 10, 365), ('review_days', 30, 1, 365),
         ('undeposited_days', 30, 1, 365), ('reconcile_days', 60, 15, 730),
         ('late_payer_days', 15, 1, 365), ('customer_share_pct', 50, 10, 100), ('bills_ahead_days', 14, 1, 90);
$$;

-- Same as before, plus the invoice and bill checks.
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

-- Same as before, plus books that only have invoices or bills.
CREATE OR REPLACE FUNCTION public.fi_run_due(p_limit INTEGER DEFAULT 200)
RETURNS TABLE (analyzed INTEGER, failed INTEGER) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b RECORD; v_code TEXT;
BEGIN
  analyzed := 0; failed := 0;
  FOR b IN
    SELECT x.id FROM public.businesses x LEFT JOIN public.clients c ON c.id = x.client_id
    WHERE x.archived_at IS NULL AND (x.client_id IS NULL OR c.status = 'active')
      AND (EXISTS (SELECT 1 FROM public.journal_entries e WHERE e.business_id = x.id AND e.status = 'posted')
           OR EXISTS (SELECT 1 FROM public.client_statement_transactions t WHERE t.business_id = x.id)
           OR EXISTS (SELECT 1 FROM public.book_documents d WHERE d.business_id = x.id))
      AND NOT EXISTS (SELECT 1 FROM public.fi_runs r WHERE r.business_id = x.id AND r.trigger = 'nightly' AND r.as_of = current_date)
    ORDER BY (SELECT max(r.started_at) FROM public.fi_runs r WHERE r.business_id = x.id) NULLS FIRST, x.id
    LIMIT greatest(1, p_limit)
  LOOP
    IF NOT pg_try_advisory_xact_lock(hashtext('fi_run'), hashtext(b.id::text)) THEN CONTINUE; END IF;
    BEGIN
      PERFORM public._fi_analyze(b.id, current_date, 'nightly', NULL);
      analyzed := analyzed + 1;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_code = RETURNED_SQLSTATE;
      INSERT INTO public.fi_runs (business_id, as_of, trigger, status, error_code, finished_at)
      VALUES (b.id, current_date, 'nightly', 'failed', v_code, clock_timestamp());
      failed := failed + 1;
    END;
  END LOOP;
  DELETE FROM public.fi_runs WHERE started_at < now() - interval '120 days';
  RETURN NEXT;
END;
$$;

-- Same as before, plus tracked invoices and bills.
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
                       UNION ALL SELECT 1 FROM public.book_documents d WHERE d.business_id = p_business_id AND d.updated_at > v_run.finished_at),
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
              FROM (SELECT d.key, d.sort, COALESCE(v_run.checks_done @> d.needs, false) AND (w.books_through IS NOT NULL OR d.key IN ('receivables', 'payables')) AS enough,
                           (SELECT max(public._fi_rank(f.severity)) FROM public.fi_findings f WHERE f.business_id = p_business_id AND f.category = d.key
                              AND f.status NOT IN ('resolved', 'dismissed') AND f.cleared_at IS NULL) AS worst,
                           (SELECT count(*) FROM public.fi_findings f WHERE f.business_id = p_business_id AND f.category = d.key
                              AND f.status NOT IN ('resolved', 'dismissed')) AS open
                    FROM (VALUES ('cash_flow', 1, ARRAY['cash_runway', 'operating_cash_negative']), ('profitability', 2, ARRAY['net_loss', 'revenue_decline']),
                                 ('expenses', 3, ARRAY['expense_increase', 'category_spike']), ('receivables', 4, ARRAY['ar_overdue']), ('payables', 5, ARRAY['ap_overdue']),
                                 ('books_quality', 6, ARRAY['uncategorized'])) AS d(key, sort, needs)) a),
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
-- 6. Who can call what: nothing by default, then the app's functions
-- -----------------------------------------------------------------------------
DO $$
DECLARE f RECORD;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig, p.proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^(_?arap_|_fi_)' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    IF f.proname LIKE 'arap\_%' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.sig); END IF;
  END LOOP;
END $$;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('book_parties', 'book_documents', 'book_document_payments')) AS new_tables,
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('book_parties', 'book_documents', 'book_document_payments') AND NOT c.relrowsecurity) AS tables_without_rls,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'arap\_%'
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS app_functions,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^_?(arap|fi)_'
     AND has_function_privilege('anon', p.oid, 'EXECUTE')) AS open_to_signed_out,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND (p.proname ~ '^_(arap|fi)_' OR p.proname = 'fi_run_due')
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS internal_open;
