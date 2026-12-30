-- =============================================================================
-- ONE-TIME INSTALL: bank connections (Plaid), switched OFF.
--
-- Install this in the TEST project first. Open a SQL query (not a Logs query),
-- paste the whole file and run it once, after
-- 2026-12-31_client_receivables_payables.sql.
-- Same content as supabase/migrations/20270101100000_bank_connections.sql, in one transaction:
-- if anything fails, nothing is saved. No existing record is changed.
--
-- Nobody sees anything until bank connections are switched on, which is done
-- in the TEST project only:
--   UPDATE public.bank_feed_settings SET enabled = true;
--
-- The check at the end should show new_tables = 7, tables_without_rls = 0,
-- app_functions = 9, open_to_signed_out = 0, internal_open = 0,
-- table_access = 0, switched_on = false.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Financial Intelligence: bank connections (Plaid)
--
-- A client agrees to connect a bank, signs in inside Plaid's own window, and
-- the bank's transactions arrive in the existing review queue. Nothing posts
-- to the books on its own.
--
--   bank_feed_settings         off until switched on (see the installer)
--   bank_connections           one bank login of one client: status, last sync
--   bank_connection_secrets    the encrypted Plaid token. Server functions only
--   bank_consents              who agreed to what wording, and when it ended
--   bank_connection_accounts   accounts of that login and the ledger account
--                              staff matched them to
--   bank_feed_transactions     what the bank sent, before and after review
--   plaid_webhook_events       messages from Plaid already handled
--
-- No table can be read or written from the browser: every read and write goes
-- through a function that checks who is asking. Functions starting with
-- _bank_ are for the server functions only. Safe to run twice.
-- =============================================================================
DO $$
BEGIN
  IF to_regclass('public.book_documents') IS NULL THEN
    RAISE EXCEPTION 'bank_connections: install 20261231100000_client_receivables_payables.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.clients'::regclass AND attname = 'portal_user_id' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'bank_connections: install 20261229100000_client_portal_link.sql first';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.bank_feed_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  enabled BOOLEAN NOT NULL DEFAULT false
);
INSERT INTO public.bank_feed_settings (id) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS public.bank_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'active', 'attention', 'disconnected', 'declined', 'cancelled')),
  -- attention: login_required (client must sign in again) · expiring · error
  attention TEXT CHECK (attention IN ('login_required', 'expiring', 'error')),
  days_requested INTEGER NOT NULL DEFAULT 365 CHECK (days_requested BETWEEN 30 AND 730),
  message TEXT CHECK (length(message) <= 500),
  environment TEXT CHECK (environment IN ('sandbox', 'production')),
  institution_id TEXT, institution_name TEXT,
  new_accounts BOOLEAN NOT NULL DEFAULT false,
  last_error TEXT, last_synced_at TIMESTAMPTZ,
  requested_by UUID, requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  connected_by UUID, connected_at TIMESTAMPTZ,
  ended_by UUID, ended_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'attention') = (attention IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS bank_connections_business_idx ON public.bank_connections (business_id, status);
CREATE INDEX IF NOT EXISTS bank_connections_client_idx ON public.bank_connections (client_id);

CREATE TABLE IF NOT EXISTS public.bank_connection_secrets (
  connection_id UUID PRIMARY KEY REFERENCES public.bank_connections(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL CHECK (token LIKE 'v1.%'),   -- encrypted; the key is never in the database
  cursor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.bank_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.bank_connections(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  version TEXT NOT NULL,
  wording TEXT NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS bank_consents_one_live ON public.bank_consents (connection_id) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS public.bank_connection_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.bank_connections(id) ON DELETE CASCADE,
  plaid_account_id TEXT NOT NULL,
  name TEXT NOT NULL, mask TEXT CHECK (length(mask) <= 4), type TEXT NOT NULL, subtype TEXT, currency TEXT,
  balance NUMERIC(15,2), available NUMERIC(15,2), balance_at TIMESTAMPTZ,
  shared BOOLEAN NOT NULL DEFAULT true,
  ledger_account_id UUID REFERENCES public.chart_of_accounts(id) ON DELETE SET NULL,
  import_from DATE,
  UNIQUE (connection_id, plaid_account_id)
);

CREATE TABLE IF NOT EXISTS public.bank_feed_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.bank_connection_accounts(id) ON DELETE CASCADE,
  plaid_transaction_id TEXT NOT NULL,
  txn_date DATE NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  description TEXT NOT NULL, payee TEXT,
  -- held: not in the review queue yet · added: it made a line there ·
  -- duplicate: looks like a line already there, staff decide ·
  -- same: staff said it is that line · skipped: never used
  state TEXT NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'added', 'duplicate', 'same', 'skipped')),
  line_id UUID REFERENCES public.client_statement_transactions(id) ON DELETE SET NULL,
  candidate_line_id UUID REFERENCES public.client_statement_transactions(id) ON DELETE SET NULL,
  -- The bank changed or removed something already in the books
  flag TEXT CHECK (flag IN ('changed', 'removed')),
  flag_details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, plaid_transaction_id)
);
CREATE INDEX IF NOT EXISTS bank_feed_state_idx ON public.bank_feed_transactions (account_id, state, txn_date);
CREATE INDEX IF NOT EXISTS bank_feed_line_idx ON public.bank_feed_transactions (line_id) WHERE line_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bank_feed_candidate_idx ON public.bank_feed_transactions (candidate_line_id) WHERE candidate_line_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.plaid_webhook_events (
  id TEXT PRIMARY KEY,                     -- hash of the signed message
  connection_id UUID REFERENCES public.bank_connections(id) ON DELETE CASCADE,
  type TEXT NOT NULL, code TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(), done_at TIMESTAMPTZ
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_feed_settings', 'bank_connections', 'bank_connection_secrets', 'bank_consents', 'bank_connection_accounts', 'bank_feed_transactions', 'plaid_webhook_events'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
  END LOOP;
END $$;

-- Deleting a client must not leave a bank connected at Plaid.
CREATE OR REPLACE FUNCTION public._bank_keep_live()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.bank_connection_secrets s WHERE s.connection_id = OLD.id) THEN
    RAISE EXCEPTION 'BANK_CONNECTED: disconnect this client''s banks first';
  END IF;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS bank_keep_live ON public.bank_connections;
