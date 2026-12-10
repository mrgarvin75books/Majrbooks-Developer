-- pgTAP tests for supabase/migrations/20261210100000_partner_integration.sql
--
-- Run against a LOCAL or STAGING database (never production):
--   npm run test:db        (DATABASE_URL = staging)
--
-- Everything runs inside one transaction and is rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

SELECT plan(40);

-- ---------------------------------------------------------------------------
-- Fixtures (as the migration owner, bypassing RLS)
--   Firm A owner a0, team member a1; firm B owner b0; platform admin ad.
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email, raw_user_meta_data, created_at) VALUES
  ('00000000-0000-0000-0000-0000000000a0', 'pt-owner-a@test.local', '{}', now()),
  ('00000000-0000-0000-0000-0000000000a1', 'pt-staff-a@test.local', '{}', now()),
  ('00000000-0000-0000-0000-0000000000b0', 'pt-owner-b@test.local', '{}', now()),
  ('00000000-0000-0000-0000-0000000000ad', 'pt-admin@test.local',   '{}', now());

INSERT INTO public.app_user_roles (user_id, role)
VALUES ('00000000-0000-0000-0000-0000000000ad', 'admin')
ON CONFLICT DO NOTHING;

INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, is_active)
VALUES ('00000000-0000-0000-0000-0000000000a0', '00000000-0000-0000-0000-0000000000a1',
        'pt-staff-a@test.local', 'Staff', 'A', true);

INSERT INTO public.clients (id, user_id, client_name, email, notes) VALUES
  ('c0000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a0', 'Acme LLC', 'acme@test.local', 'keep me'),
  ('c0000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-0000000000a0', 'Beta Inc', NULL, NULL),
  ('c0000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000b0', 'Firm B Client', NULL, NULL);

INSERT INTO public.partner_links (partner_firm_id, books_user_id) VALUES
  ('pro_firm_a', '00000000-0000-0000-0000-0000000000a0'),
  ('pro_firm_b', '00000000-0000-0000-0000-0000000000b0');

-- ---------------------------------------------------------------------------
-- 1. Schema
-- ---------------------------------------------------------------------------
SELECT has_table('public', 'partner_links', 'partner_links exists');
SELECT has_table('public', 'partner_token_uses', 'partner_token_uses exists');
SELECT has_table('public', 'partner_document_transfers', 'partner_document_transfers exists');
SELECT ok((SELECT bool_and(relrowsecurity) FROM pg_class
           WHERE oid IN ('public.partner_links'::regclass, 'public.partner_token_uses'::regclass,
                         'public.partner_document_transfers'::regclass)),
          'RLS is enabled on all three partner tables');
SELECT col_is_null('public', 'clients', 'external_ref', 'clients.external_ref is nullable');
SELECT col_hasnt_default('public', 'clients', 'external_ref', 'clients.external_ref has no default');
SELECT has_index('public', 'clients', 'clients_external_ref_uniq', 'partial unique index exists');
SELECT is((SELECT count(*)::int FROM public.clients
           WHERE id::text LIKE 'c0000000-%' AND external_ref IS NOT NULL), 0,
          'existing clients keep external_ref NULL');
SELECT policies_are('public', 'clients',
  ARRAY['Users can view own clients', 'Users can create own clients',
        'Users can update own clients', 'Users can delete own clients'],
  'clients policies are unchanged (same four policies)');

-- ---------------------------------------------------------------------------
-- 2. external_ref uniqueness
-- ---------------------------------------------------------------------------
UPDATE public.clients SET external_ref = 'PRO-1' WHERE id = 'c0000000-0000-0000-0000-0000000000a1';
SELECT throws_ok(
  $$UPDATE public.clients SET external_ref = 'PRO-1' WHERE id = 'c0000000-0000-0000-0000-0000000000a2'$$,
  '23505', NULL, 'the same external_ref can''t be used twice in one firm');
SELECT lives_ok(
  $$UPDATE public.clients SET external_ref = 'PRO-1' WHERE id = 'c0000000-0000-0000-0000-0000000000b1'$$,
  'the same external_ref is fine in another firm');
