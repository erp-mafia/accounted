import { netVat, VAT_CHECK_SEK_PER_LINE } from '@/lib/bookkeeping/gross-split'
import { sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { fxDeviationTooLarge } from '@/lib/bookkeeping/fx-settlement'
import { PAYMENT_FEE_ACCOUNT } from '@/lib/bookkeeping/payment-fee'
import { isSupplierDebtAccount } from '@/lib/bookkeeping/supplier-debt-lines'
import { isZeroOre, multiplyDivideOre, multiplyOre, roundOre, sumOre } from '@/lib/money'
import { isSelfAssessedPurchase, type RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import {
  holdsAnyVat,
  isFixedAssetAccount,
  isGoodsOrCostAccount,
  isVatClearingAccount,
  type VatRegistrationPurpose,
} from '@/lib/vat/vat-registration-rules'
import {
  add,
  amount,
  movementOf,
  totalOf,
  type ByRate,
  type Movement,
  type RegistrationAccount,
  type RegistrationEntry,
} from './movement'
import { settlementsOf } from './settlements'
import type {
  BuyerNumberProblem,
  RegistrationPurchaseKind,
  RegistrationSaleKind,
  RegistrationSettlement,
  RegistrationUnplaced,
  RegistrationVoucher,
  UnplacedReason,
} from './types'

/**
 * What each verifikat on a VAT registration's accounts means for the
 * country's return, in SEK. Pure: ./load.ts reads the books, ./report.ts
 * translates to the return's currency and adds up.
 *
 * The ledger decides which amounts and when: every posted or reversed
 * verifikat dated in the period with a line on one of the registration's
 * accounts, a storno on its own date. A document only adds what the ledger
 * does not hold: who bought, which purchase the company's own VAT is for, and
 * the exchange rate where no line of the verifikat states it.
 *
 *  - A sale is the lines on the sales accounts. The account says which kind,
 *    and for a sale in the country the rate.
 *  - Its VAT is the lines on the output VAT accounts. An account that holds
 *    every rate is divided by what each rate makes of the verifikat's sales; a
 *    remainder beyond rounding is never spread in silence.
 *  - A purchase is the lines on the input VAT accounts and on the account for
 *    VAT the company owes itself. The supplier invoice behind the verifikat
 *    says the kind, the rate and the base.
 *  - A verifikat that only settles the VAT, to the settlement account or, when
 *    it moves what was due, straight against the bank or another debt, is no
 *    VAT of the period and stands apart (./settlements.ts).
 *  - A verifikat and its storno in the same period cancel: neither counts.
 */

/** A line labelled with the currency its document is in. */
export interface CurrencyLine {
  currency: string
  amount_in_currency: number | string | null
  exchange_rate: number | string | null
  debit_amount: number | string | null
  credit_amount: number | string | null
}

/** Why a verifikat on the accounts is no part of the period's VAT, whatever its lines say. */
export type LeftOutReason = 'closing' | 'carried_opening_balance' | 'counted_opening_balance' | 'kontantmetod_cutoff'

/** The invoice or credit note behind a sale, as far as the return needs it. */
export interface SaleDocument {
  currency: string
  /** SEK per unit of its currency; null for SEK. */
  exchange_rate: number | null
  /** How many rows its VAT was rounded on. */
  rows: number
}

/** The supplier invoice or credit note behind a verifikat, as far as the return needs it. */
export interface PurchaseDocument {
  purchase: RegistrationPurchase
  is_credit_note: boolean
  currency: string
  /** SEK per unit of its currency; null for SEK. */
  exchange_rate: number | null
  /** What is paid for it, in its currency. */
  total: number
  rows: ReadonlyArray<{
    net: number
    /** The VAT the supplier charged. */
    vat: number
    /** Percent: the supplier's rate, or the one the company assesses itself at. */
    rate: number | null
    /** The share it deducts of the VAT it assesses itself, when not all of it. */
    deduction_share?: number | null
    /** Bought to be kept: France deducts its VAT on a line of its own. */
    fixed_asset: boolean
  }>
}

export interface EuBuyer {
  customer_id: string | null
  name: string | null
  /** With its country prefix; null when there is none. */
  vat_number: string | null
  problem: BuyerNumberProblem | null
}

export interface ClassifyInput {
  currency: string
  accounts: readonly RegistrationAccount[]
  entries: readonly RegistrationEntry[]
  leftOut: ReadonlyMap<string, LeftOutReason>
  currencyLines: ReadonlyMap<string, readonly CurrencyLine[]>
  sales: ReadonlyMap<string, SaleDocument>
  /** The ones behind `earlier` too: a supplier can credit nothing but the VAT, and only its credit note says so. */
  purchases: ReadonlyMap<string, PurchaseDocument>
  buyers: ReadonlyMap<string, EuBuyer>
  /** The VAT accounts of the company's registrations in other countries, with the side each grows on (accountSide). */
  otherVatSides: ReadonlyMap<string, 1 | -1>
  /** The verifikat on the VAT accounts in the last filing period before this one, for what it left to settle (./settlements.ts). */
  earlier: readonly RegistrationEntry[]
  /** What each VAT account held, on its own side, before the first of those. */
  vatBefore: ReadonlyMap<string, number>
  /** The last day of each filing period from there to the end of this one, in order (./period.ts). */
  filingEnds: readonly string[]
  /** What each storno reversed that is not read here itself, but that one read here reverses. */
  olderStornos: ReadonlyMap<string, string>
  /** The answer to `askedOriginals`: whether each settled VAT, as the report of its own period reads it. */
  settledThen: ReadonlyMap<string, boolean>
}

/** What one verifikat adds to one row of the report. */
export interface RegistrationFigure {
  voucher: RegistrationVoucher
  section: 'sales' | 'purchases'
  kind: RegistrationSaleKind | RegistrationPurchaseKind
  rate: number | null
  /** Null when nothing says the base of the VAT. */
  base_sek: number | null
  /** The base in the return's currency when the document itself is in it. */
  base_in_currency: number | null
  /** Output VAT, or the VAT the company itself owes. */
  vat_sek: number
  deductible_sek: number
  /** The part of deductible_sek on assets bought to be kept. */
  asset_deductible_sek: number
  /** Deductible VAT without a document, beside both assets and other purchases: nothing says how much is on which. */
  assets_unclear: boolean
  /** Takes back an earlier sale or purchase: a credit note, or the storno of an earlier period's verifikat. */
  reduces: boolean
  /** The storno of a verifikat that is not in the period. */
  reverses_earlier: boolean
  /** SEK per unit of the return's currency from the verifikat or its document; null: a published rate is needed. */
  own_rate: number | null
  accounts: string[]
  buyer: EuBuyer | null
}

/** What an account moved that is in no figure, by why. */
export type LeftOutBucket = 'settled_sek' | 'unplaced_sek' | 'other_sek'

export interface RegistrationClassification {
  figures: RegistrationFigure[]
  settlements: RegistrationSettlement[]
  unplaced: RegistrationUnplaced[]
  /** Per account, on its own side: what the period's verifikat moved there that is in no figure. */
  leftOutByAccount: Map<string, Record<LeftOutBucket, number>>
  /** Verifikat whose output VAT is not its rate of the sales beside it. */
  salesVatMismatch: RegistrationVoucher[]
  /** Verifikat without an invoice that hold a sale and what is taken off one of the same kind: their figure is the difference. */
  salesNetted: RegistrationVoucher[]
  /** Verifikat whose own VAT is not its rate of the supplier invoice. */
  purchaseVatMismatch: RegistrationVoucher[]
  /** Verifikat with VAT the company owes itself and no supplier invoice behind them. */
  purchaseWithoutDocument: RegistrationVoucher[]
  /** Settlements that move VAT that was not there to settle: perhaps a sale, a purchase or a credit typed on the settlement account. */
  settlementNotDue: RegistrationVoucher[]
  /** Every verifikat read as a settlement (./settlements.ts), the ones that cancel within the period too. */
  settling: ReadonlySet<string>
  /** The originals of stornos that only the report of their own period can say this of. */
  askedOriginals: ReadonlySet<string>
}

/**
 * How far the VAT of a day's takings, or of a sale typed by hand, may be from
 * its rate of the sales: many receipts are each rounded, and nothing says how
 * many. A hundredth, and never more than 100 kronor.
 */
const uncountedRounding = (vat: number) => Math.min(0.01 * Math.abs(vat), 100)

/** The VAT a rate makes of a base, with the base's sign outside the rounding: a credit note mirrors its invoice. */
const vatAt = (base: number, rate: number) => Math.sign(base) * netVat(Math.abs(base), rate / 100)

/**
 * The VAT of each rate. An account that holds one rate says it itself. What
 * an account for every rate holds is divided by what each remaining rate
 * makes of its base: a rounding remainder goes to the rate with most VAT; a
 * larger one stays on a single rate, and with several it stands without one
 * (null), since the books do not say whose it is. `rows` is how many rows of
 * its document the VAT was rounded on, where the verifikat has fewer lines;
 * null when it has no document (uncountedRounding).
 */
function vatByRate(
  booked: ByRate,
  bases: ReadonlyMap<number, { net: number; lines: number }>,
  rows: number | null,
): { vat: ByRate; fits: boolean } {
  const vat: ByRate = new Map()
  let fits = true
  const lineCount = Math.max(1, rows ?? 0, [...bases.values()].reduce((sum, base) => sum + base.lines, 0))
  const isRounding = (difference: number, of: number) =>
    Math.abs(roundOre(difference)) <= Math.max(VAT_CHECK_SEK_PER_LINE * lineCount, rows === null ? uncountedRounding(of) : 0)
  for (const [rate, value] of booked) {
    if (rate === null) continue
    vat.set(rate, value)
    const made = vatAt(bases.get(rate)?.net ?? 0, rate)
    if (!isRounding(value - made, made)) fits = false
  }

  const expected = new Map<number, number>()
  for (const [rate, { net }] of bases) if (!vat.has(rate)) expected.set(rate, vatAt(net, rate))
  const shared = booked.get(null) ?? 0
  const made = sumOre([...expected.values()])
  const rest = roundOre(shared - made)
  const rounding = isRounding(rest, made)
  if (!rounding) fits = false
  if (expected.size === 0) {
    if (shared !== 0) vat.set(null, shared)
  } else if (shared === 0 && !rounding) {
    // No VAT booked at all: that is the finding, not a VAT and its opposite.
    for (const rate of expected.keys()) vat.set(rate, 0)
  } else {
    for (const [rate, value] of expected) vat.set(rate, value)
    if (rest !== 0) {
      const [largest] = [...expected].reduce((a, b) => (Math.abs(b[1]) > Math.abs(a[1]) ? b : a))
      if (rounding || expected.size === 1) add(vat, largest, rest)
      else vat.set(null, rest)
    }
  }
  return { vat, fits }
}

/** The part of an amount that a weight is of their sum, to the öre; nothing when the weights cancel. */
const partOf = (value: number, weight: number, total: number) => (total === 0 ? 0 : multiplyDivideOre(value, weight, total))

/**
 * An amount divided by weights, each with its sign: the largest takes the
 * rounding, so the parts are the amount. Not `asShare`, the weights are the
 * parts themselves: what cancels in all has no share that says what each was.
 */
function shareOut<K>(value: number, weights: ReadonlyMap<K, number>, asShare = true): Map<K, number> {
  const total = sumOre([...weights.values()])
  const parts = new Map([...weights].map(([key, weight]) => [key, asShare ? partOf(value, weight, total) : weight] as const))
  const [largest] = [...weights].reduce((a, b) => (Math.abs(b[1]) > Math.abs(a[1]) ? b : a))
  add(parts, largest, roundOre(value - sumOre([...parts.values()])))
  return parts
}

/** SEK per unit of `currency` as the verifikat itself states it: its line in that currency, the largest one. */
export function labelledRate(lines: readonly CurrencyLine[] | undefined, currency: string): number | null {
  let best: { weight: number; rate: number } | null = null
  for (const line of lines ?? []) {
    if (line.currency.toUpperCase() !== currency) continue
    const inCurrency = Math.abs(amount(line.amount_in_currency))
    const sek = Math.abs(amount(line.debit_amount) - amount(line.credit_amount))
    const stated = amount(line.exchange_rate)
    const rate = stated > 0 ? stated : inCurrency > 0 && sek > 0 ? sek / inCurrency : null
    if (rate !== null && (!best || sek > best.weight)) best = { weight: sek, rate }
  }
  return best?.rate ?? null
}

/** The document's own rate, when it is in the return's currency. */
const statedRate = (document: Pick<SaleDocument, 'currency' | 'exchange_rate'> | undefined, currency: string): number | null =>
  document && document.currency.toUpperCase() === currency ? document.exchange_rate : null

/** A purchase as the document divides it: per rate, its base and VAT, and how much of the VAT is on assets. */
interface DocumentRate {
  net: number
  net_sek: number
  lines: number
  /** The supplier's VAT, or the company's own. */
  vat_sek: number
  /** What the document deducts of it: the deductible VAT booked is divided by it. A discount row lowers it. */
  deductible_sek: number
  /** The part of it on assets. */
  asset_deductible_sek: number
}

/** The VAT of a row with its sign: the supplier's, or the company's own. */
const rowVat = (row: PurchaseDocument['rows'][number], selfAssessed: boolean) => (selfAssessed ? vatAt(row.net, row.rate ?? 0) : row.vat)

function documentRates(document: PurchaseDocument, selfAssessed: boolean): Map<number | null, DocumentRate> {
  const toSek = (value: number) => (document.exchange_rate === null ? roundOre(value) : sekOfForeign(value, document.exchange_rate))
  const rates = new Map<number | null, DocumentRate>()
  for (const row of document.rows) {
    // A row without VAT says nothing to the return.
    const rate = row.rate || null
    if (rate === null && row.vat === 0) continue
    const group = rates.get(rate) ?? { net: 0, net_sek: 0, vat_sek: 0, lines: 0, deductible_sek: 0, asset_deductible_sek: 0 }
    const vat = rowVat(row, selfAssessed)
    const deductible = toSek(multiplyOre(vat, row.deduction_share ?? 1))
    group.net = roundOre(group.net + row.net)
    group.net_sek = roundOre(group.net_sek + toSek(row.net))
    group.vat_sek = roundOre(group.vat_sek + toSek(vat))
    group.lines += 1
    group.deductible_sek = roundOre(group.deductible_sek + deductible)
    if (row.fixed_asset) group.asset_deductible_sek = roundOre(group.asset_deductible_sek + deductible)
    rates.set(rate, group)
  }
  return rates
}

/** How far the VAT booked on a purchase may be from its document's. */
const vatTolerance = (document: PurchaseDocument) => VAT_CHECK_SEK_PER_LINE * Math.max(1, document.rows.length)

/**
 * The document at the rate its verifikat is booked at. Kontantmetoden books a
 * purchase when it is paid: the kronor paid for its total are the rate, and
 * the document keeps the one of its own day. Only where that makes the VAT
 * booked the document's: otherwise the verifikat is of another amount.
 */
function atBookedRate(document: PurchaseDocument, movement: Movement): PurchaseDocument {
  if (document.exchange_rate === null) return document
  const selfAssessed = isSelfAssessedPurchase(document.purchase)
  const vat = Math.abs(selfAssessed ? totalOf(movement.owed) : movement.deductible)
  const at = (exchange_rate: number) => {
    const translated = { ...document, exchange_rate }
    const groups = [...documentRates(translated, selfAssessed).values()]
    return { translated, off: Math.abs(vat - Math.abs(sumOre(groups.map((group) => group.vat_sek)))) }
  }
  const total = Math.abs(document.total)
  const invoiced = total * document.exchange_rate
  const paid = sumOre([...movement.counterparts].flatMap(([account, credit]) =>
    (isVatClearingAccount(account) || isSupplierDebtAccount(account) ? [credit] : [])))
  // The bank's fee left the account with it.
  const fee = movement.counterparts.get(PAYMENT_FEE_ACCOUNT) ?? 0
  const closest = [paid, paid + fee].map(Math.abs)
    // Each row's amount and VAT are rounded to the öre.
    .filter((sek) => Math.abs(sek - invoiced) > 0.01 * document.rows.length && !fxDeviationTooLarge(sek, invoiced))
    .map((sek) => at(Number((sek / total).toPrecision(10))))
    .reduce((best, next) => (next.off < best.off ? next : best), at(document.exchange_rate))
  return closest.off <= vatTolerance(document) ? closest.translated : document
}

/** The verifikat that cancel within the period: one and its storno, line for line. The storno of a storno leaves one of the three. */
function cancelledPairs(entries: readonly RegistrationEntry[], movements: ReadonlyMap<string, Movement>): Set<string> {
  const cancelled = new Set<string>()
  for (const entry of entries) {
    const original = entry.reverses_id ? movements.get(entry.reverses_id) : undefined
    if (!original || cancelled.has(entry.journal_entry_id) || cancelled.has(entry.reverses_id!)) continue
    const own = movements.get(entry.journal_entry_id)!
    const accounts = new Set([...own.byAccount.keys(), ...original.byAccount.keys()])
    // An original changed after its storno was made is two verifikat, not a pair.
    if ([...accounts].every((account) => isZeroOre((own.byAccount.get(account) ?? 0) + (original.byAccount.get(account) ?? 0)))) {
      cancelled.add(entry.journal_entry_id).add(entry.reverses_id!)
    }
  }
  return cancelled
}

export function voucherOf(entry: RegistrationVoucher): RegistrationVoucher {
  const { journal_entry_id, voucher_series, voucher_number, entry_date, description } = entry
  return { journal_entry_id, voucher_series, voucher_number, entry_date, description }
}

export function classifyRegistrationEntries(input: ClassifyInput): RegistrationClassification {
  const accounts = new Map(input.accounts.map((account) => [account.account_number, account]))
  const movementsOf = (entries: readonly RegistrationEntry[]) =>
    new Map(entries.map((entry) => [entry.journal_entry_id, movementOf(entry, accounts)]))
  const movements = movementsOf(input.entries)
  const cancelled = cancelledPairs(input.entries, movements)
  const { settling, byAmount, notDue, unexplained, asked } = settlementsOf(input, new Map([...movementsOf(input.earlier), ...movements]))

  const result: RegistrationClassification = {
    figures: [],
    settlements: [],
    unplaced: [],
    leftOutByAccount: new Map(),
    salesVatMismatch: [],
    salesNetted: [],
    purchaseVatMismatch: [],
    purchaseWithoutDocument: [],
    settlementNotDue: [],
    settling,
    askedOriginals: asked,
  }
  const leaveOut = (account: string, bucket: LeftOutBucket, value: number) => {
    const row = result.leftOutByAccount.get(account) ?? { settled_sek: 0, unplaced_sek: 0, other_sek: 0 }
    row[bucket] = roundOre(row[bucket] + value)
    result.leftOutByAccount.set(account, row)
  }

  for (const entry of input.entries) {
    const movement = movements.get(entry.journal_entry_id)!
    const voucher = voucherOf(entry)
    const invoiced = input.purchases.get(entry.journal_entry_id)
    const document = invoiced && atBookedRate(invoiced, movement)
    const outputVat = totalOf(movement.output)
    const owedVat = totalOf(movement.owed)
    const unplacedAs = (reason: UnplacedReason, output: number, input_: number) =>
      result.unplaced.push({ ...voucher, reason, output_vat_sek: output, input_vat_sek: input_ })
    const leaveOutAll = (bucket: LeftOutBucket) => {
      for (const [number, value] of movement.byAccount) leaveOut(number, bucket, value)
    }

    const leftOut = input.leftOut.get(entry.journal_entry_id)
    if (leftOut === 'counted_opening_balance') {
      const vat = roundOre(outputVat + owedVat)
      if (vat !== 0 || movement.deductible !== 0) unplacedAs('opening_balance', vat, movement.deductible)
      leaveOutAll('unplaced_sek')
      continue
    }
    if (leftOut) {
      leaveOutAll('other_sek')
      continue
    }
    if (cancelled.has(entry.journal_entry_id)) continue
    if (settling.has(entry.journal_entry_id)) {
      const output = roundOre(outputVat + owedVat)
      result.settlements.push({
        ...voucher,
        output_vat_sek: output,
        input_vat_sek: movement.deductible,
        settled_sek: roundOre(movement.deductible - output),
        known_by_amount: byAmount.has(entry.journal_entry_id),
      })
      if (notDue.has(entry.journal_entry_id)) result.settlementNotDue.push(voucher)
      leaveOutAll('settled_sek')
      continue
    }
    if (unexplained.has(entry.journal_entry_id)) {
      const ofSales = owedVat === 0 && movement.deductible === 0
      unplacedAs(ofSales ? 'vat_without_sale' : 'vat_without_purchase', roundOre(outputVat + owedVat), movement.deductible)
      leaveOutAll('unplaced_sek')
      continue
    }

    const sold = input.sales.get(entry.journal_entry_id)
    const ownRate = labelledRate(input.currencyLines.get(entry.journal_entry_id), input.currency)
      ?? statedRate(sold, input.currency)
      ?? statedRate(document, input.currency)
    const figure = (values: Pick<RegistrationFigure, 'section' | 'kind' | 'rate' | 'reduces' | 'accounts'> & Partial<RegistrationFigure>) => {
      if (!values.base_sek && !values.vat_sek && !values.deductible_sek && !values.asset_deductible_sek) return
      result.figures.push({
        voucher,
        base_sek: null,
        base_in_currency: null,
        vat_sek: 0,
        deductible_sek: 0,
        asset_deductible_sek: 0,
        assets_unclear: false,
        reverses_earlier: entry.reverses_id !== null && !movements.has(entry.reverses_id),
        own_rate: ownRate,
        buyer: null,
        ...values,
      })
    }
    const numbers = (...purposes: VatRegistrationPurpose[]) =>
      purposes.flatMap((purpose) => [...(movement.accountsOf.get(purpose) ?? [])]).sort()

    // An invoice's minus rows are its own price. Typed by hand, one can be another sale's credit.
    if (!sold && [...movement.sales.values()].some(({ net, gross }) => gross > Math.abs(net))) result.salesNetted.push(voucher)

    // Sales, and the output VAT on the ones made in the country.
    const local = new Map<number, { net: number; lines: number }>()
    for (const sale of movement.sales.values()) {
      if (sale.kind === 'local') local.set(sale.rate!, sale)
      else {
        figure({
          section: 'sales',
          kind: sale.kind,
          rate: null,
          reduces: sale.net < 0,
          base_sek: sale.net,
          accounts: [...sale.accounts].sort(),
          buyer: sale.kind === 'eu' ? input.buyers.get(entry.journal_entry_id) ?? null : null,
        })
      }
    }
    if (local.size > 0) {
      const { vat, fits } = vatByRate(movement.output, local, sold?.rows ?? null)
      if (!fits) result.salesVatMismatch.push(voucher)
      const soldInAll = sumOre([...local.values()].map((sale) => sale.net))
      for (const rate of new Set<number | null>([...local.keys(), ...vat.keys()])) {
        const sale = rate === null ? undefined : movement.sales.get(`local|${rate}`)
        figure({
          section: 'sales',
          kind: 'local',
          rate,
          reduces: (sale?.net || soldInAll) < 0,
          base_sek: sale?.net ?? 0,
          vat_sek: vat.get(rate) ?? 0,
          // The VAT accounts that hold this rate: its own, or the one for every rate.
          accounts: [
            ...(sale?.accounts ?? []),
            ...numbers('output_vat').filter((number) => [null, rate].includes(accounts.get(number)!.rate)),
          ],
        })
      }
    } else if (outputVat !== 0) {
      unplacedAs('vat_without_sale', outputVat, 0)
      for (const number of numbers('output_vat')) leaveOut(number, 'unplaced_sek', movement.byAccount.get(number) ?? 0)
    }

    // Purchases.
    if (document) {
      const selfAssessed = isSelfAssessedPurchase(document.purchase)
      const rates = documentRates(document, selfAssessed)
      const tolerance = vatTolerance(document)
      const documentVat = sumOre([...rates.values()].map((group) => group.vat_sek))
      const documentDeducts = sumOre([...rates.values()].map((group) => group.deductible_sek))
      // The verifikat's VAT says whether it books the rows as they stand or turned around. What is owed on rows
      // bought and sent back can cancel: then what they deduct says it, and at last what the verifikat is.
      const signOf = (vat: number) => (Math.abs(vat) > tolerance ? Math.sign(vat) : 0)
      const side = signOf(owedVat) * signOf(documentVat)
        || signOf(movement.deductible) * signOf(documentDeducts)
        || (document.is_credit_note ? -1 : 1) * (entry.reverses_id ? -1 : 1)
      // Whether VAT is added in all or taken back. A document without any leaves it to the verifikat.
      const direction = rates.size > 0 ? side * (signOf(documentVat) || 1) : Math.sign(owedVat || movement.deductible) || side
      const bases = new Map<number, { net: number; lines: number }>()
      for (const [rate, group] of rates) if (rate !== null) bases.set(rate, { net: side * group.net_sek, lines: group.lines })
      const owed = selfAssessed ? vatByRate(movement.owed, bases, document.rows.length) : { vat: new Map(movement.owed), fits: owedVat === 0 }
      const charged = selfAssessed ? owedVat : side * documentVat
      const toDeduct = side * documentDeducts
      // What its rows deduct is never too much, whatever the VAT owed on them comes to.
      const asItsRows = Math.abs(roundOre(movement.deductible - toDeduct)) <= tolerance
      const overDeducted = !asItsRows && direction * roundOre(movement.deductible - charged) > tolerance
      // Deducting less than the VAT is a choice the company can have made, when the rest is its cost.
      // On another VAT account it is deducted, only not in this country.
      const elsewhere = movement.hasSettlementLine || [...movement.counterparts.keys()].some(holdsAnyVat)
      const deductedElsewhere = elsewhere && direction * roundOre(toDeduct - movement.deductible) > tolerance
      if (!owed.fits || overDeducted || deductedElsewhere) result.purchaseVatMismatch.push(voucher)
      const keys = new Set<number | null>([...rates.keys(), ...owed.vat.keys()])
      if (keys.size === 0) keys.add(null)
      // Assets by themselves: beside goods sent back at the same rate they can weigh more than the rate does.
      const deductible = shareOut(movement.deductible, new Map([...keys].flatMap((rate) => {
        const { deductible_sek = 0, asset_deductible_sek = 0 } = rates.get(rate) ?? {}
        return [[`${rate}`, side * roundOre(deductible_sek - asset_deductible_sek)], [`asset|${rate}`, side * asset_deductible_sek]] as const
      })), !asItsRows)
      const inCurrency = document.currency.toUpperCase() === input.currency
      for (const rate of keys) {
        const group = rates.get(rate)
        const onAssets = deductible.get(`asset|${rate}`)!
        figure({
          section: 'purchases',
          kind: document.purchase,
          rate,
          reduces: direction < 0,
          base_sek: group ? side * group.net_sek : 0,
          base_in_currency: inCurrency ? side * (group?.net ?? 0) : null,
          vat_sek: owed.vat.get(rate) ?? 0,
          deductible_sek: roundOre(deductible.get(`${rate}`)! + onAssets),
          asset_deductible_sek: onAssets,
          accounts: numbers('output_vat_self', 'input_vat', 'input_vat_self'),
        })
      }
    } else if (owedVat !== 0 || movement.deductible !== 0) {
      const bought = [...movement.counterparts.keys()].filter((account) => isFixedAssetAccount(account) || isGoodsOrCostAccount(account))
      const onAssets = bought.length > 0 && bought.every(isFixedAssetAccount)
      const owed = [...movement.owed].filter(([, value]) => value !== 0)
      const purchase = (kind: RegistrationPurchaseKind, rate: number | null, vat: number, deductible: number) =>
        figure({
          section: 'purchases',
          kind,
          rate,
          reduces: (vat || deductible) < 0,
          base_sek: rate === null ? null : multiplyDivideOre(vat, 100, rate),
          vat_sek: vat,
          deductible_sek: deductible,
          asset_deductible_sek: onAssets ? deductible : 0,
          assets_unclear: deductible !== 0 && !onAssets && bought.some(isFixedAssetAccount),
          accounts: numbers('output_vat_self', 'input_vat', 'input_vat_self'),
        })
      if (owed.length === 0) purchase('local_vat', null, 0, movement.deductible)
      else {
        result.purchaseWithoutDocument.push(voucher)
        const deductible = shareOut(movement.deductible, new Map(owed))
        for (const [rate, vat] of owed) purchase('unknown', rate, vat, deductible.get(rate) ?? 0)
      }
    }

    // An accrual account's lines are read as the sale: in the figures, and not on the sales account.
    for (const [number, value] of movement.deferredByAccount) leaveOut(number, 'other_sek', -value)
  }
  return result
}
