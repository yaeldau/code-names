-- DO NOT RUN unless rolling back migration 014 (A4). Not a migration; never place in supabase/migrations.
-- Run only AFTER the application has been rolled back (or while it falls back on its own:
-- the A4 client treats a missing RPC as "unavailable" and uses the legacy direct writes).
-- Removes the two RPCs, the internal helpers and the turn_number trigger. The turn_number
-- column is intentionally KEPT: it is harmless (clients can't write it, nothing requires
-- it), and keeping it avoids taking another DDL lock on games during a rollback. Re-applying
-- 014 later is safe: it is idempotent and turn_number simply continues from its value.
-- Touches no game data, policies, grants or publications.
SET lock_timeout = '5s';
SET statement_timeout = '30s';
BEGIN;
DROP FUNCTION IF EXISTS public.reveal_card_atomic(uuid, uuid, integer);
DROP FUNCTION IF EXISTS public.end_turn_atomic(uuid, integer);
DROP TRIGGER IF EXISTS games_turn_number_trigger ON public.games;
DROP FUNCTION IF EXISTS public.games_turn_number_guard();
DROP FUNCTION IF EXISTS public.game_public_state(public.games);
DROP FUNCTION IF EXISTS public.game_card_state(uuid);
COMMIT;
NOTIFY pgrst, 'reload schema';
-- Optional, separately approved: ALTER TABLE public.games DROP COLUMN turn_number;
