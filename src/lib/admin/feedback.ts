import type { SupabaseClient } from '@supabase/supabase-js'
import { REASONS, type FeedbackReason } from '@/lib/game-feedback'

/**
 * /admin/feedback data (migration 015), read server-side with the service
 * role behind the admin session. Aggregates come from one bounded SQL
 * function; comments are paginated — the browser never receives all rows.
 */

export type FeedbackRange = '7' | '30' | 'all'
export const FEEDBACK_RANGES: { value: FeedbackRange; label: string; days: number | null }[] = [
  { value: '7', label: '7 ימים', days: 7 },
  { value: '30', label: '30 יום', days: 30 },
  { value: 'all', label: 'כל הזמן', days: null },
]
export const COMMENTS_PER_PAGE = 20

export function parseRange(input: string | undefined): FeedbackRange {
  return input === '7' || input === 'all' ? input : '30'
}
export function parsePage(input: string | undefined): number {
  const n = Number(input)
  return Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : 1
}

export interface FeedbackSummary {
  total: number
  great: number
  nice: number
  issue: number
  comments: number
  /** Ordered most-selected first; can sum to more than `issue` (multiple reasons per response). */
  reasons: { value: FeedbackReason; label: string; count: number }[]
}

export interface FeedbackComment { createdAt: string; reasons: string[]; comment: string }

export type FeedbackPageResult =
  | { state: 'ok'; summary: FeedbackSummary; comments: FeedbackComment[]; page: number; totalPages: number }
  | { state: 'unavailable' }
  | { state: 'error' }

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0

export function parseSummary(raw: unknown): FeedbackSummary | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  for (const k of ['total', 'great', 'nice', 'issue', 'comments']) if (!isCount(r[k])) return null
  const rs = r.reasons as Record<string, unknown> | null
  if (typeof rs !== 'object' || rs === null) return null
  const reasons = REASONS.map((x) => ({ value: x.value, label: x.label, count: isCount(rs[x.value]) ? (rs[x.value] as number) : 0 }))
    .sort((a, b) => b.count - a.count)
  return { total: r.total as number, great: r.great as number, nice: r.nice as number, issue: r.issue as number, comments: r.comments as number, reasons }
}

/** Percent of submitted feedback (never of players or games); one decimal. */
export function percentOf(part: number, total: number): string {
  if (total === 0) return '—'
  return `${Math.round((part / total) * 1000) / 10}%`
}

export async function getFeedbackPage(service: SupabaseClient, range: FeedbackRange, page: number): Promise<FeedbackPageResult> {
  const days = FEEDBACK_RANGES.find((r) => r.value === range)!.days
  try {
    const since = days === null ? null : new Date(Date.now() - days * 86_400_000).toISOString()
    let commentsQuery = service.from('game_feedback')
      .select('created_at, reasons, comment', { count: 'exact' })
      .not('comment', 'is', null)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range((page - 1) * COMMENTS_PER_PAGE, page * COMMENTS_PER_PAGE - 1)
    if (since) commentsQuery = commentsQuery.gt('created_at', since)

    const [summaryRes, commentsRes] = await Promise.all([
      service.rpc('admin_feedback_summary', { p_days: days }),
      commentsQuery,
    ])
    const missing = (code?: string) => code === 'PGRST202' || code === '42883' || code === 'PGRST205' || code === '42P01'
    if (missing(summaryRes.error?.code) || missing(commentsRes.error?.code)) return { state: 'unavailable' }
    if (summaryRes.error || commentsRes.error) {
      console.error('[admin] feedback query failed', summaryRes.error?.code ?? commentsRes.error?.code)
      return { state: 'error' }
    }
    const summary = parseSummary(summaryRes.data)
    if (!summary) return { state: 'error' }
    const comments: FeedbackComment[] = (commentsRes.data ?? []).flatMap((row) => {
      const r = row as { created_at: unknown; reasons: unknown; comment: unknown }
      if (typeof r.created_at !== 'string' || typeof r.comment !== 'string' || !Array.isArray(r.reasons)) return []
      return [{ createdAt: r.created_at, reasons: r.reasons.filter((x): x is string => typeof x === 'string'), comment: r.comment }]
    })
    const totalPages = Math.max(1, Math.ceil((commentsRes.count ?? 0) / COMMENTS_PER_PAGE))
    return { state: 'ok', summary, comments, page: Math.min(page, totalPages), totalPages }
  } catch (e) {
    console.error('[admin] feedback query threw', e instanceof Error ? e.name : 'unknown')
    return { state: 'error' }
  }
}
