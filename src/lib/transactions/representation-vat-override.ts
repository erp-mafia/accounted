import type { MappingResult, Transaction, VatTreatment } from '@/types'
import { multiplyDivideOre, roundOre } from '@/lib/money'
import { formatAmount } from '@/lib/utils'
import {
  REPRESENTATION_BASE_PER_PERSON,
  representationVatDeduction,
  type RepresentationVatLine,
  type RepresentationVatRule,
} from '@/lib/vat/representation-cap'
import { statedVatFromExtraction, statedVatTolerance } from '@/lib/vat/document-vat'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { REPRESENTATION_ACCOUNTS } from '@/lib/bookkeeping/bas-data/purchase-category-accounts'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { getVatRate } from '@/lib/bookkeeping/vat-entries'

/**
 * A representation meal booked from a bank row with the number of people who
 * took part: the VAT line becomes the deductible part the rule gives
 * (lib/vat/representation-cap.ts, ML 13 kap 24-25 §§), and the rest of the
 * VAT stays in the cost line, which is the gross less the VAT line
 * (buildTransactionEntryLines). The agent states facts (the head count, and
 * for a receipt with several rates or a tip the VAT per rate); the server
 * applies the cap, so no prompt computes it.
 *
 * Applies only where a capped deduction means something: a purchase in kronor
 * on a representation account (REPRESENTATION_ACCOUNTS), booked with one
 * Swedish input VAT line (ruta 48), with a receipt read as a Swedish bill.
 * Anything else is refused with what to do instead, never booked another way.
 * Swedish VAT only: foreign VAT is never deductible (ML 13 kap 4 §), so a
 * bill from abroad is refused before this (categorize-core reads the
 * underlag), and so is a row with no receipt read, which gives no deduction.
 * The deduction never exceeds the VAT on the receipt: the rule reads the
 * receipt's own VAT per rate (its VAT breakdown, else its VAT total at the
 * one rate its line items or its net show), a breakdown the agent sends may
 * only confirm it, and the lines never imply more than the row paid. The deductible VAT takes the place of the input VAT line exactly as a
 * vat_amount does (applyVatAmountOverride), so a company that is not
 * VAT-registered, which books no such line, deducts nothing.
 *
 * A vat_amount sent in the same call is the deductible VAT the caller claims:
 * at most the rule's figure, which it then replaces (a receipt with a tip,
 * whose VAT is less than the rate's share of what was paid), and refused above.
 */

/** The receipt's Swedish VAT at one rate, as charged (representation_vat_breakdown). */
export interface RepresentationVatBreakdownEntry {
  /** The rate in percent: 25, 12 or 6. */
  vat_rate: number
  /** The VAT charged at that rate, SEK. */
  vat_amount: number
}

/** How the booking's VAT line was decided: shown on the preview and staged for the approver. */
export interface RepresentationVatApplied {
  participants: number
  rule: RepresentationVatRule
  /** The VAT the booking deducts (the VAT line), SEK. */
  deductible_vat: number
  /** The VAT the rule read less the deduction: cost, never on the momsdeklaration. */
  non_deductible_vat: number
  /** The fixed amount per person the deduction was held to, or null. */
  per_person_cap: number | null
  /** Where the receipt's rates come from (RepresentationReceiptBasis). */
  basis: RepresentationReceiptBasis
  /** The lines the rule read, SEK. */
  lines: RepresentationVatLine[]
  /** Set when the caller's vat_amount, at most the rule's figure, is the deduction. */
  stated_vat_amount?: number
}

/**
 * Where the receipt's VAT per rate comes from: its VAT breakdown (receipt),
 * its VAT total at the one rate its line items carry (line_items), its VAT
 * total at the one Swedish rate its net and VAT agree on (inferred), or a
 * reading that shows VAT per rate the model's own reading of the document
 * does not: one an agent wrote (agent_reading, gnubok_set_inbox_extracted_data)
 * or one edited by any other door, a person's or an API key's (edited_reading).
 */
export type RepresentationReceiptBasis = 'receipt' | 'line_items' | 'inferred' | 'agent_reading' | 'edited_reading'

/**
 * What the receipt states about its VAT, as categorize-core reads it off the
 * underlag read as a Swedish bill (representationReceiptVat).
 */
