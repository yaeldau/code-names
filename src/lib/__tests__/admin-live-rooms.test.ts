import { describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getRoomsSnapshot, parseRoomsSnapshot } from '@/lib/admin/rooms'
import { IDLE_PAUSE_MS, refreshTickAction } from '@/lib/admin/refresh'

const room = { code: 'ABC123', status: 'active', current_team: 'red', red_remaining: 9, blue_remaining: 8, winner: null, tabs: 2, connected_since: '2026-11-29T08:00:00Z' }
const valid = {
  generated_at: '2026-11-29T08:00:05Z',
  occupancy: { connected_tabs: 2, occupied_rooms: 1, occupied_rooms_in_progress: 1, consistent: true, unmatched_bindings: 0, rooms: [room] },
  occupancy_error: null,
  games_created: { today: 3, d7: 20, d30: 80, total: 5000 },
}

/** Minimal stand-in for supabase-js: rpc(...).abortSignal(...) resolves to { data, error }. */
function fakeClient(result: { data?: unknown; error?: { code: string } | null } | Error): SupabaseClient {
  return {
    rpc: vi.fn(() => ({
      abortSignal: () => (result instanceof Error ? Promise.reject(result) : Promise.resolve({ data: result.data ?? null, error: result.error ?? null })),
    })),
  } as unknown as SupabaseClient
}

describe('parseRoomsSnapshot', () => {
  it('accepts a valid snapshot', () => {
    expect(parseRoomsSnapshot(valid)).toEqual(valid)
  })

  it('empty occupancy is a valid zero, not an error', () => {
    const s = parseRoomsSnapshot({ ...valid, occupancy: { ...valid.occupancy, connected_tabs: 0, occupied_rooms: 0, occupied_rooms_in_progress: 0, rooms: [] } })
    expect(s?.occupancy?.connected_tabs).toBe(0)
    expect(s?.occupancy_error).toBeNull()
  })

  it('internal-schema failure: occupancy null with its SQLSTATE, history kept', () => {
    const s = parseRoomsSnapshot({ ...valid, occupancy: null, occupancy_error: '42703' })
    expect(s?.occupancy).toBeNull()
    expect(s?.occupancy_error).toBe('42703')
    expect(s?.games_created.total).toBe(5000)
  })

  it('malformed occupancy hides only the live part (never shown as zeros)', () => {
    for (const bad of [
      { ...valid.occupancy, connected_tabs: -1 },
      { ...valid.occupancy, connected_tabs: '2' },
      { ...valid.occupancy, rooms: [{ ...room, tabs: 1.5 }] },
      { ...valid.occupancy, rooms: [{ ...room, status: 'hacked' }] },
      { ...valid.occupancy, rooms: [{ ...room, connected_since: 'yesterday' }] },
      { ...valid.occupancy, consistent: 'yes' },
    ]) {
      const s = parseRoomsSnapshot({ ...valid, occupancy: bad })
      expect(s?.occupancy).toBeNull()
      expect(s?.occupancy_error).toBe('shape')
      expect(s?.games_created.today).toBe(3)
    }
  })

  it('occupancy missing without an error is still flagged', () => {
    expect(parseRoomsSnapshot({ ...valid, occupancy: null })?.occupancy_error).toBe('missing')
  })

  it('rejects broken top-level shapes', () => {
    for (const bad of [null, 'x', {}, { ...valid, generated_at: 'nope' }, { ...valid, games_created: null },
      { ...valid, games_created: { ...valid.games_created, d7: null } }, { ...valid, occupancy_error: 5 }]) {
      expect(parseRoomsSnapshot(bad)).toBeNull()
    }
  })

  it('drops unexpected extra fields from rooms', () => {
    const s = parseRoomsSnapshot({ ...valid, occupancy: { ...valid.occupancy, rooms: [{ ...room, spymaster_token: 'x', game_id: 'y' }] } })
    expect(Object.keys(s!.occupancy!.rooms[0]).sort()).toEqual(Object.keys(room).sort())
  })
})

