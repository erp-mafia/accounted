/**
 * Begränsat momsavdrag on a supplier invoice row (crm#1617).
 *
 * Some purchases carry full Swedish moms on the invoice but give only part of
 * it as ingående moms (ML 2023:200 13 kap.): half the moms on leasing or
 * hiring a personbil, the moms on at most 300 kr per person on
 * representation. The part that cannot be deducted is a cost, so it belongs
 * on the row's cost account, not on 2641, and the payable stays the invoice
 * total.
 *
 * The editor keeps the row as the invoice states it (net amount, moms sats)
 * plus the share of its moms the person deducts (`vat_deduction_share`, a
 * share so that a corrected amount or moms sats keeps the deduction in
 * proportion; the editor shows and takes it in kronor). The registration takes
 * the shape every create path already books (CreateSupplierInvoiceItemSchema
 * `vat_amount`, rowInputVat): the row's amount grows by the non-deductible
 * moms and its vat_amount is the deductible part. A row whose moms is not
 * deductible at all goes at 0 % with the moms in its amount, because a stored
 * vat_amount of 0 reads as "nothing stored" and would be recomputed from the
 * rate. Pure, so the editor, its review dialog and the payload agree, and the
 * MCP inbox door (deductStagedLines) books a row the way the editor does.
 *
 * Under omvänd skattskyldighet the same share limits the moms the buyer
 * self-assesses (ML 2023:200 13 kap. 29 §, blandad verksamhet): the row is
 * the supplier's net and stays so, because the fiktiv moms is computed on it.
 * The share travels as reverse_charge_deduction_share and the registration
 * books it (reverseChargeNonDeductibleVat): the output moms whole, 2645|2647
 * the share, the rest on the row's cost account.
 */

import { isPersonbilLeaseOrHireAccount } from '@/lib/bookkeeping/personbil-accounts'
import { netVat } from '@/lib/bookkeeping/gross-split'
import { multiplyOre, roundOre } from '@/lib/money'
import { reverseChargeRateOf } from './reverse-charge-rate'

export interface LimitedDeductionRow {
  amount: number
  vat_rate: number
  /** The moms the row books: set only by bookLimitedDeduction, the deductible part. */
  vat_amount?: number
  /**
   * The row's moms as the invoice states it, when the door has the figure
   * (the MCP inbox door: the row's part of the document's moms). The editor's
   * rows carry none: their moms is amount × moms sats.
   */
  invoiced_vat?: number
  /** The share (0 to 1) of the row's moms the person deducts; undefined means all of it. */
  vat_deduction_share?: number
}

export interface BookedLimitedDeduction<T> {
  /** The rows as the registration books them, without vat_deduction_share. */
  items: T[]
  /** Per row, the moms booked as cost instead of ingående moms. */
  nonDeductibleVat: number[]
}

/** The row's moms as the invoice states it: its invoiced_vat, else amount × moms sats. */
export function invoicedRowVat(row: Pick<LimitedDeductionRow, 'amount' | 'vat_rate' | 'invoiced_vat'>): number {
  if (typeof row.invoiced_vat === 'number' && Number.isFinite(row.invoiced_vat)) return roundOre(row.invoiced_vat)
  return netVat(roundOre(row.amount || 0), row.vat_rate || 0)
}

/** The moms deducted on a row at a share of its moms, in whole öre. */
export function deductibleRowVat(row: Pick<LimitedDeductionRow, 'amount' | 'vat_rate' | 'invoiced_vat'>, share: number): number {
  const full = invoicedRowVat(row)
  const deducted = multiplyOre(full, share)
  // Between 0 and the row's moms on either side: a reverse-charge rabatt
  // row's moms is negative (reverseChargeDeductionRow).
  const held = full >= 0 ? Math.min(Math.max(deducted, 0), full) : Math.max(Math.min(deducted, 0), full)
  return held === 0 ? 0 : held
}

/**
 * The share of a row's moms that a deduction typed in kronor is, the other way
 * round from deductibleRowVat. Both are negative on a reverse-charge rabatt
 * row, so the share is the same as on any other.
 */
export function typedDeductionShare(rowVat: number, kronor: number): number {
  return rowVat === 0 ? 0 : kronor / rowVat
}

// The personbil leasing and hire accounts have their home in the ledger,
// beside the booking templates they are read from, so the voucher warnings
// guard can ask them too. Re-exported for this module's callers.
export { PERSONBIL_LEASE_HIRE_ACCOUNTS, isPersonbilLeaseOrHireAccount } from '@/lib/bookkeeping/personbil-accounts'

/**
 * Whether a supplier invoice row deducts all the moms on leasing or hiring a
 * personbil: a row on one of those accounts with moms and no share given.
 * Hiring a personbil gives at most half the moms on the hire (ML 2023:200
 * 13 kap. 22 §), all of it only when the car is hired out again, used as a
 * taxi, for transporting the dead or in taxable driving instruction (13 kap.
 * 21 §), so the row is warned about, never stopped. The editor's caption and
 * the MCP inbox door's note to the agent ask it.
 */