export interface RepresentationReceiptVat {
  /** The receipt's VAT per rate (rate in percent); empty when the reading does not show its rates. */
  lines: RepresentationVatLine[]
  /** Where the lines come from; null when there are none. */
  basis: RepresentationReceiptBasis | null
  /** The receipt's total VAT as read, or null when the reading has none. */
  vatAmount: number | null
  /**
   * The rate (percent, null when unread) of each line item read on the
   * receipt: a till may round the VAT of each. Absent: none read.
   */
  itemRates?: Array<number | null>
}

export interface RepresentationVatRefusal {
  ok: false
  code: string
  details: Record<string, unknown>
  message: { sv: string; en: string }
}

export type RepresentationVatOutcome =
  | { ok: true; mappingResult: MappingResult; applied: RepresentationVatApplied }
  | RepresentationVatRefusal

/** Why representation_participants cannot apply to a booking (TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE). */
export type RepresentationNotApplicableReason =
  | 'private'
  | 'clearing'
  | 'counterparty_template'
  | 'not_a_purchase'
  | 'currency'
  | 'pattern'
  | 'account'
  | 'no_swedish_vat'
  | 'foreign_vat'
  | 'no_underlag'
  | 'rates_unread'
  | 'reading_disagrees'

/** Debiterad ingående moms (ruta 48): the line the deduction is booked on. */
const INPUT_VAT_DOMESTIC = resolveAccountRole(PINNED_JURISDICTION, 'input_vat')

/** More than any meal: a typo, not a head count. */
const MAX_PARTICIPANTS = 10000

/** The Swedish rates a receipt line may state, in percent. */
const BREAKDOWN_RATES: ReadonlySet<number> = new Set([25, 12, 6])

const NOT_APPLICABLE_TEXT: Record<RepresentationNotApplicableReason, { sv: string; en: string }> = {
  private: {
    sv: 'representation_participants gäller en affärshändelse, inte en privat markering.',
    en: 'representation_participants applies to a business booking, not a private marking.',
  },
  clearing: {
    sv: 'representation_participants kan inte kombineras med clearing_ref.',
    en: 'representation_participants cannot be combined with clearing_ref.',
  },
  counterparty_template: {
    sv: 'representation_participants kan inte kombineras med counterparty_template_id: bokför med kategorin expense_representation i stället.',
    en: 'representation_participants cannot be combined with counterparty_template_id: book with the category expense_representation instead.',
  },
  not_a_purchase: {
    sv: 'representation_participants gäller ett köp (pengar ut), inte en insättning eller återbetalning. Bokför utan representation_participants.',
    en: 'representation_participants applies to a purchase (money out), not a deposit or refund. Book without representation_participants.',
  },
  currency: {
    sv: 'Transaktionen är i en annan valuta än kronor: en nota från utlandet. Utländsk moms dras aldrig av (ML 13 kap 4 §): bokför utan representation_participants, med vat_treatment "exempt" så blir hela beloppet kostnad.',
    en: 'The transaction is in another currency than kronor: a bill from abroad. Foreign VAT is never deductible (ML 13 kap 4 §): book without representation_participants, with vat_treatment "exempt", so the whole amount is cost.',
  },
  pattern: {
    sv: 'Mallen bokför flera färdiga rader, så momsraden kan inte begränsas här. Bokför med kategorin expense_representation i stället.',
    en: 'The template books several finished lines, so its VAT line cannot be capped here. Book with the category expense_representation instead.',
  },
  account: {
    sv: 'representation_participants gäller bara ett representationskonto (6070-6072, 7630-7632). Välj kategorin expense_representation, eller account_override med ett representationskonto.',
    en: 'representation_participants applies only to a representation account (6070-6072, 7630-7632). Choose the category expense_representation, or account_override with a representation account.',
  },
  foreign_vat: {
    sv: 'Underlaget är en nota från utlandet (annan valuta eller säljare utanför Sverige). Utländsk moms dras aldrig av (ML 13 kap 4 §): bokför utan representation_participants, med vat_treatment "exempt" så blir hela beloppet kostnad.',
    en: 'The underlag is a bill from abroad (another currency or a seller outside Sweden). Foreign VAT is never deductible (ML 13 kap 4 §): book without representation_participants, with vat_treatment "exempt", so the whole amount is cost.',
  },
  no_underlag: {
    sv: 'Transaktionen har inget kvitto. Utan kvitto medges inget momsavdrag: bifoga kvittot (document_id) och försök igen när det är läst, eller bokför utan representation_participants med vat_treatment "exempt", så blir hela beloppet kostnad.',
    en: 'The transaction has no receipt. Without a receipt there is no VAT deduction: attach the receipt (document_id) and try again once it is read, or book without representation_participants with vat_treatment "exempt", so the whole amount is cost.',
  },
  rates_unread: {
    sv: 'Momssatserna kunde inte läsas från kvittot: momsen är läst som ett totalbelopp som inte visar vilka satser den gäller, så avdraget kan inte räknas säkert. Låt en person bokföra det. Är läsningen fel kan den rättas (gnubok_set_inbox_extracted_data för ett kvitto i inkorgen); en person bekräftar den.',
    en: 'The VAT rates could not be read from the receipt: its VAT is read as a total that does not show which rates it is at, so the deduction cannot be computed safely. Let a person book it. If the reading is wrong it can be corrected (gnubok_set_inbox_extracted_data for a receipt in the inbox); a person confirms it.',
  },
  reading_disagrees: {
    sv: 'Kvittots läsning är ändrad (av en agent, en person eller via API) och visar inte samma moms som modellens egen läsning av kvittot. En person avgör vilken som stämmer: låt en person bokföra det.',
    en: 'The receipt\'s reading was edited (by an agent, a person or through the API) and does not show the same VAT as the model\'s own reading of the receipt. A person decides which is right: let a person book it.',
  },
  no_swedish_vat: {
    sv: 'Bokningen har ingen svensk ingående moms att begränsa (företaget är inte momsregistrerat, eller momsbehandlingen saknar momssats). Bokför utan representation_participants, eller ange vat_treatment med kvittots momssats.',
    en: 'The booking has no Swedish input VAT to cap (the company is not VAT-registered, or the treatment carries no rate). Book without representation_participants, or pass vat_treatment with the receipt\'s rate.',
  },
}

