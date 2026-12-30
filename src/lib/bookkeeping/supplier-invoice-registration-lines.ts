/**
 * The lines a supplier invoice's registration verifikat books, as pure data.
 *
 * createSupplierInvoiceRegistrationEntry (supplier-invoice-entries.ts) posts
 * exactly supplierInvoiceRegistrationLines, and the "Granska
 * leverantörsfaktura" review dialog previews the same function before the
 * invoice exists. The dialog is a client component, so this module carries
 * no database, engine or server dependency: the company's momskoder (the
 * only thing a reverse charge reads from the database) come in as an
 * argument. The dialog used to keep a hand-written copy of these rules; it
 * dropped the ingående moms of every row below zero (a rabatt row) before
 * summing per rate, so its 2641 and its balance disagreed with the verifikat
 * actually posted (crm#1190).
 *
 * The kontantmetoden and utlägg builders in supplier-invoice-entries.ts use
 * the same grouping helpers, so all three book ingående moms by one rule.
 */
import { resolveSekAmount, buildCurrencyMetadata } from './currency-utils'
import { resolveBookingAccount } from './accruals/account-suggestions'
import {
  generateReverseChargePurchaseLines,
  resolveReverseChargeRate,
  reverseChargeOnAccount,
  supplierInvoiceReverseChargeKind,
  type ChartVatTreatments,
} from './vat-entries'
import { generateSlpLines, isSlpPensionAccount } from './slp-lines'
import { isSelfAssessedPurchase, registrationRateToPercent } from './registration-purchases'
import { treatmentDeductsInputVat } from '@/lib/vat/supplier-invoice-line-checks'
import {
  coerceDimensionsBag,
  dimensionsBagKey,
  mergeDimensionBags,
  type LineDimensions,
} from './dimension-resolver'
import { netVat } from './gross-split'
import { multiplyDivideOre, roundOre } from '@/lib/money'
import { creditNatural, debitNatural } from './line-side'
import { isSupplierInvoiceRoundingItem } from '@/lib/bookkeeping/supplier-invoice-rounding-item'
import { reverseChargeAccountConflict, type ReverseChargeAccountConflict } from './voucher-line-vat-code'
import type { CreateJournalEntryLineInput, SupplierInvoice, SupplierInvoiceItem } from '@/types'

/**
 * Stable code for the "foreign-currency supplier invoice without a rate"
 * refusal. Registered in lib/errors/structured-errors.ts so REST routes, the
 * MCP server and getErrorMessage() all translate it the same way.
 */
export const SI_FX_RATE_MISSING = 'SI_FX_RATE_MISSING' as const

/**
 * Raised when a booking path is asked to translate a foreign-currency supplier
 * invoice that has no usable exchange rate.
 *
 * resolveSekAmount() answers that case by returning the RAW foreign amount (a
 * legacy "assume SEK" fallback that is tolerable in read-only code but not
 * when posting a verifikat): a 1 000 EUR invoice would post as 1 000 SEK, and
 * because every leg is scaled by the same wrong factor the entry still
 * balances, so no DB trigger fires and nothing errors. Under omvänd
 * skattskyldighet that silently books 250,00 kr of fiktiv moms on 2614/2645
 * instead of 2 875,00 kr at 11,50 SEK/EUR, understating both ruta 20 (or 21)
 * and ruta 30 of the momsdeklaration by the same amount: an oriktig uppgift
 * exposed to skattetillägg under SFL 49 kap 4 §.
 *
 * The in-house precedent for failing loudly instead is the
 * `match_batch_allocate` RPC, which hard-fails with BATCH_FX_RATE_MISSING, and
 * lib/reports/supplier-ledger.ts, which skips any FX invoice lacking a rate
 * rather than faking a 1:1 conversion.
 */
export class SupplierInvoiceFxRateMissingError extends Error {
  readonly code = SI_FX_RATE_MISSING
  constructor(public readonly currency: string) {
    super(
      `Supplier invoice is in ${currency} but has no exchange rate on file; refusing to post it as if 1 ${currency} = 1 SEK.`
    )
    this.name = 'SupplierInvoiceFxRateMissingError'
  }
}

/**
 * Convert an invoice-currency amount to SEK for a journal entry line.
 *
 * SEK invoices short-circuit exactly as before, and so does any invoice with a
 * legitimately supplied positive rate: the only new behaviour is the refusal
 * above when a foreign invoice reaches a booking path with no rate at all.
 * Every conversion in the supplier-invoice builders goes through here so no
 * leg (expense, moms, fiktiv moms, basbelopp, 2440) can be posted at a
 * fabricated 1:1 rate. Exported for the paths that must reproduce a posted
 * registration's SEK figures exactly (lib/supplier-invoices/item-account.ts).
 */
export function toSekOrThrow(
  amount: number,
  currency: string,
  exchangeRate: number | null | undefined
): number {
  if (currency && currency !== 'SEK' && !(exchangeRate != null && exchangeRate > 0)) {
    throw new SupplierInvoiceFxRateMissingError(currency)
  }
  return resolveSekAmount(amount, null, currency, exchangeRate)
}

/**
 * The fields of a supplier invoice row the verifikat builders read. A stored
 * SupplierInvoiceItem satisfies it; the review dialog builds one from the
 * form rows the way the create paths store them.
 */
