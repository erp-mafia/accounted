import { MAX_ROWS_PER_REQUEST } from '@/lib/lists/collect-pages'
import { MAX_LISTED_ROW_VOUCHERS } from '@/lib/reconciliation/limits'

export interface ListedRowVouchers {
  entryIds: string[]
  /**
   * What is left out: `here`, verifikat the page holds and names when asked
   * to; `not_read`, a split that filled the embedded list PostgREST cuts at
   * MAX_ROWS_PER_REQUEST, so there may be more than the page has.
   */
  more: 'here' | 'not_read' | null
}

/**
 * Which of a bank row's verifikat the transaction list and the row's drawer
 * name: the first MAX_LISTED_ROW_VOUCHERS, so one split does not fill the
 * list, and every one the page holds once the person asks (`all`).
 */
export function listedRowVouchers(linkedEntryIds: string[], all: boolean): ListedRowVouchers {
  if (!all && linkedEntryIds.length > MAX_LISTED_ROW_VOUCHERS) {
    return { entryIds: linkedEntryIds.slice(0, MAX_LISTED_ROW_VOUCHERS), more: 'here' }
  }
  return { entryIds: linkedEntryIds, more: linkedEntryIds.length >= MAX_ROWS_PER_REQUEST ? 'not_read' : null }
}
