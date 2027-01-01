import { groupNotices, makeNotice, type ImportNotice } from '@/lib/import/notices'
import type { ImportResult } from '@/lib/import/types'

/**
 * What a finished import found that the user must act on, kept with the act
 * so the panel under the theater can say it. The Import page shows the whole
 * result after one file; here the years go in one after the other, and what
 * each of them answered was dropped: a year that opened on other balances
 * than its file, or that left verifikat out, looked like one that did not.
 */
export interface ImportRemark {
  /** The fiscal year the import holds, as "2024" or "2024/2025"; null when the result names none. */
  year: string | null
  notice: ImportNotice
}

/** The `action` notices, and the verifikat with amounts the import left out. An empty verifikat holds nothing to miss. */
export function importRemarks(result: Pick<ImportResult, 'notices' | 'details'>): ImportRemark[] {
  const { fiscalYear, skippedVouchers } = result.details ?? {}
  const [from, to] = [fiscalYear?.start?.slice(0, 4), fiscalYear?.end?.slice(0, 4)]
  const year = from && to ? (from === to ? from : `${from}/${to}`) : null
  const leftOut = skippedVouchers ? skippedVouchers.total - skippedVouchers.empty : 0
  return [
    ...(leftOut > 0 ? [makeNotice('sie_vouchers_left_out', 'action', { count: leftOut })] : []),
    ...groupNotices(result.notices ?? []).actions,
  ].map((notice) => ({ year, notice }))
}

/** The remarks of another year added to the ones held; the same one is said once. */
export function addImportRemarks(held: readonly ImportRemark[] | undefined, added: readonly ImportRemark[]): ImportRemark[] {
  const byText = new Map([...(held ?? []), ...added].map((remark) => [JSON.stringify([remark.year, remark.notice.code, remark.notice.params]), remark]))
  return [...byText.values()]
}