export type SupplierInvoiceBookingItem = Pick<
  SupplierInvoiceItem,
  | 'account_number'
  | 'line_total'
  | 'vat_rate'
  | 'vat_amount'
  | 'reverse_charge_rate'
  | 'reverse_charge_deduction_share'
  | 'accrual_period_start'
  | 'accrual_period_end'
  | 'accrual_balance_account'
  | 'dimensions'
  | 'apply_slp'
  | 'vat_account'
  | 'self_assessed_vat_account'
>

/** The header fields the registration verifikat reads. */
export type SupplierInvoiceRegistrationHeader = Pick<
  SupplierInvoice,
  | 'currency'
  | 'exchange_rate'
  | 'reverse_charge'
  | 'reverse_charge_kind'
  | 'vat_treatment'
  | 'registration_purchase'
  | 'default_dimensions'
  | 'total'
>

/**
 * Aggregate item amounts per (booking account, merged dimensions bag):
 * dimensions PR7. The merged bag (item.dimensions over the invoice's
 * default_dimensions) is part of the aggregation identity so two items on the
 * same account but different tags stay on separate journal lines instead of
 * collapsing. Insertion order is first-seen, matching the old per-account map.
 */
export interface ExpenseBucket {
  account: string
  dimensions?: LineDimensions
  amount: number
}

export function groupExpenseBuckets<T extends Pick<SupplierInvoiceBookingItem, 'dimensions'>>(
  items: T[],
  resolveAccount: (item: T) => string,
  toSek: (item: T) => number,
  defaultDimensions?: LineDimensions
): ExpenseBucket[] {
  const buckets = new Map<string, ExpenseBucket>()
  for (const item of items) {
    const account = resolveAccount(item)
    const dimensions = mergeDimensionBags(defaultDimensions, item.dimensions)
    const key = `${account}\u0000${dimensionsBagKey(dimensions)}`
    const bucket = buckets.get(key) ?? { account, dimensions, amount: 0 }
    bucket.amount += toSek(item)
    buckets.set(key, bucket)
  }
  return [...buckets.values()]
}

/**
 * The ingående moms one row carries: its stored vat_amount, or line_total ×
 * rate when nothing is stored.
 *
 * The stored amount is set by the create paths from the line's manual
 * override when present, else computed line_total × rate. That is the path
 * for partial-deductible cases (bilförmån 50%, representation 300 kr-tak),
 * foreign-currency rounding, and supplier POS rounding. It carries the row's
 * sign: a rabatt row of -50,00 at 25% stores -12,50, and that -12,50 is what
 * the invoice's own moms total (and so its payable) counts.
 *
 * Fallback to line_total × rate when vat_amount is null/0 but rate > 0:
 * legacy import paths (SIE, CSV, demo seed) sometimes leave vat_amount at
 * the column DEFAULT of 0. Silently dropping input VAT to 2641 would
 * understate ruta 48 in the momsdeklaration.
 */
function rowInputVat(item: Pick<SupplierInvoiceBookingItem, 'line_total' | 'vat_rate' | 'vat_amount'>): number {
  const rate = item.vat_rate ?? 0.25
  const storedVat = item.vat_amount ?? 0
  if (storedVat !== 0) return storedVat
  return netVat(item.line_total ?? 0, rate)
}

/**
 * The rate to store on a row whose moms the create path settled on, so that
 * rowInputVat reads that moms back. A stored 0 reads as "nothing stored", so
 * a row with a rate above 0 whose moms is truly 0 (an explicit
 * items[].vat_amount of 0) would be booked at line_total × rate on 2641 while
 * the invoice says 0 kr moms (#3571). Such a row is stored at rate 0, as
 * limited-deduction stores a row with no deductible part.
 */
export function rateForStoredRowVat(lineTotal: number, rate: number, vatAmount: number): number {
  return vatAmount === 0 && netVat(lineTotal, rate) !== 0 ? 0 : rate
}

/**
 * True if any item would produce a non-zero ingående moms line: mirrors the
 * same stored-vs-computed fallback groupVatByRate uses (stored vat_amount,
 * else line_total × rate), whatever the row's sign. Callers must gate the VAT
 * branch on this instead of invoice.vat_amount: that header field can come
 * from a source (e.g. the MCP inbox-conversion tool's OCR-extracted totals)
 * that is never reconciled against the items, so a stale or zero header would
 * otherwise silently suppress a correct per-line VAT posting.
 *
 * The invoice's vat_treatment is a required argument, not an optional one:
 * under `exempt` or `export` the supplier charged no Swedish moms at all, so
 * no 2641 line may be emitted whatever the stored rates say (issue #2553).
 * The rate cannot answer that on its own, because supplier_invoice_items
 * .vat_rate defaults to 0.25 in the database and every create path used to
 * fill an omitted rate with 25 %.
 */
export function itemsHaveVat(
  items: Array<Pick<SupplierInvoiceBookingItem, 'line_total' | 'vat_rate' | 'vat_amount'>>,
  vatTreatment: string | null | undefined
): boolean {
  if (!treatmentDeductsInputVat(vatTreatment)) return false
  return items.some((item) => rowInputVat(item) !== 0)
}

/**
 * Group items by VAT rate and sum each row's ingående moms (rowInputVat),
 * converted by `toAmount` (SEK for the AP paths, the identity for the utlägg
 * path, which keeps the invoice currency). Every row counts with its sign, so
 * a rabatt row lowers its rate's moms the way it lowers the invoice's moms
 * total. Reverse-charge fiktiv moms doesn't use this: see
 * groupReverseChargeByRate, which derives the basis directly so fiktiv VAT is
 * always base × statutory rate.
 */