CREATE TRIGGER bank_keep_live BEFORE DELETE ON public.bank_connections FOR EACH ROW EXECUTE FUNCTION public._bank_keep_live();

-- -----------------------------------------------------------------------------
-- 2. Who is asking
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._bank_on()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE((SELECT s.enabled FROM public.bank_feed_settings s), false);
$$;
CREATE OR REPLACE FUNCTION public.bank_feed_on()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT public._bank_on(); $$;

-- Staff: Financial Intelligence work rights and bookkeeping rights.
CREATE OR REPLACE FUNCTION public._bank_staff(p_business_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(public._fi_role(p_business_id) IN ('manage', 'work'), false) AND public.can_keep_books(p_business_id);
$$;
CREATE OR REPLACE FUNCTION public._bank_require_staff(p_business_id UUID)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._fi_require(p_business_id, 'work');
  IF NOT public._bank_staff(p_business_id) THEN RAISE EXCEPTION 'FORBIDDEN: you don''t have permission to do this'; END IF;
  IF NOT public._bank_on() THEN RAISE EXCEPTION 'NOT_ENABLED: bank connections aren''t turned on yet'; END IF;
END;
$$;

-- Asked by the server function with the caller's own sign-in: 'client' (the
-- linked portal user) or 'staff'. Anyone else learns nothing.
CREATE OR REPLACE FUNCTION public.bank_access(p_connection_id UUID)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_role TEXT;
BEGIN
  SELECT CASE WHEN c.portal_user_id = auth.uid() THEN 'client' WHEN public._bank_staff(x.business_id) THEN 'staff' END INTO v_role
  FROM public.bank_connections x JOIN public.clients c ON c.id = x.client_id WHERE x.id = p_connection_id AND auth.uid() IS NOT NULL;
  IF v_role IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: this bank connection was not found'; END IF;
  IF NOT public._bank_on() THEN RAISE EXCEPTION 'NOT_ENABLED: bank connections aren''t turned on yet'; END IF;
  RETURN v_role;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. The client: request, consent, what is connected
-- -----------------------------------------------------------------------------
-- The one place the consent wording lives. Change the version with the text.
CREATE OR REPLACE FUNCTION public._bank_consent(p_firm TEXT, p_days INTEGER, OUT version TEXT, OUT wording TEXT)
LANGUAGE sql IMMUTABLE AS $$
  SELECT '2026-12-30',
    format(E'You allow %1$s to see the accounts you choose, their balances, and up to %2$s of past transactions plus new ones, for as long as the bank stays connected.\n'
        || E'%1$s uses this to keep your books and to look for things in them that need attention. It isn''t sold or used for anything else.\n'
        || E'You sign in to your bank through Plaid. MAJR Books and %1$s never see or keep your bank password, and can''t move money.\n'
        || E'You can disconnect at any time on this page. No new information is collected after that. Transactions already in your books stay there as accounting records.',
      p_firm, CASE WHEN p_days >= 730 THEN '24 months' WHEN p_days >= 365 THEN '12 months' ELSE p_days || ' days' END);
$$;
CREATE OR REPLACE FUNCTION public._bank_firm_name(p_business_id UUID)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(NULLIF(btrim(p.business_name), ''), NULLIF(btrim(p.full_name), ''), 'your accounting firm')
  FROM public.businesses b LEFT JOIN public.profiles p ON p.id = b.owner_user_id WHERE b.id = p_business_id;
$$;

CREATE OR REPLACE FUNCTION public.my_bank_connections()
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object('enabled', public._bank_on(), 'connections', COALESCE(jsonb_agg(jsonb_build_object(
      'id', x.id, 'status', x.status, 'attention', x.attention, 'message', x.message, 'firm', f.name, 'client', COALESCE(c.business_name, c.client_name),
      'institution', x.institution_name, 'requested_at', x.requested_at, 'connected_at', x.connected_at, 'last_synced_at', x.last_synced_at, 'ended_at', x.ended_at,
      'new_accounts', x.new_accounts, 'sandbox', x.environment = 'sandbox',
      'consent', jsonb_build_object('version', k.version, 'wording', COALESCE(g.wording, k.wording), 'accepted_at', g.accepted_at),
      'accounts', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', a.name, 'mask', a.mask, 'subtype', a.subtype) ORDER BY a.name)
                            FROM public.bank_connection_accounts a WHERE a.connection_id = x.id AND a.shared), '[]'::jsonb))
    ORDER BY x.status IN ('requested', 'attention') DESC, x.requested_at DESC), '[]'::jsonb))
  FROM public.bank_connections x
  JOIN public.clients c ON c.id = x.client_id AND c.portal_user_id = auth.uid()
  CROSS JOIN LATERAL (SELECT public._bank_firm_name(x.business_id) AS name) f
  CROSS JOIN LATERAL public._bank_consent(f.name, x.days_requested) k
  LEFT JOIN public.bank_consents g ON g.connection_id = x.id AND g.ended_at IS NULL
  WHERE auth.uid() IS NOT NULL AND public._bank_on() AND x.status NOT IN ('cancelled', 'declined');
$$;

