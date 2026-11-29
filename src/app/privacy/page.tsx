import type { Metadata } from 'next'
import Link from 'next/link'
import BackButton from '@/components/ui/BackButton'
import { HEARTBEAT_INTERVAL_MS } from '@/lib/presence/shared'

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://shemkod.com'
// Same build-time flag that renders the beacon, so this page always describes
// what the deployed site actually does.
const PRESENCE_ENABLED = process.env.NEXT_PUBLIC_PRESENCE_ENABLED === 'true'

export const metadata: Metadata = {
  title: 'סטטיסטיקת שימוש ופרטיות',
  description: 'איזה מידע האתר אוסף כדי לדעת כמה משחקים פעילים, לכמה זמן הוא נשמר, ומה לא נאסף.',
  alternates: { canonical: `${siteUrl}/privacy` },
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 flex flex-col gap-3">
      <h2 className="text-xl font-bold text-gray-800">{title}</h2>
      <div className="text-gray-600 leading-relaxed flex flex-col gap-2">{children}</div>
    </section>
  )
}

export default function PrivacyPage() {
  const seconds = Math.round(HEARTBEAT_INTERVAL_MS / 1000)
  return (
    <main className="min-h-screen p-6">
      <div className="max-w-2xl mx-auto">
        <nav className="flex items-center justify-between mb-6">
          <Link href="/" className="font-bold text-gray-900 hover:text-gray-600 transition-colors">
            שם קוד
          </Link>
          <BackButton />
        </nav>

        <h1 className="text-3xl font-bold text-gray-900 mb-2">סטטיסטיקת שימוש ופרטיות</h1>
        <p className="text-gray-500 mb-8">
          הדף מסביר את מדידת השימוש באתר: מה נאסף, למה, ולכמה זמן. הוא לא עוסק בתוכן שאתם שולחים בעצמכם
          (למשל הודעה בטופס המשוב, שנשלחת אלינו בדוא״ל).
        </p>

        <div className="flex flex-col gap-6">
          <Section title="כמה חדרי משחק פעילים עכשיו">
            <p>
              כדי שהלוח יתעדכן בזמן אמת, דף משחק פתוח מחזיק חיבור לשרת הנתונים שלנו (Supabase Realtime). השרת יודע
              ממילא אילו חיבורים כאלה פתוחים ולאיזה משחק כל אחד מהם שייך — זה חלק מהפעלת המשחק. בדפי משחק לא פועלת שום מדידה אחרת.
            </p>
            <p>
              כשמנהל האתר פותח את מסך הניהול, נספר כמה חיבורים כאלה פתוחים כרגע בכל חדר משחק, ומוצג מספר כולל בלבד. לצורך
              הספירה הדפדפן לא שולח שום דבר נוסף, לא נשמרות עוגיות או מזהה במכשיר, ולא נשמר שום תיעוד של הספירה — היא
              מחושבת מחדש בכל צפייה ונעלמת.
            </p>
            <p>
              נספרות לשוניות משחק מחוברות, לא אנשים. בנוסף מוצג כמה משחקים נוצרו בכל
              תקופה, לפי רשומות המשחקים עצמן.
            </p>
          </Section>

          <Section title="משוב בסוף משחק">
            <p>
              בסוף משחק אפשר, אם רוצים, לדרג אותו בלחיצה. זה לא חובה, ושום דבר לא נשלח בלי שלחצתם על דירוג או על
              &quot;שליחת משוב&quot;. מה שנשמר: הדירוג, הסיבות שבחרתם (אם בחרתם), ההערה שכתבתם (אם כתבתם) ושעת השליחה
              מעוגלת לשעה.
            </p>
            <p>
              המשוב לא נשמר יחד עם קוד המשחק, שם, קבוצה או תפקיד, כתובת IP, סוג הדפדפן או המכשיר, ואין עוגייה או מזהה
              שמקשר אותו אליכם — ולכן גם לא נוכל לאתר משוב מסוים שלכם לפי בקשה. אנא אל תכתבו בהערה פרטים אישיים.
            </p>
            <p>
              הדירוגים והסיבות נשמרים לאורך זמן כנתונים סטטיסטיים. הערות כתובות נשמרות עד שמנהל האתר מוחק אותן ידנית;
              מחיקה מנקה את הטקסט מהמסד הפעיל, אבל עותקים שלו עשויים להישאר לזמן מה בגיבויים של ספק האחסון לפי המדיניות
              שלו. אין מחיקה אוטומטית.
            </p>
          </Section>

          <Section title="כתובת IP ונתונים טכניים">
            <p>
              כמו בכל אתר, ספקי האחסון שלנו (Vercel ו־Supabase) מקבלים את כתובת ה־IP שלכם ונתונים טכניים רגילים (כמו סוג
              הדפדפן) כחלק מכל בקשה ומכל חיבור, ועשויים לשמור אותם ביומנים שלהם לפי המדיניות שלהם. ספירת החדרים לא קוראת
              ולא שומרת כתובות IP או נתונים כאלה.
            </p>
          </Section>

          {!PRESENCE_ENABLED ? (
            <Section title="דפים שמחוץ למשחק">
              <p>
                בדפים שאינם חדר משחק (דף הבית, ההוראות וכו׳) האתר אינו מפעיל כרגע שום מדידת שימוש, והדפדפן לא שולח
                לצורך זה שום דבר.
              </p>
            </Section>
          ) : (
            <>
              <Section title="דפים שמחוץ למשחק: למה ומה נשלח">
                <p>
                  כדי לדעת כמה אנשים נמצאים באתר מחוץ לחדרי המשחק, ובכמה דפים כאלה נכנסים בכל יום — מספרים כלליים שעוזרים
                  לנו לתחזק ולשפר את האתר. המידע לא משמש לפרסום, לא נמכר ולא מועבר לאחרים.
                </p>
                <p>
                  כשדף שאינו חדר משחק פתוח, הדפדפן שולח לשרת שלנו הודעה קצרה בכניסה לדף, במעבר בין דפים, כשהלשונית מוסתרת או
                  חוזרת להיות גלויה, ביציאה מהדף, וכל {seconds} שניות בערך כשהלשונית גלויה. בדף משחק לא נשלחת שום הודעה כזו.
                  ההודעה כוללת:
                </p>
                <ul className="list-disc list-inside text-sm flex flex-col gap-1">
                  <li>סוג הדף: דף הבית, הוראות או אחר;</li>
                  <li>האם הלשונית גלויה כרגע;</li>
                  <li>
                    מספר אקראי שמזהה את הלשונית. הוא נוצר כשהדף נטען, נשמר רק בזיכרון של הדף, ונעלם כשסוגרים או
                    מרעננים את הלשונית.
                  </li>
                </ul>
              </Section>

              <Section title="מה לא נאסף">
                <ul className="list-disc list-inside text-sm flex flex-col gap-1">
                  <li>אין עוגיות למדידה, ושום דבר לא נשמר במכשיר שלכם (גם לא ב־localStorage).</li>
                  <li>אין מזהה קבוע: אי אפשר לקשר בין שני ביקורים, שני ימים או שני מכשירים, ולכן גם לא נספרים &quot;מבקרים ייחודיים&quot;.</li>
                  <li>אין כלי מדידה של צד שלישי ואין &quot;טביעת אצבע&quot; של הדפדפן.</li>
                  <li>לא נשלחים כתובת הדף המלאה, קישור המרגל או מה שכתוב במשחק.</li>
                </ul>
              </Section>

              <Section title="כתובת IP בהודעות האלה">
                <p>
                  כתובת ה־IP לא נשמרת בנתוני הסטטיסטיקה. כדי למנוע שימוש לרעה, נשמר ממנה ערך מגובב (hash) עם מפתח
                  סודי שמתחלף מדי יום, שמשמש רק להגבלת כמות הבקשות, ונמחק תוך שעה.
                </p>
              </Section>

              <Section title="לכמה זמן">
                <ul className="list-disc list-inside text-sm flex flex-col gap-1">
                  <li>רשומת לשונית פתוחה: עד שעה אחרי הפעילות האחרונה שלה.</li>
                  <li>הערך המגובב של כתובת ה־IP: עד שעה.</li>
                  <li>
                    מונים יומיים כלליים (כמה פעמים נטענו דפים שמחוץ למשחק בכל יום): נשמרים לאורך זמן. הם מספרים בלבד, בלי
                    שום מזהה.
                  </li>
                </ul>
              </Section>
            </>
          )}

          <Section title="שאלות">
            <p>אפשר לפנות אלינו דרך כפתור המשוב באתר.</p>
          </Section>
        </div>
      </div>
    </main>
  )
}