describe('getRoomsSnapshot — database errors never become numbers', () => {
  it('ok', async () => {
    expect(await getRoomsSnapshot(fakeClient({ data: valid }))).toEqual({ state: 'ok', data: valid })
  })
  it('function missing (013 not applied) → unavailable', async () => {
    for (const code of ['PGRST202', '42883']) expect(await getRoomsSnapshot(fakeClient({ error: { code } }))).toEqual({ state: 'unavailable' })
  })
  it('permission / other DB errors → error', async () => {
    for (const code of ['42501', '57014', '08006', 'PGRST301']) expect(await getRoomsSnapshot(fakeClient({ error: { code } }))).toEqual({ state: 'error' })
  })
  it('network failure or timeout (thrown) → error', async () => {
    expect(await getRoomsSnapshot(fakeClient(new Error('fetch failed')))).toEqual({ state: 'error' })
    const err = new Error('aborted'); err.name = 'AbortError'
    expect(await getRoomsSnapshot(fakeClient(err))).toEqual({ state: 'error' })
  })
  it('unexpected shape → error', async () => {
    expect(await getRoomsSnapshot(fakeClient({ data: { hello: 1 } }))).toEqual({ state: 'error' })
  })
})

describe('dashboard auto-refresh and inactivity protection', () => {
  const now = 10_000_000
  it('refreshes while visible and recently used', () => {
    expect(refreshTickAction({ visible: true, idle: false, lastActivityMs: now - 60_000, nowMs: now })).toBe('refresh')
  })
  it('hidden tab → no server request', () => {
    expect(refreshTickAction({ visible: false, idle: false, lastActivityMs: now, nowMs: now })).toBe('skip')
  })
  it('after 15 minutes without interaction → pauses itself', () => {
    expect(refreshTickAction({ visible: true, idle: false, lastActivityMs: now - IDLE_PAUSE_MS - 1, nowMs: now })).toBe('go-idle')
    expect(refreshTickAction({ visible: true, idle: true, lastActivityMs: now - IDLE_PAUSE_MS - 1, nowMs: now })).toBe('skip')
  })
  it('exactly at the limit still refreshes', () => {
    expect(refreshTickAction({ visible: true, idle: false, lastActivityMs: now - IDLE_PAUSE_MS, nowMs: now })).toBe('refresh')
  })
})