/**
 * A receipt there but not read far enough (no_underlag 'unread' or
 * 'vat_unread'): the deduction is lawful once it is read, so the agent is not
 * sent to book without it.
 */
const UNDERLAG_UNREAD_TEXT = {
  sv: 'Kvittot är inte läst ännu, eller inte så långt att avdraget kan räknas: valutan eller momsen saknas eller går inte att tolka (till exempel valutan "kr", som även danska, norska och isländska kronor skrivs med). Försök igen när det är läst, eller låt en person bokföra det. Är läsningen fel kan den rättas (gnubok_set_inbox_extracted_data för ett kvitto i inkorgen); en person bekräftar den.',
  en: 'The receipt is not read yet, or not far enough to compute the deduction: its currency or VAT is missing or cannot be told (such as the currency "kr", which Danish, Norwegian and Icelandic krona are written with too). Try again once it is read, or let a person book it. If the reading is wrong it can be corrected (gnubok_set_inbox_extracted_data for a receipt in the inbox); a person confirms it.',
}

/** The refusal for a booking representation_participants cannot apply to. */
export function representationNotApplicable(
  reason: RepresentationNotApplicableReason,
  extra: Record<string, unknown> = {},
): RepresentationVatRefusal {
  const unread = reason === 'no_underlag' && (extra.underlag === 'unread' || extra.underlag === 'vat_unread')
  return {
    ok: false,
    code: 'TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE',
    details: { reason, ...extra },
    message: unread ? UNDERLAG_UNREAD_TEXT : NOT_APPLICABLE_TEXT[reason],
  }
}

function invalid(field: string, sv: string, en: string): RepresentationVatRefusal {
  return { ok: false, code: 'VALIDATION_ERROR', details: { field, message: en }, message: { sv, en } }
}

