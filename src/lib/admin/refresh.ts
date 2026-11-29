/** Dashboard auto-refresh stops after this long without any interaction with the page. */
export const IDLE_PAUSE_MS = 15 * 60_000

/**
 * What a refresh tick of the admin dashboard should do. Hidden tab or already
 * idle → nothing (no server request); no interaction for IDLE_PAUSE_MS → go
 * idle; otherwise refresh.
 */
export function refreshTickAction(s: { visible: boolean; idle: boolean; lastActivityMs: number; nowMs: number }): 'skip' | 'go-idle' | 'refresh' {
  if (!s.visible || s.idle) return 'skip'
  if (s.nowMs - s.lastActivityMs > IDLE_PAUSE_MS) return 'go-idle'
  return 'refresh'
}