CREATE OR REPLACE FUNCTION public.bank_give_consent(p_connection_id UUID, p_version TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE x public.bank_connections%ROWTYPE; k RECORD;
BEGIN
  IF public.bank_access(p_connection_id) <> 'client' THEN RAISE EXCEPTION 'FORBIDDEN: only the client can agree to this'; END IF;
  SELECT * INTO x FROM public.bank_connections y WHERE y.id = p_connection_id FOR UPDATE;
  IF x.status <> 'requested' THEN RAISE EXCEPTION 'NOT_OPEN: this request is no longer open'; END IF;
  SELECT * INTO k FROM public._bank_consent(public._bank_firm_name(x.business_id), x.days_requested);
  IF p_version IS DISTINCT FROM k.version THEN RAISE EXCEPTION 'CONSENT_CHANGED: the wording has changed. Please read it again'; END IF;
  INSERT INTO public.bank_consents (connection_id, user_id, version, wording) VALUES (x.id, auth.uid(), k.version, k.wording)
    ON CONFLICT (connection_id) WHERE ended_at IS NULL DO NOTHING;
  IF FOUND THEN PERFORM public._audit(x.business_id, 'bank_consent_given', 'bank_connection', x.id, jsonb_build_object('version', k.version)); END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.bank_decline(p_connection_id UUID)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE x public.bank_connections%ROWTYPE; v_role TEXT := public.bank_access(p_connection_id);
BEGIN
  SELECT * INTO x FROM public.bank_connections y WHERE y.id = p_connection_id FOR UPDATE;
  IF x.status <> 'requested' THEN RAISE EXCEPTION 'NOT_OPEN: this request is no longer open'; END IF;
  UPDATE public.bank_connections SET status = CASE v_role WHEN 'client' THEN 'declined' ELSE 'cancelled' END, ended_by = auth.uid(), ended_at = now(), updated_at = now() WHERE id = x.id;
  UPDATE public.bank_consents SET ended_at = now() WHERE connection_id = x.id AND ended_at IS NULL;
  PERFORM public._audit(x.business_id, CASE v_role WHEN 'client' THEN 'bank_request_declined' ELSE 'bank_request_cancelled' END, 'bank_connection', x.id, '{}'::jsonb);
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Staff
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bank_request(p_business_id UUID, p_days INTEGER DEFAULT 365, p_message TEXT DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_client public.clients%ROWTYPE; v_id UUID;
BEGIN
  PERFORM public._bank_require_staff(p_business_id);
  IF p_days IS NULL OR p_days NOT IN (90, 365, 730) OR length(p_message) > 500 THEN RAISE EXCEPTION 'INVALID_REQUEST: choose 3, 12 or 24 months and keep the message under 500 characters'; END IF;
  SELECT c.* INTO v_client FROM public.businesses b JOIN public.clients c ON c.id = b.client_id WHERE b.id = p_business_id AND b.archived_at IS NULL;
  IF v_client.id IS NULL THEN RAISE EXCEPTION 'CLIENT_BOOKS_ONLY: bank connections are for client books'; END IF;
  IF v_client.portal_user_id IS NULL THEN RAISE EXCEPTION 'NO_PORTAL: invite this client to the portal first. Only they can connect their bank'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('bank'), hashtext(p_business_id::text));
  IF EXISTS (SELECT 1 FROM public.bank_connections x WHERE x.business_id = p_business_id AND x.status = 'requested') THEN
    RAISE EXCEPTION 'ALREADY_REQUESTED: this client already has an open request';
  END IF;
  INSERT INTO public.bank_connections (business_id, client_id, days_requested, message, requested_by)
  VALUES (p_business_id, v_client.id, p_days, NULLIF(btrim(p_message), ''), auth.uid()) RETURNING id INTO v_id;
  PERFORM public._audit(p_business_id, 'bank_requested', 'bank_connection', v_id, jsonb_build_object('days', p_days));
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.bank_connections_list(p_business_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public._fi_require(p_business_id, 'view');
  RETURN jsonb_build_object(
    'enabled', public._bank_on(), 'can_edit', public._bank_staff(p_business_id),
    'client', (SELECT b.client_id IS NOT NULL FROM public.businesses b WHERE b.id = p_business_id),
    'has_portal', EXISTS (SELECT 1 FROM public.businesses b JOIN public.clients c ON c.id = b.client_id WHERE b.id = p_business_id AND c.portal_user_id IS NOT NULL),
    'connections', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'status', x.status, 'attention', x.attention, 'institution', x.institution_name,
        'days_requested', x.days_requested, 'message', x.message, 'requested_at', x.requested_at, 'connected_at', x.connected_at, 'ended_at', x.ended_at,
        'last_synced_at', x.last_synced_at, 'last_error', x.last_error, 'sandbox', x.environment = 'sandbox',
        'consent_at', (SELECT max(g.accepted_at) FROM public.bank_consents g WHERE g.connection_id = x.id),
        'accounts', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'mask', a.mask, 'type', a.type, 'subtype', a.subtype, 'currency', a.currency,
            'balance', a.balance, 'balance_at', a.balance_at, 'shared', a.shared, 'ledger_account_id', a.ledger_account_id, 'ledger_account', l.name, 'import_from', a.import_from,
            'usable', a.type IN ('depository', 'credit') AND a.currency = 'USD',
            'waiting', (SELECT count(*) FROM public.bank_feed_transactions t WHERE t.account_id = a.id AND t.state = 'held'),
            'first_date', (SELECT min(t.txn_date) FROM public.bank_feed_transactions t WHERE t.account_id = a.id),
            'added', (SELECT count(*) FROM public.bank_feed_transactions t WHERE t.account_id = a.id AND t.state IN ('added', 'same'))) ORDER BY a.name, a.mask)
          FROM public.bank_connection_accounts a LEFT JOIN public.chart_of_accounts l ON l.id = a.ledger_account_id WHERE a.connection_id = x.id), '[]'::jsonb))
        ORDER BY x.status IN ('attention', 'active', 'requested') DESC, x.requested_at DESC)
      FROM public.bank_connections x WHERE x.business_id = p_business_id), '[]'::jsonb),
    -- Ledger accounts to choose from, and the day after their last line
    'ledger_accounts', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'class', l.account_class,
          'next_date', (SELECT max(t.txn_date) + 1 FROM public.client_statement_transactions t WHERE t.bank_account_id = l.id)) ORDER BY l.name)
        FROM public.chart_of_accounts l WHERE l.business_id = p_business_id AND l.is_bank_account AND l.is_active), '[]'::jsonb),
    'review', COALESCE((SELECT jsonb_agg(z.row) FROM (
        SELECT jsonb_build_object('id', t.id, 'kind', COALESCE(t.flag, 'duplicate'), 'account', a.name, 'mask', a.mask, 'date', t.txn_date, 'direction', t.direction, 'amount', t.amount,
          'description', t.description, 'before', t.flag_details,
          'line', CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('date', c.txn_date, 'description', c.description, 'amount', c.amount, 'status', c.status) END) AS row
        FROM public.bank_feed_transactions t JOIN public.bank_connection_accounts a ON a.id = t.account_id JOIN public.bank_connections x ON x.id = a.connection_id
        LEFT JOIN public.client_statement_transactions c ON c.id = COALESCE(t.candidate_line_id, t.line_id)
        WHERE x.business_id = p_business_id AND (t.state = 'duplicate' OR t.flag IS NOT NULL) ORDER BY t.flag NULLS LAST, t.txn_date DESC, t.id LIMIT 500) z), '[]'::jsonb));
