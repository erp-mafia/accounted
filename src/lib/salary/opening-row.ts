/**
 * What kind of employee_opening_balances row a reader holds.
 *
 * A row added after the employee's first booked salary run is advance_only
 * (migration 20261213190500): it holds the förskott pool and the
 * förskottsskuld and nothing else. Every reader of the cutover figures (YTD,
 * the karens adjustment, paid days, sparade dagar, the as-of date) treats the
 * employee as having no opening row; only the förskott readers use it.
 *
 * Readers select every column ('*') rather than naming advance_only: in the
 * minutes between a deploy and the migration that adds the column, a named
 * column fails every read with 42703, where '*' returns the row without it
 * and isAdvanceOnlyOpening reads that as false, which every row then is.
 */
export function isAdvanceOnlyOpening(row: { advance_only?: unknown } | null | undefined): boolean {
  return row?.advance_only === true
}
