-- 013: Passive live room occupancy for /admin/live — the game-room half of the
-- hybrid D1/E1 presence. Game pages are counted here, from their existing
-- Realtime connection; non-game pages use 012's heartbeat (off by default),
-- which never reports from a game page.
--
-- Numbering: 011 is the paused A3 migration, 012 the presence analytics
-- (applied, dormant). This migration creates ONE new function and touches no
-- existing table, column, grant, policy, publication or function.
--
-- How occupancy is derived, without anything new on the player side:
--   Every open game page (GameBoard) already holds one Supabase Realtime
--   channel with three filtered postgres_changes bindings — games (id=eq.<id>),
--   cards (game_id=eq.<id>) and clues (game_id=eq.<id>). Supabase Realtime
--   records each binding as a row of its internal table realtime.subscription
--   and deletes the rows when the channel leaves or the connection dies.
--   So: connected game tabs ≈ number of `games` bindings with an id=eq filter.
--   Measured locally (Realtime v2.107): rows appear right after SUBSCRIBED; a
--   closed tab's rows disappear ~11-13 s later, a killed process's ~12 s later,
--   a frozen (suspended) tab's ~70 s later; on a socket drop the client rejoins
--   at once and the old rows linger ~12 s, so a reconnecting tab is briefly
--   counted twice. Hence the dashboard labels the numbers as estimates.
--
-- What this function reads and returns:
--   * reads realtime.subscription (only entity + filters + created_at) and
--     public.games; never the claims, subscription ids or any other column;
--   * returns aggregate counts and per-room rows (game code, status, turn,
--     remaining cards, number of tabs, oldest connection time) — no identifiers;
--   * also returns games-created counts from public.games (Israel days).
--   Nothing is written. It runs only when an authenticated admin views
--   /admin/live (server-side, service role).
--
-- Compatibility: realtime.subscription is internal to Supabase and may change.
-- The occupancy part runs in its own exception block: any error (missing
-- table/column, changed type, revoked privilege) yields occupancy = null plus
-- the SQLSTATE, while the games-created part is still returned. Gameplay never
-- calls this function, so a failure can only affect the admin dashboard.
--
-- Security: SECURITY DEFINER (owner: the migration role, which can read
-- realtime.subscription) so it doesn't depend on Supabase's grants to
-- service_role; empty search_path with schema-qualified references; EXECUTE
-- revoked from PUBLIC, anon and authenticated, granted only to service_role;
-- a self-check below aborts the migration if any API role could execute it.

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_live_rooms(p_max_rooms integer DEFAULT 200)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_occupancy json;
  v_error     text;
  v_today     date := (pg_catalog.now() AT TIME ZONE 'Asia/Jerusalem')::date;
  v_created   json;
BEGIN
  BEGIN
    WITH bindings AS (
      -- GameBoard's bindings only: one equality filter on games.id or on
      -- cards/clues.game_id. Anything else (other tables, other filters) is ignored.
      SELECT s.entity,
             (s.filters[1]).value AS v,
             s.created_at
      FROM realtime.subscription s
      WHERE pg_catalog.cardinality(s.filters) = 1
        AND (s.filters[1]).op::text = 'eq'
        AND (   (s.entity = 'public.games'::pg_catalog.regclass AND (s.filters[1]).column_name = 'id')
             OR (s.entity IN ('public.cards'::pg_catalog.regclass, 'public.clues'::pg_catalog.regclass)
                 AND (s.filters[1]).column_name = 'game_id'))
    ),
    typed AS (
      -- CASE guarantees the uuid cast only runs on well-formed values.
      SELECT entity,
             CASE WHEN v ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                  THEN v::uuid END AS game_id,
             created_at
      FROM bindings
    ),
    per_game AS (
      SELECT game_id,
             pg_catalog.count(*) FILTER (WHERE entity = 'public.games'::pg_catalog.regclass)     AS tabs,
             pg_catalog.count(*) FILTER (WHERE entity <> 'public.games'::pg_catalog.regclass)    AS aux,
             pg_catalog.min(created_at) FILTER (WHERE entity = 'public.games'::pg_catalog.regclass) AS since
      FROM typed
      WHERE game_id IS NOT NULL
      GROUP BY game_id
    ),
    rooms AS (
      SELECT g.code, g.status, g.current_team, g.red_remaining, g.blue_remaining, g.winner,
             p.tabs, p.aux, p.since
      FROM per_game p
      JOIN public.games g ON g.id = p.game_id
      WHERE p.tabs > 0
    )
    SELECT pg_catalog.json_build_object(
      'connected_tabs',      COALESCE((SELECT pg_catalog.sum(tabs) FROM rooms), 0),
      'occupied_rooms',      (SELECT pg_catalog.count(*) FROM rooms),
      'occupied_rooms_in_progress', (SELECT pg_catalog.count(*) FROM rooms WHERE status <> 'finished'),
      -- Sanity signal: each tab normally has exactly 2 cards/clues bindings per
      -- games binding. A mismatch means partial/transient state or a changed client.
      'consistent',          COALESCE((SELECT pg_catalog.bool_and(aux = 2 * tabs) FROM rooms), true)
                             AND NOT EXISTS (SELECT 1 FROM per_game WHERE tabs = 0),
      'unmatched_bindings',  (SELECT pg_catalog.count(*) FROM typed t
                              WHERE t.game_id IS NULL
                                 OR NOT EXISTS (SELECT 1 FROM public.games g WHERE g.id = t.game_id)),
      'rooms', COALESCE((
        SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
                 'code', code, 'status', status, 'current_team', current_team,
                 'red_remaining', red_remaining, 'blue_remaining', blue_remaining, 'winner', winner,
                 'tabs', tabs, 'connected_since', (since AT TIME ZONE 'UTC'))
               ORDER BY tabs DESC, since ASC)
        FROM (SELECT * FROM rooms ORDER BY tabs DESC, since ASC LIMIT GREATEST(1, LEAST(p_max_rooms, 1000))) r
      ), '[]'::json)
    ) INTO v_occupancy;
  EXCEPTION WHEN OTHERS THEN
    -- Internal Realtime schema changed or became unreadable: report, don't fail.
    v_occupancy := NULL;
    v_error := SQLSTATE;
  END;

  SELECT pg_catalog.json_build_object(
    'today', pg_catalog.count(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Jerusalem')::date = v_today),
    'd7',    pg_catalog.count(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Jerusalem')::date > v_today - 7),
    'd30',   pg_catalog.count(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Jerusalem')::date > v_today - 30),
    'total', pg_catalog.count(*)
  ) INTO v_created
  FROM public.games;

  RETURN pg_catalog.json_build_object(
    'generated_at',    pg_catalog.now(),
    'occupancy',       v_occupancy,
    'occupancy_error', v_error,
    'games_created',   v_created
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_live_rooms(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_live_rooms(integer) TO service_role;

-- Self-check of EFFECTIVE privileges: any API-role access aborts and rolls back.
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.admin_live_rooms(integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.admin_live_rooms(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION '013: an API role can execute admin_live_rooms';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.admin_live_rooms(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION '013: service_role cannot execute admin_live_rooms';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