export function groupVatByRate(
  items: Array<Pick<SupplierInvoiceBookingItem, 'line_total' | 'vat_rate' | 'vat_amount'>>,
  toAmount: (vat: number) => number,
  vatTreatment: string | null | undefined,
): Map<number, number> {
  const vatByRate = new Map<number, number>()
  // Second gate on the same contract as itemsHaveVat, which every caller
  // checks first: a stale stored 0.25 must never resurrect 2641.
  if (!treatmentDeductsInputVat(vatTreatment)) return vatByRate
  for (const item of items) {
    const rate = item.vat_rate ?? 0.25
    vatByRate.set(rate, (vatByRate.get(rate) || 0) + toAmount(rowInputVat(item)))
  }
  return vatByRate
}

/**
 * One 2641 line per rate, on the side its net gives it: a rate whose rows net
 * to more moms than its rabatter debits 2641, one whose rabatter outweigh it
 * (a leverantörskreditfaktura keyed in as an invoice) credits it, as an
 * ändringsfaktura lowers the buyer's ingående moms (ML 2023:200 17 kap
 * 22-23 §§). Skipping a rate that nets below zero, as the builders used to,
 * left its moms out of 2641 while the 2440 balance line absorbed it, so the
 * skuld no longer matched the invoice total. A rate that nets to zero books
 * nothing.
 */
export function inputVatLines(
  vatByRate: Map<number, number>,
  description: string,
  dimensions: LineDimensions | undefined,
): CreateJournalEntryLineInput[] {
  const lines: CreateJournalEntryLineInput[] = []
  for (const [rate, amount] of vatByRate) {
    const vat = roundOre(amount)
    if (vat === 0) continue
    lines.push({
      account_number: '2641',
      ...debitNatural(vat),
      line_description: `Ingående moms ${Math.round(rate * 100)}% ${description}`,
      dimensions,
    })
  }
  return lines
}

/** One self-assessed rate of a reverse-charge invoice (groupReverseChargeByRate). */
export interface ReverseChargeRateGroup<T> {
  /** The rows' summed base in SEK. */
  base: number
  /** The part of `base` that takes the basis pair. */
  basisBase: number
  /**
   * The group's rows with their SEK base, and the share of their fiktiv moms
   * each deducts: a number below 1 on a row that deducts only part of it (a
   * rabatt row's share splits its moms reduction the same way), null on a
   * row that deducts all of it.
   */
  rows: Array<{ item: T; baseSek: number; share: number | null }>
}

/**
 * Group items by their self-assessed reverse-charge rate and sum, per rate,
 * the base (line_total in SEK) and the part of it that needs the basis pair.
 * Used by reverse-charge paths to compute fiktiv moms from the basis,
 * decoupled from any manual VAT override on the items.
 *
 * Each item is assessed on the account its net is booked on (`bookedAccount`:
 * a periodiserad line sits on its 17xx interim account, which reports
 * nothing) by reverseChargeOnAccount with the company's momskoder (crm#1096).
 * An item on an account that reports ruta 20-24 itself (a 44xx/45xx basis
 * account, or a class 4-6 account whose momskod in the kontoplan is a
 * reverse-charge purchase) populates ruta 20-24 directly via the expense
 * line, so it takes no basis pair (that would count it twice) and is
 * self-assessed at that account's momssats, where the declaration buckets its
 * basis. Any other item keys on its *self-assessed* rate
 * (resolveReverseChargeRate), not the line's vat_rate: under omvänd
 * skattskyldighet the supplier charges 0%, so the line vat_rate is 0, but the
 * buyer self-assesses at 25% (huvudregeln) or the explicit per-item
 * reverse_charge_rate. Without this a 0%-rate RC line would key on rate 0 and
 * the `rate > 0` guard of the callers would skip its VAT lines.
 *
 * Each row is listed in its group's `rows` with its SEK base and its
 * deduction share (reverseChargeDeductionShareOf), read only where it can be
 * booked: on a row with an amount (a rabatt row too, whose moms reduction
 * then splits the same way) on a cost account that takes the basis pair.
 * A row on an account that reports ruta 20-24 itself has no cost account
 * beside it for the moms it does not deduct (that account's box would read
 * it as purchase), so every door refuses the share there
 * (reverseChargeDeductionRefusal) and it is not read here either.
 */
export function groupReverseChargeByRate<T extends SupplierInvoiceBookingItem>(
  items: T[],
  chart: ChartVatTreatments,
  bookedAccount: (item: T) => string,
  currency: string,
  exchangeRate: number | null,
): Map<number, ReverseChargeRateGroup<T>> {
  const byRate = new Map<number, ReverseChargeRateGroup<T>>()
  for (const item of items) {
    if (isSupplierInvoiceRoundingItem(item, item.line_total, currency)) continue
    const { rate, basisPair } = reverseChargeOnAccount(bookedAccount(item), resolveReverseChargeRate(item), chart)
    const baseSek = toSekOrThrow(item.line_total, currency, exchangeRate)
    const group = byRate.get(rate) ?? { base: 0, basisBase: 0, rows: [] }
    group.base += baseSek
    if (basisPair) group.basisBase += baseSek
    group.rows.push({ item, baseSek, share: basisPair && baseSek !== 0 ? reverseChargeDeductionShareOf(item) : null })
    byRate.set(rate, group)
  }
  return byRate
}