END;
$$;

-- Puts one bank transaction in the review queue.
CREATE OR REPLACE FUNCTION public._bank_add_line(p_feed_id UUID)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r RECORD; v_id UUID; v_print TEXT;
BEGIN
  SELECT t.*, a.ledger_account_id, x.client_id INTO r
  FROM public.bank_feed_transactions t JOIN public.bank_connection_accounts a ON a.id = t.account_id JOIN public.bank_connections x ON x.id = a.connection_id WHERE t.id = p_feed_id;
  v_print := 'plaid:' || r.plaid_transaction_id;
  INSERT INTO public.client_statement_transactions (client_id, txn_date, description, payee, amount, direction, type, category, fingerprint, bank_account_id)
  VALUES (r.client_id, r.txn_date, r.description, r.payee, r.amount, r.direction, 'needs_review', 'Needs review', v_print, r.ledger_account_id)
  ON CONFLICT (client_id, fingerprint) DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NULL THEN SELECT l.id INTO v_id FROM public.client_statement_transactions l WHERE l.client_id = r.client_id AND l.fingerprint = v_print; END IF;
  UPDATE public.bank_feed_transactions SET state = 'added', line_id = v_id, candidate_line_id = NULL WHERE id = p_feed_id;
  RETURN v_id;
END;
$$;

-- Moves held transactions of a matched account into the review queue. One that
-- looks like a line already there (same account, direction and amount, within
-- 4 days), such as from an imported statement, waits for staff instead.
CREATE OR REPLACE FUNCTION public._bank_bring_in(p_account_id UUID)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE a RECORD; t RECORD; v_match UUID; v_new UUID[] := '{}'; v_days INTEGER;
BEGIN
  SELECT y.*, x.business_id INTO a FROM public.bank_connection_accounts y JOIN public.bank_connections x ON x.id = y.connection_id WHERE y.id = p_account_id;
  IF a.ledger_account_id IS NULL OR a.import_from IS NULL THEN RETURN 0; END IF;
  -- The line these stood for is gone (an import was undone): look again.
  UPDATE public.bank_feed_transactions f SET state = 'held' WHERE f.account_id = p_account_id AND f.flag IS NULL
    AND ((f.state = 'same' AND f.line_id IS NULL) OR (f.state = 'duplicate' AND f.candidate_line_id IS NULL));
  -- Closest dates first, so a nearby transaction never takes an exact match's line
  FOR v_days IN 0..4 LOOP
    FOR t IN SELECT * FROM public.bank_feed_transactions f WHERE f.account_id = p_account_id AND f.state = 'held' AND f.txn_date >= a.import_from ORDER BY f.txn_date, f.plaid_transaction_id LOOP
      SELECT l.id INTO v_match FROM public.client_statement_transactions l
      WHERE l.business_id = a.business_id AND l.direction = t.direction AND l.amount = t.amount AND l.txn_date IN (t.txn_date - v_days, t.txn_date + v_days)
        AND (l.bank_account_id = a.ledger_account_id OR l.bank_account_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM public.bank_feed_transactions o WHERE o.account_id = p_account_id AND (o.line_id = l.id OR o.candidate_line_id = l.id))
      ORDER BY l.created_at, l.id LIMIT 1;
      IF v_match IS NOT NULL THEN UPDATE public.bank_feed_transactions SET state = 'duplicate', candidate_line_id = v_match WHERE id = t.id; END IF;
    END LOOP;
  END LOOP;
  FOR t IN SELECT * FROM public.bank_feed_transactions f WHERE f.account_id = p_account_id AND f.state = 'held' AND f.txn_date >= a.import_from ORDER BY f.txn_date, f.plaid_transaction_id LOOP
    v_new := v_new || public._bank_add_line(t.id);
  END LOOP;
  IF cardinality(v_new) > 0 THEN PERFORM public._suggest_bank_lines(a.business_id, v_new); END IF;
  RETURN cardinality(v_new);
END;
$$;

-- Which ledger account a bank account belongs to, and from which day on.
-- No ledger account = stop bringing its transactions in.
CREATE OR REPLACE FUNCTION public.bank_match_account(p_account_id UUID, p_ledger_account_id UUID, p_from DATE DEFAULT NULL)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE a RECORD; v_class TEXT;
BEGIN
  SELECT y.*, x.business_id, x.status INTO a FROM public.bank_connection_accounts y JOIN public.bank_connections x ON x.id = y.connection_id WHERE y.id = p_account_id;
  IF a.id IS NULL OR public._fi_role(a.business_id) IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: this bank account was not found'; END IF;
  PERFORM public._bank_require_staff(a.business_id);
  -- Same order as a sync: connection first
  PERFORM 1 FROM public.bank_connections x WHERE x.id = a.connection_id FOR UPDATE;
  IF p_ledger_account_id IS NULL THEN
    UPDATE public.bank_connection_accounts SET ledger_account_id = NULL, import_from = NULL WHERE id = a.id;
    PERFORM public._audit(a.business_id, 'bank_account_unmatched', 'bank_connection', a.connection_id, jsonb_build_object('account', a.name));
    RETURN 0;
  END IF;
  IF a.status NOT IN ('active', 'attention') THEN RAISE EXCEPTION 'NOT_CONNECTED: this bank is no longer connected'; END IF;
  IF a.type NOT IN ('depository', 'credit') OR a.currency IS DISTINCT FROM 'USD' THEN RAISE EXCEPTION 'NOT_SUPPORTED: only US dollar bank and credit card accounts can be used'; END IF;
  SELECT l.account_class INTO v_class FROM public.chart_of_accounts l WHERE l.id = p_ledger_account_id AND l.business_id = a.business_id AND l.is_bank_account AND l.is_active;
  IF v_class IS NULL OR v_class <> (CASE a.type WHEN 'credit' THEN 'liability' ELSE 'asset' END) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT: choose a % account from these books', CASE a.type WHEN 'credit' THEN 'credit card' ELSE 'bank' END;
  END IF;
  IF p_from IS NULL OR p_from < DATE '2000-01-01' OR p_from > current_date + 1 THEN RAISE EXCEPTION 'INVALID_DATE: choose the first day to bring in'; END IF;
  IF EXISTS (SELECT 1 FROM public.bank_connection_accounts y JOIN public.bank_connections x ON x.id = y.connection_id
             WHERE y.ledger_account_id = p_ledger_account_id AND y.id <> a.id AND x.status IN ('active', 'attention')) THEN
    RAISE EXCEPTION 'ALREADY_LINKED: another connected bank account already uses that account';
  END IF;
  UPDATE public.bank_connection_accounts SET ledger_account_id = p_ledger_account_id, import_from = p_from WHERE id = a.id;
  PERFORM public._audit(a.business_id, 'bank_account_matched', 'bank_connection', a.connection_id, jsonb_build_object('account', a.name, 'ledger_account_id', p_ledger_account_id, 'from', p_from));
  RETURN public._bank_bring_in(a.id);