/** The receipt's lines from representation_vat_breakdown, or a refusal saying what is wrong with its shape. */
function breakdownLines(breakdown: unknown): { ok: true; lines: RepresentationVatLine[] } | RepresentationVatRefusal {
  const field = 'representation_vat_breakdown'
  const shape = 'representation_vat_breakdown ska vara en lista med { vat_rate: 25, 12 eller 6, vat_amount: momsen i kronor > 0 }, en rad per momssats.'
  const shapeEn = 'representation_vat_breakdown must be a list of { vat_rate: 25, 12 or 6, vat_amount: the VAT in kronor > 0 }, one entry per rate.'
  if (!Array.isArray(breakdown) || breakdown.length === 0 || breakdown.length > BREAKDOWN_RATES.size) {
    return invalid(field, shape, shapeEn)
  }
  const seen = new Set<number>()
  const lines: RepresentationVatLine[] = []
  for (const entry of breakdown) {
    const rate = (entry as { vat_rate?: unknown } | null)?.vat_rate
    const vat = (entry as { vat_amount?: unknown } | null)?.vat_amount
    if (typeof rate !== 'number' || !BREAKDOWN_RATES.has(rate) || seen.has(rate)) return invalid(field, shape, shapeEn)
    if (typeof vat !== 'number' || !Number.isFinite(vat) || vat <= 0) return invalid(field, shape, shapeEn)
    seen.add(rate)
    // A Swedish receipt charges the rate on the net, so the net is the VAT
    // over the rate, to the öre.
    lines.push({ rate, vat: roundOre(vat), net: roundOre(vat / (rate / 100)) })
  }
  return { ok: true, lines }
}

/** A read rate in percent: the extraction writes percent (12) or a fraction (0.12). */
function ratePercent(value: number): number {
  return roundOre(value > 1 ? value : value * 100)
}

/** A finite number as read, or null. */
function readNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** The Swedish rates a single-rate receipt's net and VAT are matched against, in percent. */
const SWEDISH_RATES = [25, 12, 6] as const

/**
 * The one Swedish rate a VAT total is on a net at, within the rounding a
 * seller may do line by line (statedVatTolerance); null when none or more
 * than one is (a bill with several rates, or amounts too small to tell).
 */
function inferredRate(net: number, vat: number, lines: number): number | null {
  if (!(net > 0) || !(vat > 0)) return null
  const tolerance = statedVatTolerance(Math.max(1, lines))
  const matching = SWEDISH_RATES.filter((rate) => Math.abs(roundOre(multiplyDivideOre(net, rate, 100) - vat)) <= tolerance)
  return matching.length === 1 ? matching[0] : null
}

/**
 * What a document reading states about the receipt's VAT per rate: its VAT
 * breakdown's charged groups (the base as read, else the VAT over the rate);
 * else its VAT total at the one rate every line item carries (as
 * statedVatFromExtraction puts a total on a rate); else its VAT total at the
 * one Swedish rate its net (subtotal, else total less VAT and any
 * öresavrundning) and VAT agree on. Lines stay empty when the reading shows
 * its VAT but not its rates: line items at several rates or at a rate that is
 * not Swedish (splitting a total by line totals read as net or gross is
 * rowsFromReading's, a door above this one), or line items and amounts that
 * disagree on the rate. Null when it states no VAT at all.
 */
