'use client'

import { useId, useRef, useState } from 'react'
import { newClueId } from '@/lib/clue-submit'
import {
  MAX_COMMENT_LENGTH,
  RATINGS,
  REASONS,
  buildFeedbackPayload,
  contentKey,
  type FeedbackRating,
  type FeedbackReason,
} from '@/lib/game-feedback'

/**
 * Optional end-of-game feedback, shown inside the finished-game area. Nothing
 * is sent unless the player explicitly submits: one click for 😍 / 🙂, and the
 * "שליחת משוב" button for 😕. No storage, no identifiers, no background or
 * unload requests; failures never affect the game. The submission id lives
 * only in this component's memory: a retry of the same content reuses it (so
 * the server stores it once), changed content gets a new one.
 */

type Phase = 'choose' | 'sending' | 'done'

const ERROR_TEXT = 'לא הצלחנו לשלוח את המשוב. אפשר לנסות שוב.'
const BUSY_TEXT = 'נשלחו הרבה משובים לאחרונה. אפשר לנסות שוב מאוחר יותר.'

export default function EndGameFeedback() {
  const headingId = useId()
  const issueHeadingId = useId()
  const commentId = useId()
  const noticeId = useId()
  const [phase, setPhase] = useState<Phase>('choose')
  const [selected, setSelected] = useState<FeedbackRating | null>(null)
  const [issueOpen, setIssueOpen] = useState(false)
  const [reasons, setReasons] = useState<FeedbackReason[]>([])
  const [comment, setComment] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [lastAttempt, setLastAttempt] = useState<FeedbackRating | null>(null)
  const attempt = useRef<{ key: string; id: string } | null>(null)
  const inFlight = useRef(false)

  async function submit(rating: FeedbackRating) {
    if (inFlight.current || phase === 'done') return
    inFlight.current = true
    const key = contentKey(rating, reasons, comment)
    if (attempt.current?.key !== key) attempt.current = { key, id: newClueId() }
    const payload = buildFeedbackPayload(attempt.current.id, rating, reasons, comment)
    setSelected(rating)
    setLastAttempt(rating)
    setError(null)
    setPhase('sending')
    try {
      const res = await fetch('/api/game-feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'omit',
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok) {
        setPhase('done')
        return
      }
      setError(res.status === 429 ? BUSY_TEXT : ERROR_TEXT)
    } catch {
      setError(ERROR_TEXT)
    } finally {
      inFlight.current = false
    }
    setPhase((p) => (p === 'done' ? p : 'choose'))
  }

  function chooseRating(rating: FeedbackRating) {
    if (phase !== 'choose') return
    if (rating === 'issue') {
      setSelected('issue')
      setIssueOpen(true)
      setError(null)
      return
    }
    setIssueOpen(false)
    void submit(rating)
  }

  function toggleReason(r: FeedbackReason) {
    setReasons((prev) => (prev.includes(r) ? prev.filter((x) => x !== r) : [...prev, r]))
  }

  if (phase === 'done') {
    return (
      <section className="rounded-2xl border border-border bg-surface px-5 py-4 text-center shadow-sm" role="status" aria-live="polite">
        <p className="text-base font-bold text-navy">תודה על המשוב!</p>
        <p className="mt-0.5 text-sm text-ink-soft">כיף שאתם משחקים איתנו.</p>
      </section>
    )
  }

  const sending = phase === 'sending'
  return (
    <section aria-labelledby={headingId} className="rounded-2xl border border-border bg-surface px-4 py-4 shadow-sm sm:px-5">
      <h2 id={headingId} className="text-center text-base font-bold text-navy">איך היה לכם המשחק?</h2>

      <div role="group" aria-labelledby={headingId} className="mt-3 grid grid-cols-3 gap-2">
        {RATINGS.map((r) => {
          const isSelected = selected === r.value && (r.value === 'issue' ? issueOpen : true)
          const isSending = sending && lastAttempt === r.value
          return (
            <button
              key={r.value}
              type="button"
              onClick={() => chooseRating(r.value)}
              disabled={sending}
              aria-pressed={isSelected}
              aria-label={r.label}
              className={[
                'flex min-h-[76px] flex-col items-center justify-center gap-1 rounded-xl border px-1 py-2.5 transition-colors',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-navy/40 focus-visible:ring-offset-2',
                'disabled:cursor-default',
                isSelected ? 'border-navy/40 bg-bg' : 'border-border bg-surface hover:bg-bg',
                sending && !isSending ? 'opacity-50' : '',
              ].join(' ')}
            >
              <span aria-hidden="true" className="text-2xl leading-none">{r.emoji}</span>
              <span className="text-xs font-semibold text-ink sm:text-sm">{isSending ? 'שולח…' : r.label}</span>
            </button>
          )
        })}
      </div>

      {!issueOpen && <p className="mt-2.5 text-center text-xs text-ink-faint">המשוב שלכם עוזר לנו להשתפר 💙</p>}

      {issueOpen && (
        <div className="mt-3 border-t border-border pt-3" aria-labelledby={issueHeadingId} role="group">
          <h3 id={issueHeadingId} className="text-sm font-bold text-navy">מה הפריע לכם?</h3>
          <p className="mt-0.5 text-xs text-ink-faint">אפשר לבחור יותר מתשובה אחת, או לדלג.</p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {REASONS.map((r) => {
              const on = reasons.includes(r.value)
              return (
                <button
                  key={r.value}
                  type="button"
                  onClick={() => toggleReason(r.value)}
                  disabled={sending}
                  aria-pressed={on}
                  className={[
                    'min-h-[40px] rounded-xl border px-3 py-2 text-sm transition-colors',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-navy/40 focus-visible:ring-offset-2',
                    on ? 'border-navy bg-navy text-white' : 'border-border bg-surface text-ink hover:bg-bg',
                  ].join(' ')}
                >
                  {r.label}
                </button>
              )
            })}
          </div>
          <label htmlFor={commentId} className="mt-3 block text-xs text-ink-soft">
            יש משהו נוסף שתרצו לספר לנו? (לא חובה)
          </label>
          <textarea
            id={commentId}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            maxLength={MAX_COMMENT_LENGTH}
            rows={2}
            aria-describedby={noticeId}
            disabled={sending}
            className="mt-1.5 w-full resize-y rounded-xl border border-border bg-bg px-3 py-2 text-sm text-ink placeholder:text-ink-faint focus:outline-none focus:ring-2 focus:ring-navy/15 focus:border-navy/30"
          />
          <p id={noticeId} className="mt-1 text-[11px] text-ink-faint">נא לא לכלול פרטים אישיים במשוב.</p>
          <button
            type="button"
            onClick={() => void submit('issue')}
            disabled={sending}
            className="mt-2.5 w-full rounded-xl bg-navy py-2.5 text-sm font-semibold text-white transition-opacity hover:opacity-85 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-navy/40 focus-visible:ring-offset-2"
          >
            {sending ? 'שולח…' : 'שליחת משוב'}
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-game-red-tint px-3 py-2 text-xs text-game-red">
          <span>{error}</span>
          {lastAttempt && (
            <button
              type="button"
              onClick={() => void submit(lastAttempt)}
              disabled={sending}
              className="flex-shrink-0 rounded-lg border border-game-red/25 bg-surface px-2.5 py-1 font-semibold hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-game-red/40"
            >
              נסו שוב
            </button>
          )}
        </div>
      )}
    </section>
  )
}
