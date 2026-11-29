-- 014: Atomic card reveal and end turn (A4).
--
-- Numbering: 011 is the paused A3 migration (not applied), 012/013 are applied.
-- Written against the ACTUAL production schema: migrations 007 and 008 are not
-- applied there, and this file depends on neither. It does not touch existing
-- policies, grants, publications, the legacy reveal_card()/end_turn() functions
-- (migration 005, unused by the app) or any existing data.
--
-- Why: a reveal used to be two independent client requests (card, then game
-- row) carrying ABSOLUTE counters computed from the clicking browser's local
-- state. Lost updates between devices, stale local state and partial failures
-- left ~8% of played games with counters that disagree with their cards.
--
-- What this adds:
--   1. games.turn_number — identifies the current turn. A BEFORE UPDATE trigger
--      increments it whenever current_team changes, from ANY writer (including
--      old tabs still using direct writes), and otherwise keeps it unchanged, so
--      clients can't set it. It lets the RPCs reject an action meant for an
--      earlier turn even if the turn has since gone away and come back
--      (red → blue → red), which a team check alone cannot detect.
--   2. reveal_card_atomic(game, card, turn_number) and
--      end_turn_atomic(game, turn_number): one transaction each, game row
--      locked first. Remaining-agent counts and the winner are derived from the
--      cards (authoritative), never from stored counters or client values, so an
--      inconsistent active game is repaired by its next valid action.
--
-- Guarantees for callers of these two functions (not for legacy direct writes,
-- which remain allowed for already-open old tabs until a later, separate step):
--   * a card reveal and its game-state change commit together or not at all;
--   * actions for the same game are serialized (game row lock);
--   * an action carrying a turn_number other than the current one is rejected
--     ('stale_turn') — never applied to a different turn;
--   * finished games are not modified ('not_active');
--   * repeating a reveal is a no-op ('already_revealed');
--   * a game whose cards already show exactly one conclusive win is finalized
--     with that winner, without revealing another card ('finalized'); if the
--     cards don't determine the winner unambiguously (the assassin is revealed,
--     or both teams' agents are all revealed) nothing is written
--     ('ambiguous_state') — a historical outcome is never guessed.
--
-- Responses never include spymaster_token, any unrevealed card's type, or data
-- from other games. Errors use one generic message.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ── Turn identity ───────────────────────────────────────────────────────────
-- Constant default: metadata-only on Postgres 11+, no table rewrite.
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS turn_number integer NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION public.games_turn_number_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.current_team IS DISTINCT FROM OLD.current_team THEN
    NEW.turn_number := OLD.turn_number + 1;
  ELSE
    NEW.turn_number := OLD.turn_number; -- never client-controlled
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.games_turn_number_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS games_turn_number_trigger ON public.games;
CREATE TRIGGER games_turn_number_trigger
  BEFORE UPDATE ON public.games
  FOR EACH ROW
  EXECUTE FUNCTION public.games_turn_number_guard();