END;
$$;

-- same: it is the line already there · add: it is another one · seen: staff
-- checked a change the bank made. Never changes a posted entry.
CREATE OR REPLACE FUNCTION public.bank_review(p_ids UUID[], p_action TEXT)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_business UUID; v_n INTEGER; r RECORD; v_new UUID[] := '{}'; v_done INTEGER := 0;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('same', 'add', 'seen') OR p_ids IS NULL OR cardinality(p_ids) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'INVALID_REQUEST: choose up to 500 transactions and what to do'; END IF;
  SELECT count(DISTINCT x.business_id), min(x.business_id::text)::uuid INTO v_n, v_business
  FROM public.bank_feed_transactions t JOIN public.bank_connection_accounts a ON a.id = t.account_id JOIN public.bank_connections x ON x.id = a.connection_id WHERE t.id = ANY (p_ids);
  IF v_n <> 1 OR public._fi_role(v_business) IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: these transactions were not found'; END IF;
  PERFORM public._bank_require_staff(v_business);
  FOR r IN SELECT t.* FROM public.bank_feed_transactions t WHERE t.id = ANY (p_ids) ORDER BY t.id FOR UPDATE LOOP
    IF p_action = 'seen' AND r.flag IS NOT NULL THEN
      UPDATE public.bank_feed_transactions SET flag = NULL, flag_details = NULL WHERE id = r.id;
    ELSIF p_action = 'same' AND r.state = 'duplicate' AND r.candidate_line_id IS NOT NULL THEN
      UPDATE public.bank_feed_transactions SET state = 'same', line_id = r.candidate_line_id, candidate_line_id = NULL WHERE id = r.id;
    ELSIF p_action = 'add' AND r.state = 'duplicate' THEN
      IF NOT EXISTS (SELECT 1 FROM public.bank_connection_accounts a WHERE a.id = r.account_id AND a.ledger_account_id IS NOT NULL) THEN RAISE EXCEPTION 'NOT_MATCHED: match this bank account to the books first'; END IF;
      v_new := v_new || public._bank_add_line(r.id);
    ELSE CONTINUE; END IF;
    v_done := v_done + 1;
  END LOOP;
  IF cardinality(v_new) > 0 THEN PERFORM public._suggest_bank_lines(v_business, v_new); END IF;
  IF v_done > 0 THEN PERFORM public._audit(v_business, 'bank_feed_reviewed', 'bank_connection', NULL, jsonb_build_object('action', p_action, 'count', v_done)); END IF;
  RETURN v_done;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. For the server functions only
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._bank_secret(p_connection_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object('status', x.status, 'days', x.days_requested, 'client_name', left(public._bank_firm_name(x.business_id), 30),
    'consent', EXISTS (SELECT 1 FROM public.bank_consents g WHERE g.connection_id = x.id AND g.ended_at IS NULL), 'token', s.token, 'cursor', s.cursor)
  FROM public.bank_connections x LEFT JOIN public.bank_connection_secrets s ON s.connection_id = x.id WHERE x.id = p_connection_id AND public._bank_on();
$$;

CREATE OR REPLACE FUNCTION public._bank_save_accounts(p_connection_id UUID, p_accounts JSONB)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.bank_connection_accounts AS a (connection_id, plaid_account_id, name, mask, type, subtype, currency, balance, available, balance_at)
  SELECT p_connection_id, j->>'id', left(COALESCE(NULLIF(btrim(j->>'name'), ''), 'Account'), 100), right(NULLIF(j->>'mask', ''), 4), j->>'type', j->>'subtype', j->>'currency',
         round((j->>'balance')::numeric, 2), round((j->>'available')::numeric, 2), now()
  FROM jsonb_array_elements(p_accounts) j
  ON CONFLICT (connection_id, plaid_account_id) DO UPDATE SET name = EXCLUDED.name, mask = COALESCE(EXCLUDED.mask, a.mask), type = EXCLUDED.type, subtype = EXCLUDED.subtype,
    currency = EXCLUDED.currency, balance = EXCLUDED.balance, available = EXCLUDED.available, balance_at = now(), shared = true;
$$;

-- A new connection. The consent must be this client's own.
CREATE OR REPLACE FUNCTION public._bank_connected(p_connection_id UUID, p_user_id UUID, p_item_id TEXT, p_token TEXT, p_environment TEXT, p_institution_id TEXT, p_institution TEXT, p_accounts JSONB)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE x public.bank_connections%ROWTYPE;
BEGIN
  SELECT * INTO x FROM public.bank_connections y WHERE y.id = p_connection_id;
  PERFORM pg_advisory_xact_lock(hashtext('bank'), hashtext(x.business_id::text));
  SELECT * INTO x FROM public.bank_connections y WHERE y.id = p_connection_id FOR UPDATE;
  IF x.id IS NULL OR x.status <> 'requested' OR NOT public._bank_on() THEN RAISE EXCEPTION 'NOT_OPEN: this request is no longer open'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.bank_consents g JOIN public.clients c ON c.id = x.client_id AND c.portal_user_id = g.user_id
                 WHERE g.connection_id = x.id AND g.user_id = p_user_id AND g.ended_at IS NULL) THEN
    RAISE EXCEPTION 'NO_CONSENT: the client has not agreed yet';
  END IF;
  -- The same login twice would bring every transaction in twice.
  IF p_institution_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.bank_connections o JOIN public.bank_connection_accounts a ON a.connection_id = o.id
    JOIN jsonb_array_elements(p_accounts) j ON right(j->>'mask', 4) = a.mask AND j->>'subtype' IS NOT DISTINCT FROM a.subtype
    WHERE o.business_id = x.business_id AND o.status IN ('active', 'attention') AND o.institution_id = p_institution_id AND a.shared) THEN
    RAISE EXCEPTION 'ALREADY_CONNECTED: one of these accounts is already connected';
  END IF;
  INSERT INTO public.bank_connection_secrets (connection_id, item_id, token) VALUES (x.id, p_item_id, p_token);
  UPDATE public.bank_connections SET status = 'active', environment = p_environment, institution_id = p_institution_id, institution_name = left(p_institution, 200),
    connected_by = p_user_id, connected_at = now(), updated_at = now() WHERE id = x.id;
  PERFORM public._bank_save_accounts(x.id, p_accounts);
  PERFORM public._audit(x.business_id, 'bank_connected', 'bank_connection', x.id, jsonb_build_object('by', p_user_id, 'institution', p_institution, 'accounts', jsonb_array_length(p_accounts)));
