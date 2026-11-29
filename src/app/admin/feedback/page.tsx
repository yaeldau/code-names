import type { Metadata } from 'next'
import Link from 'next/link'
import { createClient } from '@supabase/supabase-js'
import AdminHeader from '@/components/admin/AdminHeader'
import DeleteCommentButton from '@/components/admin/DeleteCommentButton'
import { RATINGS, REASONS } from '@/lib/game-feedback'
import { jerusalemDateTime } from '@/lib/admin/datetime'
import { FEEDBACK_RANGES, getFeedbackPage, parsePage, parseRange, percentOf } from '@/lib/admin/feedback'

// Protected by middleware.ts (/admin/:path*). Rendered on request only: no
// polling, no Realtime — data is read when the admin opens or filters the page.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'משוב בסוף משחק',
  robots: { index: false, follow: false },
}

const REASON_LABEL = Object.fromEntries(REASONS.map((r) => [r.value, r.label])) as Record<string, string>
const BAR: Record<string, string> = { great: 'bg-emerald-500', nice: 'bg-sky-500', issue: 'bg-amber-500' }

export default async function AdminFeedbackPage({ searchParams }: { searchParams: Promise<{ range?: string; page?: string }> }) {
  const sp = await searchParams
  const range = parseRange(sp.range)
  const page = parsePage(sp.page)
  const service = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const result = await getFeedbackPage(service, range, page)
  const href = (r: string, p = 1) => `/admin/feedback?range=${r}${p > 1 ? `&page=${p}` : ''}`

  return (
    <main className="min-h-screen p-4 sm:p-6">
      <div className="max-w-3xl mx-auto flex flex-col gap-6">
        <AdminHeader title="משוב בסוף משחק" backHref="/admin" />

        <nav aria-label="טווח תאריכים" className="flex gap-2">
          {FEEDBACK_RANGES.map((r) => (
            <Link
              key={r.value}
              href={href(r.value)}
              aria-current={r.value === range ? 'page' : undefined}
              className={`rounded-xl border px-3 py-1.5 text-sm transition-colors ${r.value === range ? 'border-navy bg-navy text-white' : 'border-border bg-surface text-ink-soft hover:bg-bg'}`}
            >
              {r.label}
            </Link>
          ))}
        </nav>

        {result.state === 'unavailable' && (
          <p className="rounded-2xl border border-border bg-surface p-4 text-sm text-ink-soft">
            משוב סוף המשחק עדיין לא הופעל בסביבה הזו (מיגרציה 015 לא הוחלה).
          </p>
        )}
        {result.state === 'error' && (
          <p role="alert" className="rounded-2xl border border-game-red/30 bg-game-red-tint p-4 text-sm text-game-red">
            לא הצלחנו לטעון את המשוב. המספרים אינם מוצגים כדי לא להטעות — נסו לרענן.
          </p>
        )}

        {result.state === 'ok' && (() => {
          const s = result.summary
          return (
            <>
              <section className="flex flex-col gap-3">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="rounded-2xl border border-border bg-surface p-4 text-center">
                    <div className="text-2xl font-bold text-navy tabular-nums">{s.total}</div>
                    <div className="text-xs text-ink-soft">משובים שנשלחו</div>
                  </div>
                  {RATINGS.map((r) => (
                    <div key={r.value} className="rounded-2xl border border-border bg-surface p-4 text-center">
                      <div className="text-2xl font-bold text-navy tabular-nums">{s[r.value]}</div>
                      <div className="text-xs text-ink-soft"><span aria-hidden="true">{r.emoji}</span> {r.label}</div>
                      <div className="mt-0.5 text-[11px] text-ink-faint tabular-nums">{percentOf(s[r.value], s.total)}</div>
                    </div>
                  ))}
                </div>
                {s.total > 0 && (
                  <div className="flex h-2.5 overflow-hidden rounded-full bg-border" aria-hidden="true">
                    {RATINGS.map((r) => (
                      <div key={r.value} className={BAR[r.value]} style={{ width: `${(s[r.value] / s.total) * 100}%` }} />
                    ))}
                  </div>
                )}
                <p className="text-[11px] text-ink-faint leading-relaxed">
                  האחוזים הם מתוך המשובים שנשלחו בלבד — לא מתוך כל השחקנים או המשחקים. מי שבוחר לענות אינו מדגם מייצג,
                  ואין זיהוי של אנשים: אדם אחד יכול לשלוח יותר ממשוב אחד.
                </p>
              </section>

              <section className="flex flex-col gap-2">
                <h2 className="text-sm font-semibold text-ink-soft">מה הפריע (מתוך {s.issue} משובי &quot;משהו הפריע&quot;)</h2>
                {s.issue === 0 ? (
                  <p className="text-sm text-ink-faint">אין משובים מסוג זה בטווח הזה.</p>
                ) : (
                  <div className="rounded-2xl border border-border bg-surface divide-y divide-border">
                    {s.reasons.map((r) => (
                      <div key={r.value} className="flex items-center justify-between px-4 py-2.5 text-sm">
                        <span>{r.label}</span>
                        <span className="tabular-nums text-ink-soft">{r.count}</span>
                      </div>
                    ))}
                  </div>
                )}
                <p className="text-[11px] text-ink-faint">אפשר לבחור כמה סיבות במשוב אחד, ולכן הסכום יכול להיות גדול ממספר המשובים.</p>
              </section>

              <section className="flex flex-col gap-2">
                <h2 className="text-sm font-semibold text-ink-soft">הערות כתובות ({s.comments})</h2>
                {result.comments.length === 0 ? (
                  <p className="text-sm text-ink-faint">אין הערות בטווח הזה.</p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {result.comments.map((c) => {
                      const dt = jerusalemDateTime(c.createdAt)
                      return (
                        <li key={c.id} className="rounded-2xl border border-border bg-surface px-4 py-3">
                          {/* Plain text: React escapes it — never rendered as HTML. */}
                          <p className="whitespace-pre-wrap break-words text-sm text-ink" dir="auto">{c.comment}</p>
                          <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                            <p className="text-[11px] text-ink-faint">
                              {dt ? `${dt.date} · בסביבות ${dt.time}` : '—'}
                              {c.reasons.length > 0 && ` · ${c.reasons.map((r) => REASON_LABEL[r] ?? r).join(', ')}`}
                            </p>
                            <DeleteCommentButton id={c.id} />
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
                {result.totalPages > 1 && (
                  <div className="flex items-center justify-between text-sm">
                    {result.page > 1 ? <Link href={href(range, result.page - 1)} className="text-navy hover:opacity-70">→ חדשות יותר</Link> : <span />}
                    <span className="text-ink-faint">עמוד {result.page} מתוך {result.totalPages}</span>
                    {result.page < result.totalPages ? <Link href={href(range, result.page + 1)} className="text-navy hover:opacity-70">ישנות יותר ←</Link> : <span />}
                  </div>
                )}
                <p className="text-[11px] text-ink-faint">הזמן מעוגל לשעה. ההערות נשמרות עד שמוחקים אותן כאן; מחיקה מנקה את הטקסט מהמסד, והדירוג והסיבות נשארים.</p>
              </section>
            </>
          )
        })()}
      </div>
    </main>
  )
}
