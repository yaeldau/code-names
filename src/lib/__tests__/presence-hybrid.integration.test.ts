/**
 * Hybrid presence end-to-end (local Supabase + real Realtime only): the real
 * browser controller (lib/presence/client.ts) talks to the real server handler
 * (handleHeartbeat → analytics_heartbeat, migration 012) while "game pages" are
 * real Realtime clients holding GameBoard's channel (counted by migration 013).
 * The combined dashboard view is sampled throughout navigation to prove a tab
 * is never counted by both mechanisms beyond the documented few seconds.
 * Skipped unless SUPABASE_TEST_* is set; refuses any non-localhost URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import { createPresenceController, type PresenceController } from '@/lib/presence/client'
import { handleHeartbeat } from '@/lib/presence/handle-heartbeat'
import type { PresencePayload } from '@/lib/presence/shared'
import { getRoomsSnapshot } from '@/lib/admin/rooms'
import { getLiveSnapshot } from '@/lib/admin/live'
import { buildActivity } from '@/lib/admin/activity'
import type { CardType } from '@/types/game'

const url = process.env.SUPABASE_TEST_URL ?? ''
const anonKey = process.env.SUPABASE_TEST_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY ?? ''
const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url)
const describeIntegration = url && anonKey && serviceKey && isLocal && process.env.SUPABASE_TEST_NO_012 !== '1' ? describe : describe.skip

const TYPES: CardType[] = [...Array<CardType>(9).fill('red'), ...Array<CardType>(8).fill('blue'), ...Array<CardType>(7).fill('neutral'), 'assassin']
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const bucket = () => (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '').slice(0, 64)

describeIntegration('hybrid presence — passive game rooms + non-game heartbeat (local)', () => {
  let service: SupabaseClient
  let anon: SupabaseClient
  const cleanups: (() => Promise<unknown>)[] = []
  const gameCodes: string[] = []
  /** Every request a test tab has in flight — awaited before the suite ends, so
   * nothing from this file can write while another test file is measuring. */
  const inFlight = new Set<Promise<unknown>>()

  beforeAll(() => {
    service = createClient(url, serviceKey, { auth: { persistSession: false } })
    anon = createClient(url, anonKey, { auth: { persistSession: false } })
  })
  afterAll(async () => {
    await Promise.all(cleanups.map((f) => f()))
    while (inFlight.size) await Promise.allSettled([...inFlight])
    if (gameCodes.length) await service.from('games').delete().in('code', gameCodes)
    await service.from('analytics_settings').update({ daily_beat_cap: 8000, paused: false }).eq('id', true)
  })

  async function newGame() {
    const { data, error } = await anon.rpc('create_game', { p_words: TYPES.map((_, i) => `w${i}`), p_types: TYPES })
    if (error) throw error
    gameCodes.push(data.code)
    const { data: g } = await service.from('games').select('id, code').eq('code', data.code).single()
    return g!
  }

  /** A browser tab: the real controller + (while on a game page) GameBoard's real channel. */
  function browserTab(opts: { intervalMs?: number; returnDelayMs?: number; server?: SupabaseClient } = {}) {
    const tabId = crypto.randomUUID()
    const ip = bucket()
    const sent: PresencePayload[] = []
    const transport = {
      send: (p: PresencePayload) => {
        sent.push(p)
        const req = handleHeartbeat({ service: opts.server ?? service, rawBody: JSON.stringify(p), ipBucket: ip }).then((r) => r.status)
        inFlight.add(req)
        void req.finally(() => inFlight.delete(req))
        return req
      },
      beacon: (p: PresencePayload) => { void transport.send(p) },
    }
    const controller: PresenceController = createPresenceController({
      tabId, transport, initiallyVisible: true, intervalMs: opts.intervalMs ?? 2_000, returnDelayMs: opts.returnDelayMs,
    })
    let rt: { client: SupabaseClient; channel: RealtimeChannel } | null = null
    const tab = {
      tabId, sent, controller,
      async goto(path: string) {
        const game = /^\/game\/([A-Z0-9]+)$/.exec(path)
        if (rt && !game) { await rt.client.removeChannel(rt.channel); rt = null } // GameBoard unmount
        controller.setPath(path)
        if (game) {
          const { data: g } = await service.from('games').select('id').eq('code', game[1]).single()
          const client = createClient(url, anonKey, { auth: { persistSession: false } })
          const channel = client.channel(`game:${g!.id}`)
            .on('broadcast', { event: 'new_game' }, () => {})
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'cards', filter: `game_id=eq.${g!.id}` }, () => {})
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'games', filter: `id=eq.${g!.id}` }, () => {})
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'clues', filter: `game_id=eq.${g!.id}` }, () => {})
          await new Promise<void>((res) => channel.subscribe((s) => { if (s === 'SUBSCRIBED') res() }))
          rt = { client, channel }
        }
      },
      async close() {
        controller.pageHide()
        controller.setPath('/admin/closed') // a closed tab: no timers may survive it
        if (rt) await rt.client.removeChannel(rt.channel)
        rt = null
      },
    }
    cleanups.push(() => tab.close())
    return tab
  }

  /** Is this tab counted by the heartbeat right now (online row, not left)? */
  async function countedByHeartbeat(tabId: string): Promise<boolean> {
    const { data } = await service.from('analytics_presence').select('last_seen, left_at').eq('tab_id', tabId).maybeSingle()
    return !!data && data.left_at === null && Date.parse(data.last_seen) > Date.now() - 210_000
  }
  async function gameTabs(code: string): Promise<number> {
    const r = await getRoomsSnapshot(service)
    if (r.state !== 'ok' || !r.data.occupancy) throw new Error('rooms unavailable')
    return r.data.occupancy.rooms.find((x) => x.code === code)?.tabs ?? 0
  }

  it('home → game → home: the tab is counted by at most one mechanism at a time (sampled every 250 ms)', async () => {
    const g = await newGame()
    const tab = browserTab({ intervalMs: 2_000 }) // real 15 s return delay
    await tab.goto('/')
    await sleep(1_000)
    expect(await countedByHeartbeat(tab.tabId)).toBe(true)

    const samples: { hb: boolean; game: number }[] = []
    const sample = async (ms: number) => {
      const end = Date.now() + ms
      while (Date.now() < end) { samples.push({ hb: await countedByHeartbeat(tab.tabId), game: await gameTabs(g.code) }); await sleep(250) }
    }
    await tab.goto(`/game/${g.code}`) // leave is sent, then the GameBoard channel joins
    await sample(6_000)
    expect(samples.at(-1)).toEqual({ hb: false, game: 1 })
    const sentOnGame = tab.sent.length

    await tab.goto('/') // channel removed; first home beat waits 15 s
    await sample(25_000)
    expect(samples.at(-1)).toEqual({ hb: true, game: 0 })

    const both = samples.filter((s) => s.hb && s.game > 0).length
    console.log(`[measured] samples counted twice: ${both} of ${samples.length}`)
    expect(both).toBe(0)
    // On the game page the controller sent exactly one leave and nothing else.
    expect(tab.sent.slice(0, sentOnGame).filter((p) => p.leave)).toHaveLength(1)
    expect(tab.sent.every((p) => p.page !== 'game')).toBe(true)
  }, 60_000)

  it('zero analytics traffic from a game page: a tab that only plays sends nothing for its whole stay', async () => {
    const g = await newGame()
    const tab = browserTab({ intervalMs: 500 })
    await tab.goto(`/game/${g.code}`)
    tab.controller.setVisible(false); tab.controller.setVisible(true); tab.controller.online(); tab.controller.pageShow()
    await sleep(5_000)
    expect(tab.sent).toEqual([])
    expect(await gameTabs(g.code)).toBe(1)
    expect(await countedByHeartbeat(tab.tabId)).toBe(false)
  }, 30_000)

  it('combined dashboard: total = passive game tabs + non-game heartbeat tabs; refresh adds no tab', async () => {
    const g = await newGame()
    const read = async () => buildActivity(await getRoomsSnapshot(service), await getLiveSnapshot(service), true)
    const before = await read()
    const homeTabs = [browserTab(), browserTab()]
    const gameTab = browserTab()
    await Promise.all(homeTabs.map((t) => t.goto('/how-to-play')))
    await gameTab.goto(`/game/${g.code}`)
    await sleep(1_500)
    const after = await read()
    const n = (m: { kind: string; n?: number }) => (m.kind === 'value' ? m.n! : NaN)
    expect(n(after.nonGameTabs) - n(before.nonGameTabs)).toBe(2)
    expect(n(after.gameTabs) - n(before.gameTabs)).toBe(1)
    expect(n(after.totalTabs)).toBe(n(after.nonGameTabs) + n(after.gameTabs))
    // Refresh = this page load ends (pagehide leave) and a new one starts with a new in-memory id.
    await homeTabs[0].close()
    const reloaded = browserTab()
    await reloaded.goto('/how-to-play')
    await sleep(1_500)
    expect(n((await read()).nonGameTabs)).toBe(n(after.nonGameTabs))
  }, 30_000)

  it('budget exhausted: the non-game beacon stops for its page load; game rooms keep being counted', async () => {
    const g = await newGame()
    const used = (await getLiveSnapshot(service))
    if (used.state !== 'ok') throw new Error('dashboard')
    await service.from('analytics_settings').update({ daily_beat_cap: used.data.beats_today }).eq('id', true)
    try {
      const home = browserTab({ intervalMs: 300 })
      const player = browserTab()
      await home.goto('/')
      await player.goto(`/game/${g.code}`)
      await sleep(3_000)
      expect(home.sent).toHaveLength(1) // one 429 → stopped
      expect(home.controller.disabled).toBe(true)
      expect(await gameTabs(g.code)).toBe(1)
      const view = buildActivity(await getRoomsSnapshot(service), await getLiveSnapshot(service), true)
      // Over-budget answers are still counted (012 counts every request), so the
      // dashboard shows the budget as reached; other tabs may add a few more.
      expect(view.budget!.beatsToday).toBeGreaterThanOrEqual(view.budget!.cap)
    } finally {
      await service.from('analytics_settings').update({ daily_beat_cap: 8000 }).eq('id', true)
    }
  }, 30_000)

  it('database outage on the heartbeat path: backs off (no retry storm), never touches gameplay', async () => {
    const g = await newGame()
    const deadDb = createClient('http://127.0.0.1:9', serviceKey, { auth: { persistSession: false } })
    const home = browserTab({ intervalMs: 500, server: deadDb })
    const player = browserTab()
    await home.goto('/')
    await player.goto(`/game/${g.code}`)
    await sleep(8_000)
    // 500 ms interval with doubling backoff: ≤ 1 + log2-ish attempts in 8 s, not 16.
    expect(home.sent.length).toBeLessThanOrEqual(5)
    expect(home.controller.disabled).toBe(false)
    expect(await gameTabs(g.code)).toBe(1)
    // Gameplay writes are unaffected.
    const { data: card } = await anon.from('cards').select('id').eq('game_id', (await service.from('games').select('id').eq('code', g.code).single()).data!.id).limit(1).single()
    const r = await anon.from('cards').update({ revealed: true }, { count: 'exact' }).eq('id', card!.id)
    expect(r.error).toBeNull()
    expect(r.count).toBe(1)
  }, 40_000)
})
