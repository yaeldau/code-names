import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  endTurnAtomic,
  parseEndTurnResponse,
  parseRevealResponse,
  revealCardAtomic,
  type AtomicGameState,
  type RevealOutcomeAtomic,
} from '@/lib/game-writes'
import { decideEndTurn, decideReveal, hasTurnIdentity, mergeAuthoritative, optimisticTurnNumber } from '@/lib/game-sync'
import type { Game } from '@/types/game'

const GAME = '11111111-1111-4111-8111-111111111111'
const CARD = '22222222-2222-4222-8222-222222222222'
const state = (o: Partial<AtomicGameState> = {}): AtomicGameState => ({
  id: GAME, status: 'active', current_team: 'red', red_remaining: 9, blue_remaining: 8, winner: null, version: 5, turn_number: 2, ...o,
})
const local = (o: Partial<Game> = {}): Game => ({
  id: GAME, code: 'ABC123', status: 'active', current_team: 'red', red_remaining: 9, blue_remaining: 8, winner: null,
  spymaster_token: 'secret', version: 5, turn_number: 2, created_at: '2026-11-29T00:00:00Z',
  next_game_code: null, next_game_spymaster_token: null, ...o,
})
const revealBody = (result: string, card: Record<string, unknown> = { id: CARD, revealed: true, type: 'red' }, game = state()) => ({ result, card, game })

describe('parsing RPC answers (strict; never trusted blindly)', () => {
  it('accepts every documented reveal / end-turn result', () => {
    for (const r of ['revealed', 'already_revealed', 'finalized', 'not_active', 'stale_turn', 'ambiguous_state']) {
      expect(parseRevealResponse(revealBody(r))?.kind).toBe('done')
    }
    for (const r of ['ended', 'finalized', 'not_active', 'stale_turn', 'ambiguous_state']) {
      expect(parseEndTurnResponse({ result: r, game: state() })?.kind).toBe('done')
    }
  })
  it('an unrevealed card has no type', () => {
    const p = parseRevealResponse(revealBody('stale_turn', { id: CARD, revealed: false, type: null }))
    expect(p).toMatchObject({ card: { revealed: false, type: null } })
  })
  it('drops anything not in the contract (e.g. a leaked token) and rejects malformed answers', () => {
    const p = parseRevealResponse(revealBody('revealed', { id: CARD, revealed: true, type: 'red' }, { ...state(), spymaster_token: 'x' } as AtomicGameState))
    expect(p && p.kind === 'done' && 'spymaster_token' in p.game).toBe(false)
    for (const bad of [null, {}, revealBody('hacked'), revealBody('revealed', { id: CARD }), revealBody('revealed', { id: CARD, revealed: true, type: 'gold' }),
      revealBody('revealed', undefined, state({ version: -1 })), revealBody('revealed', undefined, state({ current_team: 'green' as never }))]) {
      expect(parseRevealResponse(bad)).toBeNull()
    }
    expect(parseEndTurnResponse({ result: 'ended', game: { ...state(), turn_number: 1.5 } })).toBeNull()
  })
})

