import type { SupabaseClient } from '@supabase/supabase-js'
import type { GameStatus, Team } from '@/types/game'

/**
 * Passive live room occupancy for /admin/live, read with the service role
 * through admin_live_rooms() (migration 013). It is derived from the Realtime
 * channel every open game page already holds for gameplay — players send
 * nothing extra and nothing is written. The numbers count connected GAME TABS
 * (not people, not visitors outside game rooms) and are estimates: a closed
 * tab is still counted for ~10-15 s, a suspended one up to ~70 s, and a tab
 * that is reconnecting can be counted twice for a few seconds.
 */

export interface OccupiedRoom {
  code: string
  status: GameStatus
  current_team: Team
  red_remaining: number
  blue_remaining: number
  winner: Team | null
  tabs: number
  connected_since: string
}

export interface Occupancy {
  connected_tabs: number
  occupied_rooms: number
  occupied_rooms_in_progress: number
  /** false = bindings didn't line up (transient/partial state or a changed client) → treat as rough. */
  consistent: boolean
  unmatched_bindings: number
  rooms: OccupiedRoom[]
}

export interface GamesCreated { today: number; d7: number; d30: number; total: number }

export interface RoomsSnapshot {
  generated_at: string
  /** null when Supabase's internal Realtime table couldn't be read (see occupancy_error). */
  occupancy: Occupancy | null
  occupancy_error: string | null
  games_created: GamesCreated
}

export type RoomsResult =
  | { state: 'ok'; data: RoomsSnapshot }
  /** Migration 013 isn't applied in this environment. */
  | { state: 'unavailable' }
  /** Query failed or returned something unexpected — shown as an error, never as zeros. */
  | { state: 'error' }

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const isTeam = (v: unknown): v is Team => v === 'red' || v === 'blue'
const isStatus = (v: unknown): v is GameStatus => v === 'waiting' || v === 'active' || v === 'finished'
const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v))

function parseOccupancy(raw: unknown): Occupancy | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  for (const f of ['connected_tabs', 'occupied_rooms', 'occupied_rooms_in_progress', 'unmatched_bindings'] as const) {
    if (!isCount(r[f])) return null
  }
  if (typeof r.consistent !== 'boolean' || !Array.isArray(r.rooms)) return null
  const rooms: OccupiedRoom[] = []
  for (const x of r.rooms) {
    if (typeof x !== 'object' || x === null) return null
    const o = x as Record<string, unknown>
    if (typeof o.code !== 'string' || !isStatus(o.status) || !isTeam(o.current_team)
      || !isCount(o.red_remaining) || !isCount(o.blue_remaining) || !(o.winner === null || isTeam(o.winner))
      || !isCount(o.tabs) || !isTime(o.connected_since)) return null
    rooms.push({
      code: o.code, status: o.status, current_team: o.current_team, red_remaining: o.red_remaining,
      blue_remaining: o.blue_remaining, winner: o.winner, tabs: o.tabs, connected_since: o.connected_since,
    })
  }
  return {
    connected_tabs: r.connected_tabs as number,
    occupied_rooms: r.occupied_rooms as number,
    occupied_rooms_in_progress: r.occupied_rooms_in_progress as number,
    consistent: r.consistent,
    unmatched_bindings: r.unmatched_bindings as number,
    rooms,
  }
}

/** Defensive shape check of the function's JSON (never trust it blindly). */
export function parseRoomsSnapshot(raw: unknown): RoomsSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (!isTime(r.generated_at)) return null
  const gc = r.games_created as Record<string, unknown> | null
  if (typeof gc !== 'object' || gc === null || !isCount(gc.today) || !isCount(gc.d7) || !isCount(gc.d30) || !isCount(gc.total)) return null
  if (r.occupancy_error !== null && typeof r.occupancy_error !== 'string') return null
  let occupancy: Occupancy | null = null
  let occupancyError = r.occupancy_error as string | null
  if (r.occupancy !== null) {
    occupancy = parseOccupancy(r.occupancy)
    // A malformed occupancy block hides only the live part, not the history.
    if (!occupancy) occupancyError = occupancyError ?? 'shape'
  } else if (occupancyError === null) {
    occupancyError = 'missing'
  }
  return {
    generated_at: r.generated_at,
    occupancy,
    occupancy_error: occupancyError,
    games_created: { today: gc.today, d7: gc.d7, d30: gc.d30, total: gc.total },
  }
}

/** Server-side only (service role). Never throws: failures become an error state for the dashboard. */
export async function getRoomsSnapshot(service: SupabaseClient, timeoutMs = 8_000): Promise<RoomsResult> {
  try {
    const { data, error } = await service.rpc('admin_live_rooms').abortSignal(AbortSignal.timeout(timeoutMs))
    if (error) {
      // PGRST202 / 42883: function not found (migration 013 not applied here).
      if (error.code === 'PGRST202' || error.code === '42883') return { state: 'unavailable' }
      console.error('[admin] live rooms query failed', error.code)
      return { state: 'error' }
    }
    const parsed = parseRoomsSnapshot(data)
    if (!parsed) {
      console.error('[admin] live rooms returned an unexpected shape')
      return { state: 'error' }
    }
    if (parsed.occupancy_error) console.error('[admin] live occupancy unavailable', parsed.occupancy_error)
    return { state: 'ok', data: parsed }
  } catch (e) {
    console.error('[admin] live rooms query threw', e instanceof Error ? e.name : 'unknown')
    return { state: 'error' }
  }
}
