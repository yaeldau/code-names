import type { Metadata } from 'next'
import Link from 'next/link'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import AdminHeader from '@/components/admin/AdminHeader'
import AutoRefresh from '@/components/admin/AutoRefresh'
import GameStatusBadge from '@/components/admin/GameStatusBadge'
import { getLiveSnapshot } from '@/lib/admin/live'
import { getRoomsSnapshot } from '@/lib/admin/rooms'
import { buildActivity, metricText, type Metric, type Range } from '@/lib/admin/activity'
import { jerusalemDateTime } from '@/lib/admin/datetime'
import { HEARTBEAT_INTERVAL_MS, ONLINE_THRESHOLD_SECONDS } from '@/lib/presence/shared'

// Protected by middleware.ts (/admin/:path*). Always rendered fresh.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'פעילות חיה',
  robots: { index: false, follow: false },
}

// Non-game pages are measured by the D1/E1 heartbeat only when this build flag
// is on. Off (the default): nothing is queried for them and they show "לא נמדד".
const HEARTBEAT_ENABLED = process.env.NEXT_PUBLIC_PRESENCE_ENABLED === 'true'

const TEAM_LABEL: Record<string, string> = { red: 'אדום', blue: 'כחול' }

/** Oldest open connection: date on the first line, time on the second (Israel time). */
function ConnectedSince({ iso }: { iso: string }) {
  const dt = jerusalemDateTime(iso)
  if (!dt) return <span className="text-ink-faint">—</span>
  return (
    <time dateTime={iso} className="inline-flex flex-col items-end leading-tight whitespace-nowrap" dir="ltr">
      <span>{dt.date}</span>
      <span className="text-ink-faint">{dt.time}</span>
    </time>
  )
}

function Stat({ label, m, hint }: { label: string; m: Metric; hint?: string }) {
  const muted = m.kind !== 'value'
  return (
    <div className="rounded-2xl border border-border bg-surface p-4 text-center">
      <div className={`font-bold tabular-nums ${muted ? 'text-base text-ink-faint py-1' : 'text-2xl text-navy'}`}>{metricText(m)}</div>
      <div className="text-xs text-ink-soft">{label}</div>
      {hint && <div className="mt-0.5 text-[11px] text-ink-faint">{hint}</div>}
    </div>
  )
}

function RangeRow({ label, r }: { label: string; r: Range }) {
  const cell = (m: Metric) => <td className={`p-2.5 ${m.kind === 'value' ? '' : 'text-ink-faint'}`}>{metricText(m)}</td>
  return (
    <tr className="border-b border-border last:border-0">
      <td className="p-2.5 font-medium">{label}</td>
      {cell(r.today)}{cell(r.d7)}{cell(r.d30)}{cell(r.total)}
    </tr>
  )
}

function Alert({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="rounded-2xl border border-game-red/30 bg-game-red-tint p-4 text-sm text-game-red">
      {children}
    </p>
  )
}

