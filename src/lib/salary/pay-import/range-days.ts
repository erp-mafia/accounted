/**
 * The days an absence range of a pay file covers: every day, or Monday to
 * Friday when weekends are skipped. Counted, not walked: a file decides the
 * range. Client-safe: the import dialog counts each employee's days with it.
 */
const DAY_MS = 86_400_000

export function rangeDays(from: string, to: string, includeWeekends: boolean): number {
  const start = Date.parse(`${from}T00:00:00Z`)
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - start) / DAY_MS) + 1
  if (days <= 0) return 0
  if (includeWeekends) return days
  const weeks = Math.floor(days / 7)
  let weekdays = weeks * 5
  const firstWeekday = new Date(start).getUTCDay()
  for (let i = 0; i < days % 7; i += 1) {
    const weekday = (firstWeekday + weeks * 7 + i) % 7
    if (weekday !== 0 && weekday !== 6) weekdays += 1
  }
  return weekdays
}
