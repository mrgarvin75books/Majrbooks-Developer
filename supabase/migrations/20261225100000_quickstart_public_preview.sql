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