describe('no player-side involvement', () => {
  // The occupancy query is reachable only from the server-side admin page.
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((f) => {
      const p = path.join(dir, f)
      return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) && !p.includes('__tests__') ? [p] : []
    })
  }
  const src = path.resolve(__dirname, '../..')
  it('admin_live_rooms is called only by the admin data layer', () => {
    const users = files(src).filter((f) => /rpc\(\s*['"]admin_live_rooms/.test(readFileSync(f, 'utf8')))
    expect(users.map((f) => path.relative(src, f))).toEqual([path.join('lib', 'admin', 'rooms.ts')])
  })
  it('the rooms data layer is imported only by the admin live page', () => {
    const users = files(src).filter((f) => /from '@\/lib\/admin\/rooms'/.test(readFileSync(f, 'utf8')))
    expect(users.map((f) => path.relative(src, f))).toEqual([path.join('app', 'admin', 'live', 'page.tsx')])
  })
})

describe('combined dashboard view (hybrid): unavailable is never zero, game tabs are never the site total', () => {
  // Imported lazily to keep this block self-contained.
  const roomsOk = { state: 'ok' as const, data: parseRoomsSnapshot(valid)! }
  const hb = {
    generated_at: '2026-11-29T08:00:04Z', online_seconds: 210, tabs_online: 5, visible_tabs_online: 3, tabs_in_games: 0,
    occupied_rooms: 0, occupied_rooms_in_progress: 0, visits_today: 7, visits_7d: 30, visits_30d: 90, visits_total: 400,
    room_entries_today: 0, room_entries_7d: 0, room_entries_30d: 0, games_created_today: 3, games_created_7d: 20,
    games_created_30d: 80, tracking_since: '2026-12-01', beats_today: 120, daily_beat_cap: 8000, paused: false, rooms: [],
  }
  const hbOk = { state: 'ok' as const, data: hb }

  it('heartbeat OFF (default): non-game metrics and the site total are "not measured"; game metrics shown', async () => {
    const { buildActivity, metricText } = await import('@/lib/admin/activity')
    const a = buildActivity(roomsOk, null, false)
    expect(a.gameTabs).toEqual({ kind: 'value', n: 2, approx: true })
    expect(a.occupiedRooms).toEqual({ kind: 'value', n: 1, approx: false })
    expect(a.roomsInProgress).toEqual({ kind: 'value', n: 1, approx: false })
    for (const m of [a.totalTabs, a.nonGameTabs, a.nonGameVisibleTabs, a.nonGamePageLoads.today, a.nonGamePageLoads.total]) {
      expect(m).toEqual({ kind: 'off' })
      expect(metricText(m)).toBe('לא נמדד')
    }
    expect(a.gamesCreated.total).toEqual({ kind: 'value', n: 5000, approx: false })
    expect(a.budget).toBeNull()
    expect(a.errors).toEqual([])
  })

  it('heartbeat ON and both sources healthy: total = game tabs + non-game tabs, all marked estimates', async () => {
    const { buildActivity, metricText } = await import('@/lib/admin/activity')
    const a = buildActivity(roomsOk, hbOk, true)
    expect(a.totalTabs).toEqual({ kind: 'value', n: 7, approx: true })
    expect(metricText(a.totalTabs)).toBe('≈ 7')
    expect(a.nonGameTabs).toEqual({ kind: 'value', n: 5, approx: true })
    expect(a.nonGameVisibleTabs).toEqual({ kind: 'value', n: 3, approx: true })
    expect(a.nonGamePageLoads).toEqual({
      today: { kind: 'value', n: 7, approx: false }, d7: { kind: 'value', n: 30, approx: false },
      d30: { kind: 'value', n: 90, approx: false }, total: { kind: 'value', n: 400, approx: false },
    })
    expect(a.budget).toEqual({ beatsToday: 120, cap: 8000, paused: false })
  })

  it('heartbeat ON but 012 missing / failing: non-game metrics and total are "unavailable", never 0', async () => {
    const { buildActivity } = await import('@/lib/admin/activity')
    for (const res of [{ state: 'unavailable' as const }, { state: 'error' as const }]) {
      const a = buildActivity(roomsOk, res, true)
      expect(a.totalTabs).toEqual({ kind: 'unavailable' })
      expect(a.nonGameTabs).toEqual({ kind: 'unavailable' })
      expect(a.nonGamePageLoads.today).toEqual({ kind: 'unavailable' })
      expect(a.gameTabs.kind).toBe('value')
      expect(a.errors.includes('heartbeat')).toBe(res.state === 'error')
    }
  })

  it('passive source failing: game metrics and total unavailable even if the heartbeat works', async () => {
    const { buildActivity } = await import('@/lib/admin/activity')
    const liveBroken = { state: 'ok' as const, data: { ...roomsOk.data, occupancy: null, occupancy_error: '42703' } }
    for (const [rooms, err] of [[{ state: 'error' as const }, 'rooms'], [{ state: 'unavailable' as const }, null], [liveBroken, 'rooms-live']] as const) {
      const a = buildActivity(rooms, hbOk, true)
      expect(a.totalTabs).toEqual({ kind: 'unavailable' })
      expect(a.gameTabs).toEqual({ kind: 'unavailable' })
      expect(a.occupiedRooms).toEqual({ kind: 'unavailable' })
      expect(a.nonGameTabs).toEqual({ kind: 'value', n: 5, approx: true })
      expect(a.rooms).toBeNull()
      if (err) expect(a.errors).toContain(err)
    }
    // Games-created comes from the passive function too: unavailable, not zero, when it's missing.
    expect(buildActivity({ state: 'error' }, hbOk, true).gamesCreated.today).toEqual({ kind: 'unavailable' })
  })

  it('heartbeat OFF ignores any heartbeat result (never queried, never shown)', async () => {
    const { buildActivity } = await import('@/lib/admin/activity')
    const a = buildActivity(roomsOk, hbOk, false)
    expect(a.nonGameTabs).toEqual({ kind: 'off' })
    expect(a.totalTabs).toEqual({ kind: 'off' })
  })
})
