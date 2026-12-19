import type { MappingResult, Transaction, VatTreatment } from '@/types'
import { maxVatInGross, vatWithinGrossCeiling } from './gross-split'
import { multiplyDivideOre } from '@/lib/money'
import { resolveSekAmount } from './currency-utils'
import { getVatRate, inputVatAtShare, inputVatShareText } from './vat-entries'

/**
 * Replace the rate-based VAT line of a template booking with the underlag's
 * actual moms. A clean 25 % receipt gives the same figure either way; one
 * with dricks, mixed rates or öresavrundning does not, and the document is
 * the truth: the deduction (ML 2023:200 13 kap.) is of the VAT amount the
 * invoice states (17 kap. 24 § p.11).
 *
 * Same rules and bounds as buildMappingResultFromCategory's
 * vatAmountOverride: only on a rate-based treatment, positive, at most the
 * 25 % share of the gross. vatAmount is in the transaction's currency and
 * the line is SEK, scaled by the same ratio the gross resolved at.
 *
 * inputVatShare is the template's share of a purchase's moms that is
 * ingående moms (BookingTemplate.input_vat_share: half on a personbil's
 * leasing or hire): the underlag's moms is the whole, and the line books
 * that share of it, the rest staying in the cost.
 */
export function applyVatAmountOverride(
  result: MappingResult,
  transaction: Transaction,
  treatment: VatTreatment | null | undefined,
  vatAmount: number,
  inputVatShare?: number,
): MappingResult {
  if (!treatment || treatment === 'reverse_charge' || getVatRate(treatment) <= 0) {
    throw new Error(
      `vat_amount cannot be combined with vat_treatment "${treatment ?? 'none'}": ` +
        'it only overrides a rate-based VAT line (standard_25, reduced_12, reduced_6).',
    )
  }
  if (typeof vatAmount !== 'number' || !Number.isFinite(vatAmount) || vatAmount <= 0) {
    throw new Error(`vat_amount must be a positive number, got ${vatAmount}.`)
  }
  const absAmount = Math.abs(transaction.amount)
  const maxVat = maxVatInGross(absAmount)
  if (!vatWithinGrossCeiling(vatAmount, absAmount)) {
    throw new Error(
      `vat_amount ${vatAmount} exceeds the maximum possible Swedish VAT on ${absAmount} (${maxVat} at 25%). ` +
        'Check the underlag: the override must be the document\'s actual moms.',
    )
  }
  const absSek = Math.abs(
    resolveSekAmount(transaction.amount, transaction.amount_sek, transaction.currency, transaction.exchange_rate),
  )
  const sekVat = multiplyDivideOre(vatAmount, absSek, absAmount)
  const isExpense = transaction.amount < 0
  const share = isExpense ? inputVatShare : undefined
  const idx = result.vat_lines.findIndex((l) =>
    isExpense
      ? l.account_number.startsWith('264') && l.debit_amount > 0
      : /^26[123]/.test(l.account_number) && l.credit_amount > 0,
  )
  if (idx < 0) {
    throw new Error('vat_amount needs a rate-based VAT line to replace, and this booking has none.')
  }
  const vat_lines = result.vat_lines.slice()
  vat_lines[idx] = {
    ...vat_lines[idx],
    debit_amount: isExpense ? inputVatAtShare(sekVat, share) : 0,
    credit_amount: isExpense ? 0 : sekVat,
    description: isExpense ? `Ingående moms (enligt underlag)${inputVatShareText(share)}` : 'Utgående moms (enligt underlag)',
  }
  return { ...result, vat_lines }
}