export function representationReceiptVat(
  reading:
    | {
        vatBreakdown?: unknown
        lineItems?: unknown
        totals?: { vatAmount?: unknown; subtotal?: unknown; total?: unknown; roundingAmount?: unknown } | null
      }
    | null
    | undefined,
): RepresentationReceiptVat | null {
  if (!reading) return null
  const byRate = new Map<number, { vat: number; net: number }>()
  for (const group of Array.isArray(reading.vatBreakdown) ? (reading.vatBreakdown as unknown[]) : []) {
    const read = (group ?? {}) as { rate?: unknown; amount?: unknown; base?: unknown }
    const rateValue = Number(read.rate)
    const vat = Number(read.amount)
    const base = Number(read.base)
    // A group without VAT (a "25 % 0,00" summary row, a tip at 0 %) charges nothing.
    if (!Number.isFinite(rateValue) || rateValue <= 0 || !Number.isFinite(vat) || vat <= 0) continue
    const rate = ratePercent(rateValue)
    const net = Number.isFinite(base) && base > 0 ? base : vat / (rate / 100)
    const sum = byRate.get(rate) ?? { vat: 0, net: 0 }
    byRate.set(rate, { vat: sum.vat + vat, net: sum.net + net })
  }
  const read = readNumber(reading.totals?.vatAmount)
  const vatAmount = read !== null && read >= 0 ? roundOre(read) : null
  const items = Array.isArray(reading.lineItems) ? (reading.lineItems as Array<{ vatRate?: unknown } | null>) : []
  const counted = items.length > 0
    ? {
        itemRates: items.map((item) => {
          const rate = readNumber(item?.vatRate)
          return rate === null ? null : ratePercent(rate)
        }),
      }
    : {}
  const lines = [...byRate].map(([rate, sum]) => ({ rate, vat: roundOre(sum.vat), net: roundOre(sum.net) }))
  if (lines.length > 0) return { lines, basis: 'receipt', vatAmount, ...counted }
  if (vatAmount === null) return null
  if (vatAmount === 0) return { lines: [], basis: 'receipt', vatAmount, ...counted }

  const unread: RepresentationReceiptVat = { lines: [], basis: null, vatAmount, ...counted }
  const itemRates = new Set<number>()
  let everyItemRated = items.length > 0
  for (const item of items) {
    const rate = readNumber(item?.vatRate)
    if (rate === null) everyItemRated = false
    else if (rate > 0) itemRates.add(ratePercent(rate))
  }
  if (itemRates.size > 1 || [...itemRates].some((rate) => !(SWEDISH_RATES as readonly number[]).includes(rate))) return unread

  const subtotal = readNumber(reading.totals?.subtotal)
  const total = readNumber(reading.totals?.total)
  const net = subtotal !== null && subtotal > 0
    ? subtotal
    : total !== null
      ? roundOre(total - vatAmount - (readNumber(reading.totals?.roundingAmount) ?? 0))
      : null
  const inferred = net === null ? null : inferredRate(net, vatAmount, items.length)
  // Line items and amounts that each show a rate, and not the same one, are a reading to correct.
  if (inferred !== null && itemRates.size === 1 && !itemRates.has(inferred)) return unread

  const single = (rate: number, basis: RepresentationReceiptBasis): RepresentationReceiptVat => ({
    lines: [{ rate, vat: vatAmount, net: roundOre(vatAmount / (rate / 100)) }],
    basis,
    vatAmount,
    ...counted,
  })
  const stated = everyItemRated
    ? statedVatFromExtraction({ totals: { vatAmount } }, [...itemRates].map((rate) => rate / 100))
    : null
  if (stated?.length === 1) return single(ratePercent(stated[0].rate), 'line_items')
  return inferred === null ? unread : single(inferred, 'inferred')
}

/** An amount to the öre, as whole öre. */
function wholeOre(amount: number): number {
  return Math.round(roundOre(amount) * 100)
}

/** At most 2 kr of VAT rounding per rate, in half öre: the cap statedVatTolerance holds a seller's lines to. */
const MAX_ROUNDING_HALF_ORE = 400

/**
 * How far the lines' gross may sit above what was paid, in whole öre. Per
 * line, the VAT a receipt may land off the VAT on its gross: half an öre per
 * line item read at the line's rate (a till that rounds the VAT item by item;
 * on a receipt of one rate, an item read without a rate counts too), never
 * less than an öre (an exact half öre) and never more than 2 kr, as
 * statedVatTolerance holds a seller's lines; as gross at the line's own rate,
 * rounded up.
 */
function grossToleranceOre(lines: RepresentationVatLine[], itemRates: ReadonlyArray<number | null>): number {
  let toleranceOre = 0
  for (const line of lines) {
    const items = itemRates.filter((rate) => rate === line.rate || (rate === null && lines.length === 1)).length
    const halfOre = Math.min(Math.max(2, items), MAX_ROUNDING_HALF_ORE)
    const rateBp = Math.round(line.rate * 100)
    toleranceOre += Math.ceil((halfOre * (10000 + rateBp)) / (2 * rateBp))
  }
  return toleranceOre
}

/**
 * Whether the lines imply no more than the row paid, compared in whole öre:
 * each line's gross (its VAT over its rate, plus the VAT, to the öre) within
 * the VAT rounding the receipt may carry (grossToleranceOre).
 */
function withinPaid(
  lines: RepresentationVatLine[],
  paid: number,
  itemRates: ReadonlyArray<number | null>,
): { ok: boolean; implied: number } {
  let impliedOre = 0
  for (const line of lines) impliedOre += wholeOre(multiplyDivideOre(line.vat, 100 + line.rate, line.rate))
  return { ok: impliedOre <= wholeOre(paid) + grossToleranceOre(lines, itemRates), implied: impliedOre / 100 }
}

function describeLines(lines: RepresentationVatLine[], lang: 'sv' | 'en'): string {
  return lines
    .map((line) => (lang === 'sv' ? `${line.rate} %: ${formatAmount(line.vat)} kr` : `${line.rate} %: ${line.vat}`))
    .join(', ')
}