export default async function AdminLivePage() {
  const service: SupabaseClient = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const [rooms, heartbeat] = await Promise.all([
    getRoomsSnapshot(service),
    HEARTBEAT_ENABLED ? getLiveSnapshot(service) : Promise.resolve(null),
  ])
  const a = buildActivity(rooms, heartbeat, HEARTBEAT_ENABLED)
  const nonGameHint = a.nonGameVisibleTabs.kind === 'value' ? `מתוכן גלויות: ${a.nonGameVisibleTabs.n}` : undefined

  return (
    <main className="min-h-screen p-4 sm:p-6">
      <div className="max-w-3xl mx-auto flex flex-col gap-6">
        <AdminHeader title="פעילות חיה" backHref="/admin" />

        {a.generatedAt && <AutoRefresh generatedAt={a.generatedAt} />}

        {rooms.state === 'unavailable' && (
          <p className="rounded-2xl border border-border bg-surface p-4 text-sm text-ink-soft">
            ספירת חדרי המשחק עדיין לא הופעלה בסביבה הזו (מיגרציה 013 לא הוחלה).
          </p>
        )}
        {a.errors.includes('rooms') && <Alert>לא הצלחנו לטעון את נתוני חדרי המשחק. המספרים אינם מוצגים כדי לא להטעות — נסו לרענן.</Alert>}
        {a.errors.includes('rooms-live') && (
          <Alert>לא ניתן לקרוא כרגע את חיבורי הזמן־אמת של המשחק (ייתכן ש־Supabase שינו מבנה פנימי). הנתונים החיים על חדרי המשחק אינם מוצגים.</Alert>
        )}
        {a.errors.includes('heartbeat') && <Alert>לא הצלחנו לטעון את נתוני הדפים שמחוץ למשחק. המספרים שלהם אינם מוצגים.</Alert>}
        {HEARTBEAT_ENABLED && heartbeat?.state === 'unavailable' && (
          <p className="rounded-2xl border border-border bg-surface p-4 text-sm text-ink-soft">
            מדידת הדפים שמחוץ למשחק מופעלת, אבל המיגרציה שלה (012) לא הוחלה בסביבה הזו.
          </p>
        )}
        {a.budget && (a.budget.paused || a.budget.beatsToday >= a.budget.cap) && (
          <Alert>
            {a.budget.paused
              ? 'מדידת הדפים שמחוץ למשחק מושבתת ידנית — הנתונים שלהם אינם מתעדכנים.'
              : `הגענו לתקציב היומי של מדידת הדפים שמחוץ למשחק (${a.budget.cap.toLocaleString('he-IL')} בקשות). המספרים שלהם יחסרו עד מחר.`}
          </Alert>
        )}

        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-ink-soft">עכשיו באתר</h2>
          <div className="grid grid-cols-3 gap-3">
            <Stat label="סה״כ לשוניות מחוברות" m={a.totalTabs} />
            <Stat label="לשוניות מחוץ לחדרי משחק" m={a.nonGameTabs} hint={nonGameHint} />
            <Stat label="לשוניות בחדרי משחק" m={a.gameTabs} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="חדרי משחק מאוכלסים" m={a.occupiedRooms} />
            <Stat label="מתוכם משחק שלא הסתיים" m={a.roomsInProgress} />
          </div>
          <p className="text-[11px] text-ink-faint leading-relaxed">
            נספרות לשוניות דפדפן, לא אנשים: אדם עם שתי לשוניות נספר פעמיים, ומכשיר אחד שמשמש כמה שחקנים נספר פעם אחת. כל
            המספרים הם הערכה. לשוניות בחדרי משחק נספרות לפי חיבור הזמן־אמת של המשחק: לשונית שנסגרה נספרת עוד כ־15 שניות,
            לשונית מושהית (למשל בטלפון) עד כדקה וחצי, ולשונית שמתחברת מחדש עלולה להיספר פעמיים לכמה שניות.
            {HEARTBEAT_ENABLED
              ? ` לשוניות מחוץ למשחק מדווחות כל ${Math.round(HEARTBEAT_INTERVAL_MS / 1000)} שניות כשהן גלויות, ונספרות עד ${ONLINE_THRESHOLD_SECONDS} שניות אחרי הדיווח האחרון.`
              : ' מדידת הדפים שמחוץ למשחק (דף הבית, ההוראות וכו׳) כבויה, ולכן אין להם מספרים ואין סה״כ לאתר — המספרים כאן מתייחסים לחדרי המשחק בלבד.'}
          </p>
          {a.roomsRough && (
            <p className="text-[11px] text-ink-soft">
              שימו לב: חלק מחיבורי המשחק לא תאמו את המבנה הצפוי (חיבור באמצע הקמה או ניתוק, או גרסה אחרת של דף המשחק), ולכן
              המספרים של חדרי המשחק כרגע גסים יותר מהרגיל.
            </p>
          )}
        </section>

        {a.rooms && (
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-semibold text-ink-soft">חדרים מאוכלסים עכשיו</h2>
            {a.rooms.length === 0 ? (
              <p className="text-sm text-ink-faint">אין כרגע לשוניות מחוברות לאף חדר משחק.</p>
            ) : (
              <div className="overflow-x-auto rounded-2xl border border-border bg-surface">
                <table className="w-full text-sm">
                  <thead className="text-xs text-ink-faint">
                    <tr className="border-b border-border">
                      <th className="p-2.5 text-start font-medium">קוד</th>
                      <th className="p-2.5 text-start font-medium">מצב</th>
                      <th className="p-2.5 text-start font-medium">תור</th>
                      <th className="p-2.5 text-start font-medium">נותרו (אדום/כחול)</th>
                      <th className="p-2.5 text-start font-medium">לשוניות</th>
                      <th className="p-2.5 text-start font-medium">מחובר מאז</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.rooms.map((room) => (
                      <tr key={room.code} className="border-b border-border last:border-0">
                        <td className="p-2.5">
                          {/* Admin inspector page: no spymaster token anywhere. */}
                          <Link href={`/admin/games/${room.code}`} className="font-mono font-semibold text-navy hover:opacity-70">
                            {room.code}
                          </Link>
                        </td>
                        <td className="p-2.5"><GameStatusBadge status={room.status} /></td>
                        <td className="p-2.5">
                          {room.status === 'finished'
                            ? (room.winner ? `ניצחון ל${TEAM_LABEL[room.winner]}` : '—')
                            : TEAM_LABEL[room.current_team] ?? '—'}
                        </td>
                        <td className="p-2.5 tabular-nums">{room.red_remaining} / {room.blue_remaining}</td>
                        <td className="p-2.5 tabular-nums">≈ {room.tabs}</td>
                        <td className="p-2.5 tabular-nums text-ink-soft"><ConnectedSince iso={room.connected_since} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-[11px] text-ink-faint">&quot;מחובר מאז&quot; = החיבור הוותיק ביותר שעדיין פתוח בחדר. חיבור ישן מאוד יכול להעיד על לשונית שנשכחה פתוחה.</p>
          </section>
        )}

        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-ink-soft">היסטוריה (מספרים מצטברים בלבד)</h2>
          <div className="overflow-x-auto rounded-2xl border border-border bg-surface">
            <table className="w-full text-sm">
              <thead className="text-xs text-ink-faint">
                <tr className="border-b border-border">
                  <th className="p-2.5 text-start font-medium"></th>
                  <th className="p-2.5 text-start font-medium">היום</th>
                  <th className="p-2.5 text-start font-medium">7 ימים</th>
                  <th className="p-2.5 text-start font-medium">30 יום</th>
                  <th className="p-2.5 text-start font-medium">סה״כ</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                <RangeRow label="טעינות דף מחוץ למשחק" r={a.nonGamePageLoads} />
                <RangeRow label="משחקים שנוצרו" r={a.gamesCreated} />
              </tbody>
            </table>
          </div>
          <p className="text-[11px] text-ink-faint leading-relaxed">
            &quot;טעינות דף מחוץ למשחק&quot; = לשונית שדיווחה לראשונה מדף שאינו משחק (טעינת דף, או חזרה ממשחק באותה לשונית). זה
            לא מספר הביקורים באתר: כניסות ישירות לקישור של משחק לא נספרות כאן, ואין ספירת אנשים ייחודיים.
            {a.trackingSince ? ` נתונים מאז ${a.trackingSince}.` : ''}
            {a.budget && ` בקשות מדידה היום: ${a.budget.beatsToday.toLocaleString('he-IL')} מתוך תקציב ${a.budget.cap.toLocaleString('he-IL')}.`}
            {' '}&quot;משחקים שנוצרו&quot; מגיע מטבלת המשחקים עצמה (ימים לפי שעון ישראל) וכולל משחקים שנפתחו ולא שוחקו.
          </p>
        </section>
      </div>
    </main>
  )
}
