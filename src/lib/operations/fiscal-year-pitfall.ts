/**
 * The pitfall of an endpoint whose booking opens the next räkenskapsår
 * (lib/bookkeeping/next-fiscal-year.ts): which date opens one, where the dry
 * run names it, and what any other date without an open year answers.
 */
export function opensFiscalYearPitfall(date: string, namedIn: string, otherDates: string): string {
  return (
    `${date} in the räkenskapsår right after the latest one, at most three months ahead, creates that year with the booking ` +
    `(the dry run names it in ${namedIn}), unless the latest is the company's first, is shorter than twelve months and can be extended. ` +
    `Any other date without an open fiscal year answers ${otherDates}.`
  )
}
