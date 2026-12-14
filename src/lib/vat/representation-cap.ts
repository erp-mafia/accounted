import { multiplyDivideOre, roundOre } from '@/lib/money'
import { normalizeVatRateToFraction } from '@/lib/vat/vat-rate-unit'

/**
 * How much of the Swedish VAT on a representation meal is deductible
 * (ML 13 kap 24-25 §§; Skatteverket's ställningstagande dnr 8-125142-2026 of
 * 2026-04-22, which replaced dnr 131 519171-16/111 with no change in substance
 * and added the 6 % rules; rättslig vägledning 2026.14). The one definition of
 * the cap: every booking path that proposes the deductible part asks here
 * (scripts/checks/one-definition/representation-vat-cap.mjs).
 *
 * A meal, per occasion. The caller has confirmed that the cost is a meal (6 %
 * also covers tickets and transport, 25 % music and room hire, 12 % hotel
 * rooms) and passes every receipt of the one occasion together:
 *
 *   - Nobody documented as taking part: no deduction. Who took part, and why,
 *     is the underlag the deduction rests on, however good the receipt is.
 *   - The beskattningsunderlag counts at most 300 kr excl. moms per person.
 *     Only lines carrying VAT count: a voluntary tip without VAT is outside
 *     it, and an empty line (a "25 % 0,00" summary row) says nothing about
 *     the meal. Within 300 kr per person the whole VAT is deductible.
 *   - One rate above that: 18 kr per person at 6 %, 36 kr at 12 % and 75 kr
 *     at 25 % (300 kr at that rate), never more than the VAT charged.
 *   - Several rates above that: Skatteverket's main rule shares the 300 kr
 *     base over the rates in proportion to the receipt, the VAT charged times
 *     300 kr per person over the net, rounded once. A schablon may be chosen
 *     instead when the VAT charged reaches it: 46 kr per person for 12 % and
 *     25 %, 33 kr for 6 % beside 25 % (with or without 12 %), none for 6 %
 *     and 12 %. No rule asks for the same choice every time, so the higher of
 *     the two is deducted.
 *   - Any other rate (a foreign rate, a misread one) decides nothing here:
 *     rate_unsupported, a person books it. The rate is checked before the
 *     participants, so whether a receipt is held never depends on the head
 *     count.
 *
 * Not a meal (entertainment, tickets and venue hire, base 180 kr per person;
 * representationsgåvor) is outside this rule. The income tax side (no
 * deduction for meals since 2017, IL 16 kap 2 §) is a question of which
 * account, not of VAT. The result is the cap only: VAT registration and a
 * blandad verksamhet share apply after it, on the input VAT path.
 *
 * Rates are fractions (0.12) or percents (12): normalizeVatRateToFraction
 * reads both. Amounts are SEK, VAT and net per receipt line as charged.
 */

export interface RepresentationVatLine {
  /** The VAT rate on the line, 0.12 or 12. Zero for a line without VAT (a tip). */
  rate: number
  /** The line excl. VAT, SEK. */
  net: number
  /** The VAT charged on the line, SEK. */
  vat: number
}

export interface RepresentationVatInput {
  /** Everybody who ate, the host, the company's own people and the card holder included. */
  participants: number
  lines: RepresentationVatLine[]
}

export type RepresentationVatRule =
  /** The VAT charged is within the cap: all of it is deductible. */
  | 'actual'
  /** One rate, and its cap per person (18, 36 or 75 kr) is less than the VAT charged. */
  | 'cap_single_rate'
  /** Several rates above 300 kr per person: the schablon (46 or 33 kr per person), higher than the proportional share. */
  | 'schablon_mixed'
  /** Several rates above 300 kr per person: the 300 kr base shared by proportion. */
  | 'proportional_mixed'
  /** Nobody documented as taking part: no deduction. */
  | 'no_participants'

export type RepresentationVatResult =
  | {
      ok: true
      deductibleVat: number
      nonDeductibleVat: number
      rule: RepresentationVatRule
      /**
       * The fixed amount per person the deduction was held to: 18, 36 or 75
       * kr for one rate, 46 or 33 kr when the schablon is deducted, otherwise
       * null (no participants, no VAT, several rates within the base, or the
       * proportional share).
       */
      perPersonCap: number | null
    }
  | { ok: false; reason: 'rate_unsupported' | 'invalid_input' }

/** The most beskattningsunderlag per person and occasion a meal deducts VAT on, SEK excl. VAT. */
export const REPRESENTATION_BASE_PER_PERSON = 300

/** The most VAT per person on a receipt with one rate: the 300 kr base at that rate. */
export const REPRESENTATION_SINGLE_RATE_CAP_PER_PERSON: Readonly<Record<'6' | '12' | '25', number>> = Object.freeze({
  '6': 18,
  '12': 36,
  '25': 75,
})