export function personbilRowDeductsAllVat(
  row: { account_number?: string | null; vat_deduction_share?: number | null },
  rowVat: number,
): boolean {
  return isPersonbilLeaseOrHireAccount(row.account_number) && rowVat > 0 && row.vat_deduction_share == null
}

/**
 * Whether an invoice's rows can carry a limited deduction: not under reverse
 * charge (self-assessed moms is not the supplier's moms) and not on a
 * self-billing invoice, which we issue in the supplier's name and which must
 * state the supply's own net and moms.
 */
export function limitedDeductionApplies(invoice: { reverse_charge: boolean; is_self_billed?: boolean }): boolean {
  return !invoice.reverse_charge && invoice.is_self_billed !== true
}

/**
 * The rows the registration books. A deduction only applies to a row with
 * moms on a positive amount, on an invoice where limitedDeductionApplies; it
 * is held between 0 and the row's moms.
 */
export function bookLimitedDeduction<T extends LimitedDeductionRow>(
  items: readonly T[],
  applies: boolean,
): BookedLimitedDeduction<T> {
  const nonDeductibleVat: number[] = []
  const booked = items.map((item) => {
    const { vat_deduction_share: share, ...row } = item
    const full = invoicedRowVat(item)
    if (!applies || share == null || full <= 0) {
      nonDeductibleVat.push(0)
      return row as T
    }
    const deductible = deductibleRowVat(item, share)
    const nonDeductible = roundOre(full - deductible)
    nonDeductibleVat.push(nonDeductible)
    if (nonDeductible === 0) return row as T
    const amount = roundOre(roundOre(item.amount) + nonDeductible)
    if (deductible === 0) return { ...row, amount, vat_rate: 0, vat_amount: undefined } as T
    return { ...row, amount, vat_amount: deductible } as T
  })
  return { items: booked, nonDeductibleVat }
}

export interface StatedVatDeduction {
  /** The moms the change books as cost: what the rows deduct now less the stated moms. */
  nonDeductibleVat: number
  /** The rows the change touches: the share each then deducts and that moms in kronor. */
  rows: Array<{ index: number; share: number; deductibleVat: number }>
}

/**
 * Begränsat momsavdrag from the invoice's Moms field (crm#1954): a person who
 * types the moms they deduct, lower than the moms the rows carry, gets the
 * rest booked as cost, so the ingående moms booked is the moms they typed.
 *
 * The whole difference goes on one row where it fits: a personbil leasing or
 * hire row first (isPersonbilLeaseOrHireAccount), else the row with the most
 * moms still deducted. A difference larger than that row's moms takes the
 * next row in the same order. A row's existing deduction counts: only what
 * the rows still deduct beyond the stated moms is moved. Shares come from the
 * row's own moms (invoicedRowVat) so deductibleRowVat gives each figure back
 * to the öre.
 *
 * Null when there is nothing to book: no limited deduction applies, or the
 * stated moms is negative or not below what the rows deduct. A stated moms
 * of 0 or more never asks for more than the rows deduct, so no row goes
 * below 0.
 */
export function deductionForStatedVat<T extends LimitedDeductionRow & { account_number?: string }>(
  items: readonly T[],
  statedVat: number,
  applies: boolean,
): StatedVatDeduction | null {
  if (!applies || !Number.isFinite(statedVat) || statedVat < 0) return null
  const toOre = (kronor: number) => Math.round(roundOre(kronor) * 100)
  const rows = items.map((item, index) => {
    const fullOre = toOre(invoicedRowVat(item))
    // As bookLimitedDeduction books it: a share only moves moms on a row that has some.
    const deductibleOre = fullOre > 0 && item.vat_deduction_share != null
      ? toOre(deductibleRowVat(item, item.vat_deduction_share))
      : fullOre
    return { index, fullOre, deductibleOre, personbil: isPersonbilLeaseOrHireAccount(item.account_number) }
  })
  const gapOre = rows.reduce((sum, row) => sum + row.deductibleOre, 0) - toOre(statedVat)
  if (gapOre <= 0) return null
  const order = rows
    .filter((row) => row.fullOre > 0 && row.deductibleOre > 0)
    .sort((a, b) => Number(b.personbil) - Number(a.personbil) || b.deductibleOre - a.deductibleOre || a.index - b.index)
  let leftOre = gapOre
  const touched: StatedVatDeduction['rows'] = []
  for (const row of order) {
    if (leftOre === 0) break
    const takeOre = Math.min(leftOre, row.deductibleOre)
    const deductibleOre = row.deductibleOre - takeOre
    touched.push({ index: row.index, share: deductibleOre / row.fullOre, deductibleVat: deductibleOre / 100 })
    leftOre -= takeOre
  }
  return { nonDeductibleVat: gapOre / 100, rows: touched }
}