/**
 * The share of a reverse-charge row's fiktiv moms the company deducts
 * (reverse_charge_deduction_share), or null when it deducts all of it: no
 * share, one that does not parse, or 1 and above. Below 0 reads as 0.
 * PostgREST can serialise the numeric column as a string.
 */
export function reverseChargeDeductionShareOf(
  item: Pick<SupplierInvoiceBookingItem, 'reverse_charge_deduction_share'>,
): number | null {
  const raw = item.reverse_charge_deduction_share
  if (raw == null) return null
  const share = Number(raw)
  if (!Number.isFinite(share) || share >= 1) return null
  return Math.max(share, 0)
}

/** Why a reverse-charge row cannot deduct only part of its fiktiv moms. */
export type ReverseChargeDeductionRowConflict =
  /** A row of 0 kr or the öresavrundning: no moms of its own to split. */
  | 'not_a_purchase'
  /** The row's account reports ruta 20-24 itself: the moms not deducted has no cost account beside it. */
  | 'box_account'

/**
 * Whether a reverse-charge row can carry a deduction share: the rule
 * groupReverseChargeByRate books by, for the doors that refuse a share it
 * would not book (and the editor, which only offers one where it books).
 * Null when it can. `chart` is the company's momskoder.
 */
export function reverseChargeDeductionRowConflict(
  item: Pick<SupplierInvoiceBookingItem, 'account_number' | 'line_total' | 'vat_rate'>,
  chart: ChartVatTreatments,
  currency: string,
): ReverseChargeDeductionRowConflict | null {
  const amount = Number(item.line_total)
  if (!Number.isFinite(amount) || amount === 0 || isSupplierInvoiceRoundingItem({ account_number: item.account_number, vat_rate: Number(item.vat_rate ?? 0) }, amount, currency)) {
    return 'not_a_purchase'
  }
  return reverseChargeOnAccount(item.account_number, 0.25, chart).basisPair ? null : 'box_account'
}

/** What a limited deduction under reverse charge moves to cost. */
export interface ReverseChargeNonDeductibleVat<T> {
  /** Per row, in SEK: the fiktiv moms it does not deduct, booked on its cost account. */
  byItem: Map<T, number>
  /** Per self-assessed rate, in SEK: the sum of byItem, the part the input leg (2645|2647) leaves out. */
  byRate: Map<number, number>
}

/**
 * Begränsat avdrag under omvänd skattskyldighet (ML 2023:200 13 kap. 29 §;
 * Skatteverket: the self-assessed moms is deducted "helt eller delvis" in
 * ruta 48, the output moms is reported whole in ruta 30-32). The group's
 * fiktiv moms (netVat on its summed base, the moms 26x4 books) is first laid
 * out over its rows: each row its own base at the group's rate, and the öre
 * that rounding row by row leaves over or short given to the largest
 * purchase rows, so the rows carry exactly the group's moms. A row then deducts its
 * moms times its share to the öre (as deductibleRowVat books a domestic row)
 * and the rest is its non-deductible moms: rows that all deduct nothing leave
 * nothing on the input leg, and rows without a share leave it as before.
 *
 * A rabatt row with the same share takes its moms reduction off both legs
 * in the same proportion (ML 13 kap. 29 §: the deduction follows the part
 * of the ersättning that is deductible). The rows' non-deductible moms is
 * held between 0 and the group's moms, so the input leg never goes below 0
 * nor above the output, and the verifikat balances to the öre. A group whose
 * base nets below zero (a credit keyed in as an invoice) is split as the same
 * group with every row's sign turned, and its amounts come back negative:
 * the deduction taken back is the part that was deducted (7 kap. 48 §), as
 * Kreditera books it. A group whose base is 0 books nothing.
 */
