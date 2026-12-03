/**
 * Which rows the Transaktioner "Alla" list shows under each filter chip.
 *
 * An ignored row (is_ignored) is neither booked nor waiting: it has its own
 * chip so it can be found again and restored where the ignore confirmation
 * says it can (crm#1612). Before, it showed under Alla as an unbooked row with
 * a Bokför button and no way to tell it was ignored.
 *
 * Skattekonto rows carry no is_business flag, so only Alla shows them. An
 * ignored skattekonto row is restored on the Skattekonto page (its Ignorerade
 * band); the list fetch never loads them, and one ignored in this session
 * leaves the list instead of showing as unbooked.
 */
export type HistoryFilter = 'all' | 'business' | 'private' | 'ignored'

export function bankRowMatchesHistoryFilter(
  row: { is_business: boolean | null; is_ignored?: boolean | null },
  filter: HistoryFilter,
): boolean {
  const ignored = row.is_ignored === true
  switch (filter) {
    case 'all':
      return true
    case 'ignored':
      return ignored
    case 'business':
      return !ignored && row.is_business === true
    case 'private':
      return !ignored && row.is_business === false
  }
}

export function skattekontoRowMatchesHistoryFilter(
  row: { is_ignored?: boolean | null },
  filter: HistoryFilter,
): boolean {
  return filter === 'all' && row.is_ignored !== true
}

const HISTORY_FILTERS: readonly HistoryFilter[] = ['all', 'business', 'private', 'ignored']

/**
 * The address parameter that opens Transaktioner's Alla on one chip
 * (?view=history&filter=ignored), so a link from another page lands where its
 * rows are. A link without it, or with an unknown value, opens on Alla.
 */
export const HISTORY_FILTER_PARAM = 'filter'

/** The chip an address names, or null when it names none. */
export function historyFilterFromParam(value: string | null | undefined): HistoryFilter | null {
  return HISTORY_FILTERS.find((f) => f === value) ?? null
}

/**
 * Alla under Ignorerade, where an ignored bank row is restored one by one:
 * the way to the rows another page marked (Att bokföra's "Visa ignorerade").
 */
export const IGNORED_ROWS_HREF = `/transactions?view=history&${HISTORY_FILTER_PARAM}=ignored`
