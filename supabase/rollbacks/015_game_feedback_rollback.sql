-- !!! LAST RESORT — DESTRUCTIVE — DELETES ALL COLLECTED END-OF-GAME FEEDBACK !!!
-- Never run automatically, never part of a deploy. Run by hand only with the owner's explicit approval.
-- DO NOT RUN unless rolling back migration 015 (end-of-game feedback). Not a migration.
-- Preferred rollback: roll the APPLICATION back and leave 015 installed — nothing else uses it,
-- and the stored feedback is kept. Use this only to remove the feature completely.
-- WARNING: dropping the table permanently deletes all collected end-of-game feedback.
-- Export it first if it should be kept. Touches no other table, policy, grant or function.
SET lock_timeout = '5s';
SET statement_timeout = '30s';
BEGIN;
DROP FUNCTION IF EXISTS public.admin_feedback_clear_comment(uuid);
DROP FUNCTION IF EXISTS public.admin_feedback_summary(integer);
DROP FUNCTION IF EXISTS public.game_feedback_submit(uuid, text, text[], text, integer);
DROP TABLE IF EXISTS public.game_feedback;
COMMIT;
NOTIFY pgrst, 'reload schema';
