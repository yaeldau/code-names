/**
 * Israel-local date and time for admin tables: date "DD/MM/YYYY" and time
 * "HH:mm" (24-hour), in Asia/Jerusalem — Intl applies daylight saving time.
 * Built from formatToParts so the output is plain digits and "/" / ":" with no
 * locale-specific characters (e.g. RTL marks) whatever the runtime locale data.
 * Returns null for a missing or unparseable timestamp.
 */
const FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export function jerusalemDateTime(iso: string | null | undefined): { date: string; time: string } | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return null
  const parts: Record<string, string> = {}
  for (const p of FORMAT.formatToParts(new Date(ms))) parts[p.type] = p.value
  return {
    date: `${parts.day}/${parts.month}/${parts.year}`,
    time: `${parts.hour}:${parts.minute}`,
  }
}
