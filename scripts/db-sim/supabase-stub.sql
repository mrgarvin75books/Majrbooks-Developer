-- Minimal stand-in for the Supabase schema the firm migration touches.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id UUID PRIMARY KEY, email TEXT, email_confirmed_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(), raw_user_meta_data JSONB DEFAULT '{}');
CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon;

CREATE TYPE public.app_role AS ENUM ('admin', 'user', 'client');
CREATE TYPE public.permission_level AS ENUM ('admin', 'accountant', 'employee');
CREATE TABLE public.app_user_roles (id UUID DEFAULT gen_random_uuid(), user_id UUID, role public.app_role, UNIQUE (user_id, role));
CREATE TABLE public.profiles (id UUID PRIMARY KEY, full_name TEXT, email TEXT, business_name TEXT, ein TEXT, trial_ends_at TIMESTAMPTZ);
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own profile" ON public.profiles FOR SELECT USING (auth.uid() = id);

CREATE TABLE public.team_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  owner_id UUID NOT NULL, email TEXT NOT NULL, first_name TEXT NOT NULL, last_name TEXT NOT NULL,
  role public.permission_level NOT NULL DEFAULT 'employee', is_active BOOLEAN NOT NULL DEFAULT true,
  can_edit BOOLEAN NOT NULL DEFAULT false, invite_token TEXT, invite_sent_at TIMESTAMPTZ, invite_accepted_at TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE public.module_access (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_member_id UUID REFERENCES public.team_members(id) ON DELETE CASCADE,
  module_name TEXT NOT NULL, can_view BOOLEAN NOT NULL DEFAULT false, can_edit BOOLEAN NOT NULL DEFAULT false, can_delete BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (team_member_id, module_name));
ALTER TABLE public.team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.module_access ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Owners can manage their team members" ON public.team_members FOR ALL USING (auth.uid() = owner_id);
CREATE POLICY "Team members can view their own record" ON public.team_members FOR SELECT USING (auth.uid() = user_id);

CREATE TABLE public.clients (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL, business_name TEXT, contact_name TEXT, email TEXT, phone TEXT, address TEXT, notes TEXT, lead_accountant TEXT,
  client_number TEXT, tax_prep_status TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can view own clients" ON public.clients FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can create own clients" ON public.clients FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users can update own clients" ON public.clients FOR UPDATE USING (auth.uid() = user_id);
CREATE POLICY "Users can delete own clients" ON public.clients FOR DELETE USING (auth.uid() = user_id);

CREATE TABLE public.client_invitations (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID, firm_id UUID, client_email TEXT, status TEXT DEFAULT 'pending', expires_at TIMESTAMPTZ, client_user_id UUID);
ALTER TABLE public.client_invitations ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.transactions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, amount NUMERIC NOT NULL, type TEXT NOT NULL, date DATE NOT NULL, description TEXT, category_id UUID);
ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own tx" ON public.transactions FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE TABLE public.categories (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, name TEXT, type TEXT);
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.tax_returns (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, client_id UUID, tax_year INT);
ALTER TABLE public.tax_returns ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.invoices (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, amount NUMERIC, status TEXT, due_date DATE, amount_paid NUMERIC);
ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.invoice_payments (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, invoice_id UUID NOT NULL, amount NUMERIC);
ALTER TABLE public.invoice_payments ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.schedule_c_reports (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, client_id UUID, tax_year INT);
ALTER TABLE public.schedule_c_reports ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.documents (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, client_id UUID);
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
-- (other mapped tables intentionally missing: the migration must skip them)

-- Phase 2 prerequisites
CREATE FUNCTION public.update_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TABLE public.chart_of_accounts (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID);
CREATE TABLE public.journal_entries (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID, entry_date DATE);
CREATE TABLE public.journal_entry_lines (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), journal_entry_id UUID, account_id UUID);
CREATE TABLE public.audit_logs (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), owner_id UUID, created_at TIMESTAMPTZ DEFAULT now());

GRANT USAGE ON SCHEMA public TO authenticated, anon;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO authenticated;