END;
$$;

-- Saves everything one sync returned, in one step. p_cursor is where that
-- sync started: if another one finished first, nothing is saved.
-- Transactions: [{id, account, date, amount, name, merchant, currency}];
-- a positive amount is money out, as Plaid sends it.
CREATE OR REPLACE FUNCTION public._bank_apply_sync(p_connection_id UUID, p_cursor TEXT, p_next_cursor TEXT, p_accounts JSONB, p_changed JSONB, p_removed JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  x public.bank_connections%ROWTYPE; j JSONB; r RECORD; l public.client_statement_transactions; a RECORD;
  v_amount NUMERIC; v_dir TEXT; v_date DATE; v_desc TEXT; v_payee TEXT; v_new INTEGER := 0; v_in INTEGER := 0; v_flag INTEGER := 0;
BEGIN
  SELECT * INTO x FROM public.bank_connections y WHERE y.id = p_connection_id FOR UPDATE;
  IF x.id IS NULL OR x.status NOT IN ('active', 'attention') THEN RAISE EXCEPTION 'NOT_CONNECTED: this bank is no longer connected'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.bank_connection_secrets s WHERE s.connection_id = x.id AND s.cursor IS NOT DISTINCT FROM p_cursor) THEN RETURN jsonb_build_object('stale', true); END IF;
  PERFORM public._bank_save_accounts(x.id, p_accounts);

  FOR j IN SELECT * FROM jsonb_array_elements(p_changed) LOOP
    SELECT y.* INTO a FROM public.bank_connection_accounts y WHERE y.connection_id = x.id AND y.plaid_account_id = j->>'account';
    CONTINUE WHEN a.id IS NULL;
    v_amount := round(abs((j->>'amount')::numeric), 2); CONTINUE WHEN v_amount = 0;
    v_dir := CASE WHEN (j->>'amount')::numeric > 0 THEN 'out' ELSE 'in' END; v_date := (j->>'date')::date;
    v_desc := left(COALESCE(NULLIF(btrim(j->>'name'), ''), 'Bank transaction'), 500); v_payee := left(NULLIF(btrim(j->>'merchant'), ''), 200);
    SELECT f.* INTO r FROM public.bank_feed_transactions f WHERE f.account_id = a.id AND f.plaid_transaction_id = j->>'id';
    IF r.id IS NULL THEN
      INSERT INTO public.bank_feed_transactions (account_id, plaid_transaction_id, txn_date, direction, amount, description, payee, state)
      VALUES (a.id, j->>'id', v_date, v_dir, v_amount, v_desc, v_payee, CASE WHEN j->>'currency' = 'USD' THEN 'held' ELSE 'skipped' END);
      v_new := v_new + 1; CONTINUE;
    END IF;
    UPDATE public.bank_feed_transactions SET txn_date = v_date, direction = v_dir, amount = v_amount, description = v_desc, payee = v_payee WHERE id = r.id;
    IF r.state = 'duplicate' AND (v_amount <> r.amount OR v_dir <> r.direction) THEN
      UPDATE public.bank_feed_transactions SET state = 'held', candidate_line_id = NULL WHERE id = r.id;
    ELSIF r.state IN ('added', 'same') AND r.line_id IS NOT NULL THEN
      SELECT * INTO l FROM public.client_statement_transactions t WHERE t.id = r.line_id FOR UPDATE;
      IF r.state = 'added' AND l.status = 'for_review' THEN
        -- Still under review: follow the bank, but keep what staff typed.
        UPDATE public.client_statement_transactions SET amount = v_amount, direction = v_dir,
          txn_date = CASE WHEN l.txn_date = r.txn_date THEN v_date ELSE l.txn_date END,
          split = CASE WHEN v_amount = l.amount THEN l.split END,
          description = CASE WHEN l.description = r.description THEN v_desc ELSE l.description END,
          payee = CASE WHEN l.payee IS NOT DISTINCT FROM r.payee THEN v_payee ELSE l.payee END WHERE id = l.id;
      ELSIF l.status <> 'excluded' AND (v_amount <> r.amount OR v_dir <> r.direction) THEN
        UPDATE public.bank_feed_transactions SET flag = 'changed', flag_details = COALESCE(r.flag_details, jsonb_build_object('amount', r.amount, 'direction', r.direction)) WHERE id = r.id;
        v_flag := v_flag + 1;
      END IF;
    END IF;
  END LOOP;

  FOR r IN SELECT f.* FROM public.bank_feed_transactions f JOIN public.bank_connection_accounts y ON y.id = f.account_id
           WHERE y.connection_id = x.id AND f.plaid_transaction_id IN (SELECT jsonb_array_elements_text(p_removed)) LOOP
    SELECT * INTO l FROM public.client_statement_transactions t WHERE t.id = r.line_id FOR UPDATE;
    IF l.id IS NULL THEN UPDATE public.bank_feed_transactions SET state = 'skipped', candidate_line_id = NULL WHERE id = r.id;
    ELSIF r.state = 'added' AND l.status = 'for_review' THEN
      UPDATE public.client_statement_transactions SET status = 'excluded', exclude_reason = 'The bank removed this transaction', reviewed_at = now() WHERE id = l.id;
      UPDATE public.bank_feed_transactions SET state = 'skipped' WHERE id = r.id;
    ELSIF l.status <> 'excluded' THEN
      UPDATE public.bank_feed_transactions SET flag = 'removed', flag_details = NULL WHERE id = r.id; v_flag := v_flag + 1;
    END IF;
  END LOOP;

  UPDATE public.bank_connection_secrets SET cursor = p_next_cursor WHERE connection_id = x.id;
  -- It worked, so a sign-in problem is over. A coming expiry isn't.
  UPDATE public.bank_connections SET last_synced_at = now(), last_error = NULL, updated_at = now(),
    status = CASE WHEN attention = 'expiring' THEN status ELSE 'active' END, attention = CASE WHEN attention = 'expiring' THEN attention END WHERE id = x.id;
  FOR a IN SELECT y.id FROM public.bank_connection_accounts y WHERE y.connection_id = x.id AND y.ledger_account_id IS NOT NULL ORDER BY y.id LOOP v_in := v_in + public._bank_bring_in(a.id); END LOOP;
  RETURN jsonb_build_object('stale', false, 'received', v_new, 'added', v_in, 'flagged', v_flag);
