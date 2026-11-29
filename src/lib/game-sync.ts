import type { Game } from '@/types/game'
import type { AtomicGameState, EndTurnOutcomeAtomic, RevealOutcomeAtomic } from './game-writes'

/**
 * Pure client-side rules for A4 (atomic reveal / end turn). GameBoard keeps the
 * React state; these decide how server answers are merged so that an older
 * answer can never overwrite newer authoritative state.
 */

/** The atomic RPCs need the turn identity; without it (no migration 014) the legacy writes are used. */
export function hasTurnIdentity(game: Game): game is Game & { turn_number: number } {
  return typeof game.turn_number === 'number'
}

/**
 * Local (optimistic) turn identity after an optimistic update: a turn change
 * bumps it, exactly as the database trigger will. Never sent as a write — it
 * only tells the next action which turn this client believes it is acting in.
 */
export function optimisticTurnNumber(game: Game, updates: Partial<Game>): number | undefined {
  if (!hasTurnIdentity(game)) return undefined
  const changes = updates.current_team !== undefined && updates.current_team !== game.current_team
  return game.turn_number + (changes ? 1 : 0)
}

/**
 * Applies an authoritative state from an RPC response only if it is NEWER than
 * everything already applied (games.version is bumped by every write). An
 * equal or older version is dropped: the matching Realtime event — or a newer
 * one — has already been applied.
 */
export function mergeAuthoritative(
  local: Game,
  incoming: AtomicGameState,
  appliedVersion: number,
): { game: Game; appliedVersion: number } | null {
  if (incoming.id !== local.id || incoming.version <= appliedVersion) return null
  const { id: _id, ...fields } = incoming
  void _id
  return { game: { ...local, ...fields }, appliedVersion: incoming.version }
}

export interface RevealDecision {
  /** The card is revealed on the server (by us or anyone): keep it revealed and treat it as confirmed. */
  cardRevealed: boolean
  /** Re-read authoritative state (A1 resync) — the answer was not a plain success. */
  resync: boolean
  /** Tell the player their action wasn't applied. */
  notify: boolean
}

export function decideReveal(outcome: RevealOutcomeAtomic): RevealDecision {
  if (outcome.kind !== 'done') return { cardRevealed: false, resync: true, notify: true }
  const cardRevealed = outcome.card.revealed
  switch (outcome.result) {
    case 'revealed':
      return { cardRevealed, resync: false, notify: false }
    case 'already_revealed': // a double click / retry, or someone else got there first
    case 'finalized': // the game was already won by its cards: now marked finished
      return { cardRevealed, resync: true, notify: false }
    case 'not_active': // the game ended meanwhile (possibly by this very reveal, on a retry)
      return { cardRevealed, resync: true, notify: !cardRevealed }
    case 'stale_turn': // the turn changed before this reveal was processed
    case 'ambiguous_state':
      return { cardRevealed, resync: true, notify: !cardRevealed }
  }
}

export interface EndTurnDecision { resync: boolean; notify: boolean }

/**
 * `sentTurn` is the turn the player asked to end. A 'stale_turn' answer whose
 * turn is exactly the next one means that turn did end (a retry of our own
 * request, or a teammate pressed it too) — the player's intent is fulfilled.
 */
export function decideEndTurn(outcome: EndTurnOutcomeAtomic, sentTurn: number): EndTurnDecision {
  if (outcome.kind !== 'done') return { resync: true, notify: true }
  switch (outcome.result) {
    case 'ended':
      return { resync: false, notify: false }
    case 'stale_turn':
      return { resync: true, notify: outcome.game.turn_number !== sentTurn + 1 }
    case 'finalized':
    case 'not_active':
      return { resync: true, notify: false }
    case 'ambiguous_state':
      return { resync: true, notify: true }
  }
}