-- ── Shared: authoritative state from the cards ─────────────────────────────
-- Internal helper (not callable by API roles). Returns the conclusive winner
-- already shown by the cards, 'ambiguous', or NULL (no conclusion yet), plus
-- the remaining counts derived from the cards.
CREATE OR REPLACE FUNCTION public.game_card_state(p_game_id uuid,
  OUT red_left integer, OUT blue_left integer, OUT conclusion text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT
    (count(*) FILTER (WHERE c.type = 'red'  AND NOT c.revealed))::integer,
    (count(*) FILTER (WHERE c.type = 'blue' AND NOT c.revealed))::integer,
    CASE
      WHEN bool_or(c.type = 'assassin' AND c.revealed) THEN 'ambiguous'
      WHEN count(*) FILTER (WHERE c.type = 'red'  AND NOT c.revealed) = 0
       AND count(*) FILTER (WHERE c.type = 'blue' AND NOT c.revealed) = 0 THEN 'ambiguous'
      WHEN count(*) FILTER (WHERE c.type = 'red'  AND NOT c.revealed) = 0 THEN 'red'
      WHEN count(*) FILTER (WHERE c.type = 'blue' AND NOT c.revealed) = 0 THEN 'blue'
      ELSE NULL
    END
  FROM public.cards c
  WHERE c.game_id = p_game_id
$$;
REVOKE ALL ON FUNCTION public.game_card_state(uuid) FROM PUBLIC, anon, authenticated;

-- Minimal public game state for responses (no spymaster_token, no words).
CREATE OR REPLACE FUNCTION public.game_public_state(p_game public.games)
RETURNS json
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.json_build_object(
    'id', p_game.id, 'status', p_game.status, 'current_team', p_game.current_team,
    'red_remaining', p_game.red_remaining, 'blue_remaining', p_game.blue_remaining,
    'winner', p_game.winner, 'version', p_game.version, 'turn_number', p_game.turn_number)
$$;
REVOKE ALL ON FUNCTION public.game_public_state(public.games) FROM PUBLIC, anon, authenticated;

-- ── reveal_card_atomic ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.reveal_card_atomic(p_game_id uuid, p_card_id uuid, p_turn_number integer)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  g        public.games%ROWTYPE;
  c        public.cards%ROWTYPE;
  st       record;
  v_result text;
  v_red    integer;
  v_blue   integer;
  v_status public.game_status;
  v_winner public.team;
  v_team   public.team;
  v_opp    public.team;
BEGIN
  IF p_game_id IS NULL OR p_card_id IS NULL OR p_turn_number IS NULL THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = '22023';
  END IF;

  -- Lock order: game row first (serializes every action on this game), then card.
  SELECT * INTO g FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = '22023'; END IF;
  SELECT * INTO c FROM public.cards WHERE id = p_card_id AND game_id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = '22023'; END IF;

  IF g.status <> 'active' THEN
    v_result := 'not_active';
  ELSE
    SELECT * INTO st FROM public.game_card_state(p_game_id);
    IF st.conclusion = 'ambiguous' THEN
      v_result := 'ambiguous_state';                 -- never guess a historical winner
    ELSIF st.conclusion IS NOT NULL THEN
      -- Already won according to the cards: finalize, don't reveal another card.
      UPDATE public.games
         SET status = 'finished', winner = st.conclusion::public.team,
             red_remaining = st.red_left, blue_remaining = st.blue_left
       WHERE id = g.id
       RETURNING * INTO g;
      v_result := 'finalized';
    ELSIF c.revealed THEN
      v_result := 'already_revealed';                -- idempotent retry / double click
    ELSIF p_turn_number <> g.turn_number THEN
      v_result := 'stale_turn';                      -- meant for an earlier turn
    ELSE
      -- Same rule order as src/lib/game-logic.ts (deriveGameUpdates).
      v_red  := st.red_left  - CASE WHEN c.type = 'red'  THEN 1 ELSE 0 END;
      v_blue := st.blue_left - CASE WHEN c.type = 'blue' THEN 1 ELSE 0 END;
      v_status := g.status;
      v_winner := g.winner;
      v_team := g.current_team;
      v_opp := CASE WHEN g.current_team = 'red' THEN 'blue'::public.team ELSE 'red'::public.team END;
      IF c.type = 'assassin' THEN
        v_status := 'finished'; v_winner := v_opp;
      ELSIF v_red = 0 THEN
        v_status := 'finished'; v_winner := 'red';
      ELSIF v_blue = 0 THEN
        v_status := 'finished'; v_winner := 'blue';
      ELSIF c.type::text <> g.current_team::text THEN
        v_team := v_opp;                             -- neutral or opponent's card ends the turn
      END IF;

      UPDATE public.cards SET revealed = true WHERE id = c.id RETURNING * INTO c;
      -- One games UPDATE: version +1 (existing trigger); turn_number +1 only if the turn changed.
      UPDATE public.games
         SET red_remaining = v_red, blue_remaining = v_blue,
             status = v_status, winner = v_winner, current_team = v_team
       WHERE id = g.id
       RETURNING * INTO g;
      v_result := 'revealed';
    END IF;
  END IF;

  RETURN pg_catalog.json_build_object(
    'result', v_result,
    -- A card's type is returned only once it is revealed (public by then).
    'card', pg_catalog.json_build_object('id', c.id, 'revealed', c.revealed,
                                         'type', CASE WHEN c.revealed THEN c.type::text END),
    'game', public.game_public_state(g));
END;
$$;

-- ── end_turn_atomic ─────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.end_turn_atomic(p_game_id uuid, p_turn_number integer)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  g        public.games%ROWTYPE;
  st       record;
  v_result text;
BEGIN
  IF p_game_id IS NULL OR p_turn_number IS NULL THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO g FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = '22023'; END IF;

  IF g.status <> 'active' THEN
    v_result := 'not_active';
  ELSE
    SELECT * INTO st FROM public.game_card_state(p_game_id);
    IF st.conclusion = 'ambiguous' THEN
      v_result := 'ambiguous_state';
    ELSIF st.conclusion IS NOT NULL THEN
      UPDATE public.games
         SET status = 'finished', winner = st.conclusion::public.team,
             red_remaining = st.red_left, blue_remaining = st.blue_left
       WHERE id = g.id
       RETURNING * INTO g;
      v_result := 'finalized';
    ELSIF p_turn_number <> g.turn_number THEN
      v_result := 'stale_turn';                      -- the turn already ended (or ended and came back)
    ELSE
      -- Counters are re-derived from the cards (lazy repair) in the same write.
      UPDATE public.games
         SET current_team = CASE WHEN g.current_team = 'red' THEN 'blue'::public.team ELSE 'red'::public.team END,
             red_remaining = st.red_left, blue_remaining = st.blue_left
       WHERE id = g.id
       RETURNING * INTO g;
      v_result := 'ended';
    END IF;
  END IF;

  RETURN pg_catalog.json_build_object('result', v_result, 'game', public.game_public_state(g));
END;
$$;

REVOKE ALL ON FUNCTION public.reveal_card_atomic(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.end_turn_atomic(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reveal_card_atomic(uuid, uuid, integer) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.end_turn_atomic(uuid, integer) TO anon, authenticated, service_role;

-- Self-check: the two RPCs are callable by the app's roles; nothing else new is
-- callable by API roles; PUBLIC gets nothing. Any deviation rolls back.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF NOT has_function_privilege(r, 'public.reveal_card_atomic(uuid, uuid, integer)', 'EXECUTE')
       OR NOT has_function_privilege(r, 'public.end_turn_atomic(uuid, integer)', 'EXECUTE') THEN
      RAISE EXCEPTION '014: % cannot execute the atomic RPCs', r;
    END IF;
    IF has_function_privilege(r, 'public.game_card_state(uuid)', 'EXECUTE')
       OR has_function_privilege(r, 'public.game_public_state(public.games)', 'EXECUTE')
       OR has_function_privilege(r, 'public.games_turn_number_guard()', 'EXECUTE') THEN
      RAISE EXCEPTION '014: % can execute an internal helper', r;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc p, LATERAL aclexplode(p.proacl) a
             WHERE p.oid IN ('public.reveal_card_atomic(uuid, uuid, integer)'::regprocedure,
                             'public.end_turn_atomic(uuid, integer)'::regprocedure)
               AND a.grantee = 0) THEN
    RAISE EXCEPTION '014: PUBLIC can execute an atomic RPC';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
