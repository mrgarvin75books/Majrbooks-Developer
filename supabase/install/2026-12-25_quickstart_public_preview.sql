-- =============================================================================
-- ONE-TIME INSTALL for production: Quickstart preview for visitors. Paste the
-- whole file into the SQL Editor and run it once, after
-- 2026-12-24_quickstart_center.sql. Same content as
-- supabase/migrations/20261225100000_quickstart_public_preview.sql, in one
-- transaction: if anything fails, nothing is saved.
--
-- The check at the end should show preview_ready = true, has_video = true,
-- preview_steps = 5, tables_open_to_visitors = 0.
-- =============================================================================
BEGIN;

-- =============================================================================
-- Quickstart preview for visitors who have not signed up
--
-- public_quickstart_preview() returns what the public site shows: the welcome
-- text, the introduction video, what the video step says is in the app, and
-- the titles and summaries of the published setup steps.
--
-- It is the only Quickstart object signed-out visitors can use. The tables stay
-- closed to them, so drafts, tutorials and everybody's progress stay private.
--
-- Requires 20261224100000_quickstart_center.sql. Safe to run twice. Changes no rows.
-- =============================================================================
DO $$
BEGIN
  IF to_regclass('public.quickstart_settings') IS NULL OR to_regclass('public.onboarding_steps') IS NULL THEN
    RAISE EXCEPTION 'install the Quickstart Center update first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.public_quickstart_preview()
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'welcome_heading', s.welcome_heading,
    'welcome_intro', s.welcome_intro,
    'video_url', s.video_url,
    'video_title', s.video_title,
    'video_description', s.video_description,
    'video_thumbnail_url', s.video_thumbnail_url,
    'features', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('title', i.item->>'title', 'detail', i.item->>'detail') ORDER BY o.display_order, i.n)
      FROM public.onboarding_steps o, jsonb_array_elements(o.instructions) WITH ORDINALITY AS i(item, n)
      WHERE o.is_published AND o.completion_rule = 'video_watched'), '[]'::jsonb),
    'steps', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('title', o.title, 'summary', o.summary) ORDER BY o.display_order, o.created_at)
      FROM public.onboarding_steps o
      WHERE o.is_published AND o.completion_rule <> 'video_watched'), '[]'::jsonb))
  FROM public.quickstart_settings s;
$$;
REVOKE ALL ON FUNCTION public.public_quickstart_preview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.public_quickstart_preview() TO anon, authenticated;

COMMIT;

-- Check (read-only)
SELECT
  has_function_privilege('anon', 'public.public_quickstart_preview()', 'EXECUTE') AS preview_ready,
  public.public_quickstart_preview()->>'video_url' IS NOT NULL AS has_video,
  jsonb_array_length(public.public_quickstart_preview()->'steps') AS preview_steps,
  (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
    AND c.relname IN ('quickstart_settings', 'onboarding_steps', 'quickstart_tutorials', 'onboarding_progress')
    AND has_table_privilege('anon', c.oid, 'SELECT')) AS tables_open_to_visitors;
