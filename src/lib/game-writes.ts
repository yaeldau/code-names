import type { SupabaseClient } from '@supabase/supabase-js'
import type { Card, Game, Team } from '@/types/game'

/**
 * The two direct gameplay writes GameBoard makes, with explicit save
 * detection. Same requests as before plus `count: 'exact'`.
 *
 * Verified against supabase-js 2.108 + PostgREST 14 (local Supabase):
 * - success                         → { error: null, count: 1 }
 * - RLS-filtered (finished game)    → { error: null, count: 0 }  ← silent without count
 * - no matching row                 → { error: null, count: 0 }
 * - network failure                 → { error: {...}, count: null, status: 0 } (not thrown)
 * `count: null` alone means "unknown" and is not treated as a failure.
 */

type WriteResult = { error: unknown; count: number | null }

function notSaved(r: WriteResult): boolean {
  return Boolean(r.error) || r.count === 0
}

export interface RevealOutcome {
  /** Both writes landed. */
  saved: boolean
  /** The card write landed — the user's reveal itself was saved. */
  cardSaved: boolean
  /**
   * The games-row write was attempted and did not land (no Realtime echo will
   * come for it). Expected today for every *winning* reveal: RLS 008 rejects
   * `status = 'finished'` from clients (see deriveFinishFromCards).
   */
  gameWriteFailed: boolean
  details: unknown[]
}

export async function saveReveal(
  supabase: SupabaseClient,
  gameId: string,
  cardId: string,
  gameUpdates: Partial<Game>
): Promise<RevealOutcome> {
  const hasGameUpdates = Object.keys(gameUpdates).length > 0
  const ops: PromiseLike<WriteResult>[] = [
    supabase.from('cards').update({ revealed: true }, { count: 'exact' }).eq('id', cardId),
  ]
  if (hasGameUpdates) {
    ops.push(supabase.from('games').update(gameUpdates, { count: 'exact' }).eq('id', gameId))
  }

  try {
    const results = await Promise.all(ops)
    return {
      saved: !results.some(notSaved),
      cardSaved: !notSaved(results[0]),
      gameWriteFailed: hasGameUpdates && notSaved(results[1]),
      details: results.map((r) => r.error ?? { count: r.count }),
    }
  } catch (error) {
    // supabase-js returns network errors rather than throwing; this is a backstop.
    return { saved: false, cardSaved: false, gameWriteFailed: hasGameUpdates, details: [error] }
  }
}

export interface EndTurnOutcome {
  saved: boolean
  details: unknown
}

export async function saveEndTurn(
  supabase: SupabaseClient,
  gameId: string,
  nextTeam: Team
): Promise<EndTurnOutcome> {
  try {
    const result = await supabase
      .from('games')
      .update({ current_team: nextTeam }, { count: 'exact' })
      .eq('id', gameId)
    return { saved: !notSaved(result), details: result.error ?? { count: result.count } }
  } catch (error) {
    return { saved: false, details: error }
  }
}

// ── A4: atomic reveal / end turn (migration 014) ───────────────────────────

/** Authoritative game state returned by the atomic RPCs (never the spymaster token). */
export interface AtomicGameState {
  id: string
  status: Game['status']
  current_team: Team
  red_remaining: number
  blue_remaining: number
  winner: Team | null
  version: number
  turn_number: number
}

export type RevealResult = 'revealed' | 'already_revealed' | 'finalized' | 'not_active' | 'stale_turn' | 'ambiguous_state'
export type EndTurnResult = 'ended' | 'finalized' | 'not_active' | 'stale_turn' | 'ambiguous_state'

export type AtomicOutcome<R extends string, Extra = object> =
  /** The server answered; `result` says what it did (it may have done nothing). */
  | ({ kind: 'done'; result: R; game: AtomicGameState } & Extra)
  /** The RPC doesn't exist here (migration 014 not applied): use the legacy writes. */
  | { kind: 'unavailable' }
  /** No usable answer (network failure even after one retry, or an unexpected error). */
  | { kind: 'failed'; details: unknown }

export type RevealOutcomeAtomic = AtomicOutcome<RevealResult, { card: { id: string; revealed: boolean; type: Card['type'] | null } }>
export type EndTurnOutcomeAtomic = AtomicOutcome<EndTurnResult>

const REVEAL_RESULTS: readonly string[] = ['revealed', 'already_revealed', 'finalized', 'not_active', 'stale_turn', 'ambiguous_state']
const END_TURN_RESULTS: readonly string[] = ['ended', 'finalized', 'not_active', 'stale_turn', 'ambiguous_state']
const isTeam = (v: unknown): v is Team => v === 'red' || v === 'blue'
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0

