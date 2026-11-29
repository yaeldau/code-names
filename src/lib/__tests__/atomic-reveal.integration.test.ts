/**
 * A4 atomic reveal / end turn (migration 014) — integration tests against an
 * ISOLATED local Supabase (real PostgREST, grants, triggers and Realtime).
 * Run on the production-like profile (no 007/008) and on the repo profile.
 * Skipped unless SUPABASE_TEST_* is set; refuses any non-localhost URL. Tests
 * that need direct SQL (catalog checks, injected failures, lock holding) use
 * the local Docker database only and always clean up / roll back.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import type { CardType } from '@/types/game'

const url = process.env.SUPABASE_TEST_URL ?? ''
const anonKey = process.env.SUPABASE_TEST_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY ?? ''
const dockerDb = process.env.SUPABASE_TEST_DOCKER_DB ?? ''
const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url)
const describeIntegration = url && anonKey && serviceKey && isLocal && process.env.SUPABASE_TEST_PRE014 !== '1' ? describe : describe.skip
const itDocker = dockerDb === 'supabase_db_code-names' ? it : it.skip

// Same layout as the app: 9 red, 8 blue, 7 neutral, 1 assassin; red starts.
const TYPES: CardType[] = [...Array<CardType>(9).fill('red'), ...Array<CardType>(8).fill('blue'), ...Array<CardType>(7).fill('neutral'), 'assassin']
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function psql(sql: string): string {
  return execFileSync('docker', ['exec', '-i', dockerDb, 'psql', '-U', 'postgres', '-d', 'postgres', '-Atq', '-v', 'ON_ERROR_STOP=1'], { input: sql }).toString().trim()
}

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

describeIntegration('A4 atomic reveal / end turn — local Supabase', () => {
  let anon: SupabaseClient
  let service: SupabaseClient
  const codes: string[] = []
  const channels: { c: SupabaseClient; ch: RealtimeChannel }[] = []

  beforeAll(() => {
    anon = createClient(url, anonKey, { auth: { persistSession: false } })
    service = createClient(url, serviceKey, { auth: { persistSession: false } })
  })
  afterAll(async () => {
    await Promise.all(channels.map(({ c, ch }) => c.removeChannel(ch)))
    if (codes.length) await service.from('games').delete().in('code', codes)
  })

  async function newGame() {
    const { data, error } = await anon.rpc('create_game', { p_words: TYPES.map((_, i) => `w${i}`), p_types: TYPES })
    if (error) throw error
    codes.push(data.code)
    const { data: g } = await service.from('games').select('id').eq('code', data.code).single()
    const { data: cards } = await service.from('cards').select('id, type, position').eq('game_id', g!.id).order('position')
    const of = (t: CardType) => cards!.filter((c) => c.type === t).map((c) => c.id)
    return { id: g!.id as string, red: of('red'), blue: of('blue'), neutral: of('neutral'), assassin: of('assassin')[0] }
  }
  async function reveal(gameId: string, cardId: string, turn: number, client = anon) {
    const { data, error } = await client.rpc('reveal_card_atomic', { p_game_id: gameId, p_card_id: cardId, p_turn_number: turn })
    if (error) throw Object.assign(new Error(error.message), { code: error.code })
    return data as Json
  }
  async function endTurn(gameId: string, turn: number, client = anon) {
    const { data, error } = await client.rpc('end_turn_atomic', { p_game_id: gameId, p_turn_number: turn })
    if (error) throw Object.assign(new Error(error.message), { code: error.code })
    return data as Json
  }
  /** Authoritative snapshot + the invariant A4 promises for its own writes. */
  async function snap(gameId: string) {
    const { data: g } = await service.from('games').select('status, current_team, red_remaining, blue_remaining, winner, version, turn_number').eq('id', gameId).single()
    const { data: cards } = await service.from('cards').select('id, type, revealed').eq('game_id', gameId)
    const left = (t: CardType) => cards!.filter((c) => c.type === t && !c.revealed).length
    return { ...g!, redLeft: left('red'), blueLeft: left('blue'), revealed: cards!.filter((c) => c.revealed).map((c) => c.id), consistent: g!.red_remaining === left('red') && g!.blue_remaining === left('blue') }
  }

  // ── Rules: every card type ────────────────────────────────────────────────

  it('own agent: score −1, same turn; opponent agent: their score −1, turn passes; neutral: turn passes', async () => {
    const g = await newGame()
    let r = await reveal(g.id, g.red[0], 0)
    expect(r).toMatchObject({ result: 'revealed', card: { revealed: true, type: 'red' }, game: { current_team: 'red', red_remaining: 8, blue_remaining: 8, turn_number: 0, status: 'active' } })
    r = await reveal(g.id, g.blue[0], 0)
    expect(r.game).toMatchObject({ current_team: 'blue', red_remaining: 8, blue_remaining: 7, turn_number: 1 })
    r = await reveal(g.id, g.neutral[0], 1)
    expect(r.game).toMatchObject({ current_team: 'red', turn_number: 2, red_remaining: 8, blue_remaining: 7 })
    expect((await snap(g.id)).consistent).toBe(true)
  })

  it('assassin ends the game for either team: the other team wins', async () => {
    const a = await newGame()
    expect((await reveal(a.id, a.assassin, 0)).game).toMatchObject({ status: 'finished', winner: 'blue' })
    const b = await newGame()
    await endTurn(b.id, 0)
    expect((await reveal(b.id, b.assassin, 1)).game).toMatchObject({ status: 'finished', winner: 'red' })
  })

  it('last agent of a team wins for that team — even when revealed on the other team\'s turn (no turn change)', async () => {
    const g = await newGame()
    for (let i = 0; i < 8; i++) await reveal(g.id, g.red[i], 0)
    await endTurn(g.id, 0) // blue's turn now (turn 1)
    const r = await reveal(g.id, g.red[8], 1)
    expect(r.game).toMatchObject({ status: 'finished', winner: 'red', red_remaining: 0, current_team: 'blue', turn_number: 1 })
    const h = await newGame()
    let turn = 0
    for (let i = 0; i < 8; i++) {
      const res = await reveal(h.id, h.blue[i], turn)
      turn = res.game.turn_number
    }
    const last = await snap(h.id)
    expect(last).toMatchObject({ status: 'finished', winner: 'blue', blue_remaining: 0, consistent: true })
  })

  it('a finished game rejects every further action, without writing', async () => {
    const g = await newGame()
    await reveal(g.id, g.assassin, 0)
    const before = await snap(g.id)
    const r = await reveal(g.id, g.red[0], before.turn_number)
    expect(r).toMatchObject({ result: 'not_active', card: { revealed: false, type: null } })
    expect((await endTurn(g.id, before.turn_number)).result).toBe('not_active')
    expect(await snap(g.id)).toEqual(before)
  })

  // ── Idempotency & concurrency ─────────────────────────────────────────────

  it('the same reveal 10× in a row and 10× at once: applied exactly once (version +1)', async () => {
    const g = await newGame()
    const results = [await reveal(g.id, g.red[0], 0)]
    for (let i = 0; i < 9; i++) results.push(await reveal(g.id, g.red[0], 0))
    expect(results.filter((r) => r.result === 'revealed')).toHaveLength(1)
    expect(results.slice(1).every((r) => r.result === 'already_revealed')).toBe(true)
    const h = await newGame()
    const v0 = (await snap(h.id)).version
    const conc = await Promise.all(Array.from({ length: 10 }, () => reveal(h.id, h.red[0], 0)))
    expect(conc.filter((r) => r.result === 'revealed')).toHaveLength(1)
    const s = await snap(h.id)
    expect(s.version).toBe(v0 + 1)
    expect(s).toMatchObject({ red_remaining: 8, consistent: true })
  })

  it('10 devices reveal different cards at once in the same turn: serialized, consistent, nothing applied to the wrong turn', async () => {
    for (let round = 0; round < 5; round++) {
      const g = await newGame()
      const picks = [...g.red.slice(0, 4), ...g.blue.slice(0, 3), ...g.neutral.slice(0, 3)]
      const res = await Promise.all(picks.map((c) => reveal(g.id, c, 0)))
      const s = await snap(g.id)
      expect(s.consistent, `round ${round}`).toBe(true)
      // Every applied reveal happened in turn 0; once a reveal ended turn 0, the rest were rejected.
      const applied = res.filter((r) => r.result === 'revealed')
      const stale = res.filter((r) => r.result === 'stale_turn')
      expect(applied.length + stale.length).toBe(10)
      expect(s.revealed.length).toBe(applied.length)
      expect(applied.filter((r) => r.game.turn_number === 1).length).toBeLessThanOrEqual(1) // at most one ends the turn
      if (stale.length) expect(s.turn_number).toBe(1)
      expect(stale.every((r) => r.card.revealed === false && r.card.type === null)).toBe(true)
    }
  })

  it('two winning reveals at the same time: exactly one outcome', async () => {
    const g = await newGame()
    for (let i = 0; i < 8; i++) await reveal(g.id, g.red[i], 0)
    const [a, b] = await Promise.all([reveal(g.id, g.red[8], 0), reveal(g.id, g.assassin, 0)])
    const s = await snap(g.id)
    expect(s.status).toBe('finished')
    expect([a.result, b.result].sort()).toEqual(['not_active', 'revealed'])
    expect(s.winner).toBe(a.result === 'revealed' ? 'red' : 'blue')
  })

  // ── Stale-turn protection ─────────────────────────────────────────────────

  it('a delayed reveal or end turn arriving after the turn changed is rejected', async () => {
    const g = await newGame()
    await reveal(g.id, g.neutral[0], 0) // red → blue (turn 1)
    expect((await reveal(g.id, g.red[0], 0)).result).toBe('stale_turn')
    expect((await endTurn(g.id, 0)).result).toBe('stale_turn')
    expect(await snap(g.id)).toMatchObject({ current_team: 'blue', turn_number: 1, red_remaining: 9 })
  })

  it('turn changed away and back (red → blue → red): an action from the first red turn is still rejected', async () => {
    const g = await newGame()
    await endTurn(g.id, 0) // → blue (1)
    await endTurn(g.id, 1) // → red (2)
    expect((await reveal(g.id, g.red[0], 0)).result).toBe('stale_turn')
    expect((await endTurn(g.id, 0)).result).toBe('stale_turn')
    expect(await snap(g.id)).toMatchObject({ current_team: 'red', turn_number: 2, red_remaining: 9, revealed: [] })
  })

  it('reveal racing end turn (20 rounds): exactly one of them applies, never both to different turns', async () => {
    for (let i = 0; i < 20; i++) {
      const g = await newGame()
      const [r, e] = await Promise.all([reveal(g.id, g.red[0], 0), endTurn(g.id, 0)])
      const s = await snap(g.id)
      if (r.result === 'revealed') {
        // reveal first (own card, turn stays) → end turn also valid for turn 0
        expect(e.result).toBe('ended')
        expect(s).toMatchObject({ red_remaining: 8, current_team: 'blue', turn_number: 1 })
      } else {
        expect(r.result).toBe('stale_turn')
        expect(e.result).toBe('ended')
        expect(s).toMatchObject({ red_remaining: 9, current_team: 'blue', turn_number: 1, revealed: [] })
      }
      expect(s.consistent).toBe(true)
    }
  })

  it('five devices press end turn at once: the turn ends exactly once', async () => {
    const g = await newGame()
    const res = await Promise.all(Array.from({ length: 5 }, () => endTurn(g.id, 0)))
    expect(res.filter((r) => r.result === 'ended')).toHaveLength(1)
    expect(res.filter((r) => r.result === 'stale_turn')).toHaveLength(4)
    expect(await snap(g.id)).toMatchObject({ current_team: 'blue', turn_number: 1 })
  })

  // ── Historical / inconsistent games ───────────────────────────────────────

  it('inconsistent counters (both directions) are repaired by the next valid action — not by rejected ones', async () => {
    const g = await newGame()
    await reveal(g.id, g.red[0], 0)
    await service.from('games').update({ red_remaining: 8 + 1, blue_remaining: 8 - 2 }).eq('id', g.id) // simulated legacy drift
    const drifted = await snap(g.id)
    expect(drifted.consistent).toBe(false)
    expect((await reveal(g.id, g.red[0], drifted.turn_number)).result).toBe('already_revealed')
    expect((await reveal(g.id, g.blue[0], drifted.turn_number + 5)).result).toBe('stale_turn')
    expect((await snap(g.id)).consistent).toBe(false) // rejected actions write nothing
    const r = await reveal(g.id, g.red[1], drifted.turn_number)
    expect(r.game).toMatchObject({ red_remaining: 7, blue_remaining: 8 })
    expect((await snap(g.id)).consistent).toBe(true)

    const h = await newGame()
    await service.from('games').update({ red_remaining: 3 }).eq('id', h.id)
    const e = await endTurn(h.id, 0)
    expect(e).toMatchObject({ result: 'ended', game: { red_remaining: 9 } })
  })

  it('an active game already won by its cards is finalized on the next action — no extra card revealed', async () => {
    const g = await newGame()
    await service.from('cards').update({ revealed: true }).in('id', g.blue) // all blue agents shown, game still active (lost write)
    const v = (await snap(g.id)).version
    const r = await reveal(g.id, g.red[0], 0)
    expect(r).toMatchObject({ result: 'finalized', card: { revealed: false, type: null }, game: { status: 'finished', winner: 'blue', blue_remaining: 0 } })
    const s = await snap(g.id)
    expect(s.revealed).not.toContain(g.red[0])
    expect(s.version).toBe(v + 1)

    const h = await newGame()
    await service.from('cards').update({ revealed: true }).in('id', h.red)
    expect((await endTurn(h.id, 0))).toMatchObject({ result: 'finalized', game: { status: 'finished', winner: 'red', current_team: 'red' } })
  })

  it('ambiguous historical states are never guessed: no write, no winner invented', async () => {
    const a = await newGame()
    await service.from('cards').update({ revealed: true }).eq('id', a.assassin) // assassin shown, game active: who revealed it is unknown
    const before = await snap(a.id)
    expect((await reveal(a.id, a.red[0], 0)).result).toBe('ambiguous_state')
    expect((await endTurn(a.id, 0)).result).toBe('ambiguous_state')
    expect(await snap(a.id)).toEqual(before)
    const b = await newGame()
    await service.from('cards').update({ revealed: true }).in('id', [...b.red, ...b.blue]) // both teams complete: order unknown
    expect((await reveal(b.id, b.neutral[0], 0)).result).toBe('ambiguous_state')
    expect((await snap(b.id)).status).toBe('active')
  })

  // ── Legacy clients (direct writes remain allowed) ─────────────────────────

  it('mixed old and new clients: old direct writes interleave; turn_number follows every turn change; the next atomic action repairs drift', async () => {
    const g = await newGame()
    // An old tab: card write + absolute games write from its (stale) local state.
    await anon.from('cards').update({ revealed: true }).eq('id', g.red[0])
    await anon.from('games').update({ red_remaining: 8 }).eq('id', g.id)
    // A second old tab with stale state (still thinks red has 9) reveals another red: lost update.
    await anon.from('cards').update({ revealed: true }).eq('id', g.red[1])
    await anon.from('games').update({ red_remaining: 8 }).eq('id', g.id)
    expect((await snap(g.id))).toMatchObject({ red_remaining: 8, redLeft: 7, consistent: false })
    // Old tab ends the turn directly: the trigger still advances the turn identity.
    await anon.from('games').update({ current_team: 'blue' }).eq('id', g.id)
    expect((await snap(g.id)).turn_number).toBe(1)
    // A new client still holding turn 0 is rejected; with the current turn it applies and repairs.
    expect((await reveal(g.id, g.blue[0], 0)).result).toBe('stale_turn')
    expect((await reveal(g.id, g.blue[0], 1)).game).toMatchObject({ red_remaining: 7, blue_remaining: 7 })
    expect((await snap(g.id)).consistent).toBe(true)
  })

  it('clients cannot set turn_number themselves', async () => {
    const g = await newGame()
    await anon.from('games').update({ turn_number: 99 } as never).eq('id', g.id)
    await anon.from('games').update({ turn_number: 50, current_team: 'blue' } as never).eq('id', g.id)
    expect((await snap(g.id)).turn_number).toBe(1)
  })

  // ── Security ──────────────────────────────────────────────────────────────

  it('cross-game card, unknown ids and missing arguments: one generic error, nothing changed', async () => {
    const a = await newGame()
    const b = await newGame()
    const before = await snap(a.id)
    for (const call of [
      () => reveal(a.id, b.red[0], 0),
      () => reveal(crypto.randomUUID(), a.red[0], 0),
      () => endTurn(crypto.randomUUID(), 0),
      () => reveal(a.id, crypto.randomUUID(), 0),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: '22023', message: 'invalid request' })
    }
    const { error } = await anon.rpc('reveal_card_atomic', { p_game_id: a.id, p_card_id: a.red[0], p_turn_number: null })
    expect(error?.code).toBe('22023')
    expect(await snap(a.id)).toEqual(before)
    expect((await snap(b.id)).revealed).toEqual([])
  })

  it('answers carry no token, no words and no unrevealed card types', async () => {
    const g = await newGame()
    const { data: game } = await service.from('games').select('spymaster_token').eq('id', g.id).single()
    const answers = [await reveal(g.id, g.neutral[0], 0), await reveal(g.id, g.red[0], 0), await endTurn(g.id, 0), await endTurn(g.id, 1)]
    for (const a of answers) {
      const text = JSON.stringify(a)
      expect(text).not.toContain(game!.spymaster_token)
      expect(text).not.toMatch(/spymaster|"word"|"code"/)
      expect(Object.keys(a.game).sort()).toEqual(['blue_remaining', 'current_team', 'id', 'red_remaining', 'status', 'turn_number', 'version', 'winner'])
    }
    expect(answers[1]).toMatchObject({ result: 'stale_turn', card: { revealed: false, type: null } })
  })

  itDocker('privileges: RPCs executable by the app roles only; helpers by no API role; PUBLIC nothing; definer + empty search_path', () => {
    const q = (s: string) => psql(`SELECT ${s}`)
    expect(q(`has_function_privilege('anon','public.reveal_card_atomic(uuid,uuid,integer)','EXECUTE')::text || has_function_privilege('authenticated','public.end_turn_atomic(uuid,integer)','EXECUTE')::text`)).toBe('truetrue')
    for (const f of ['public.game_card_state(uuid)', 'public.game_public_state(public.games)', 'public.games_turn_number_guard()']) {
      expect(q(`has_function_privilege('anon','${f}','EXECUTE')::text || has_function_privilege('authenticated','${f}','EXECUTE')::text`), f).toBe('falsefalse')
    }
    expect(q(`count(*) FROM pg_proc p, LATERAL aclexplode(p.proacl) a WHERE p.proname IN ('reveal_card_atomic','end_turn_atomic','game_card_state','game_public_state','games_turn_number_guard') AND a.grantee = 0`)).toBe('0')
    expect(q(`string_agg(proname || ':' || prosecdef || ':' || array_to_string(proconfig, ','), ' ' ORDER BY proname) FROM pg_proc WHERE proname IN ('reveal_card_atomic','end_turn_atomic')`))
      .toBe('end_turn_atomic:true:search_path="" reveal_card_atomic:true:search_path=""')
    // Legacy objects untouched.
    expect(q(`count(*) FROM pg_proc WHERE oid IN ('public.reveal_card(uuid,uuid)'::regprocedure, 'public.end_turn(uuid)'::regprocedure)`)).toBe('2')
  })

  // ── Atomicity under injected failures (local-only triggers, removed after) ─

  itDocker('a failure after the card update rolls the whole reveal back (card, score, turn, version)', async () => {
    const g = await newGame()
    const before = await snap(g.id)
    psql(`CREATE OR REPLACE FUNCTION public.__a4_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
          CREATE TRIGGER __a4_fail_games AFTER UPDATE ON public.games FOR EACH ROW WHEN (NEW.id = '${g.id}') EXECUTE FUNCTION public.__a4_fail();`)
    try {
      await expect(reveal(g.id, g.neutral[0], 0)).rejects.toBeTruthy()
      expect(await snap(g.id)).toEqual(before)
    } finally {
      psql(`DROP TRIGGER IF EXISTS __a4_fail_games ON public.games; DROP FUNCTION IF EXISTS public.__a4_fail();`)
    }
    expect((await reveal(g.id, g.neutral[0], 0)).result).toBe('revealed') // works again afterwards
  })

  itDocker('actions on one game wait for each other (row lock), other games are unaffected', async () => {
    const g = await newGame()
    const other = await newGame()
    // Hold the game row lock in another session for ~1.5 s.
    const holder = spawn('docker', ['exec', '-i', dockerDb, 'psql', '-U', 'postgres', '-d', 'postgres', '-Atq'])
    const holderDone = new Promise((r) => holder.on('close', r)) // attach before it can exit
    holder.stdin.write(`BEGIN; SELECT 1 FROM public.games WHERE id = '${g.id}' FOR UPDATE; SELECT pg_sleep(1.5); COMMIT;\n`)
    holder.stdin.end()
    await sleep(300)
    const t0 = Date.now()
    const [blocked, free] = await Promise.all([
      reveal(g.id, g.red[0], 0).then((r) => ({ r, ms: Date.now() - t0 })),
      reveal(other.id, other.red[0], 0).then((r) => ({ r, ms: Date.now() - t0 })),
    ])
    expect(free.ms).toBeLessThan(500)
    expect(blocked.ms).toBeGreaterThan(800)
    expect(blocked.r.result).toBe('revealed')
    await holderDone
  })

  // ── Realtime: one event per changed row, both from one transaction ────────

  it('an atomic reveal emits exactly one card event and one game event, close together', async () => {
    const g = await newGame()
    const c = createClient(url, anonKey, { auth: { persistSession: false } })
    const events: { t: string; at: number; v?: number }[] = []
    let dbReady = false
    const ch = c.channel(`game:${g.id}`)
      // Realtime confirms the database subscription separately, after SUBSCRIBED.
      .on('system', {}, (p: { extension?: string; status?: string }) => { if (p.extension === 'postgres_changes' && p.status === 'ok') dbReady = true })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'cards', filter: `game_id=eq.${g.id}` }, () => events.push({ t: 'card', at: performance.now() }))
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'games', filter: `id=eq.${g.id}` }, (p) => events.push({ t: 'game', at: performance.now(), v: (p.new as { version: number }).version }))
    channels.push({ c, ch })
    ch.subscribe()
    for (let i = 0; i < 200 && !dbReady; i++) await sleep(50)
    expect(dbReady).toBe(true)
    const gaps: number[] = []
    let turn = 0
    for (const card of [g.red[0], g.red[1], g.neutral[0]]) {
      const before = events.length
      const r = await reveal(g.id, card, turn)
      turn = r.game.turn_number
      for (let i = 0; i < 40 && events.length < before + 2; i++) await sleep(50)
      const pair = events.slice(before)
      expect(pair.map((e) => e.t).sort()).toEqual(['card', 'game'])
      gaps.push(Math.abs(pair[0].at - pair[1].at))
    }
    // Duplicate request: no new events at all.
    const n = events.length
    await reveal(g.id, g.red[0], turn)
    await sleep(800)
    expect(events.length).toBe(n)
    console.log(`[measured] card/game event gap for atomic reveals: ${gaps.map((x) => x.toFixed(1)).join(', ')} ms; order: ${events.map((e) => e.t).join(',')}`)
  }, 30_000)
})

