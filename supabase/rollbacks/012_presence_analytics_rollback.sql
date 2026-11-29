-- DO NOT RUN unless rolling back migration 012 (applied to production 2026-11-29). Not a migration; never place in supabase/migrations.
-- Rollback for migration 012 (D1/E1 presence analytics). Removes ONLY objects 012 created.
-- Precondition: presence tracking disabled (NEXT_PUBLIC_PRESENCE_ENABLED unset) so nothing calls these.
-- Effect on the app: /admin/live shows "migration not applied"; gameplay untouched.
-- Data loss: aggregate analytics counters + ephemeral presence rows only.
SET lock_timeout = '5s';
BEGIN;
DROP FUNCTION IF EXISTS public.analytics_dashboard(integer);
DROP FUNCTION IF EXISTS public.analytics_heartbeat(uuid, text, text, boolean, text, boolean);
DROP FUNCTION IF EXISTS public.analytics_cleanup();
DROP TABLE IF EXISTS public.analytics_presence;   -- also drops its FK to games
DROP TABLE IF EXISTS public.analytics_daily;
DROP TABLE IF EXISTS public.analytics_settings;
DELETE FROM public.feedback_rate_limits WHERE ip_hash LIKE 'presence-tab:%';
COMMIT;
NOTIFY pgrst, 'reload schema';
-- Faster, non-destructive alternative (keeps the schema): UPDATE public.analytics_settings SET paused = true;