export function parseAtomicGameState(raw: unknown): AtomicGameState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const g = raw as Record<string, unknown>
  if (typeof g.id !== 'string') return null
  if (g.status !== 'waiting' && g.status !== 'active' && g.status !== 'finished') return null
  if (!isTeam(g.current_team) || !(g.winner === null || isTeam(g.winner))) return null
  if (!isCount(g.red_remaining) || !isCount(g.blue_remaining) || !isCount(g.version) || !isCount(g.turn_number)) return null
  return {
    id: g.id, status: g.status, current_team: g.current_team, red_remaining: g.red_remaining,
    blue_remaining: g.blue_remaining, winner: g.winner, version: g.version, turn_number: g.turn_number,
  }
}

export function parseRevealResponse(raw: unknown): RevealOutcomeAtomic | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.result !== 'string' || !REVEAL_RESULTS.includes(r.result)) return null
  const game = parseAtomicGameState(r.game)
  const c = r.card as Record<string, unknown> | null
  if (!game || typeof c !== 'object' || c === null || typeof c.id !== 'string' || typeof c.revealed !== 'boolean') return null
  const type = c.type === null || c.type === undefined ? null : c.type
  if (type !== null && !['red', 'blue', 'neutral', 'assassin'].includes(type as string)) return null
  return { kind: 'done', result: r.result as RevealResult, game, card: { id: c.id, revealed: c.revealed, type: type as Card['type'] | null } }
}

export function parseEndTurnResponse(raw: unknown): EndTurnOutcomeAtomic | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.result !== 'string' || !END_TURN_RESULTS.includes(r.result)) return null
  const game = parseAtomicGameState(r.game)
  if (!game) return null
  return { kind: 'done', result: r.result as EndTurnResult, game }
}

type RpcResponse = { data: unknown; error: { code?: string; message?: string } | null; status?: number }

const isMissingRpc = (e: { code?: string } | null) => e?.code === 'PGRST202' || e?.code === '42883'
/** Transport-level failure (the request may or may not have reached the database). */
const isTransportFailure = (r: RpcResponse) => Boolean(r.error) && (r.status === 0 || r.status === undefined || r.status >= 500)

/**
 * Calls an atomic RPC with at most ONE retry, only after a transport failure.
 * Safe because both RPCs are idempotent for a given turn: a retry of a reveal
 * that already landed answers 'already_revealed' (or 'not_active' if it ended
 * the game) with the card marked revealed; a retried end turn answers
 * 'stale_turn' with the newer turn, which the caller recognises.
 */
async function callAtomic<T>(
  call: () => PromiseLike<RpcResponse>,
  parse: (raw: unknown) => T | null,
  retryDelayMs: number,
): Promise<T | { kind: 'unavailable' } | { kind: 'failed'; details: unknown }> {
  let last: unknown = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, retryDelayMs))
    let res: RpcResponse
    try {
      res = await call()
    } catch (error) {
      last = error
      continue // supabase-js normally returns errors; a throw is treated as transport failure
    }
    if (isMissingRpc(res.error)) return { kind: 'unavailable' }
    if (res.error) {
      last = res.error
      if (isTransportFailure(res)) continue
      return { kind: 'failed', details: res.error }
    }
    const parsed = parse(res.data)
    return parsed ?? { kind: 'failed', details: 'unexpected response shape' }
  }
  return { kind: 'failed', details: last }
}

export function revealCardAtomic(
  supabase: SupabaseClient, gameId: string, cardId: string, turnNumber: number, retryDelayMs = 600,
): Promise<RevealOutcomeAtomic> {
  return callAtomic(
    () => supabase.rpc('reveal_card_atomic', { p_game_id: gameId, p_card_id: cardId, p_turn_number: turnNumber }) as PromiseLike<RpcResponse>,
    parseRevealResponse,
    retryDelayMs,
  )
}

export function endTurnAtomic(
  supabase: SupabaseClient, gameId: string, turnNumber: number, retryDelayMs = 600,
): Promise<EndTurnOutcomeAtomic> {
  return callAtomic(
    () => supabase.rpc('end_turn_atomic', { p_game_id: gameId, p_turn_number: turnNumber }) as PromiseLike<RpcResponse>,
    parseEndTurnResponse,
    retryDelayMs,
  )
}