/** Whether two sets of lines state the same VAT per rate, to the öre. */
function sameVatPerRate(a: RepresentationVatLine[], b: RepresentationVatLine[]): boolean {
  if (a.length !== b.length) return false
  return a.every((line) => {
    const other = b.find((one) => one.rate === line.rate)
    return other !== undefined && Math.abs(roundOre(line.vat - other.vat)) <= 0.01
  })
}

/**
 * The lines the rule reads: the receipt's own VAT per rate, which a breakdown
 * sent beside it may only confirm, never supply. A receipt whose VAT is read
 * but not its rates is refused (rates_unread). Never more than the row paid.
 */
function receiptLines(input: {
  receipt: RepresentationReceiptVat
  breakdown: unknown
  paid: number
}): { ok: true; lines: RepresentationVatLine[]; basis: RepresentationReceiptBasis } | RepresentationVatRefusal {
  const { receipt, paid } = input
  const field = 'representation_vat_breakdown'
  let agent: RepresentationVatLine[] | null = null
  if (input.breakdown !== undefined && input.breakdown !== null) {
    const read = breakdownLines(input.breakdown)
    if (!read.ok) return read
    agent = read.lines
  }

  if (receipt.lines.length === 0 && receipt.vatAmount !== 0) {
    return receipt.vatAmount === null
      ? representationNotApplicable('no_underlag', { underlag: 'vat_unread' })
      : representationNotApplicable('rates_unread', { receipt_vat_amount: receipt.vatAmount })
  }
  const lines = receipt.lines
  const basis = receipt.basis ?? 'receipt'
  if (agent && !sameVatPerRate(agent, lines)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field, message: 'representation_vat_breakdown does not match the receipt as read', receipt_vat_breakdown: lines },
      message: {
        sv: `representation_vat_breakdown stämmer inte med kvittots moms som den är läst (${describeLines(lines, 'sv') || 'ingen moms'}). Skicka utan representation_vat_breakdown så används kvittots moms, eller kontrollera kvittot.`,
        en: `representation_vat_breakdown does not match the receipt's VAT as read (${describeLines(lines, 'en') || 'no VAT'}). Send it without representation_vat_breakdown to use the receipt's VAT, or check the receipt.`,
      },
    }
  }

  const gross = withinPaid(lines, paid, receipt.itemRates ?? [])
  if (!gross.ok) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field, message: 'the VAT lines imply more than the transaction paid', implied_gross: gross.implied, paid },
      message: {
        sv: `Momsraderna (${describeLines(lines, 'sv')}) motsvarar köp för ${formatAmount(gross.implied)} kr, mer än transaktionens ${formatAmount(paid)} kr. Kontrollera kvittot: betalade transaktionen bara en del av notan, fråga användaren hur den ska bokföras.`,
        en: `The VAT lines (${describeLines(lines, 'en')}) imply purchases of ${gross.implied}, more than the transaction's ${paid}. Check the receipt: if the transaction paid only part of the bill, ask the user how to book it.`,
      },
    }
  }
  return { ok: true, lines, basis }
}

/** The VAT a receipt shows in all: its lines' sum, else its total as read. */
function receiptVatTotal(receipt: RepresentationReceiptVat): number | null {
  return receipt.lines.length > 0 ? roundOre(receipt.lines.reduce((sum, line) => sum + line.vat, 0)) : receipt.vatAmount
}

/**
 * The receipt a reading gives, held to the model's own reading of the same
 * document (null: none is left): the reading may be edited by any door, an
 * agent's gnubok_set_inbox_extracted_data, a person's correction or an API
 * key's field edit. Where the model's reading shows the same VAT, it is the
 * receipt: an edit only confirmed it (and a reading never edited is the
 * model's own). Where it shows other VAT (another total, or other rates or
 * amounts beyond the öre), a person decides (reading_disagrees). Where only
 * the reading shows the VAT per rate (no model reading, or one with the total
 * alone), the deduction is computed on it as `edited` (agent_reading or
 * edited_reading), which the preview, the VAT line and the approval card say.
 */