SELECT lives_ok(
  $$INSERT INTO public.clients (user_id, client_name) VALUES
      ('00000000-0000-0000-0000-0000000000a0', 'No ref 1'),
      ('00000000-0000-0000-0000-0000000000a0', 'No ref 2')$$,
  'many clients may have no external_ref');
UPDATE public.clients SET external_ref = NULL WHERE id IN ('c0000000-0000-0000-0000-0000000000a1', 'c0000000-0000-0000-0000-0000000000b1');

-- ---------------------------------------------------------------------------
-- 3. partner_create_client / partner_link_client (service-role helpers)
-- ---------------------------------------------------------------------------
SELECT ok(public.partner_create_client('00000000-0000-0000-0000-0000000000a0', 'PRO-NEW', '  New Co ', 'new@test.local', NULL) IS NOT NULL,
          'partner_create_client creates a client');
SELECT is(public.partner_create_client('00000000-0000-0000-0000-0000000000a0', 'PRO-NEW', 'Different name', NULL, NULL),
          (SELECT id FROM public.clients WHERE user_id = '00000000-0000-0000-0000-0000000000a0' AND external_ref = 'PRO-NEW'),
          'a second call returns the same client');
SELECT is((SELECT count(*)::int FROM public.clients WHERE user_id = '00000000-0000-0000-0000-0000000000a0' AND external_ref = 'PRO-NEW'), 1,
          'no duplicate client was created');
SELECT is((SELECT client_name FROM public.clients WHERE external_ref = 'PRO-NEW'), 'New Co',
          'the second call did not overwrite the client');
SELECT throws_ok(
  $$SELECT public.partner_create_client('00000000-0000-0000-0000-0000000000a0', '', 'x', NULL, NULL)$$,
  '22023', NULL, 'partner_create_client requires external_ref');

SELECT is(public.partner_link_client('00000000-0000-0000-0000-0000000000a0', 'c0000000-0000-0000-0000-0000000000a1', 'PRO-ACME'),
          'linked', 'links an existing client');
SELECT is((SELECT row(client_name, email, notes)::text FROM public.clients WHERE id = 'c0000000-0000-0000-0000-0000000000a1'),
          row('Acme LLC', 'acme@test.local', 'keep me')::text,
          'linking changes nothing but external_ref');
SELECT is(public.partner_link_client('00000000-0000-0000-0000-0000000000a0', 'c0000000-0000-0000-0000-0000000000a1', 'PRO-ACME'),
          'already', 'linking again is harmless');
SELECT is(public.partner_link_client('00000000-0000-0000-0000-0000000000a0', 'c0000000-0000-0000-0000-0000000000a1', 'PRO-OTHER'),
          'conflict', 'a client already linked to another ref is not relinked');
SELECT is(public.partner_link_client('00000000-0000-0000-0000-0000000000a0', 'c0000000-0000-0000-0000-0000000000a2', 'PRO-ACME'),
          'conflict', 'a ref already used in the firm can''t be put on a second client');
SELECT is(public.partner_link_client('00000000-0000-0000-0000-0000000000a0', 'c0000000-0000-0000-0000-0000000000b1', 'PRO-X'),
          'not_found', 'firm A can''t link firm B''s client');
SELECT is((SELECT external_ref FROM public.clients WHERE id = 'c0000000-0000-0000-0000-0000000000b1'), NULL,
          'firm B''s client is untouched');

-- ---------------------------------------------------------------------------
-- 4. Access control
-- ---------------------------------------------------------------------------
INSERT INTO public.partner_document_transfers
  (partner_firm_id, books_owner_id, client_id, idempotency_key, original_name, content_type, size_bytes, storage_path)
VALUES
  ('pro_firm_a', '00000000-0000-0000-0000-0000000000a0', 'c0000000-0000-0000-0000-0000000000a1', 'doc-a', 'a.pdf', 'application/pdf', 10, 'x/a'),
  ('pro_firm_b', '00000000-0000-0000-0000-0000000000b0', 'c0000000-0000-0000-0000-0000000000b1', 'doc-b', 'b.pdf', 'application/pdf', 10, 'x/b');

