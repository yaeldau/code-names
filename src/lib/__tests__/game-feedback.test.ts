import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildFeedbackPayload, cleanComment, contentKey, parseGameFeedback, MAX_COMMENT_LENGTH } from '@/lib/game-feedback'
import { handleGameFeedback } from '@/lib/game-feedback-server'
import { parsePage, parseRange, parseSummary, percentOf } from '@/lib/admin/feedback'

const ID = '11111111-2222-4333-8444-555555555555'
const ok = { id: ID, rating: 'great' }

describe('parseGameFeedback — strict allowlists', () => {
  it('accepts each rating; reasons/comment only with "issue"', () => {
    expect(parseGameFeedback(ok)).toEqual({ id: ID, rating: 'great', reasons: [], comment: null })
    expect(parseGameFeedback({ id: ID, rating: 'nice' })?.rating).toBe('nice')
    expect(parseGameFeedback({ id: ID, rating: 'issue' })).toEqual({ id: ID, rating: 'issue', reasons: [], comment: null })
    expect(parseGameFeedback({ id: ID, rating: 'issue', reasons: ['mobile', 'words', 'mobile'], comment: '  לא היה ברור  ' }))
      .toEqual({ id: ID, rating: 'issue', reasons: ['mobile', 'words'], comment: 'לא היה ברור' })
  })
  it('rejects anything outside the contract', () => {
    for (const bad of [
      null, [], 'x', {}, { ...ok, id: 'nope' }, { ...ok, rating: 'love' }, { ...ok, rating: 'GREAT' },
      { ...ok, reasons: ['words'] }, { ...ok, comment: 'hi' }, // positive ratings carry nothing else
      { id: ID, rating: 'issue', reasons: ['hacked'] }, { id: ID, rating: 'issue', reasons: 'words' },
      { id: ID, rating: 'issue', reasons: Array(7).fill('words') }, { id: ID, rating: 'issue', comment: 5 },
      { id: ID, rating: 'issue', comment: 'x'.repeat(MAX_COMMENT_LENGTH + 1) },
    ]) expect(parseGameFeedback(bad), JSON.stringify(bad)?.slice(0, 60)).toBeNull()
  })
  it('extra fields (game code, user agent, anything) are ignored — never stored', () => {
    expect(parseGameFeedback({ ...ok, gameCode: 'ABC123', userAgent: 'x', ip: '1.2.3.4' })).toEqual({ id: ID, rating: 'great', reasons: [], comment: null })
  })
  it('comment: control characters stripped, whitespace-only → none, limit counted in characters', () => {
    expect(cleanComment('a\u0000b\u001b[31mc\u007f')).toBe('ab[31mc')
    expect(cleanComment('   \n ')).toBeNull()
    expect(cleanComment('😕'.repeat(MAX_COMMENT_LENGTH))).toBe('😕'.repeat(MAX_COMMENT_LENGTH))
    expect(cleanComment('<script>alert(1)</script>')).toBe('<script>alert(1)</script>') // stored as plain text; rendered escaped
  })
})

describe('client payload and retry id', () => {
  it('positive/neutral never carry reasons or text, even if some were selected before switching', () => {
    expect(buildFeedbackPayload(ID, 'nice', ['words'], 'abc')).toEqual({ id: ID, rating: 'nice', reasons: [], comment: null })
    expect(buildFeedbackPayload(ID, 'issue', ['other', 'technical'], '  ')).toEqual({ id: ID, rating: 'issue', reasons: ['technical', 'other'], comment: null })
  })
  it('same content → same key (retry reuses the submission id); changed content → new key', () => {
    expect(contentKey('issue', ['words', 'mobile'], 'x')).toBe(contentKey('issue', ['mobile', 'words'], ' x '))
    expect(contentKey('issue', ['words'], 'x')).not.toBe(contentKey('issue', ['words'], 'y'))
    expect(contentKey('great', [], '')).not.toBe(contentKey('nice', [], ''))
  })
})