export function editedReadingReceipt(
  reading: RepresentationReceiptVat,
  model: RepresentationReceiptVat | null,
  edited: Extract<RepresentationReceiptBasis, 'agent_reading' | 'edited_reading'>,
): { ok: true; receipt: RepresentationReceiptVat } | RepresentationVatRefusal {
  const readingAlone = (): { ok: true; receipt: RepresentationReceiptVat } => ({
    ok: true,
    receipt: reading.lines.length > 0 ? { ...reading, basis: edited } : reading,
  })
  if (!model) return readingAlone()
  const readingTotal = receiptVatTotal(reading)
  const modelTotal = receiptVatTotal(model)
  const disagrees = (): RepresentationVatRefusal => {
    const describe = (receipt: RepresentationReceiptVat, lang: 'sv' | 'en') =>
      describeLines(receipt.lines, lang) || (receipt.vatAmount === null ? '-' : lang === 'sv' ? `${formatAmount(receipt.vatAmount)} kr` : String(receipt.vatAmount))
    const refusal = representationNotApplicable('reading_disagrees', {
      edited_reading: { by: edited === 'agent_reading' ? 'agent' : 'other', lines: reading.lines, vat_amount: reading.vatAmount },
      model_reading: { lines: model.lines, vat_amount: model.vatAmount },
    })
    return {
      ...refusal,
      message: {
        sv: `${refusal.message.sv} Den ändrade läsningen: ${describe(reading, 'sv')}. Modellens: ${describe(model, 'sv')}.`,
        en: `${refusal.message.en} The edited reading: ${describe(reading, 'en')}. The model's: ${describe(model, 'en')}.`,
      },
    }
  }
  if (modelTotal === null) return readingAlone()
  if (readingTotal === null || Math.abs(roundOre(readingTotal - modelTotal)) > 0.01 * Math.max(1, reading.lines.length, model.lines.length)) {
    return disagrees()
  }
  if (model.lines.length === 0) return readingAlone()
  if (!sameVatPerRate(reading.lines, model.lines)) return disagrees()
  return { ok: true, receipt: model }
}

function vatLineDescription(applied: RepresentationVatApplied): string {
  const head = `Ingående moms, representation ${applied.participants} deltagare`
  // The deduction rests on an edited reading of the receipt alone: the verifikat says so.
  const edited = applied.basis === 'agent_reading'
    ? ' (enligt agentens läsning)'
    : applied.basis === 'edited_reading'
      ? ' (enligt ändrad läsning)'
      : ''
  if (applied.stated_vat_amount !== undefined) return `${head} (enligt underlag)${edited}`
  switch (applied.rule) {
    case 'cap_single_rate':
      return `${head}, högst ${applied.per_person_cap} kr/person${edited}`
    case 'schablon_mixed':
      return `${head}, schablon ${applied.per_person_cap} kr/person${edited}`
    case 'proportional_mixed':
      return `${head}, underlag ${REPRESENTATION_BASE_PER_PERSON} kr/person${edited}`
    default:
      return `${head}${edited}`
  }
}

/**
 * The booking with its VAT line held to the representation rule, or why it
 * cannot be. `treatment` is the rate-based treatment the VAT line was built
 * at; `vatAmount` is a vat_amount sent in the same call.
 */
