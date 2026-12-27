import { DEDUCTION_TYPE_LABELS, deductionCapWarnings, type DeductionType } from '@/lib/bookkeeping/rot-rut-rules'
import { deductionClaims, type ClaimAmounts, type ClaimLine, type DeductionClaim } from './claim-amounts'

/**
 * Several buyers sharing the skattereduktion of one invoice (ROT, RUT or grön
 * teknik), each with their own share.
 *
 * Skatteverket allows it ("Om ni är två eller flera ägare som nyttjar
 * bostaden kan ni dela på rotavdraget") and asks for it on the invoice: "Om
 * flera personer ska dela på rotavdraget bör det framgå på fakturan hur mycket
 * rotavdrag varje person ska få i avdrag" (Rotavdrag, företag, read
 * 2026-12-27). In the begäran every buyer is an ärende of their own, with the
 * same fakturanummer: Begaran.xsd describes an Arende as "Del av begäran.
 * Avser en utförd tjänst riktat till en köpare", and the e-tjänst manual
 * (pages 17-18) splits hours, material, övrig kostnad, price and paid amount
 * between two spouses (9 375 kr material is 4 688 + 4 687).
 *
 * The invoice's deduction itself does not change: its lines, its total and
 * the 1513 fordran are the ones a single buyer would have had. Only how the
 * whole kronor fall on each buyer is decided here, once, for the invoice, the
 * editor, the payout list and both files.
 *
 * Pure and client-safe. The stored form, with the sealed personnummer, is
 * read and written in deduction-buyers-stored.ts.
 */

/** One buyer has the invoice's own personnummer columns; a list starts at two. */
export const DEDUCTION_BUYERS_MIN = 2
export const DEDUCTION_BUYERS_MAX = 10

/** 100 percent in basis points: what the buyers' shares add up to. */
export const FULL_SHARE_BP = 10_000

/** A buyer's part of the deduction: null on every buyer means equal parts. */
export interface ShareHolder {
  share_bp: number | null
}

/** The weights the split uses. Equal parts are exact: a third is not 33,33 %. */
export function shareWeights(buyers: readonly ShareHolder[]): number[] {
  return buyers.every((b) => b.share_bp !== null) ? buyers.map((b) => b.share_bp as number) : buyers.map(() => 1)
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0)

/**
 * A whole number split by weight into whole numbers that add up to it again.
 * Whoever loses most to the rounding down gets the next unit, the first buyer
 * before a later one, as in Skatteverket's example (625 is 313 + 312).
 */
export function splitWhole(total: number, weights: readonly number[]): number[] {
  const all = sum(weights)
  const lost = weights.map((weight) => (total * weight) % all)
  const parts = weights.map((weight, i) => (total * weight - lost[i]) / all)
  const byLoss = weights.map((_, i) => i).sort((a, b) => lost[b] - lost[a] || a - b)
  for (const i of byLoss.slice(0, total - sum(parts))) parts[i] += 1
  return parts
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b)
}

/**
 * One claim split between the buyers, or null when no split can meet 7 §.
 *
 * Skatteverket pays each buyer's ärende at most a share of what "köparen har
 * betalat" (lag 2009:194, 7 §: the same amount for RUT, "tre sjundedelar" for
 * ROT; lag 2020:1066, 7 §: "tre sjuttondelar" for solar cells, the same amount
 * otherwise), so the whole kronor stated for each buyer have to meet it, not
 * only their sum. Splitting begärt to the nearest krona can miss that by a
 * krona: 2 438 kr on 5 689 kr paid is 1 219 + 1 219, which needs 2 845 kr paid
 * twice. The split then moves in steps the ceiling divides evenly (3 kr
 * begärt for 7 kr paid): 1 220 + 1 218 on 2 847 + 2 842.
 *
 * Begärt, betalt and pris each add up to the claim's own.
 */
