/**
 * Passive room occupancy (migration 013) — integration tests against an
 * ISOLATED local Supabase with real Realtime. Each "tab" is a real Realtime
 * client holding exactly GameBoard's channel. Skipped unless SUPABASE_TEST_* is
 * set; refuses any non-localhost URL. Schema-incompatibility cases run inside a
 * transaction that is always rolled back, and only against the local Docker DB.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import { getRoomsSnapshot, parseRoomsSnapshot, type OccupiedRoom, type RoomsSnapshot } from '@/lib/admin/rooms'
import type { CardType } from '@/types/game'

const url = process.env.SUPABASE_TEST_URL ?? ''
const anonKey = process.env.SUPABASE_TEST_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY ?? ''
const jwtSecret = process.env.SUPABASE_TEST_JWT_SECRET ?? ''
const dockerDb = process.env.SUPABASE_TEST_DOCKER_DB ?? ''
const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url)
const describeIntegration = url && anonKey && serviceKey && isLocal ? describe : describe.skip
const itWithDocker = dockerDb === 'supabase_db_code-names' ? it : it.skip
const itWithJwt = jwtSecret ? it : it.skip

const TYPES: CardType[] = [...Array<CardType>(9).fill('red'), ...Array<CardType>(8).fill('blue'), ...Array<CardType>(7).fill('neutral'), 'assassin']
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A local-only JWT for the `authenticated` role (signed with the local demo secret). */
function authenticatedJwt(): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = b64({ alg: 'HS256', typ: 'JWT' })
  const body = b64({ role: 'authenticated', iss: 'supabase-demo', sub: crypto.randomUUID(), exp: Math.floor(Date.now() / 1000) + 600 })
  return `${head}.${body}.${createHmac('sha256', jwtSecret).update(`${head}.${body}`).digest('base64url')}`
}

/** psql against the local Docker DB as the given role (test setup only). */
function psql(sql: string, user = 'postgres'): string {
  return execFileSync('docker', ['exec', '-i', dockerDb, 'psql', '-U', user, '-d', 'postgres', '-Atq', '-v', 'ON_ERROR_STOP=1'], { input: sql }).toString().trim()
}

interface Tab { client: SupabaseClient; channel: RealtimeChannel; events: number }