export function applyRepresentationVat(input: {
  mappingResult: MappingResult
  transaction: Pick<Transaction, 'amount' | 'currency'>
  treatment: VatTreatment | null | undefined
  participants: unknown
  /** The receipt's VAT as read off the Swedish underlag; without it nothing is deducted (no_underlag). */
  receipt: RepresentationReceiptVat | null | undefined
  breakdown?: unknown
  vatAmount?: unknown
}): RepresentationVatOutcome {
  const { mappingResult, transaction, treatment, participants } = input
  if (
    typeof participants !== 'number' ||
    !Number.isSafeInteger(participants) ||
    participants < 0 ||
    participants > MAX_PARTICIPANTS
  ) {
    return invalid(
      'representation_participants',
      'representation_participants ska vara antalet som deltog i måltiden, egna medarbetare inräknade: ett heltal från 0.',
      'representation_participants must be the number of people who took part in the meal, own staff included: a whole number from 0.',
    )
  }
  if (!isKronorCurrency(transaction.currency)) {
    return representationNotApplicable('currency', { currency: transaction.currency })
  }
  if (!(transaction.amount < 0)) return representationNotApplicable('not_a_purchase')
  if (mappingResult.all_lines_complete || mappingResult.default_private) return representationNotApplicable('pattern')
  if (!REPRESENTATION_ACCOUNTS.has(mappingResult.debit_account)) {
    return representationNotApplicable('account', { account: mappingResult.debit_account })
  }
  const rate = treatment && treatment !== 'reverse_charge' ? getVatRate(treatment) : 0
  const vatLine = mappingResult.vat_lines.length === 1 ? mappingResult.vat_lines[0] : null
  if (!(rate > 0) || !vatLine || vatLine.account_number !== INPUT_VAT_DOMESTIC || !(vatLine.debit_amount > 0)) {
    return representationNotApplicable('no_swedish_vat')
  }

  if (!input.receipt) return representationNotApplicable('no_underlag', { underlag: 'none' })
  const held = receiptLines({ receipt: input.receipt, breakdown: input.breakdown, paid: Math.abs(transaction.amount) })
  if (!held.ok) return held
  const { lines, basis } = held

  const result = representationVatDeduction({ participants, lines })
  if (!result.ok) {
    if (result.reason === 'rate_unsupported') {
      return {
        ok: false,
        code: 'TX_CATEGORIZE_REPRESENTATION_RATE_UNSUPPORTED',
        details: { rates: lines.map((line) => line.rate) },
        message: {
          sv: 'Kvittot visar en momssats som inte är svensk (25, 12 eller 6 %). Utländsk moms dras aldrig av (ML 13 kap 4 §): kontrollera kvittot, och bokför en nota från utlandet utan representation_participants, med vat_treatment "exempt" så blir hela beloppet kostnad.',
          en: 'The receipt shows a rate that is not Swedish (25, 12 or 6 %). Foreign VAT is never deductible (ML 13 kap 4 §): check the receipt, and book a bill from abroad without representation_participants, with vat_treatment "exempt", so the whole amount is cost.',
        },
      }
    }
    return invalid(
      'representation_vat_breakdown',
      'Momsen för representationen kan inte läsas: kontrollera representation_participants och representation_vat_breakdown.',
      'The representation VAT cannot be read: check representation_participants and representation_vat_breakdown.',
    )
  }

  const totalVat = roundOre(result.deductibleVat + result.nonDeductibleVat)
  let deductible = result.deductibleVat
  let stated: number | undefined
  if (input.vatAmount !== undefined && input.vatAmount !== null) {
    const claimed = input.vatAmount
    if (typeof claimed !== 'number' || !Number.isFinite(claimed) || claimed <= 0) {
      return invalid(
        'vat_amount',
        `vat_amount ska vara ett positivt belopp, fick ${String(claimed)}.`,
        `vat_amount must be a positive number, got ${String(claimed)}.`,
      )
    }
    if (roundOre(claimed) > result.deductibleVat) {
      return {
        ok: false,
        code: 'TX_CATEGORIZE_REPRESENTATION_VAT_ABOVE_CAP',
        details: {
          vat_amount: claimed,
          deductible_vat: result.deductibleVat,
          participants,
          rule: result.rule,
          per_person_cap: result.perPersonCap,
        },
        message: {
          sv:
            `vat_amount ${formatAmount(claimed)} kr är mer än den avdragsgilla momsen för ${participants} deltagare: ${formatAmount(result.deductibleVat)} kr (ML 13 kap 24-25 §§). ` +
            'Skicka utan vat_amount så bokförs det avdragsgilla beloppet, eller med ett vat_amount som inte är högre.',
          en:
            `vat_amount ${claimed} is more than the deductible VAT for ${participants} participants: ${result.deductibleVat} (ML 13 kap 24-25 §§). ` +
            'Send it without vat_amount to book the deductible amount, or with a vat_amount that is not higher.',
        },
      }
    }
    deductible = roundOre(claimed)
    stated = deductible
  }

  const applied: RepresentationVatApplied = {
    participants,
    rule: result.rule,
    deductible_vat: deductible,
    non_deductible_vat: roundOre(totalVat - deductible),
    per_person_cap: result.perPersonCap,
    basis,
    lines,
    ...(stated !== undefined ? { stated_vat_amount: stated } : {}),
  }
  // Nothing deductible: no VAT line, so the cost line takes the whole amount.
  const vat_lines = deductible > 0
    ? [{ ...vatLine, debit_amount: deductible, credit_amount: 0, description: vatLineDescription(applied) }]
    : []
  return { ok: true, mappingResult: { ...mappingResult, vat_lines }, applied }
}
