import type { StoredDeductionBuyer } from '@/types'
import { expandPersonnummerTo12, validatePersonnummer } from '@/lib/salary/personnummer-format'
import type { ClaimLine } from './claim-amounts'
import {
  DEDUCTION_BUYERS_MIN,
  DEDUCTION_BUYER_ERRORS,
  buyerCapWarnings,
  buyerSplitError,
  isCustomerName,
  parseShares,
  sharePercent,
  splitInvoiceDeduction,
} from './deduction-buyers'

/**
 * The invoice editor's rows for the buyers who share a skattereduktion: pure
 * functions, since the repo renders no components in tests. The rules
 * themselves are deduction-buyers.ts, which the server saves by.
 *
 * Under two rows the editor shows the one personnummer field instead. A
 * single row is then what a draft that was shared keeps of its remaining
 * buyer, whose stored number has no other name than its id.
 */
export interface BuyerFormRow {
  /** A stored buyer of the draft: its number is kept when none is typed. */
  id?: string
  name: string
  personnummer: string
  /** Percent as typed ("33,33" or "33,33 %"); empty on every row is equal parts. */
  share: string
}

export const EMPTY_BUYER_ROW: BuyerFormRow = { name: '', personnummer: '', share: '' }

/** Rows for a stored list; a copy keeps who and how much, never the stored number. */
export function buyerFormRows(
  buyers: readonly Pick<StoredDeductionBuyer, 'id' | 'name' | 'share_bp'>[] | null | undefined,
  options: { copy?: boolean } = {},
): BuyerFormRow[] {
  return (buyers ?? []).map((buyer) => ({
    ...(options.copy ? {} : { id: buyer.id }),
    name: buyer.name,
    personnummer: '',
    share: String(sharePercent(buyer) ?? '').replace('.', ','),
  }))
}

export function isSharing(rows: readonly BuyerFormRow[] | null | undefined): rows is BuyerFormRow[] {
  return (rows?.length ?? 0) >= DEDUCTION_BUYERS_MIN
}

/** Percent as typed: null when empty, NaN when it is no share. */
function typedShare(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const digits = /^(\d{1,3}(?:[.,]\d{1,2})?)\s*%?$/.exec(trimmed)?.[1]
  const value = digits ? Number(digits.replace(',', '.')) : NaN
  return value > 0 ? value : NaN
}

/** From the one personnummer field to two buyers: what is filled in becomes the first. */
export function startSharing(
  rows: readonly BuyerFormRow[],
  single: { name: string; personnummer: string },
): BuyerFormRow[] {
  const [first] = rows
  return [
    { ...(first ?? { ...EMPTY_BUYER_ROW, name: single.name }), personnummer: single.personnummer, share: '' },
    { ...EMPTY_BUYER_ROW },
  ]
}

/** Without one buyer. With one left, its typed number goes to the one personnummer field. */
export function removeBuyer(
  rows: readonly BuyerFormRow[],
  index: number,
): { rows: BuyerFormRow[]; personnummer: string | null } {
  const left = rows.filter((_, i) => i !== index)
  if (left.length >= DEDUCTION_BUYERS_MIN) return { rows: left, personnummer: null }
  return { rows: left.map((row) => ({ ...row, personnummer: '', share: '' })), personnummer: left[0]?.personnummer ?? '' }
}

export interface BuyerFormState {
  /** Every field that is needed is filled in. */
  complete: boolean
  /** Why the buyers cannot be saved as they stand, in Swedish; null while fields are merely empty. */
  problem: string | null
  /** Each buyer's kronor, null until they can be stated. */
  amounts: Array<number | null>
  /** The yearly ceilings, each buyer's part against them. */
  capWarnings: string[]
}

/** `customer`: who the invoice is to, and whether the draft or the customer card has their number. */
export function buyerFormState(
  rows: readonly BuyerFormRow[],
  lines: readonly ClaimLine[],
  options: { customer: { name: string | null; hasNumber: boolean }; kronor: boolean },
): BuyerFormState {
  const nobody = rows.map(() => null)
  const numbers = rows.map((row) => row.personnummer.trim())
  const digits = numbers.map((number) => (number ? expandPersonnummerTo12(number) : null))
  const complete = rows.every(
    (row, i) =>
      row.name.trim() &&
      (numbers[i] || row.id || (options.customer.hasNumber && isCustomerName(row.name, options.customer.name))),
  )
  const stop = (problem: string): BuyerFormState => ({ complete, problem, amounts: nobody, capWarnings: [] })

  if (!options.kronor) return stop(DEDUCTION_BUYER_ERRORS.currency)
  const percents = rows.map((row) => typedShare(row.share))
  if (percents.some((percent) => Number.isNaN(percent))) return stop(DEDUCTION_BUYER_ERRORS.shareInvalid)
  const shares = parseShares(percents)
  if (!shares.ok) return stop(shares.error)
  const names = rows.map((row, i) => row.name.trim() || `Köpare ${i + 1}`)
  const split = splitInvoiceDeduction(lines, shares.shares.map((share_bp) => ({ share_bp })))
  if (!split.ok) return stop(buyerSplitError(split, names))

  // A number still being typed is not a wrong one: only a full length is judged.
  const wrong = numbers.findIndex(
    (number, i) => number.replace(/\D/g, '').length >= 10 && !(digits[i] && validatePersonnummer(digits[i]).valid),
  )
  const typed = digits.filter((number) => number !== null)
  return {
    complete,
    problem:
      wrong !== -1
        ? DEDUCTION_BUYER_ERRORS.personnummerInvalid(names[wrong])
        : new Set(typed).size < typed.length
          ? DEDUCTION_BUYER_ERRORS.personnummerRepeated
          : null,
    amounts: split.buyers.map((buyer) => buyer.total),
    capWarnings: buyerCapWarnings(names, split.buyers),
  }
}

export interface BuyerPayload {
  id?: string
  name?: string
  personnummer?: string
  share_percent?: number
}

/**
 * What a save sends: the list, or undefined when the one personnummer field
 * speaks for the invoice. One remaining buyer is a list of one, which takes a
 * stored list off the draft and keeps that buyer's number, or with no number
 * of their own the customer's. It goes without a name, which one buyer does
 * not store.
 */
export function buyersPayload(
  rows: readonly BuyerFormRow[] | null | undefined,
  singlePersonnummer: string | null | undefined,
): BuyerPayload[] | undefined {
  if (!rows?.length) return undefined
  if (!isSharing(rows) && singlePersonnummer?.trim()) return undefined
  return rows.map((row) => {
    const share = typedShare(row.share)
    return {
      ...(row.id ? { id: row.id } : {}),
      ...(isSharing(rows) ? { name: row.name.trim() } : {}),
      ...(row.personnummer.trim() ? { personnummer: row.personnummer.trim() } : {}),
      // 0 is no share, so the server refuses it. NaN would reach it as null: equal parts.
      ...(share === null ? {} : { share_percent: Number.isNaN(share) ? 0 : share }),
    }
  })
}