describe('handleGameFeedback — status mapping, nothing sensitive in responses', () => {
  function fake(result: { data?: unknown; error?: { code?: string } | null }) {
    const rpc = vi.fn(async () => ({ data: result.data ?? null, error: result.error ?? null }))
    return { service: { rpc } as unknown as SupabaseClient, rpc }
  }
  const body = (o: object) => JSON.stringify(o)
  it('stored or duplicate → 200 {ok}', async () => {
    for (const data of ['ok', 'duplicate']) {
      const { service, rpc } = fake({ data })
      expect(await handleGameFeedback({ service, rawBody: body(ok) })).toEqual({ status: 200, body: { ok: true } })
      expect(rpc).toHaveBeenCalledWith('game_feedback_submit', { p_id: ID, p_rating: 'great', p_reasons: [], p_comment: null, p_daily_cap: 1000 })
    }
  })
  it('invalid input never reaches the database', async () => {
    for (const raw of ['not json', body({ ...ok, rating: 'x' }), 'x'.repeat(3000)]) {
      const { service, rpc } = fake({ data: 'ok' })
      const r = await handleGameFeedback({ service, rawBody: raw })
      expect([400, 413]).toContain(r.status)
      expect(rpc).not.toHaveBeenCalled()
    }
  })
  it('cap → 429; constraint → 400; migration missing → 503 not_available; other errors → 503 (never success)', async () => {
    expect((await handleGameFeedback({ ...fake({ data: 'capped' }), rawBody: body(ok) })).status).toBe(429)
    expect((await handleGameFeedback({ ...fake({ error: { code: '23514' } }), rawBody: body(ok) })).status).toBe(400)
    expect(await handleGameFeedback({ ...fake({ error: { code: 'PGRST202' } }), rawBody: body(ok) })).toEqual({ status: 503, body: { error: 'not_available' } })
    expect(await handleGameFeedback({ ...fake({ error: { code: '57014' } }), rawBody: body(ok) })).toEqual({ status: 503, body: { error: 'unavailable' } })
    expect((await handleGameFeedback({ ...fake({ data: 'weird' }), rawBody: body(ok) })).status).toBe(503)
  })
})

describe('admin helpers', () => {
  it('summary parsing, percentages of submitted feedback, safe query params', () => {
    const s = parseSummary({ total: 4, great: 2, nice: 1, issue: 1, comments: 1, reasons: { words: 1, mobile: 3 } })!
    expect(s.reasons[0]).toMatchObject({ value: 'mobile', count: 3 })
    expect(s.reasons.find((r) => r.value === 'technical')?.count).toBe(0)
    expect(parseSummary({ total: -1 })).toBeNull()
    expect(percentOf(1, 3)).toBe('33.3%')
    expect(percentOf(0, 0)).toBe('—')
    expect(parseRange('7')).toBe('7'); expect(parseRange('x')).toBe('30'); expect(parseRange(undefined)).toBe('30')
    expect(parsePage('3')).toBe(3); expect(parsePage('-1')).toBe(1); expect(parsePage('1e9')).toBe(1)
  })
})

describe('privacy guards (static)', () => {
  const read = (p: string) => readFileSync(path.resolve(__dirname, '../..', p), 'utf8')
  it('the endpoint never reads IP, cookies or request headers beyond content-length', () => {
    const src = read('app/api/game-feedback/route.ts') + read('lib/game-feedback-server.ts')
    expect(src).not.toMatch(/x-forwarded-for|x-real-ip|cookies\(|headers\.get\((?!'content-length')/i)
  })
  it('the player-facing component uses no browser storage, cookies, beacons or timers', () => {
    const src = read('components/game/EndGameFeedback.tsx')
    expect(src).not.toMatch(/localStorage|sessionStorage|document\.cookie|sendBeacon|keepalive|setInterval|autoFocus|pagehide|beforeunload/)
  })
  it('the component is rendered only for finished games that finished during this page view', () => {
    const board = read('components/game/GameBoard.tsx')
    expect(board).toMatch(/\{isFinished && showFeedback && <EndGameFeedback \/>\}/)
    expect(board).toMatch(/const \[finishedOnLoad\] = useState\(initialGame\.status === 'finished'\)/)
  })
})