END;
$$;

CREATE OR REPLACE FUNCTION public._bank_attention(p_connection_id UUID, p_attention TEXT, p_error TEXT DEFAULT NULL)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.bank_connections SET status = CASE WHEN p_attention IS NULL THEN 'active' ELSE 'attention' END, attention = p_attention, last_error = left(p_error, 100),
    new_accounts = CASE WHEN p_attention IS NULL THEN false ELSE new_accounts END, updated_at = now()
  WHERE id = p_connection_id AND status IN ('active', 'attention');
$$;

-- Ends a connection after Plaid has revoked it: the token, balances and every
-- transaction that never reached the review queue are deleted. Lines already
-- in the queue or the books stay.
CREATE OR REPLACE FUNCTION public._bank_disconnected(p_connection_id UUID, p_user_id UUID, p_reason TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE x public.bank_connections%ROWTYPE;
BEGIN
  SELECT * INTO x FROM public.bank_connections y WHERE y.id = p_connection_id FOR UPDATE;
  IF x.id IS NULL OR x.status NOT IN ('active', 'attention') THEN RETURN; END IF;
  DELETE FROM public.bank_connection_secrets WHERE connection_id = x.id;
  DELETE FROM public.bank_feed_transactions t USING public.bank_connection_accounts a WHERE a.id = t.account_id AND a.connection_id = x.id AND t.line_id IS NULL;
  UPDATE public.bank_connection_accounts SET balance = NULL, available = NULL, balance_at = NULL WHERE connection_id = x.id;
  UPDATE public.bank_consents SET ended_at = now() WHERE connection_id = x.id AND ended_at IS NULL;
  UPDATE public.bank_connections SET status = 'disconnected', attention = NULL, last_error = NULL, new_accounts = false, ended_by = p_user_id, ended_at = now(), updated_at = now() WHERE id = x.id;
  PERFORM public._audit(x.business_id, 'bank_disconnected', 'bank_connection', x.id, jsonb_build_object('by', p_user_id, 'reason', p_reason));
END;
$$;

-- What to do about a verified message from Plaid. A message already handled
-- is ignored.
CREATE OR REPLACE FUNCTION public._bank_webhook(p_event_id TEXT, p_item_id TEXT, p_type TEXT, p_code TEXT, p_error TEXT DEFAULT NULL, p_account TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id UUID; v_action TEXT := 'none';
BEGIN
  SELECT s.connection_id INTO v_id FROM public.bank_connection_secrets s WHERE s.item_id = p_item_id;
  IF v_id IS NULL OR NOT public._bank_on() THEN RETURN jsonb_build_object('action', 'none'); END IF;
  DELETE FROM public.plaid_webhook_events e WHERE e.received_at < now() - interval '90 days';
  INSERT INTO public.plaid_webhook_events (id, connection_id, type, code) VALUES (p_event_id, v_id, left(p_type, 60), left(p_code, 60)) ON CONFLICT (id) DO NOTHING;
  IF EXISTS (SELECT 1 FROM public.plaid_webhook_events e WHERE e.id = p_event_id AND e.done_at IS NOT NULL) THEN RETURN jsonb_build_object('action', 'none'); END IF;
  IF p_type = 'TRANSACTIONS' AND p_code = 'SYNC_UPDATES_AVAILABLE' THEN v_action := 'sync';
  ELSIF p_type = 'ITEM' THEN
    CASE p_code
      WHEN 'ERROR' THEN PERFORM public._bank_attention(v_id, CASE WHEN p_error = 'ITEM_LOGIN_REQUIRED' THEN 'login_required' ELSE 'error' END, p_error);
      WHEN 'LOGIN_REPAIRED' THEN PERFORM public._bank_attention(v_id, NULL); v_action := 'sync';
      WHEN 'PENDING_DISCONNECT', 'PENDING_EXPIRATION' THEN PERFORM public._bank_attention(v_id, 'expiring', p_code);
      WHEN 'NEW_ACCOUNTS_AVAILABLE' THEN UPDATE public.bank_connections SET new_accounts = true, updated_at = now() WHERE id = v_id;
      WHEN 'USER_ACCOUNT_REVOKED' THEN UPDATE public.bank_connection_accounts SET shared = false WHERE connection_id = v_id AND plaid_account_id = p_account;
      WHEN 'USER_PERMISSION_REVOKED' THEN v_action := 'revoked';
      ELSE NULL;
    END CASE;
  END IF;
  RETURN jsonb_build_object('action', v_action, 'connection_id', v_id);
END;
$$;
CREATE OR REPLACE FUNCTION public._bank_webhook_done(p_event_id TEXT)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$ UPDATE public.plaid_webhook_events SET done_at = now() WHERE id = p_event_id; $$;

-- Connections the nightly catch-up should sync, longest ago first.
CREATE OR REPLACE FUNCTION public._bank_due(p_limit INTEGER DEFAULT 50)
RETURNS UUID[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(array_agg(z.id), '{}') FROM (SELECT x.id FROM public.bank_connections x WHERE public._bank_on() AND x.status IN ('active', 'attention') AND x.attention IS DISTINCT FROM 'login_required'
    AND (x.last_synced_at IS NULL OR x.last_synced_at < now() - interval '12 hours') ORDER BY x.last_synced_at NULLS FIRST LIMIT p_limit) z;
$$;

-- -----------------------------------------------------------------------------
-- 6. Alerts about connections
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fi_check_bank(p_run UUID, p_business_id UUID)
RETURNS TEXT[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r RECORD; v_ev JSONB;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.bank_connections x WHERE x.business_id = p_business_id AND x.connected_at IS NOT NULL) THEN RETURN '{}'; END IF;
  FOR r IN SELECT x.id, COALESCE(x.institution_name, 'A bank') AS bank, x.attention, COALESCE(x.last_synced_at, x.connected_at)::date AS since FROM public.bank_connections x
           WHERE x.business_id = p_business_id AND (x.status = 'attention' OR (x.status = 'active' AND COALESCE(x.last_synced_at, x.connected_at) < now() - interval '3 days')) LOOP
    PERFORM public._fi_detect(p_run, p_business_id, 'bank_connection', r.id::text, NULL, 'books_quality', CASE WHEN r.attention = 'expiring' THEN 'low' ELSE 'moderate' END, 1, jsonb_build_object(
      'title', format(CASE WHEN r.attention = 'expiring' THEN '%s will disconnect soon' ELSE '%s is not sending transactions' END, r.bank),
      'what', format('The last update from %s was on %s.', r.bank, to_char(r.since, 'Mon FMDD, YYYY')),
      'why', 'New transactions stop arriving until the connection works again, so the books and these alerts fall behind.',
      'impact', 'Figures after that date are incomplete.',
      'staff', CASE WHEN r.attention IN ('login_required', 'expiring') THEN 'Ask the client to open Bank connections in their portal and sign in again.' ELSE 'Open Bank connections and choose Update now. If it keeps failing, ask the client to sign in again.' END,
      'client', format('Your connection to %s needs a quick sign-in. Please open Bank connections in your portal and choose Sign in again.', r.bank)), jsonb_build_object('attention', r.attention));
  END LOOP;
  SELECT count(*)::int AS n, COALESCE(sum(t.amount), 0) AS total INTO r FROM public.bank_feed_transactions t JOIN public.bank_connection_accounts a ON a.id = t.account_id JOIN public.bank_connections x ON x.id = a.connection_id
    WHERE x.business_id = p_business_id AND t.flag IS NOT NULL;
  IF r.n > 0 THEN
    SELECT jsonb_agg(jsonb_build_object('kind', 'bank_line', 'bank_line_id', z.line_id, 'label', z.description, 'date', z.txn_date, 'amount', z.amount)) INTO v_ev FROM (
      SELECT t.* FROM public.bank_feed_transactions t JOIN public.bank_connection_accounts a ON a.id = t.account_id JOIN public.bank_connections x ON x.id = a.connection_id
      WHERE x.business_id = p_business_id AND t.flag IS NOT NULL ORDER BY t.txn_date DESC LIMIT 12) z;
    PERFORM public._fi_detect(p_run, p_business_id, 'bank_changed', NULL, NULL, 'books_quality', 'moderate', r.n, jsonb_build_object(
      'title', 'The bank changed transactions already in the books',
      'what', format('The bank changed or removed %s transaction(s) after they were recorded.', r.n),
      'why', 'The books were not changed, so they may no longer agree with the bank.',
      'impact', format('Up to %s may be recorded differently from the bank.', public._fi_money(r.total)),
      'staff', 'Open Bank connections, compare each one with the statement, and correct the books where needed.'), jsonb_build_object('count', r.n), v_ev);
  END IF;
  RETURN ARRAY['bank_connection', 'bank_changed'];
END;
$$;
-- Same as before, plus the connection checks.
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

-- -----------------------------------------------------------------------------
-- 7. Who can call what
-- -----------------------------------------------------------------------------
DO $$
DECLARE f RECORD;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig, p.proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('my_bank_connections', 'bank_feed_on', 'bank_access', 'bank_give_consent', 'bank_decline', 'bank_request', 'bank_connections_list', 'bank_match_account', 'bank_review') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.sig);
  END LOOP;
  FOR f IN SELECT p.oid::regprocedure AS sig, p.proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^_(bank_(on|staff|require_staff|consent|firm_name|keep_live|add_line|bring_in|secret|save_accounts|connected|apply_sync|attention|disconnected|webhook|webhook_done|due)$|fi_)' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    IF f.proname IN ('_bank_secret', '_bank_connected', '_bank_apply_sync', '_bank_attention', '_bank_disconnected', '_bank_webhook', '_bank_webhook_done', '_bank_due')
       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
    END IF;
  END LOOP;
END $$;

COMMIT;

-- Check (read-only)
SELECT
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('bank_feed_settings', 'bank_connections', 'bank_connection_secrets', 'bank_consents', 'bank_connection_accounts', 'bank_feed_transactions', 'plaid_webhook_events')) AS new_tables,
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('bank_feed_settings', 'bank_connections', 'bank_connection_secrets', 'bank_consents', 'bank_connection_accounts', 'bank_feed_transactions', 'plaid_webhook_events') AND NOT c.relrowsecurity) AS tables_without_rls,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('my_bank_connections', 'bank_feed_on', 'bank_access', 'bank_give_consent', 'bank_decline', 'bank_request', 'bank_connections_list', 'bank_match_account', 'bank_review')
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS app_functions,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND (p.proname IN ('my_bank_connections', 'bank_feed_on', 'bank_access', 'bank_give_consent', 'bank_decline', 'bank_request', 'bank_connections_list', 'bank_match_account', 'bank_review') OR p.proname ~ '^_(bank_(secret|connected|apply|webhook|disconnected|attention|due)|fi_)')
     AND has_function_privilege('anon', p.oid, 'EXECUTE')) AS open_to_signed_out,
  (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^_(bank_(secret|connected|apply|webhook|disconnected|attention|due|bring_in|add_line|save)|fi_)'
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS internal_open,
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('bank_feed_settings', 'bank_connections', 'bank_connection_secrets', 'bank_consents', 'bank_connection_accounts', 'bank_feed_transactions', 'plaid_webhook_events') AND has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE')) AS table_access,
  (SELECT enabled FROM public.bank_feed_settings) AS switched_on;