export function reverseChargeNonDeductibleVat<T>(
  groups: ReadonlyMap<number, ReverseChargeRateGroup<T>>,
): ReverseChargeNonDeductibleVat<T> {
  const byItem = new Map<T, number>()
  const byRate = new Map<number, number>()
  const toOre = (kronor: number) => Math.round(roundOre(kronor) * 100)
  for (const [rate, group] of groups) {
    if (rate > 0 && group.base < 0) {
      const mirrored = reverseChargeNonDeductibleVat(new Map([[rate, {
        ...group,
        base: -group.base,
        basisBase: -group.basisBase,
        rows: group.rows.map((row) => ({ ...row, baseSek: -row.baseSek })),
      }]]))
      for (const [item, amount] of mirrored.byItem) byItem.set(item, roundOre((byItem.get(item) ?? 0) - amount))
      for (const [mirroredRate, amount] of mirrored.byRate) byRate.set(mirroredRate, roundOre(-amount))
      continue
    }
    if (!(rate > 0) || !(group.base > 0) || !group.rows.some((row) => row.share !== null)) continue
    const groupVatOre = toOre(netVat(group.base, rate))
    // One order for every öre decision, whatever order the rows were read
    // in, so the registration and its credit note split alike: the larger
    // row first, then the row's place on the invoice.
    const rows = group.rows
      .map((row, index) => ({ ...row, vatOre: toOre(netVat(row.baseSek, rate)), place: rowPlace(row.item, index) }))
      .sort((a, b) => b.baseSek - a.baseSek || comparePlace(a.place, b.place))
    // The öre rounding row by row leaves between the rows' moms and the
    // group's, to the purchase rows in that order, one at a time and never
    // below 0.
    let gapOre = groupVatOre - rows.reduce((sum, row) => sum + row.vatOre, 0)
    const purchases = rows.filter((row) => row.baseSek > 0)
    while (gapOre !== 0 && purchases.some((row) => gapOre > 0 || row.vatOre > 0)) {
      for (const row of purchases) {
        if (gapOre === 0) break
        if (gapOre > 0) {
          row.vatOre += 1
          gapOre -= 1
        } else if (row.vatOre > 0) {
          row.vatOre -= 1
          gapOre += 1
        }
      }
    }
    // Each row deducts its moms times its share, to the öre and never past
    // its moms on either side (a rabatt row's moms is negative).
    const limited = rows.flatMap((row) => {
      if (row.share === null) return []
      const shareOre = Math.round(multiplyDivideOre(row.vatOre, row.share, 100) * 100)
      const deductedOre = row.vatOre >= 0
        ? Math.min(Math.max(shareOre, 0), row.vatOre)
        : Math.max(Math.min(shareOre, 0), row.vatOre)
      return [{ item: row.item, nonDeductibleOre: row.vatOre - deductedOre }]
    })
    // Held between 0 and the group's moms, so the input leg is neither
    // negative nor above the output: the largest amounts give way first.
    let excessOre = limited.reduce((sum, row) => sum + row.nonDeductibleOre, 0) - groupVatOre
    for (const row of limited.filter((r) => r.nonDeductibleOre > 0).sort((a, b) => b.nonDeductibleOre - a.nonDeductibleOre)) {
      if (excessOre <= 0) break
      const giveBackOre = Math.min(excessOre, row.nonDeductibleOre)
      row.nonDeductibleOre -= giveBackOre
      excessOre -= giveBackOre
    }
    let shortOre = -limited.reduce((sum, row) => sum + row.nonDeductibleOre, 0)
    for (const row of limited.filter((r) => r.nonDeductibleOre < 0).sort((a, b) => a.nonDeductibleOre - b.nonDeductibleOre)) {
      if (shortOre <= 0) break
      const takeBackOre = Math.min(shortOre, -row.nonDeductibleOre)
      row.nonDeductibleOre += takeBackOre
      shortOre -= takeBackOre
    }
    let totalOre = 0
    for (const row of limited) {
      if (row.nonDeductibleOre === 0) continue
      byItem.set(row.item, roundOre((byItem.get(row.item) ?? 0) + row.nonDeductibleOre / 100))
      totalOre += row.nonDeductibleOre
    }
    if (totalOre !== 0) byRate.set(rate, totalOre / 100)
  }
  return { byItem, byRate }
}

/**
 * Whether the purchase is reported under the company's VAT registration in
 * another country. Its VAT is that country's: it is booked on the accounts
 * frozen on the rows (foreignRegistrationVat) and reaches no ruta.
 */
export function isForeignRegistrationPurchase(header: Pick<SupplierInvoice, 'vat_treatment'>): boolean {
  return header.vat_treatment === 'foreign_registration'
}

/** Stable code for a purchase under a VAT registration abroad whose stored VAT data is not complete. */
export const SI_VAT_REGISTRATION_ROW_INCOMPLETE = 'SI_VAT_REGISTRATION_ROW_INCOMPLETE' as const

/**
 * Raised when a purchase under a VAT registration in another country reaches
 * a builder without the data its VAT is booked from: the kind of purchase on
 * the header, or the rate and accounts frozen on a row when it was saved. No
 * door saves such an invoice, so this is a caller that read too few columns.
 * Another country's VAT must never fall through to 2641 or into the cost.
 */
export class ForeignRegistrationVatDataError extends Error {
  readonly code = SI_VAT_REGISTRATION_ROW_INCOMPLETE
  constructor(missing: 'registration_purchase' | 'vat_account' | 'self_assessed_vat_account' | 'reverse_charge_rate') {
    super(`A supplier invoice under a VAT registration in another country has no ${missing}; refusing to book its VAT anywhere else.`)
    this.name = 'ForeignRegistrationVatDataError'
  }
}

/** What a purchase under a VAT registration in another country books beside its cost and its debt. */
export interface ForeignRegistrationVat<T> {
  /** Per row, in SEK: the self-assessed VAT it does not deduct, booked on its cost account. */
  nonDeductible: ReadonlyMap<T, number>
  /** The VAT lines, each on its natural side. */
  lines: Array<Pick<CreateJournalEntryLineInput, 'account_number' | 'debit_amount' | 'credit_amount' | 'line_description'>>
}

/**
 * The VAT of a purchase reported under the company's VAT registration in
 * another country, for every builder of its lines (registration, payment
 * under kontantmetoden, utlägg, and the credit note that mirrors the first):
 *
 *   local_vat: the VAT the supplier (or Customs) charged, debited on the
 *     row's vat_account. What a row does not deduct is in its amount already,
 *     as on a Swedish invoice, and a row can be VAT alone.
 *   the other kinds: the company owes the VAT itself. Per rate it is credited
 *     whole on self_assessed_vat_account and deducted on vat_account, less
 *     the part a row's reverse_charge_deduction_share leaves out, which is
 *     cost on the row's account (split as a Swedish reverse charge is).
 *
 * No basis pair and no 26x4/264x line: nothing here belongs in the Swedish
 * return. The accounts were frozen on the rows when the invoice was saved, so
 * a change to the registration never moves a booked amount.
 */