describeIntegration('passive room occupancy — local Supabase + Realtime', () => {
  let service: SupabaseClient
  let anon: SupabaseClient
  const tabs: Tab[] = []
  const games: { id: string; code: string }[] = []

  /** Exactly GameBoard's channel: broadcast + three filtered postgres_changes. */
  async function openTab(gameId: string): Promise<Tab> {
    const client = createClient(url, anonKey, { auth: { persistSession: false } })
    const tab: Tab = { client, channel: null as unknown as RealtimeChannel, events: 0 }
    const count = () => { tab.events++ }
    tab.channel = client.channel(`game:${gameId}`)
      .on('broadcast', { event: 'new_game' }, count)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'cards', filter: `game_id=eq.${gameId}` }, count)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'games', filter: `id=eq.${gameId}` }, count)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'clues', filter: `game_id=eq.${gameId}` }, count)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('subscribe timeout')), 20_000)
      tab.channel.subscribe((s) => { if (s === 'SUBSCRIBED') { clearTimeout(t); resolve() } })
    })
    tabs.push(tab)
    return tab
  }
  async function closeTab(tab: Tab) {
    await tab.client.removeChannel(tab.channel)
    tabs.splice(tabs.indexOf(tab), 1)
  }
  async function newGame() {
    const { data, error } = await anon.rpc('create_game', { p_words: TYPES.map((_, i) => `w${i}`), p_types: TYPES })
    if (error) throw error
    const { data: g } = await service.from('games').select('id, code').eq('code', data.code).single()
    games.push(g!)
    return g!
  }
  async function snapshot(): Promise<RoomsSnapshot> {
    const r = await getRoomsSnapshot(service)
    if (r.state !== 'ok') throw new Error(`state ${r.state}`)
    return r.data
  }
  const room = (s: RoomsSnapshot, code: string): OccupiedRoom | undefined => s.occupancy?.rooms.find((r) => r.code === code)
  /** Polls until `pred` holds (subscriptions are created/cleaned asynchronously by Realtime). */
  async function until(pred: (s: RoomsSnapshot) => boolean, maxMs: number): Promise<{ s: RoomsSnapshot; ms: number }> {
    const t0 = Date.now()
    let s = await snapshot()
    while (!pred(s)) {
      if (Date.now() - t0 > maxMs) throw new Error(`condition not met in ${maxMs} ms: ${JSON.stringify(s.occupancy)}`)
      await sleep(250)
      s = await snapshot()
    }
    return { s, ms: Date.now() - t0 }
  }

  beforeAll(() => {
    service = createClient(url, serviceKey, { auth: { persistSession: false } })
    anon = createClient(url, anonKey, { auth: { persistSession: false } })
  })
  afterAll(async () => {
    await Promise.all(tabs.map((t) => t.client.removeChannel(t.channel)))
    if (games.length) await service.from('games').delete().in('code', games.map((g) => g.code))
  })

  it('empty: a game nobody has open is not listed; shape and history are valid', async () => {
    const g = await newGame()
    const s = await snapshot()
    expect(s.occupancy_error).toBeNull()
    expect(room(s, g.code)).toBeUndefined()
    expect(s.games_created.today).toBeGreaterThanOrEqual(1)
    expect(s.games_created.total).toBeGreaterThanOrEqual(s.games_created.d30)
  })

  it('one tab → one tab in that room; multiple tabs in one room; multiple rooms', async () => {
    const a = await newGame()
    const b = await newGame()
    await openTab(a.id)
    let { s } = await until((x) => room(x, a.code)?.tabs === 1, 10_000)
    expect(room(s, a.code)).toMatchObject({ status: 'active', current_team: 'red', red_remaining: 9, blue_remaining: 8, winner: null })

    await openTab(a.id)
    await openTab(a.id)
    await openTab(b.id)
    ;({ s } = await until((x) => room(x, a.code)?.tabs === 3 && room(x, b.code)?.tabs === 1, 10_000))
    expect(s.occupancy!.consistent).toBe(true)
    expect(s.occupancy!.connected_tabs).toBeGreaterThanOrEqual(4)
    expect(s.occupancy!.occupied_rooms).toBeGreaterThanOrEqual(2)
  })

  it('finished game: still listed while open, but not counted as in progress', async () => {
    const g = await newGame()
    await openTab(g.id)
    await until((x) => room(x, g.code)?.tabs === 1, 10_000)
    const before = (await snapshot()).occupancy!.occupied_rooms_in_progress
    await service.from('games').update({ status: 'finished', winner: 'blue' }).eq('id', g.id)
    const s = await snapshot()
    expect(room(s, g.code)).toMatchObject({ status: 'finished', winner: 'blue', tabs: 1 })
    expect(s.occupancy!.occupied_rooms_in_progress).toBe(before - 1)
  })

  it('disconnect cleanup: a closed tab disappears from the count within 30 s', async () => {
    const g = await newGame()
    const tab = await openTab(g.id)
    await until((x) => room(x, g.code)?.tabs === 1, 10_000)
    await closeTab(tab)
    const { ms } = await until((x) => room(x, g.code) === undefined, 30_000)
    console.log(`[measured] closed tab removed from the count after ${ms} ms`)
  }, 45_000)

  it('reconnect: a dropped socket may be counted twice briefly, then settles back to one', async () => {
    const g = await newGame()
    const tab = await openTab(g.id)
    await until((x) => room(x, g.code)?.tabs === 1, 10_000)
    const conn = (tab.client.realtime as unknown as { socketAdapter: { socket: { conn: { close: () => void } } } }).socketAdapter.socket.conn
    conn.close() // network blip: realtime-js reconnects and rejoins on its own
    let maxSeen = 1
    const t0 = Date.now()
    let settledAt: number | null = null
    while (Date.now() - t0 < 40_000) {
      const n = room(await snapshot(), g.code)?.tabs ?? 0
      maxSeen = Math.max(maxSeen, n)
      if (maxSeen > 1 && n === 1) { settledAt = Date.now() - t0; break }
      if (Date.now() - t0 > 8_000 && maxSeen === 1 && n === 1) { settledAt = Date.now() - t0; break }
      await sleep(250)
    }
    console.log(`[measured] reconnect: max ${maxSeen} tabs seen, back to 1 after ${settledAt} ms`)
    expect(maxSeen).toBeLessThanOrEqual(2)
    expect(settledAt).not.toBeNull()
  }, 60_000)

  it('zero player-side traffic: dashboard reads send nothing to tabs and write nothing', async () => {
    const g = await newGame()
    const tab = await openTab(g.id)
    await until((x) => room(x, g.code)?.tabs === 1, 10_000)
    const writes = dockerDb ? psql("select sum(n_tup_ins + n_tup_upd + n_tup_del) from pg_stat_user_tables where schemaname = 'public'") : null
    for (let i = 0; i < 20; i++) await snapshot()
    await sleep(1_000)
    expect(tab.events).toBe(0) // no broadcast / postgres_changes reached the player
    if (dockerDb) {
      // Stats are flushed asynchronously; force it before comparing.
      psql('select pg_stat_force_next_flush()')
      expect(psql("select sum(n_tup_ins + n_tup_upd + n_tup_del) from pg_stat_user_tables where schemaname = 'public'")).toBe(writes)
    }
  })

  it('returns aggregates only: no subscription ids, claims or tokens', async () => {
    const g = await newGame()
    await openTab(g.id)
    await until((x) => room(x, g.code)?.tabs === 1, 10_000)
    const { data } = await service.rpc('admin_live_rooms')
    const text = JSON.stringify(data)
    expect(Object.keys(data).sort()).toEqual(['games_created', 'generated_at', 'occupancy', 'occupancy_error'])
    expect(Object.keys(data.occupancy.rooms[0]).sort()).toEqual(
      ['blue_remaining', 'code', 'connected_since', 'current_team', 'red_remaining', 'status', 'tabs', 'winner'])
    expect(text).not.toMatch(/claims|subscription_id|spymaster|api_key|role/)
    expect(text).not.toContain(g.id) // not even the game's internal id
    if (dockerDb) {
      for (const sid of psql('select subscription_id from realtime.subscription').split('\n').filter(Boolean)) expect(text).not.toContain(sid)
    }
  })

  it('unauthorized: anon cannot call it, and the realtime schema is not exposed over the API', async () => {
    const r = await anon.rpc('admin_live_rooms')
    expect(r.data).toBeNull()
    expect(r.error?.code).toBe('42501')
    const raw = await fetch(`${url}/rest/v1/subscription?select=*`, { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, 'Accept-Profile': 'realtime' } })
    expect(raw.status).toBe(406) // schema not exposed through PostgREST
  })

  itWithJwt('unauthorized: authenticated role cannot call it', async () => {
    const jwt = authenticatedJwt()
    const authed = createClient(url, anonKey, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${jwt}` } } })
    const r = await authed.rpc('admin_live_rooms')
    expect(r.data).toBeNull()
    expect(r.error?.code).toBe('42501')
  })

  itWithDocker('privileges and definer settings are exactly as intended', () => {
    expect(psql("select has_function_privilege('anon','public.admin_live_rooms(integer)','EXECUTE')||','||has_function_privilege('authenticated','public.admin_live_rooms(integer)','EXECUTE')||','||has_function_privilege('service_role','public.admin_live_rooms(integer)','EXECUTE')"))
      .toBe('false,false,true')
    expect(psql("select prosecdef||' '||array_to_string(proconfig, ',') from pg_proc where oid = 'public.admin_live_rooms(integer)'::regprocedure"))
      .toBe('true search_path=""')
  })

  itWithDocker('internal schema incompatibility: occupancy is reported unavailable, history still works (rolled back)', () => {
    const run = (ddl: string) => psql(`BEGIN; ${ddl}; SELECT public.admin_live_rooms()::text; ROLLBACK;`, 'supabase_admin')
    for (const [ddl, code] of [
      ['ALTER TABLE realtime.subscription RENAME COLUMN filters TO filters_renamed', '42703'],
      ['ALTER TABLE realtime.subscription RENAME TO subscription_renamed', '42P01'],
      // (A revoked grant can't be simulated locally: the function owner reaches the
      // table through pg_read_all_data. Any SQLSTATE goes through the same handler.)
      ['ALTER TABLE realtime.subscription ALTER COLUMN filters TYPE text USING filters::text', '42804'],
    ] as const) {
      const parsed = parseRoomsSnapshot(JSON.parse(run(ddl).split('\n').find((l) => l.startsWith('{'))!))
      expect(parsed, ddl).not.toBeNull()
      expect(parsed!.occupancy, ddl).toBeNull()
      expect(parsed!.occupancy_error, ddl).toBe(code)
      expect(parsed!.games_created.total, ddl).toBeGreaterThan(0)
    }
    // Rolled back: the real table is intact and readable again.
    expect(psql("select count(*) >= 0 from realtime.subscription where cardinality(filters) >= 0")).toBe('t')
  })
})