/** Skatteverket's schablon per person for food and alcohol at 12 % and 25 % above the base. */
export const REPRESENTATION_MIXED_SCHABLON_PER_PERSON = 46

/** Skatteverket's schablon per person for food at 6 % with alcohol at 25 % (12 % may be on the receipt too). */
export const REPRESENTATION_MIXED_SCHABLON_SIX_PERCENT_FOOD_PER_PERSON = 33

/** Rates read as fractions; anything within this of 0.06, 0.12 or 0.25 is that rate. */
const RATE_TOLERANCE = 1e-9

type SupportedRate = keyof typeof REPRESENTATION_SINGLE_RATE_CAP_PER_PERSON

function supportedRate(fraction: number): SupportedRate | null {
  if (Math.abs(fraction - 0.06) < RATE_TOLERANCE) return '6'
  if (Math.abs(fraction - 0.12) < RATE_TOLERANCE) return '12'
  if (Math.abs(fraction - 0.25) < RATE_TOLERANCE) return '25'
  return null
}

/** The schablon per person a receipt with several rates may choose, or null where proportioning is the only way. */
function mixedSchablonPerPerson(rates: ReadonlySet<SupportedRate>): number | null {
  if (!rates.has('25')) return null
  if (rates.has('6')) return REPRESENTATION_MIXED_SCHABLON_SIX_PERCENT_FOOD_PER_PERSON
  return rates.has('12') ? REPRESENTATION_MIXED_SCHABLON_PER_PERSON : null
}

function isAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** The deductible and the non-deductible VAT of one representation meal. Pure, no I/O. */
export function representationVatDeduction(input: RepresentationVatInput): RepresentationVatResult {
  const { participants, lines } = input ?? ({} as RepresentationVatInput)
  if (!Number.isSafeInteger(participants) || participants < 0 || !Array.isArray(lines)) {
    return { ok: false, reason: 'invalid_input' }
  }

  const rates = new Set<SupportedRate>()
  let unsupported = false
  let vatSum = 0
  let netSum = 0
  for (const line of lines) {
    if (!line || !isAmount(line.net) || !isAmount(line.vat) || !isAmount(line.rate) || line.rate > 100) {
      return { ok: false, reason: 'invalid_input' }
    }
    // An empty line, such as a receipt's "25 % 0,00" summary row, adds no rate.
    if (line.net === 0 && line.vat === 0) continue
    const fraction = normalizeVatRateToFraction(line.rate)
    if (fraction === 0) {
      // A line without VAT (a tip) is outside the base, and cannot carry VAT.
      if (line.vat !== 0) return { ok: false, reason: 'invalid_input' }
      continue
    }
    // VAT on nothing, or nothing charged at a rate: the line does not read as a receipt line.
    if (line.net === 0 || line.vat === 0) return { ok: false, reason: 'invalid_input' }
    const rate = supportedRate(fraction)
    if (rate === null) {
      unsupported = true
      continue
    }
    rates.add(rate)
    vatSum += line.vat
    netSum += line.net
  }
  if (unsupported) return { ok: false, reason: 'rate_unsupported' }

  const totalVat = roundOre(vatSum)
  const totalNet = roundOre(netSum)
  const result = (deductibleVat: number, rule: RepresentationVatRule, perPersonCap: number | null): RepresentationVatResult => ({
    ok: true,
    deductibleVat,
    nonDeductibleVat: roundOre(totalVat - deductibleVat),
    rule,
    perPersonCap,
  })

  if (participants === 0) return result(0, 'no_participants', null)
  if (totalVat === 0) return result(0, 'actual', null)

  if (rates.size === 1) {
    const [rate] = rates
    const perPersonCap = REPRESENTATION_SINGLE_RATE_CAP_PER_PERSON[rate]
    const cap = perPersonCap * participants
    return totalVat <= cap ? result(totalVat, 'actual', perPersonCap) : result(cap, 'cap_single_rate', perPersonCap)
  }

  const base = REPRESENTATION_BASE_PER_PERSON * participants
  if (totalNet <= base) return result(totalVat, 'actual', null)
  // The main rule, in decimals rather than floats: 38,09 x 300 / 312 is exactly 36,625 and rounds up.
  const proportional = multiplyDivideOre(totalVat, base, totalNet)
  const schablonPerPerson = mixedSchablonPerPerson(rates)
  if (schablonPerPerson !== null) {
    const schablon = schablonPerPerson * participants
    if (totalVat >= schablon && schablon > proportional) return result(schablon, 'schablon_mixed', schablonPerPerson)
  }
  return result(proportional, 'proportional_mixed', null)
}