describe('calling the RPCs: one retry, only after a transport failure', () => {
  function fakeClient(responses: unknown[]) {
    const rpc = vi.fn(() => {
      const next = responses.shift()
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
    })
    return { client: { rpc } as unknown as SupabaseClient, rpc }
  }
  const ok = { data: revealBody('revealed'), error: null, status: 200 }

  it('success: one call, sends the turn identity', async () => {
    const { client, rpc } = fakeClient([ok])
    expect((await revealCardAtomic(client, GAME, CARD, 2, 0)).kind).toBe('done')
    expect(rpc).toHaveBeenCalledWith('reveal_card_atomic', { p_game_id: GAME, p_card_id: CARD, p_turn_number: 2 })
  })
  it('network failure then success: retried once', async () => {
    const { client, rpc } = fakeClient([{ data: null, error: { message: 'fetch failed' }, status: 0 }, ok])
    expect((await revealCardAtomic(client, GAME, CARD, 2, 0)).kind).toBe('done')
    expect(rpc).toHaveBeenCalledTimes(2)
  })
  it('two network failures: failed (never a retry loop)', async () => {
    const { client, rpc } = fakeClient([new Error('boom'), { data: null, error: { message: 'x' }, status: 503 }, ok])
    expect((await revealCardAtomic(client, GAME, CARD, 2, 0)).kind).toBe('failed')
    expect(rpc).toHaveBeenCalledTimes(2)
  })
  it('missing RPC (migration 014 not applied) → unavailable, no retry', async () => {
    for (const code of ['PGRST202', '42883']) {
      const { client, rpc } = fakeClient([{ data: null, error: { code }, status: 404 }])
      expect(await endTurnAtomic(client, GAME, 2, 0)).toEqual({ kind: 'unavailable' })
      expect(rpc).toHaveBeenCalledTimes(1)
    }
  })
  it('temporary server problems never count as "migration missing" (no silent switch to legacy writes)', async () => {
    for (const r of [
      { data: null, error: { code: 'PGRST002', message: 'schema cache not loaded' }, status: 503 },
      { data: null, error: { message: 'Not Found' }, status: 404 }, // e.g. a proxy 404 without a PostgREST code
      { data: null, error: { code: '57014', message: 'statement timeout' }, status: 500 },
      { data: null, error: { code: '40P01', message: 'deadlock detected' }, status: 409 },
    ]) {
      const { client } = fakeClient([r, r])
      const out = await revealCardAtomic(client, GAME, CARD, 2, 0)
      expect(out.kind, JSON.stringify(r)).toBe('failed')
    }
  })
  it('a definite rejection (e.g. invalid request) is not retried', async () => {
    const { client, rpc } = fakeClient([{ data: null, error: { code: '22023', message: 'invalid request' }, status: 400 }])
    expect((await revealCardAtomic(client, GAME, CARD, 2, 0)).kind).toBe('failed')
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('an unexpected answer shape is a failure, not success', async () => {
    const { client } = fakeClient([{ data: { result: 'revealed' }, error: null, status: 200 }])
    expect((await revealCardAtomic(client, GAME, CARD, 2, 0)).kind).toBe('failed')
  })
})

describe('merging authoritative state: never older than what is shown', () => {
  it('newer version applies; equal or older is dropped; another game is ignored', () => {
    expect(mergeAuthoritative(local(), state({ version: 6, current_team: 'blue', turn_number: 3 }), 5))
      .toEqual({ game: local({ version: 6, current_team: 'blue', turn_number: 3 }), appliedVersion: 6 })
    expect(mergeAuthoritative(local(), state({ version: 5 }), 5)).toBeNull()
    expect(mergeAuthoritative(local(), state({ version: 4 }), 5)).toBeNull()
    expect(mergeAuthoritative(local(), state({ version: 9, id: 'other' }), 5)).toBeNull()
  })
  it('a response that arrives after a newer Realtime event changes nothing', () => {
    // Realtime already applied version 7; our RPC answer (version 6) comes late.
    expect(mergeAuthoritative(local({ version: 7 }), state({ version: 6 }), 7)).toBeNull()
  })
  it('keeps local-only fields (token, code) — the RPC never sends them', () => {
    const m = mergeAuthoritative(local(), state({ version: 6 }), 5)!
    expect(m.game.spymaster_token).toBe('secret')
    expect(m.game.code).toBe('ABC123')
  })
})

describe('turn identity on the client', () => {
  it('needs turn_number; bumps it locally only when the optimistic update changes the turn', () => {
    expect(hasTurnIdentity(local())).toBe(true)
    expect(hasTurnIdentity(local({ turn_number: undefined }))).toBe(false)
    expect(optimisticTurnNumber(local(), { current_team: 'blue' })).toBe(3)
    expect(optimisticTurnNumber(local(), { red_remaining: 8 })).toBe(2)
    expect(optimisticTurnNumber(local(), { current_team: 'red' })).toBe(2)
    expect(optimisticTurnNumber(local({ turn_number: undefined }), { current_team: 'blue' })).toBeUndefined()
  })
})

describe('what the board does with each answer', () => {
  const r = (result: string, revealed: boolean): RevealOutcomeAtomic =>
    parseRevealResponse(revealBody(result, { id: CARD, revealed, type: revealed ? 'red' : null }))!
  it('reveal', () => {
    expect(decideReveal(r('revealed', true))).toEqual({ cardRevealed: true, resync: false, notify: false })
    expect(decideReveal(r('already_revealed', true))).toEqual({ cardRevealed: true, resync: true, notify: false })
    expect(decideReveal(r('finalized', false))).toEqual({ cardRevealed: false, resync: true, notify: false })
    expect(decideReveal(r('stale_turn', false))).toEqual({ cardRevealed: false, resync: true, notify: true })
    expect(decideReveal(r('ambiguous_state', false))).toEqual({ cardRevealed: false, resync: true, notify: true })
    // A retry of a reveal that ended the game: the card IS revealed — success, no warning.
    expect(decideReveal(r('not_active', true))).toEqual({ cardRevealed: true, resync: true, notify: false })
    expect(decideReveal(r('not_active', false))).toEqual({ cardRevealed: false, resync: true, notify: true })
    expect(decideReveal({ kind: 'failed', details: null })).toEqual({ cardRevealed: false, resync: true, notify: true })
  })
  it('end turn: a stale answer one turn later means the turn did end (retry / teammate); two turns later it did not', () => {
    const e = (result: string, turn: number) => parseEndTurnResponse({ result, game: state({ turn_number: turn }) })!
    expect(decideEndTurn(e('ended', 3), 2)).toEqual({ resync: false, notify: false })
    expect(decideEndTurn(e('stale_turn', 3), 2)).toEqual({ resync: true, notify: false })
    expect(decideEndTurn(e('stale_turn', 4), 2)).toEqual({ resync: true, notify: true })
    expect(decideEndTurn(e('not_active', 2), 2)).toEqual({ resync: true, notify: false })
    expect(decideEndTurn(e('ambiguous_state', 2), 2)).toEqual({ resync: true, notify: true })
    expect(decideEndTurn({ kind: 'failed', details: null }, 2)).toEqual({ resync: true, notify: true })
  })
})