export function splitClaim(
  claim: ClaimAmounts & { rateBp: number },
  weights: readonly number[],
): ClaimAmounts[] | null {
  const { rateBp } = claim
  const paidRateBp = FULL_SHARE_BP - rateBp
  const leastPaidFor = (begart: number): number => Math.floor((begart * paidRateBp + rateBp - 1) / rateBp)

  let begart = splitWhole(claim.begart, weights)
  if (sum(begart.map(leastPaidFor)) > claim.betalt) {
    const step = rateBp / gcd(rateBp, paidRateBp)
    const steps = Math.floor(claim.begart / step)
    begart = splitWhole(steps, weights).map((n) => n * step)
    // What the steps do not cover goes to the buyer furthest below their share.
    const all = sum(weights)
    const below = weights.map((weight, i) => claim.begart * weight - begart[i] * all)
    begart[below.indexOf(Math.max(...below))] += claim.begart - steps * step
  }

  const least = begart.map(leastPaidFor)
  if (sum(least) > claim.betalt) return null

  // Betalt by share, except that nobody's falls below what their begärt needs:
  // those kronor come from whoever has the most to spare.
  const betalt = splitWhole(claim.betalt, weights)
  for (let i = 0; i < betalt.length; i++) {
    while (betalt[i] < least[i]) {
      const spare = betalt.map((paid, j) => paid - least[j])
      const from = spare.indexOf(Math.max(...spare))
      const moved = Math.min(least[i] - betalt[i], spare[from])
      betalt[from] -= moved
      betalt[i] += moved
    }
  }

  // Begärt + betalt may be a krona under the price (each drops its öre).
  const rest = claim.pris - claim.begart - claim.betalt
  return begart.map((amount, i) => ({
    begart: amount,
    betalt: betalt[i],
    pris: amount + betalt[i] + (i === 0 ? rest : 0),
  }))
}

/** A buyer's part of `total` hours, before the kind's own rounding to whole hours. */
export function shareOf(total: number, weights: readonly number[], index: number): number {
  return (total * weights[index]) / sum(weights)
}

/** One buyer's kronor per kind, and their sum. */
export interface BuyerDeduction {
  total: number
  byKind: Partial<Record<DeductionType, number>>
}

export type BuyerSplitResult =
  | { ok: true; buyers: BuyerDeduction[] }
  /** `buyerIndex` gets nothing of a claim, or null when the claim cannot be split at all. */
  | { ok: false; claim: DeductionClaim; buyerIndex: number | null }

/**
 * Each buyer's deduction on the invoice, in whole kronor, aligned with
 * `buyers`. Refused when a buyer would get 0 kr of a claim: Skatteverket takes
 * no ärende without an amount.
 */
export function splitInvoiceDeduction(
  items: readonly ClaimLine[],
  buyers: readonly ShareHolder[],
): BuyerSplitResult {
  const weights = shareWeights(buyers)
  const result: BuyerDeduction[] = buyers.map(() => ({ total: 0, byKind: {} }))
  for (const claim of deductionClaims(items)) {
    if (claim.begart < 1) continue
    const split = splitClaim(claim, weights)
    if (!split) return { ok: false, claim, buyerIndex: null }
    const empty = split.findIndex((part) => part.begart < 1)
    if (empty !== -1) return { ok: false, claim, buyerIndex: empty }
    split.forEach((part, i) => {
      result[i].total += part.begart
      result[i].byKind[claim.type] = (result[i].byKind[claim.type] ?? 0) + part.begart
    })
  }
  return { ok: true, buyers: result }
}

/**
 * The yearly ceilings are per buyer ("köparens sammanlagda preliminära
 * skattereduktion", lag 2009:194 7 § and lag 2020:1066 7 §), so with several
 * buyers each one's part is held against them, not the invoice's sum:
 * 80 000 kr of ROT shared by two is within both ceilings.
 */
