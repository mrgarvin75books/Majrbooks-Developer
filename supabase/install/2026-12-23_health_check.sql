-- =============================================================================
-- MAJR Books accounting health check (step F). READ ONLY: changes nothing.
--
-- Paste into the Supabase SQL Editor and run, after steps A to E2 are
-- installed. Run it again whenever you want to check the books (for example
-- after a release). One row comes back. The "must be 0" columns show a
-- problem when they are not 0; the "for information" columns describe old
-- data and are explained in docs/STEP-F-REPORT.md.
-- =============================================================================
SELECT
  -- ---- must be 0 ----------------------------------------------------------
  -- Posted entries whose debits and credits differ.
  (SELECT count(*) FROM (
     SELECT e.id FROM public.journal_entries e
     JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
     WHERE e.status = 'posted'
     GROUP BY e.id HAVING round(sum(l.debit), 2) <> round(sum(l.credit), 2)) x) AS unbalanced_entries,

  -- Accounts, entries or lines that belong to no set of books.
  (SELECT count(*) FROM public.chart_of_accounts WHERE business_id IS NULL)
  + (SELECT count(*) FROM public.journal_entries WHERE business_id IS NULL)
  + (SELECT count(*) FROM public.journal_entry_lines WHERE business_id IS NULL) AS rows_without_books,

  -- Entry lines using an account of another set of books.
  (SELECT count(*) FROM public.journal_entry_lines l
     JOIN public.journal_entries e ON e.id = l.journal_entry_id
     JOIN public.chart_of_accounts a ON a.id = l.account_id
     WHERE l.business_id <> e.business_id OR a.business_id <> e.business_id) AS cross_books_lines,

  -- Client books, invoices, schedules or arrangements pointing at another firm's client.
  (SELECT count(*) FROM public.businesses b JOIN public.clients c ON c.id = b.client_id
     WHERE c.user_id <> b.owner_user_id)
  + (SELECT count(*) FROM public.invoices i JOIN public.clients c ON c.id = i.client_id
     WHERE c.user_id <> i.user_id)
  + (SELECT count(*) FROM public.recurring_invoices r JOIN public.clients c ON c.id = r.client_id
     WHERE c.user_id <> r.user_id)
  + (SELECT count(*) FROM public.client_subscriptions s JOIN public.clients c ON c.id = s.client_id
     WHERE c.user_id <> s.user_id) AS cross_firm_links,

  -- Bank lines filed in books that are not their client's.
  (SELECT count(*) FROM public.client_statement_transactions t
     JOIN public.businesses b ON b.id = t.business_id
     WHERE b.client_id IS DISTINCT FROM t.client_id) AS bank_lines_in_wrong_books,

  -- The same invoice number twice in one firm.
  (SELECT count(*) FROM (
     SELECT user_id, invoice_number FROM public.invoices
     GROUP BY user_id, invoice_number HAVING count(*) > 1) x) AS duplicate_invoice_numbers,

  -- An invoice with more than one live ledger entry (would double AR).
  (SELECT count(*) FROM (
     SELECT source_id FROM public.journal_entries
     WHERE source_type = 'invoice' AND status = 'posted' AND reverses_entry_id IS NULL
     GROUP BY source_id HAVING count(*) > 1) x) AS invoices_posted_twice,

  -- Accounting tables without row level security.
  (SELECT count(*) FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
     WHERE ns.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
       AND c.relname IN ('businesses', 'business_members', 'business_sequences', 'chart_of_accounts',
         'journal_entries', 'journal_entry_lines', 'client_statement_transactions', 'client_statement_imports',
         'bank_rules', 'bank_category_map', 'bank_reconciliations', 'reconciliation_cleared_lines',
         'invoices', 'invoice_line_items', 'invoice_payments', 'invoice_refunds',
         'recurring_invoices', 'recurring_invoice_line_items', 'recurring_invoice_runs',
         'client_subscriptions', 'service_packages', 'audit_logs')) AS tables_without_rls,

  -- Accounting functions that anyone signed out could call.
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
     WHERE ns.nspname = 'public' AND p.prosecdef AND p.prorettype <> 'trigger'::regtype
       AND has_function_privilege('anon', p.oid, 'EXECUTE')
       AND p.proname IN ('save_invoice', 'void_invoice', 'void_invoice_payment', 'record_invoice_refund',
         'generate_due_recurring_invoices', 'save_recurring_invoice', 'set_recurring_status',
         'start_arrangement_billing', 'set_arrangement_status', 'ar_aging', 'ar_summary',
         'invoice_dashboard', 'client_statement', 'ensure_client_books', 'list_my_books',
         'suggest_bank_lines', 'match_bank_line', 'unapprove_bank_line', 'undo_reconciliation',
         'delete_reconciliation', 'ledger_integrity', 'report_context')) AS functions_open_to_anon,

  -- ---- for information (old data, see docs/STEP-F-REPORT.md) -------------
  -- Open or paid invoices created before the ledger engine, with no entry yet.
  (SELECT count(*) FROM public.invoices i
     WHERE i.status IN ('sent', 'partially_paid', 'paid', 'overdue')
       AND NOT EXISTS (SELECT 1 FROM public.journal_entries e
                       WHERE e.source_type = 'invoice' AND e.source_id = i.id
                         AND e.status = 'posted' AND e.reverses_entry_id IS NULL)) AS invoices_not_in_ledger,

  -- Invoices whose "amount paid" was typed in without payment records.
  (SELECT count(*) FROM public.invoices i
     WHERE COALESCE(i.amount_paid, 0) > 0
       AND COALESCE(i.amount_paid, 0) <> COALESCE((SELECT sum(p.amount) FROM public.invoice_payments p
                                                    WHERE p.invoice_id = i.id AND p.voided_at IS NULL), 0)
                                        - COALESCE((SELECT sum(f.amount) FROM public.invoice_refunds f
                                                    WHERE f.invoice_id = i.id AND f.voided_at IS NULL), 0)) AS paid_amounts_without_payments,

  -- Invoices marked paid the old way (no payment at all).
  (SELECT count(*) FROM public.invoices WHERE status = 'paid' AND COALESCE(amount_paid, 0) = 0) AS paid_without_any_payment,

  -- Size of the books, for comparing one run with the next.
  (SELECT count(*) FROM public.businesses) AS books,
  (SELECT count(*) FROM public.journal_entries WHERE status = 'posted') AS posted_entries,
  (SELECT count(*) FROM public.invoices) AS invoices;
