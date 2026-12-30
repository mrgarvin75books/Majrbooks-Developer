-- =============================================================================
-- Nightly Financial Intelligence run. Paste into the SQL Editor and run it
-- once, after 2026-12-30_financial_intelligence.sql. Safe to run again: the
-- job has a name, so it is replaced, not added twice.
--
-- Every set of books is analyzed once a day, starting 07:10 UTC (night time in
-- the US). The four slots pick up whatever the earlier ones did not reach.
-- It runs inside the database: no edge function and no secret are involved.
--
-- To stop it:   SELECT cron.unschedule('fi-nightly');
-- To check it:  SELECT status, start_time, return_message FROM cron.job_run_details
--               WHERE jobid = (SELECT jobid FROM cron.job WHERE jobname = 'fi-nightly')
--               ORDER BY start_time DESC LIMIT 5;
-- =============================================================================
CREATE EXTENSION IF NOT EXISTS pg_cron;
SELECT cron.schedule('fi-nightly', '10,25,40,55 7 * * *', 'SELECT public.fi_run_due(200)');

-- Check: one row, active = true
SELECT jobname, schedule, active FROM cron.job WHERE jobname = 'fi-nightly';