// Run with SUPABASE_TEST_PRE014=1 against a database WITHOUT migration 014
// (production today): the client must see 'unavailable' and use legacy writes.
const describePre014 = url && anonKey && serviceKey && isLocal && process.env.SUPABASE_TEST_PRE014 === '1' ? describe : describe.skip
describePre014('A4 — database without migration 014', () => {
  it('the RPCs report unavailable (client falls back to legacy writes); games have no turn_number', async () => {
    const { revealCardAtomic, endTurnAtomic } = await import('@/lib/game-writes')
    const anon = createClient(url, anonKey, { auth: { persistSession: false } })
    const { data } = await anon.rpc('create_game', { p_words: TYPES.map((_, i) => `w${i}`), p_types: TYPES })
    const { data: g } = await anon.from('games').select('*').eq('code', data.code).single()
    expect('turn_number' in g!).toBe(false)
    expect(await revealCardAtomic(anon, g!.id, crypto.randomUUID(), 0, 0)).toEqual({ kind: 'unavailable' })
    expect(await endTurnAtomic(anon, g!.id, 0, 0)).toEqual({ kind: 'unavailable' })
    const service = createClient(url, serviceKey, { auth: { persistSession: false } })
    await service.from('games').delete().eq('code', data.code)
  })
})

// ── Lost responses, retries, rollback (added for the production-rollout checks) ──
describeIntegration('A4 — lost responses, automatic retry and rollback safety', () => {
  let anon: SupabaseClient
  let service: SupabaseClient
  const codes: string[] = []
  beforeAll(() => {
    anon = createClient(url, anonKey, { auth: { persistSession: false } })
    service = createClient(url, serviceKey, { auth: { persistSession: false } })
  })
  afterAll(async () => { if (codes.length) await service.from('games').delete().in('code', codes) })

  async function newGame() {
    const { data, error } = await anon.rpc('create_game', { p_words: TYPES.map((_, i) => `w${i}`), p_types: TYPES })
    if (error) throw error
    codes.push(data.code)
    const { data: g } = await service.from('games').select('id').eq('code', data.code).single()
    const { data: cards } = await service.from('cards').select('id, type').eq('game_id', g!.id)
    const of = (t: CardType) => cards!.filter((c) => c.type === t).map((c) => c.id)
    return { id: g!.id as string, red: of('red'), blue: of('blue'), neutral: of('neutral'), assassin: of('assassin')[0] }
  }
  const row = async (id: string) =>
    (await service.from('games').select('status, current_team, red_remaining, blue_remaining, winner, version, turn_number').eq('id', id).single()).data!
  const isRpc = (input: RequestInfo | URL) => String(input instanceof Request ? input.url : input).includes('/rpc/')

  /** A client whose first RPC response is lost AFTER the server processed it. */
  function responseLostOnce() {
    let armed = true
    const lossy: typeof fetch = async (input, init) => {
      const res = await fetch(input, init)
      if (armed && isRpc(input)) { armed = false; await res.text(); throw new TypeError('Failed to fetch (response lost)') }
      return res
    }
    return createClient(url, anonKey, { auth: { persistSession: false }, global: { fetch: lossy } })
  }

  it('reveal: response lost → automatic retry → reported revealed, applied exactly once (one version, one turn change)', async () => {
    const { revealCardAtomic } = await import('@/lib/game-writes')
    const { decideReveal } = await import('@/lib/game-sync')
    const g = await newGame()
    const before = await row(g.id)
    const out = await revealCardAtomic(responseLostOnce(), g.id, g.neutral[0], before.turn_number, 50)
    expect(out).toMatchObject({ kind: 'done', result: 'already_revealed', card: { revealed: true } })
    expect(decideReveal(out)).toEqual({ cardRevealed: true, resync: true, notify: false })
    const after = await row(g.id)
    expect(after.version).toBe(before.version + 1)
    expect(after.turn_number).toBe(before.turn_number + 1)
    expect(after.current_team).toBe('blue')
  })

  it('winning reveal (assassin): response lost → retry answers not_active with the card revealed — treated as success', async () => {
    const { revealCardAtomic } = await import('@/lib/game-writes')
    const { decideReveal } = await import('@/lib/game-sync')
    const g = await newGame()
    const before = await row(g.id)
    const out = await revealCardAtomic(responseLostOnce(), g.id, g.assassin, before.turn_number, 50)
    expect(out).toMatchObject({ kind: 'done', result: 'not_active', card: { revealed: true, type: 'assassin' }, game: { status: 'finished', winner: 'blue' } })
    expect(decideReveal(out).notify).toBe(false)
    expect((await row(g.id)).version).toBe(before.version + 1)
  })

  it('end turn: response lost → retry answers stale_turn one turn later — intent fulfilled, no second transition', async () => {
    const { endTurnAtomic } = await import('@/lib/game-writes')
    const { decideEndTurn } = await import('@/lib/game-sync')
    const g = await newGame()
    const before = await row(g.id)
    const out = await endTurnAtomic(responseLostOnce(), g.id, before.turn_number, 50)
    expect(out).toMatchObject({ kind: 'done', result: 'stale_turn', game: { turn_number: before.turn_number + 1, current_team: 'blue' } })
    expect(decideEndTurn(out, before.turn_number)).toEqual({ resync: true, notify: false })
    const after = await row(g.id)
    expect(after.turn_number).toBe(before.turn_number + 1)
    expect(after.version).toBe(before.version + 1)
  })

  it('a retry can never apply to a later turn: the first attempt never arrived, the turn ended meanwhile → stale_turn, card untouched', async () => {
    const { revealCardAtomic } = await import('@/lib/game-writes')
    const g = await newGame()
    const before = await row(g.id)
    let first = true
    const neverArrives: typeof fetch = async (input, init) => {
      if (first && isRpc(input)) {
        first = false
        // Another device ends the turn while our request is lost in transit.
        await anon.rpc('end_turn_atomic', { p_game_id: g.id, p_turn_number: before.turn_number })
        throw new TypeError('Failed to fetch')
      }
      return fetch(input, init)
    }
    const client = createClient(url, anonKey, { auth: { persistSession: false }, global: { fetch: neverArrives } })
    const out = await revealCardAtomic(client, g.id, g.red[0], before.turn_number, 50)
    expect(out).toMatchObject({ kind: 'done', result: 'stale_turn', card: { revealed: false, type: null } })
    const after = await row(g.id)
    expect(after).toMatchObject({ red_remaining: 9, current_team: 'blue', turn_number: before.turn_number + 1 })
  })

  it('an older RPC answer can never overwrite a newer one (real answers, merge by version)', async () => {
    const { mergeAuthoritative } = await import('@/lib/game-sync')
    const g = await newGame()
    const r1 = (await anon.rpc('reveal_card_atomic', { p_game_id: g.id, p_card_id: g.red[0], p_turn_number: 0 })).data
    const r2 = (await anon.rpc('reveal_card_atomic', { p_game_id: g.id, p_card_id: g.neutral[0], p_turn_number: 0 })).data
    const { data: full } = await service.from('games').select('*').eq('id', g.id).single()
    const shownAfterR2 = { ...full!, ...r2.game }
    expect(mergeAuthoritative(shownAfterR2, r1.game, r2.game.version)).toBeNull()
    expect(mergeAuthoritative({ ...full!, ...r1.game }, r2.game, r1.game.version)?.game.current_team).toBe('blue')
  })

  itDocker('rollback while the column stays: client falls back to legacy writes; re-applying 014 later is safe', async () => {
    const { revealCardAtomic, endTurnAtomic } = await import('@/lib/game-writes')
    const fs = await import('node:fs')
    const g = await newGame()
    psql(fs.readFileSync('supabase/rollbacks/014_atomic_reveal_rollback.sql', 'utf8'))
    try {
      await sleep(1_500) // PostgREST schema reload
      expect(psql(`SELECT count(*) FROM information_schema.columns WHERE table_name='games' AND column_name='turn_number'`)).toBe('1')
      expect(psql(`SELECT count(*) FROM pg_proc WHERE proname IN ('reveal_card_atomic','end_turn_atomic','game_card_state','game_public_state','games_turn_number_guard')`)).toBe('0')
      expect(psql(`SELECT count(*) FROM pg_trigger WHERE tgname='games_turn_number_trigger'`)).toBe('0')
      // New client: missing RPC → 'unavailable' (the only case that switches to legacy writes).
      expect(await revealCardAtomic(anon, g.id, g.red[0], 0, 0)).toEqual({ kind: 'unavailable' })
      expect(await endTurnAtomic(anon, g.id, 0, 0)).toEqual({ kind: 'unavailable' })
      // Legacy writes keep working; turn_number simply stops changing.
      await anon.from('cards').update({ revealed: true }).eq('id', g.red[0])
      await anon.from('games').update({ red_remaining: 8, current_team: 'blue' }).eq('id', g.id)
      expect(await row(g.id)).toMatchObject({ red_remaining: 8, current_team: 'blue', turn_number: 0 })
    } finally {
      // Re-apply 014 (twice: it must be idempotent).
      const mig = fs.readFileSync('supabase/migrations/014_atomic_reveal.sql', 'utf8')
      psql(mig)
      psql(mig)
      await sleep(1_500)
    }
    // After re-applying: the RPCs work against the column's current value; the trigger is back.
    const r = (await anon.rpc('end_turn_atomic', { p_game_id: g.id, p_turn_number: 0 })).data
    expect(r).toMatchObject({ result: 'ended', game: { current_team: 'red', turn_number: 1 } })
    expect(psql(`SELECT count(*) FROM pg_trigger WHERE tgname='games_turn_number_trigger'`)).toBe('1')
  })
})