export function buyerCapWarnings(names: readonly string[], split: readonly BuyerDeduction[]): string[] {
  return split.flatMap(({ byKind }, i) =>
    deductionCapWarnings({
      rot: byKind.rot ?? 0,
      rut: byKind.rut ?? 0,
      ...(byKind.gron_teknik ? { gron_teknik: byKind.gron_teknik } : {}),
    }).map((warning) => `${names[i]}: ${warning}`),
  )
}

/**
 * Whether a buyer is the invoice's customer. Only then may the number be left
 * out and taken from the draft or the customer card: on anybody else's row
 * that number would claim the deduction for the wrong person.
 */
export function isCustomerName(name: string | null | undefined, customerName: string | null | undefined): boolean {
  const plain = (text: string | null | undefined) => (text ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('sv-SE')
  return plain(name) !== '' && plain(name) === plain(customerName)
}

/** Why a list of buyers cannot be saved, in Swedish (statutory surface). */
export const DEDUCTION_BUYER_ERRORS = {
  noDeduction: 'Köpare med andelar kan bara anges på en faktura som har rader med ROT, RUT eller grön teknik.',
  noAmount: 'Skattereduktionen på fakturan är 0 kr: det finns inget att dela mellan köparna.',
  both: 'Ange antingen ett personnummer för fakturan eller en lista med köpare, inte båda.',
  currency: 'En faktura som delas mellan flera köpare måste vara i svenska kronor.',
  nameMissing: 'Ange namn för varje köpare.',
  personnummerMissing: (name: string) => `Ange personnummer för ${name}.`,
  personnummerInvalid: (name: string) => `Personnumret för ${name} är inte giltigt.`,
  personnummerRepeated: 'Samma personnummer är angivet för flera köpare.',
  shareInvalid: 'Ange varje andel i procent med högst två decimaler, till exempel 33,33.',
  sharesPartial: 'Ange andel för alla köpare, eller lämna alla tomma för att dela lika.',
  sharesSum: 'Köparnas andelar ska bli 100 procent tillsammans.',
  nothingFor: (name: string) =>
    `${name} får 0 kr av skattereduktionen med den här fördelningen. Skatteverket tar inte emot en köpare utan belopp: ändra andelarna eller ta bort köparen.`,
  notSplittable: (type: DeductionType) =>
    `${DEDUCTION_TYPE_LABELS[type].capSubject} kan inte delas mellan köparna i hela kronor utan att någon får mer än lagen tillåter. Kontrollera raderna med skattereduktion.`,
} as const

/** splitInvoiceDeduction's refusal in words. */
export function buyerSplitError(
  refusal: Extract<BuyerSplitResult, { ok: false }>,
  names: readonly string[],
): string {
  return refusal.buyerIndex === null
    ? DEDUCTION_BUYER_ERRORS.notSplittable(refusal.claim.type)
    : DEDUCTION_BUYER_ERRORS.nothingFor(names[refusal.buyerIndex])
}

/**
 * Percent as typed or sent (at most two decimals) to basis points, or the
 * error when the shares are half filled in or do not make 100. All empty is
 * equal parts.
 */
export function parseShares(
  percents: ReadonlyArray<number | null | undefined>,
): { ok: true; shares: Array<number | null> } | { ok: false; error: string } {
  const given = percents.filter((percent) => percent !== null && percent !== undefined)
  if (given.length === 0) return { ok: true, shares: percents.map(() => null) }
  if (given.length < percents.length) return { ok: false, error: DEDUCTION_BUYER_ERRORS.sharesPartial }
  const shares = given.map((percent) => Math.round((percent as number) * 100))
  if (sum(shares) !== FULL_SHARE_BP) return { ok: false, error: DEDUCTION_BUYER_ERRORS.sharesSum }
  return { ok: true, shares }
}

/** Basis points as the percent the API and the form show, null for equal parts. */
export function sharePercent(buyer: ShareHolder): number | null {
  return buyer.share_bp === null ? null : buyer.share_bp / 100
}