export function foreignRegistrationVat<T extends SupplierInvoiceBookingItem>(
  header: Pick<SupplierInvoice, 'currency' | 'registration_purchase'>,
  items: readonly T[],
  exchangeRate: number | null | undefined,
  desc: string,
): ForeignRegistrationVat<T> {
  if (!header.registration_purchase) throw new ForeignRegistrationVatDataError('registration_purchase')
  const lines: ForeignRegistrationVat<T>['lines'] = []
  const nonDeductible = new Map<T, number>()
  const percent = (rate: number) => `${registrationRateToPercent(rate).toLocaleString('sv-SE')} %`

  if (!isSelfAssessedPurchase(header.registration_purchase)) {
    const charged = new Map<string, { account: string; rate: number; amount: number }>()
    for (const item of items) {
      const rate = Number(item.vat_rate ?? 0)
      const vat = rowInputVat({ ...item, vat_rate: rate })
      if (vat === 0) continue
      if (!item.vat_account) throw new ForeignRegistrationVatDataError('vat_account')
      const key = `${item.vat_account} ${rate}`
      const group = charged.get(key) ?? { account: item.vat_account, rate, amount: 0 }
      group.amount += toSekOrThrow(vat, header.currency, exchangeRate)
      charged.set(key, group)
    }
    for (const { account, rate, amount } of charged.values()) {
      const vat = roundOre(amount)
      if (vat === 0) continue
      lines.push({
        account_number: account,
        ...debitNatural(vat),
        line_description: `Ingående moms i annat land ${percent(rate)} ${desc}`,
      })
    }
    return { nonDeductible, lines }
  }

  const assessed = new Map<string, { owed: string; deducted: string; rate: number; group: ReverseChargeRateGroup<T> }>()
  for (const item of items) {
    if (item.line_total === 0 || isSupplierInvoiceRoundingItem(item, item.line_total, header.currency)) continue
    const { vat_account: deducted, self_assessed_vat_account: owed } = item
    const rate = Number(item.reverse_charge_rate ?? 0)
    if (!owed) throw new ForeignRegistrationVatDataError('self_assessed_vat_account')
    if (!deducted) throw new ForeignRegistrationVatDataError('vat_account')
    if (!(rate > 0)) throw new ForeignRegistrationVatDataError('reverse_charge_rate')
    const key = `${owed} ${deducted} ${rate}`
    const entry = assessed.get(key) ?? { owed, deducted, rate, group: { base: 0, basisBase: 0, rows: [] } }
    const baseSek = toSekOrThrow(item.line_total, header.currency, exchangeRate)
    entry.group.base += baseSek
    entry.group.rows.push({ item, baseSek, share: reverseChargeDeductionShareOf(item) })
    assessed.set(key, entry)
  }
  for (const { owed, deducted, rate, group } of assessed.values()) {
    // Below zero it is the same purchase turned around, to the öre.
    const vat = group.base < 0 ? -netVat(-group.base, rate) : netVat(group.base, rate)
    if (roundOre(vat) === 0) continue
    const split = reverseChargeNonDeductibleVat(new Map([[rate, group]]))
    for (const [item, amount] of split.byItem) nonDeductible.set(item, amount)
    const deductible = roundOre(vat - (split.byRate.get(rate) ?? 0))
    if (deductible !== 0) {
      lines.push({
        account_number: deducted,
        ...debitNatural(deductible),
        line_description: `Ingående moms i annat land ${percent(rate)}, omvänd`,
      })
    }
    lines.push({
      account_number: owed,
      ...creditNatural(vat),
      line_description: `Utgående moms i annat land ${percent(rate)}, omvänd`,
    })
  }
  return { nonDeductible, lines }
}

/** A row's place on its invoice: its sort_order and id when stored, else where it was given. */
function rowPlace(item: unknown, index: number): [number, string] {
  const row = (item ?? {}) as { sort_order?: unknown; id?: unknown }
  const sortOrder = Number(row.sort_order)
  return [Number.isFinite(sortOrder) ? sortOrder : index, typeof row.id === 'string' ? row.id : '']
}

function comparePlace(a: [number, string], b: [number, string]): number {
  return a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
}

/**
 * The first line of a reverse-charge supplier invoice whose cost account
 * cannot take the reverse charge (reverseChargeAccountConflict, the rule the
 * utlägg and bank categorization book by), or null. Such an account declares
 * the purchase in a box of its own (the import basis 4545-4547 in ruta 50,
 * trepartshandel 4512 in ruta 37, a momskod for either), is the basis pair's
 * offset 4598, or carries a reverse-charge momskod without a sats of 25, 12
 * or 6 %: the basis pair beside it would declare the purchase a second time.
 * Read on the account the line's cost is for: a reverse-charge invoice takes
 * no periodisering, so that is the account it is booked on. Asked by every
 * door that stores a line (reverseChargeAccountRefusal), never by the
 * builders: the review dialog builds the verifikat while it renders.
 *
 * No box is compared (no stated kind): the invoice's box is read off the
 * supplier, and an account with its own ruta 20-24 keeps deciding it
 * (reverseChargeOnAccount), as bank categorization lets it for a box read
 * off the underlag.
 */
