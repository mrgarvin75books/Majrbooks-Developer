-- Invited clients now get the same 14-day free trial as account owners.
-- 20260708120000_no_trial_for_invited_accounts.sql skipped the trial for both
-- invited clients and team members. Team members are still covered by the
-- owner's subscription and get no trial of their own. Clients get one, so the
-- portal doesn't treat them as unsubscribed and send them back to sign-in.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_is_client BOOLEAN := COALESCE((NEW.raw_user_meta_data->>'is_client')::boolean, false);
  v_is_team_member BOOLEAN := COALESCE((NEW.raw_user_meta_data->>'is_team_member')::boolean, false);
BEGIN
  INSERT INTO public.profiles (id, full_name, email, trial_ends_at)
  VALUES (
    NEW.id,
    NEW.raw_user_meta_data->>'full_name',
    NEW.email,
    CASE WHEN v_is_team_member THEN NULL ELSE now() + interval '14 days' END
  );

  -- Default categories are only useful for accounts that manage their own books
  IF NOT (v_is_client OR v_is_team_member) THEN
    INSERT INTO public.categories (name, type, color, icon, user_id)
    VALUES
      ('Salary', 'income', '#10b981', 'Briefcase', NEW.id),
      ('Business', 'income', '#3b82f6', 'TrendingUp', NEW.id),
      ('Investment', 'income', '#8b5cf6', 'PiggyBank', NEW.id),
      ('Office', 'expense', '#ef4444', 'Building', NEW.id),
      ('Marketing', 'expense', '#f59e0b', 'Megaphone', NEW.id),
      ('Travel', 'expense', '#06b6d4', 'Plane', NEW.id),
      ('Utilities', 'expense', '#ec4899', 'Zap', NEW.id);
  END IF;

  RETURN NEW;
END;
$$;

-- Backfill: existing client accounts that were created without a trial get a
-- 14-day trial starting today.
UPDATE public.profiles p
SET trial_ends_at = now() + interval '14 days'
WHERE p.trial_ends_at IS NULL
  AND EXISTS (SELECT 1 FROM public.app_user_roles r WHERE r.user_id = p.id AND r.role = 'client')
  AND NOT EXISTS (SELECT 1 FROM public.app_user_roles r WHERE r.user_id = p.id AND r.role = 'admin');
