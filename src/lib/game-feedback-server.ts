import type { SupabaseClient } from '@supabase/supabase-js'
import { FEEDBACK_DAILY_CAP, MAX_FEEDBACK_BODY_BYTES, parseGameFeedback } from './game-feedback'

export interface FeedbackResult { status: number; body: { ok: true } | { error: string } }

/**
 * /api/game-feedback core — framework-free so integration tests can run it
 * against a real local database. Never reads the IP or any request metadata.
 */
export async function handleGameFeedback(opts: { service: SupabaseClient; rawBody: string; dailyCap?: number }): Promise<FeedbackResult> {
  if (new TextEncoder().encode(opts.rawBody).length > MAX_FEEDBACK_BODY_BYTES) {
    return { status: 413, body: { error: 'too_large' } }
  }
  let json: unknown
  try {
    json = JSON.parse(opts.rawBody)
  } catch {
    return { status: 400, body: { error: 'bad_request' } }
  }
  const fb = parseGameFeedback(json)
  if (!fb) return { status: 400, body: { error: 'bad_request' } }

  const { data, error } = await opts.service.rpc('game_feedback_submit', {
    p_id: fb.id,
    p_rating: fb.rating,
    p_reasons: fb.reasons,
    p_comment: fb.comment,
    p_daily_cap: opts.dailyCap ?? FEEDBACK_DAILY_CAP,
  })
  if (error) {
    if (error.code === '23514' || error.code === '22023') return { status: 400, body: { error: 'bad_request' } }
    if (error.code === 'PGRST202' || error.code === '42883' || error.code === 'PGRST205') {
      return { status: 503, body: { error: 'not_available' } } // migration 015 not applied here
    }
    console.error('[game-feedback] database error', error.code ?? 'unknown') // code only, never the content
    return { status: 503, body: { error: 'unavailable' } }
  }
  if (data === 'ok' || data === 'duplicate') return { status: 200, body: { ok: true } }
  if (data === 'capped') return { status: 429, body: { error: 'busy' } }
  console.error('[game-feedback] unexpected result')
  return { status: 503, body: { error: 'unavailable' } }
}
