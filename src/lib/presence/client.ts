import { classifyPath, HEARTBEAT_INTERVAL_MS, RETURN_FROM_GAME_DELAY_MS, type PresencePayload } from './shared'

/**
 * Browser-side heartbeat scheduler (D1/E1, hybrid). Framework-free and
 * time-injectable so the scheduling rules are unit-testable. The tab id is held
 * in memory only — never in a cookie or any browser storage. Rules:
 *
 * - Only NON-GAME pages report. Game pages are counted passively from their
 *   Realtime connection, so on a game page this sends nothing and runs no timer.
 * - Non-game page: one beat on arrival (coalesced), then every
 *   HEARTBEAT_INTERVAL_MS while the tab is visible.
 * - Non-game → game: timer stopped, one `leave` (only if this tab has reported),
 *   so the tab isn't counted by both mechanisms.
 * - Game → non-game: the first beat waits RETURN_FROM_GAME_DELAY_MS (the game's
 *   Realtime subscription is still counted for a few seconds). The delay is a
 *   "not before" time, so visibility / online / bfcache events can't bypass it,
 *   and returning to a game cancels the pending beat.
 * - Tab hidden → one final beat marked invisible, then the timer stops.
 * - Tab visible again / back online → immediate beat (subject to the delay).
 * - pagehide → best-effort `leave` (sendBeacon); expiry is the real mechanism.
 * - The server answering 400/404/413/429 stops all beats for this page load;
 *   5xx / network errors back off exponentially (90 s, 90 s, 180 s … capped at
 *   10 min) — never a fast retry loop.
 * - Admin pages never report.
 */

export interface PresenceTransport {
  /** Returns the HTTP status, or 0 on a network failure. Must not throw. */
  send: (payload: PresencePayload) => Promise<number>
  /** Fire-and-forget during unload. */
  beacon: (payload: PresencePayload) => void
}

export interface PresenceClock {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (id: unknown) => void
  now: () => number
}

export interface PresenceController {
  setPath: (pathname: string) => void
  setVisible: (visible: boolean) => void
  online: () => void
  pageHide: () => void
  /** Page restored from the back/forward cache. */
  pageShow: () => void
  readonly disabled: boolean
}

const COALESCE_MS = 250
// Permanent answers stop this page load's beacon; anything else that isn't a
// success (5xx, network error) is transient and backs off exponentially.
const STOP_STATUSES = new Set([400, 401, 403, 404, 410, 413, 429])
export const MAX_BACKOFF_MS = 10 * 60_000

type Kind = 'report' | 'game' | 'silent' // silent = admin / no path yet

export function createPresenceController(opts: {
  tabId: string
  transport: PresenceTransport
  clock?: PresenceClock
  intervalMs?: number
  returnDelayMs?: number
  initiallyVisible: boolean
}): PresenceController {
  const clock: PresenceClock = opts.clock ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  }
  const intervalMs = opts.intervalMs ?? HEARTBEAT_INTERVAL_MS
  const returnDelayMs = opts.returnDelayMs ?? RETURN_FROM_GAME_DELAY_MS

  let path: string | null = null
  let kind: Kind = 'silent'
  let visible = opts.initiallyVisible
  let timer: unknown = null
  let disabled = false
  let inFlight = false
  let pendingAfterFlight = false
  let failures = 0
  /** The server may hold a live row for this tab (a beat was sent since the last leave). */
  let reported = false
  /** No beat before this time (set when the tab returns from a game page). */
  let notBefore = 0

  const kindOf = (p: string): Kind => {
    const c = classifyPath(p)
    if (!c) return 'silent'
    return c.page === 'game' ? 'game' : 'report'
  }

  function payload(extra: Partial<PresencePayload> = {}): PresencePayload | null {
    if (path === null || kind !== 'report') return null
    const c = classifyPath(path)
    if (!c || c.page === 'game') return null
    return { tabId: opts.tabId, page: c.page, gameCode: null, visible, ...extra }
  }

  function clear() {
    if (timer !== null) clock.clearTimeout(timer)
    timer = null
  }

  function schedule(ms: number) {
    clear()
    if (disabled || kind !== 'report') return
    const wait = Math.max(ms, notBefore - clock.now())
    timer = clock.setTimeout(() => { timer = null; void beat() }, wait)
  }

  async function beat() {
    if (disabled) return
    const p = payload() // re-checked at fire time: never beats from a game page
    if (!p) { clear(); return }
    if (inFlight) { pendingAfterFlight = true; return }
    inFlight = true
    reported = true
    const status = await opts.transport.send(p)
    inFlight = false
    if (STOP_STATUSES.has(status)) {
      disabled = true
      clear()
      return
    }
    failures = status >= 200 && status < 300 ? 0 : failures + 1
    if (kind !== 'report') { pendingAfterFlight = false; return } // moved to a game meanwhile
    if (pendingAfterFlight && failures === 0) {
      pendingAfterFlight = false
      schedule(0)
      return
    }
    pendingAfterFlight = false
    // Success: regular cadence. Transient failure: back off (no immediate retry).
    // The first retry stays at the normal interval, so one lost beat never takes
    // the tab offline (90 + 90 s < 210 s threshold); repeated failures double it.
    if (visible) schedule(Math.min(intervalMs * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS))
  }

  /** Stop reporting from this tab (entering a game / admin page). */
  function stopAndLeave(leavePayload: PresencePayload | null) {
    clear()
    pendingAfterFlight = false
    if (reported && !disabled && leavePayload) {
      reported = false
      void opts.transport.send({ ...leavePayload, leave: true }) // result irrelevant: expiry is the fallback
    }
  }

  return {
    setPath(pathname) {
      if (pathname === path) return
      const before = payload()
      const prevKind = kind
      path = pathname
      kind = kindOf(pathname)
      if (kind !== 'report') { stopAndLeave(before); return }
      if (prevKind === 'game') notBefore = clock.now() + returnDelayMs
      schedule(COALESCE_MS)
    },
    setVisible(v) {
      if (v === visible) return
      visible = v
      if (kind !== 'report') return
      if (!v) {
        clear()
        if (reported) void beat() // one beat marked invisible; no timer while hidden
      } else {
        schedule(0)
      }
    },
    online() {
      if (visible && kind === 'report') schedule(0)
    },
    pageHide() {
      clear()
      const p = payload({ leave: true })
      if (p && reported && !disabled) { reported = false; opts.transport.beacon(p) }
    },
    pageShow() {
      if (visible && kind === 'report') schedule(0)
    },
    get disabled() { return disabled },
  }
}
