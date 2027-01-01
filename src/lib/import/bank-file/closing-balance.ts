/**
 * A statement's closing balance: the running balance after its last row. Files list rows newest
 * first or oldest first and several rows share a day, so the last row is found from the balances
 * themselves: on the newest day, the row whose balance no other row starts from (a row's opening
 * balance is its balance less its amount). Null when the file has no balances or that row is not
 * one.
 */
export function statementClosingBalance(
  rows: ReadonlyArray<{ date: string; amount: number; balance?: number | null }>,
): { date: string; balance: number } | null {
  const withBalance = rows.filter((r) => typeof r.balance === 'number' && Number.isFinite(r.balance))
  if (withBalance.length === 0) return null
  const newest = withBalance.reduce((max, r) => (r.date > max ? r.date : max), withBalance[0].date)
  const cents = (n: number) => Math.round(n * 100)
  // Only the newest day's rows: an older row may start from the same balance (an account opened
  // at 0 and closing at 0 years later).
  const day = withBalance.filter((r) => r.date === newest)
  const opening = new Set(day.map((r) => cents((r.balance as number) - r.amount)))
  const ends = day.filter((r) => !opening.has(cents(r.balance as number)))
  if (ends.length !== 1) return null
  return { date: newest, balance: cents(ends[0].balance as number) / 100 }
}
