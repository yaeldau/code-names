'use client'

import { useEffect, useId, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { deleteFeedbackComment } from '@/app/admin/feedback/actions'

/**
 * Admin: delete one written end-of-game comment, with an inline confirmation
 * (no browser dialog). The rating and reasons stay in the statistics.
 */
export default function DeleteCommentButton({ id }: { id: string }) {
  const router = useRouter()
  const headingId = useId()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const cancelRef = useRef<HTMLButtonElement>(null)

  useEffect(() => { if (open) cancelRef.current?.focus() }, [open])

  function confirmDelete() {
    setError(null)
    startTransition(async () => {
      try {
        const result = await deleteFeedbackComment(id)
        if (result.ok) {
          setOpen(false)
          router.refresh()
        } else {
          setError(result.error === 'unauthorized' ? 'פג תוקף ההתחברות. התחברו מחדש ונסו שוב.' : 'המחיקה לא הצליחה. נסו שוב.')
        }
      } catch {
        // e.g. the session expired and the request was redirected, or the network failed
        setError('המחיקה לא הצליחה. ייתכן שפג תוקף ההתחברות — רעננו את הדף ונסו שוב.')
      }
    })
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-xs text-ink-soft underline underline-offset-2 decoration-ink-soft/40 hover:text-[#B42318] hover:decoration-current focus:outline-none focus-visible:ring-2 focus-visible:ring-navy/30 rounded"
      >
        מחיקת תגובה
      </button>
    )
  }

  return (
    <div role="alertdialog" aria-labelledby={headingId} className="mt-2 rounded-xl border border-game-red/25 bg-game-red-tint/40 px-3 py-2.5">
      <p id={headingId} className="text-xs font-bold text-ink">מחיקת תגובה</p>
      <p className="mt-0.5 text-xs text-ink-soft">התגובה הכתובה תימחק, אך הדירוג והסיבות שנבחרו יישארו בסטטיסטיקה.</p>
      {error && <p role="alert" className="mt-1.5 text-xs font-semibold text-[#B42318]">{error}</p>}
      <div className="mt-2 flex gap-2">
        <button
          ref={cancelRef}
          type="button"
          onClick={() => { setOpen(false); setError(null) }}
          disabled={pending}
          className="rounded-lg border border-border bg-surface px-3 py-1 text-xs font-semibold text-ink-soft hover:bg-bg disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-navy/30"
        >
          ביטול
        </button>
        <button
          type="button"
          onClick={confirmDelete}
          disabled={pending}
          className="rounded-lg bg-game-red-dark px-3 py-1 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-game-red/40"
        >
          {pending ? 'מוחק…' : 'מחיקה'}
        </button>
      </div>
    </div>
  )
}