export function supplierInvoiceReverseChargeAccountConflict(
  items: ReadonlyArray<Pick<SupplierInvoiceBookingItem, 'account_number'>>,
  chart: ChartVatTreatments,
): { index: number; account: string; conflict: ReverseChargeAccountConflict } | null {
  for (const [index, item] of items.entries()) {
    const conflict = reverseChargeAccountConflict(item.account_number, chart.get(item.account_number))
    if (conflict) return { index, account: item.account_number, conflict }
  }
  return null
}

/**
 * Sum, in SEK, the base for särskild löneskatt på pensionskostnader: items
 * flagged apply_slp whose account is a 741x pension-premium account
 * (tjänstepensionspremier). The create routes reject apply_slp on any other
 * account; the account check here is defense in depth so a tampered or
 * legacy row can never SLP-flag an arbitrary expense.
 */
export function slpBaseSek(
  items: Array<Pick<SupplierInvoiceBookingItem, 'apply_slp' | 'account_number' | 'line_total'>>,
  currency: string,
  exchangeRate: number | null | undefined,
): number {
  let base = 0
  for (const item of items) {
    if (item.apply_slp !== true) continue
    if (!isSlpPensionAccount(item.account_number)) continue
    base += toSekOrThrow(item.line_total, currency, exchangeRate)
  }
  return base
}

/**
 * Whether the invoice books omvänd skattskyldighet: the flag, and a supplier
 * type the reverse-charge sets exist for. The only case a builder needs the
 * company's momskoder.
 */
export function isSupplierInvoiceReverseCharge(
  header: Pick<SupplierInvoice, 'reverse_charge'>,
  supplierType: string | null | undefined,
): boolean {
  return (supplierType === 'eu_business' || supplierType === 'non_eu_business' || supplierType === 'swedish_business') &&
    header.reverse_charge === true
}

export interface SupplierInvoiceRegistrationLinesOptions {
  /** See supplierInvoiceRowLines. Default true. */
  deferAccruals?: boolean
}

/**
 * Every line the registration books for the invoice's rows, all but the skuld
 * on 2440: cost per (account, dimensions), ingående moms per rate or the
 * reverse-charge sets, and the SLP pair, each on the side the row's sign
 * gives it. The kreditfaktura (createSupplierCreditNoteEntry) books these same
 * lines on the other side, so an invoice and its credit note net to zero on
 * every account and dimension cell, a row that nets to a credit (rabatt,
 * öresavrundning downwards, the output side of a reverse charge) included.
 * `chart` (the company's momskoder) is read only for a reverse-charge
 * invoice; pass undefined otherwise.
 *
 * `options.deferAccruals` (default true) books a periodiserad row on its
 * 17xx / 29xx interim account. Only a caller that also creates the accrual
 * schedule may leave it on. The kontantmetoden year-end carry passes false:
 * no schedule exists under kontantmetoden, so the cost goes to the row's own
 * account, as the kontantmetoden payment entry books it.
 */
