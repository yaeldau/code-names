import type { LiveResult } from './live'
import type { OccupiedRoom, RoomsResult } from './rooms'

/**
 * Combines the two sources of /admin/live into what the dashboard shows:
 * - game rooms: passive, from the gameplay Realtime connections (rooms.ts);
 * - non-game pages: the heartbeat (live.ts), only when its flag is on.
 * Every metric carries its availability, so a source that is off, missing or
 * failing is shown as "not measured" / "unavailable" — never as zero — and the
 * game-tab count is never presented as the whole site's total.
 */

export type Metric =
  | { kind: 'value'; n: number; approx: boolean }
  /** Not collected by design (heartbeat switched off). */
  | { kind: 'off' }
  /** Should be collected, but the source isn't installed / readable here. */
  | { kind: 'unavailable' }

export interface Range { today: Metric; d7: Metric; d30: Metric; total: Metric }

export interface ActivityView {
  generatedAt: string | null
  totalTabs: Metric
  nonGameTabs: Metric
  nonGameVisibleTabs: Metric
  gameTabs: Metric
  occupiedRooms: Metric
  roomsInProgress: Metric
  rooms: OccupiedRoom[] | null
  /** Passive bindings looked partial/unexpected: numbers rougher than usual. */
  roomsRough: boolean
  nonGamePageLoads: Range
  gamesCreated: Range
  trackingSince: string | null
  budget: { beatsToday: number; cap: number; paused: boolean } | null
  /** Hard failures to surface as alerts (never hidden behind numbers). */
  errors: ('rooms' | 'rooms-live' | 'heartbeat')[]
  heartbeatEnabled: boolean
}

const v = (n: number, approx = false): Metric => ({ kind: 'value', n, approx })
const OFF: Metric = { kind: 'off' }
const NA: Metric = { kind: 'unavailable' }
const range = (m: Metric): Range => ({ today: m, d7: m, d30: m, total: m })

export function buildActivity(rooms: RoomsResult, heartbeat: LiveResult | null, heartbeatEnabled: boolean): ActivityView {
  const errors: ActivityView['errors'] = []
  const occ = rooms.state === 'ok' ? rooms.data.occupancy : null
  if (rooms.state === 'error') errors.push('rooms')
  if (rooms.state === 'ok' && !occ) errors.push('rooms-live')

  const hb = heartbeatEnabled && heartbeat?.state === 'ok' ? heartbeat.data : null
  if (heartbeatEnabled && heartbeat?.state === 'error') errors.push('heartbeat')
  const hbMissing: Metric = heartbeatEnabled ? NA : OFF

  // Heartbeat rows never come from game pages (server rejects them); subtracting
  // tabs_in_games only guards against legacy rows.
  const nonGame = hb ? Math.max(0, hb.tabs_online - hb.tabs_in_games) : null
  const nonGameVisible = hb ? Math.max(0, hb.visible_tabs_online - hb.rooms.reduce((s, r) => s + r.visible_tabs, 0)) : null

  const gc = rooms.state === 'ok' ? rooms.data.games_created : null
  return {
    generatedAt: rooms.state === 'ok' ? rooms.data.generated_at : hb?.generated_at ?? null,
    // A total needs both sources; with the heartbeat off it is "not measured".
    totalTabs: occ && nonGame !== null ? v(occ.connected_tabs + nonGame, true) : hbMissing,
    nonGameTabs: nonGame !== null ? v(nonGame, true) : hbMissing,
    nonGameVisibleTabs: nonGameVisible !== null ? v(nonGameVisible, true) : hbMissing,
    gameTabs: occ ? v(occ.connected_tabs, true) : NA,
    occupiedRooms: occ ? v(occ.occupied_rooms) : NA,
    roomsInProgress: occ ? v(occ.occupied_rooms_in_progress) : NA,
    rooms: occ ? occ.rooms : null,
    roomsRough: occ ? !occ.consistent || occ.unmatched_bindings > 0 : false,
    nonGamePageLoads: hb
      ? { today: v(hb.visits_today), d7: v(hb.visits_7d), d30: v(hb.visits_30d), total: v(hb.visits_total) }
      : range(hbMissing),
    gamesCreated: gc ? { today: v(gc.today), d7: v(gc.d7), d30: v(gc.d30), total: v(gc.total) } : range(NA),
    trackingSince: hb?.tracking_since ?? null,
    budget: hb ? { beatsToday: hb.beats_today, cap: hb.daily_beat_cap, paused: hb.paused } : null,
    errors,
    heartbeatEnabled,
  }
}

/** Display text for a metric (Hebrew). */
export function metricText(m: Metric): string {
  if (m.kind === 'off') return 'לא נמדד'
  if (m.kind === 'unavailable') return 'לא זמין'
  return m.approx ? `≈ ${m.n}` : String(m.n)
}