/** A line as the MCP inbox door stages it: vat_amount is its part of the document's moms. */
export interface StagedDeductionLine {
  line_number: number
  line_total: number
  vat_rate: number
  vat_amount: number
}

export interface StagedLineDeduction<T> {
  /** The lines to stage: a deducted line keeps its share, its amount grown by the moms booked as cost. */
  lines: Array<T & { vat_deduction_share?: number }>
  /** Per deducted line: the moms the invoice states, the part deducted and the part booked as cost. */
  deducted: Array<{ line_number: number; invoiced_vat: number; deductible_vat: number; vat_as_cost: number }>
  /** Line numbers given a share that the invoice does not have or that carry no moms. */
  invalidLines: number[]
}

/**
 * Begränsat momsavdrag on the MCP inbox door's staged lines, by line number:
 * each line is booked as bookLimitedDeduction books the editor's row, from the
 * moms the line carries, so the lines incl. moms stay the invoice total.
 */
export function deductStagedLines<T extends StagedDeductionLine>(
  lines: readonly T[],
  shares: ReadonlyMap<number, number>,
): StagedLineDeduction<T> {
  const invalidLines = [...shares.keys()].filter(
    (lineNumber) => !((lines.find((line) => line.line_number === lineNumber)?.vat_amount ?? 0) > 0),
  )
  const booked = bookLimitedDeduction<LimitedDeductionRow>(
    lines.map((line) => ({
      amount: line.line_total,
      vat_rate: line.vat_rate,
      invoiced_vat: line.vat_amount,
      vat_deduction_share: shares.get(line.line_number),
    })),
    true,
  )
  const deducted: StagedLineDeduction<T>['deducted'] = []
  const staged = lines.map((line, idx) => {
    const share = shares.get(line.line_number)
    const vatAsCost = booked.nonDeductibleVat[idx]
    if (share === undefined || vatAsCost === 0) return line
    const row = booked.items[idx]
    const deductible = row.vat_amount ?? 0
    deducted.push({ line_number: line.line_number, invoiced_vat: line.vat_amount, deductible_vat: deductible, vat_as_cost: vatAsCost })
    return { ...line, line_total: row.amount, vat_rate: row.vat_rate, vat_amount: deductible, vat_deduction_share: share }
  })
  return { lines: staged, deducted, invalidLines }
}

/**
 * A reverse-charge row as the deduction panel reads it: its moms is the moms
 * the buyer self-assesses, the amount at its reverse-charge sats
 * (reverseChargeRateOf), so invoicedRowVat and deductibleRowVat give the
 * figures the panel shows. The share is of that moms.
 */
export function reverseChargeDeductionRow(
  row: { amount: number; vat_rate?: number | null; reverse_charge_rate?: number | null },
  ratesAbroad?: readonly number[] | null,
): LimitedDeductionRow {
  return { amount: row.amount, vat_rate: reverseChargeRateOf(row, ratesAbroad) }
}

export interface StagedReverseChargeDeduction<T> {
  /** The lines to stage: a line deducting part of its fiktiv moms carries reverse_charge_deduction_share. */
  lines: Array<T & { reverse_charge_deduction_share?: number }>
  /** Per line given a share below 1: the share the registration books it at. */
  shared: Array<{ line_number: number; share: number }>
  /** Line numbers given a share that the invoice does not have or whose amount is 0. */
  invalidLines: number[]
}

/**
 * Begränsat avdrag under omvänd skattskyldighet on the MCP inbox door's
 * staged lines, by line number. The line keeps its net (the fiktiv moms is
 * computed on it) and carries the share; the registration books the rest of
 * the fiktiv moms as cost on the line's account (reverseChargeNonDeductibleVat),
 * as it does for a share from the web editor. A rabatt line takes a share
 * too, so its moms reduction splits the same way. A share of 1 is all of
 * it, so nothing is staged for it.
 */
export function shareStagedReverseChargeLines<T extends { line_number: number; line_total: number }>(
  lines: readonly T[],
  shares: ReadonlyMap<number, number>,
): StagedReverseChargeDeduction<T> {
  const invalidLines = [...shares.keys()].filter(
    (lineNumber) => (lines.find((line) => line.line_number === lineNumber)?.line_total ?? 0) === 0,
  )
  const shared: StagedReverseChargeDeduction<T>['shared'] = []
  const staged = lines.map((line) => {
    const share = shares.get(line.line_number)
    if (share === undefined || share >= 1 || line.line_total === 0) return line
    shared.push({ line_number: line.line_number, share })
    return { ...line, reverse_charge_deduction_share: share }
  })
  return { lines: staged, shared, invalidLines }
}