SELECT throws_ok(
  $$INSERT INTO public.partner_document_transfers
      (partner_firm_id, books_owner_id, client_id, idempotency_key, original_name, content_type, size_bytes, storage_path)
    VALUES ('pro_firm_a', '00000000-0000-0000-0000-0000000000a0', 'c0000000-0000-0000-0000-0000000000a1', 'doc-a', 'a.pdf', 'application/pdf', 10, 'x/a2')$$,
  '23505', NULL, 'the same idempotency key can''t create a second transfer');

-- Firm A team member
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}', true);
SELECT is((SELECT count(*)::int FROM public.partner_links), 0, 'staff can''t see partner mappings');
SELECT throws_ok(
  $$INSERT INTO public.partner_links (partner_firm_id, books_user_id) VALUES ('evil', '00000000-0000-0000-0000-0000000000a1')$$,
  '42501', NULL, 'staff can''t create partner mappings');
SELECT throws_ok($$SELECT * FROM public.partner_token_uses$$, '42501', NULL, 'staff can''t read the token ledger');
SELECT throws_ok(
  $$SELECT public.partner_create_client('00000000-0000-0000-0000-0000000000a0', 'PRO-Z', 'Z', NULL, NULL)$$,
  '42501', NULL, 'signed-in users can''t call partner_create_client');
SELECT throws_ok(
  $$SELECT public.partner_link_client('00000000-0000-0000-0000-0000000000a0', 'c0000000-0000-0000-0000-0000000000a2', 'PRO-Z')$$,
  '42501', NULL, 'signed-in users can''t call partner_link_client');
SELECT is((SELECT array_agg(idempotency_key)::text FROM public.partner_document_transfers), '{doc-a}',
          'firm A staff see only firm A transfers');
SELECT throws_ok(
  $$UPDATE public.partner_document_transfers SET status = 'transferred'$$,
  '42501', NULL, 'staff can''t change transfer status');

-- Firm B owner
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000b0","role":"authenticated"}', true);
SELECT is((SELECT array_agg(idempotency_key)::text FROM public.partner_document_transfers), '{doc-b}',
          'firm B sees only firm B transfers');

-- Platform admin
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000ad","role":"authenticated"}', true);
SELECT is((SELECT count(*)::int FROM public.partner_links), 2, 'a platform admin can see mappings');
SELECT lives_ok(
  $$UPDATE public.partner_links SET is_active = true WHERE partner_firm_id = 'pro_firm_b'$$,
  'a platform admin can manage mappings');

-- Anonymous
RESET ROLE;
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SELECT throws_ok($$SELECT * FROM public.partner_links$$, '42501', NULL, 'anonymous callers can''t read mappings');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- 5. Turning a link off signs the firm's users out (and only them)
-- ---------------------------------------------------------------------------
INSERT INTO auth.sessions (id, user_id) VALUES
  ('5e000000-0000-0000-0000-0000000000a0', '00000000-0000-0000-0000-0000000000a0'),
  ('5e000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a1'),
  ('5e000000-0000-0000-0000-0000000000b0', '00000000-0000-0000-0000-0000000000b0');

UPDATE public.partner_links SET is_active = true WHERE partner_firm_id = 'pro_firm_a';
SELECT is((SELECT count(*)::int FROM auth.sessions WHERE id::text LIKE '5e000000-%'), 3,
          'an update that keeps the link active signs nobody out');

UPDATE public.partner_links SET is_active = false WHERE partner_firm_id = 'pro_firm_a';
SELECT is((SELECT array_agg(id ORDER BY id)::text FROM auth.sessions WHERE id::text LIKE '5e000000-%'),
          '{5e000000-0000-0000-0000-0000000000b0}',
          'turning firm A off ends the owner''s and team member''s sessions, not firm B''s');
SELECT is((SELECT (details ->> 'sessions_revoked')::int FROM public.audit_logs
           WHERE action = 'partner_link_disabled' AND owner_id = '00000000-0000-0000-0000-0000000000a0'),
          2, 'the sign-out is written to the audit log');

DELETE FROM public.partner_links WHERE partner_firm_id = 'pro_firm_b';
SELECT is((SELECT count(*)::int FROM auth.sessions WHERE id::text LIKE '5e000000-%'), 0,
          'deleting an active link also signs the firm out');

SELECT * FROM finish();
ROLLBACK;
