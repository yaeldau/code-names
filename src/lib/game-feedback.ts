import { stripControlChars } from './feedback'

/**
 * Optional end-of-game feedback (migration 015). Voluntary product feedback,
 * not analytics: only a rating, optional predefined reasons and an optional
 * comment are stored (plus the submission hour). No game, player, device, IP
 * or cookie is involved. The submission id is random per submission and lives
 * only in that page's memory — it just makes a retried request idempotent.
 */

export type FeedbackRating = 'great' | 'nice' | 'issue'
export type FeedbackReason = 'technical' | 'connection' | 'words' | 'unclear' | 'mobile' | 'other'

export const RATINGS: readonly { value: FeedbackRating; emoji: string; label: string }[] = [
  { value: 'great', emoji: '😍', label: 'מעולה!' },
  { value: 'nice', emoji: '🙂', label: 'היה נחמד' },
  { value: 'issue', emoji: '😕', label: 'משהו הפריע' },
]

export const REASONS: readonly { value: FeedbackReason; label: string }[] = [
  { value: 'technical', label: 'תקלה טכנית' },
  { value: 'connection', label: 'בעיית חיבור או סנכרון' },
  { value: 'words', label: 'המילים במשחק' },
  { value: 'unclear', label: 'משהו במשחק לא היה ברור' },
  { value: 'mobile', label: 'קושי לשחק מהטלפון' },
  { value: 'other', label: 'משהו אחר' },
]

export const MAX_COMMENT_LENGTH = 500
export const MAX_FEEDBACK_BODY_BYTES = 2_048
/** Soft global cap: submissions accepted in any rolling 24 hours (no per-person limit). */
export const FEEDBACK_DAILY_CAP = 1_000

export interface GameFeedback {
  id: string
  rating: FeedbackRating
  reasons: FeedbackReason[]
  comment: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const RATING_VALUES = new Set<string>(RATINGS.map((r) => r.value))
const REASON_VALUES = new Set<string>(REASONS.map((r) => r.value))

/** Comment text: control characters removed, trimmed; empty → null; too long → invalid. */
export function cleanComment(input: unknown): string | null | 'invalid' {
  if (input === undefined || input === null) return null
  if (typeof input !== 'string') return 'invalid'
  const cleaned = stripControlChars(input).trim()
  if (!cleaned) return null
  return [...cleaned].length > MAX_COMMENT_LENGTH ? 'invalid' : cleaned
}

/** Strict validation of a submission. Unknown fields are ignored (never stored). */
export function parseGameFeedback(input: unknown): GameFeedback | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const b = input as Record<string, unknown>
  if (typeof b.id !== 'string' || !UUID_RE.test(b.id)) return null
  if (typeof b.rating !== 'string' || !RATING_VALUES.has(b.rating)) return null
  const rating = b.rating as FeedbackRating

  let reasons: FeedbackReason[] = []
  if (b.reasons !== undefined) {
    if (!Array.isArray(b.reasons) || b.reasons.length > REASONS.length) return null
    for (const r of b.reasons) if (typeof r !== 'string' || !REASON_VALUES.has(r)) return null
    reasons = [...new Set(b.reasons as FeedbackReason[])]
  }
  const comment = cleanComment(b.comment)
  if (comment === 'invalid') return null
  // Reasons and comments belong to "something bothered us" only.
  if (rating !== 'issue' && (reasons.length > 0 || comment !== null)) return null
  return { id: b.id, rating, reasons, comment }
}

// ── Client-side helpers (pure) ─────────────────────────────────────────────

/** The payload for a submission; reasons/comment are dropped unless the rating is 'issue'. */
export function buildFeedbackPayload(id: string, rating: FeedbackRating, reasons: FeedbackReason[], comment: string): GameFeedback {
  if (rating !== 'issue') return { id, rating, reasons: [], comment: null }
  const ordered = REASONS.map((r) => r.value).filter((v) => reasons.includes(v))
  const c = cleanComment(comment)
  return { id, rating, reasons: ordered, comment: c === 'invalid' ? null : c }
}

/** Same content → same submission id (a retry); changed content → a new id. */
export function contentKey(rating: FeedbackRating, reasons: FeedbackReason[], comment: string): string {
  const p = buildFeedbackPayload('00000000-0000-4000-8000-000000000000', rating, reasons, comment)
  return JSON.stringify([p.rating, p.reasons, p.comment])
}