export function supplierInvoiceRowLines(
  header: SupplierInvoiceRegistrationHeader,
  items: SupplierInvoiceBookingItem[],
  supplierType: string | null | undefined,
  desc: string,
  chart: ChartVatTreatments | undefined,
  options: SupplierInvoiceRegistrationLinesOptions = {},
): CreateJournalEntryLineInput[] {
  const lines: CreateJournalEntryLineInput[] = []
  const bookingAccount = (item: SupplierInvoiceBookingItem): string =>
    (options.deferAccruals ?? true)
      ? resolveBookingAccount('expense', item, item.account_number)
      : item.account_number
  // Dimensions PR7: expense lines carry item bags merged over the invoice
  // default; every other line (VAT, RC/basis, 2440) carries the default only.
  const defaultDimensions = coerceDimensionsBag(header.default_dimensions)

  // Reported under a VAT registration in another country: that country's VAT
  // on that registration's accounts, and none of the Swedish rules below.
  const foreignVat = isForeignRegistrationPurchase(header)
    ? foreignRegistrationVat(header, items, header.exchange_rate, desc)
    : null

  // Reverse charge: the fiktiv moms per self-assessed rate, read first so a
  // row that deducts only part of it (reverseChargeNonDeductibleVat) carries
  // the rest on its own cost line below.
  const reverseCharge = !foreignVat && isSupplierInvoiceReverseCharge(header, supplierType)
  if (reverseCharge && !chart) {
    throw new Error('supplierInvoiceRowLines: a reverse-charge invoice needs the company momskoder (fetchChartVatTreatments)')
  }
  const rcByRate = reverseCharge && chart
    ? groupReverseChargeByRate(items, chart, bookingAccount, header.currency, header.exchange_rate)
    : null
  const rcNonDeductible = rcByRate ? reverseChargeNonDeductibleVat(rcByRate) : null
  const notDeducted = foreignVat?.nonDeductible ?? rcNonDeductible?.byItem

  // Aggregate expense amounts by (account, dimensions) and convert to SEK.
  // Periodiserade lines book their net to the 17xx/29xx interim account instead
  // of the cost account (resolveBookingAccount); VAT and 2440 are untouched:
  // moms is never deferred (redovisas på fakturadatum).
  const expenseBuckets = groupExpenseBuckets(
    items,
    bookingAccount,
    (item) =>
      toSekOrThrow(item.line_total, header.currency, header.exchange_rate) + (notDeducted?.get(item) ?? 0),
    defaultDimensions
  )

  // Debit: Expense accounts (in SEK). A bucket that nets below zero (rabatt
  // row, öresavrundning on 3740) books as a credit of the absolute value:
  // every line carries exactly one non-negative side (debitNatural).
  for (const bucket of expenseBuckets) {
    // Import VAT paid to Customs is VAT alone: no cost, so no cost line.
    if (foreignVat && roundOre(bucket.amount) === 0) continue
    lines.push({
      account_number: bucket.account,
      ...debitNatural(bucket.amount),
      line_description: desc,
      dimensions: bucket.dimensions,
    })
  }

  if (foreignVat) {
    lines.push(...foreignVat.lines.map((l) => ({ ...l, dimensions: defaultDimensions })))
  } else if (rcByRate) {
    // Reverse charge: fiktiv moms entries per rate group
    // Domestic (byggtjänster etc.): 2647/26x4, EU/non-EU: 2645/26x4
    //
    // Also generate basbeloppsrader on 44xx/45xx + motkonto 4598 so SKV's
    // momsdeklaration ruta 20-24 reflects the underlying purchase amount.
    // Without these the fiktiv moms (2614/2624/2634) populates ruta 30-32
    // but ruta 20-24 stay at 0, which Skatteverket rejects with felkod
    // FK004 ("silent netting prohibited"; ML 13 kap kräver båda sidor).
    //
    // The basis-account check is done per item, on the account its net is
    // booked on (groupReverseChargeByRate): an item on an account that reports
    // ruta 20-24 itself (a 44xx/45xx basis account, or one whose momskod in
    // the kontoplan is a reverse-charge purchase) already populates ruta 20-24
    // via the expense line, so it takes no basbeloppsrader and is
    // self-assessed at that account's momssats; only the rest of a rate's base
    // gets them. Mixed invoices (4535 + 6540 at 25%) used to skip basis lines
    // entirely under a per-invoice flag, leaving ruta 30 larger than ruta 21
    // by the 6540 portion, the exact FK004 pattern.
    //
    // Drive iteration off the basis (line_total per rate), not stored
    // vat_amount: fiktiv moms is always statutory base × rate. This keeps
    // RC immune to per-line manual VAT overrides (which only make sense for
    // domestic deductible-VAT adjustments). A limited deduction is a share of
    // the fiktiv moms instead (reverse_charge_deduction_share): the input leg
    // leaves out what the rows moved to their cost lines above.
    const rcSupplierType = supplierType as 'eu_business' | 'non_eu_business' | 'swedish_business'
    for (const [rate, { base, basisBase }] of rcByRate) {
      if (rate > 0 && roundOre(base) !== 0) {
        const rcLines = generateReverseChargePurchaseLines({
          base,
          rate,
          kind: supplierInvoiceReverseChargeKind(rcSupplierType, header.reverse_charge_kind),
          basisBase,
          nonDeductibleVat: rcNonDeductible?.byRate.get(rate) ?? 0,
        })
        lines.push(...rcLines.map((l) => ({ ...l, dimensions: defaultDimensions })))
      }
    }
  } else if (itemsHaveVat(items, header.vat_treatment)) {
    // Domestic standard: ingående moms per rate group, on its natural side.
    const vatByRate = groupVatByRate(
      items,
      (vat) => toSekOrThrow(vat, header.currency, header.exchange_rate),
      header.vat_treatment,
    )
    lines.push(...inputVatLines(vatByRate, desc, defaultDimensions))
  }

  // Särskild löneskatt på pensionskostnader (SLP, 24.26 %): items flagged
  // apply_slp (tjänstepensionspremier on 741x) get a self-balancing
  // 7533 D / 2514 K pair, injected the same way the reverse-charge pairs are.
  // The pair nets to zero, so the callers' 2440 balance guarantee keeps the
  // payable at the invoice total: SLP is the buyer's own tax, never part of
  // the supplier's fordran.
  const slpBase = slpBaseSek(items, header.currency, header.exchange_rate)
  if (slpBase > 0) {
    const slpLines = generateSlpLines(slpBase)
    lines.push(...slpLines.map((l) => ({ ...l, dimensions: defaultDimensions })))
  }

  return lines
}

/**
 * The whole registration verifikat: the row lines and the skuld on 2440 by
 * their balance (for reverse charge the 26x4 credits already sit among the
 * rows, so they are subtracted). An invoice whose rows net below zero (a
 * leverantörskreditfaktura keyed in as an invoice) books 2440 on the debit
 * side instead of a negative credit.
 */
export function supplierInvoiceRegistrationLines(
  header: SupplierInvoiceRegistrationHeader,
  items: SupplierInvoiceBookingItem[],
  supplierType: string | null | undefined,
  desc: string,
  chart: ChartVatTreatments | undefined,
  options: SupplierInvoiceRegistrationLinesOptions = {},
): CreateJournalEntryLineInput[] {
  const lines = supplierInvoiceRowLines(header, items, supplierType, desc, chart, options)
  const totalDebits = lines.reduce((sum, l) => sum + l.debit_amount, 0)
  const totalCredits = lines.reduce((sum, l) => sum + l.credit_amount, 0)
  const isForeign = header.currency !== 'SEK'
  lines.push({
    account_number: '2440',
    ...creditNatural(totalDebits - totalCredits),
    line_description: desc,
    dimensions: coerceDimensionsBag(header.default_dimensions),
    ...buildCurrencyMetadata(header.currency, isForeign ? header.total : undefined, header.exchange_rate),
  })
  return lines
}
