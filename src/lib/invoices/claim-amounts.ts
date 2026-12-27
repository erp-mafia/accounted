import { roundOre, truncateToWholeKronor } from '@/lib/money'
import {
  DEDUCTION_TYPES,
  GRON_TEKNIK_WORK_TYPES,
  ROT_PERCENT,
  RUT_PERCENT,
  gronTeknikClaimCeiling,
  laborCostShare,
  type DeductionType,
  type HusDeductionType,
} from '@/lib/bookkeeping/rot-rut-rules'

/**
 * What a begäran om utbetalning states for one claim, in whole kronor: one
 * claim per ROT or RUT invoice, one per installation type for grön teknik.
 * The two file builders (rot-rut-file.ts, gron-teknik-claim.ts) and the split
 * between several buyers (deduction-buyers.ts) read the same figures here, so
 * what the invoice says a buyer gets is what the file asks for.
 *
 * Pure and client-safe: the invoice editor shows each buyer's kronor live.
 */
export interface ClaimAmounts {
  /** PrisForArbete / Arbetskostnad, or Kostnad for a grön teknik installation. */
  pris: number
  /** What the buyer paid of it (BetaltBelopp). */
  betalt: number
  /** What Skatteverket is asked for (BegartBelopp). */
  begart: number
}

/** The stored invoice line fields a claim is computed from. */
export interface ClaimLine {
  line_type?: string | null
  deduction_type?: string | null
  work_type?: string | null
  line_total?: number | null
  vat_amount?: number | null
  deduction_amount?: number | null
}

type ToSek = (amount: number) => number
const kronor: ToSek = (amount) => amount

/**
 * A ROT or RUT claim. `price` and `credited` are the same sums with their öre.
 *
 * PrisForArbete = arbetskostnad inkl moms for the flagged lines: the line
 * price, or for a schablontjänst (tvätt vid tvättinrättning, transport till
 * försäljning) half of it, IL 67 kap. 11 a § (laborCostShare). Skatteverket's
 * own exempel_rut_3st.xml has TvattVidTvattinrattning with PrisForArbete
 * 1220, BetaltBelopp 610 and BegartBelopp 610.
 * BegartBelopp mirrors the deduction the invoice actually credited (1513);
 * BetaltBelopp = what the buyer paid for the work. Each amount converts on
 * its own (öre-rounded) exactly like the ledger's per-item 1513 debit, then
 * drops its öre for the file: "Uppgifter om belopp ska anges i hela krontal
 * så att öretal faller bort" (lag 2009:194, 5 §), so 1 003,50 is 1 003.
 */
export function husClaimAmounts(
  type: HusDeductionType,
  lines: readonly ClaimLine[],
  toSek: ToSek = kronor,
): ClaimAmounts & { price: number; credited: number } {
  const price = lines.reduce(
    (sum, l) => sum + roundOre((toSek(l.line_total ?? 0) + toSek(l.vat_amount ?? 0)) * laborCostShare(type, l.work_type)),
    0,
  )
  const credited = lines.reduce((sum, l) => sum + toSek(l.deduction_amount ?? 0), 0)
  return {
    price,
    credited,
    pris: truncateToWholeKronor(price),
    // BegartBelopp rounds DOWN (truncateToWholeKronor, the Skatteverket-bound
    // amount rule): skattereduktionen is capped at a share of the work price
    // (HUSFL: 50 % RUT / 30 % ROT), so a deduction with öre, 62,50 or 187,50,
    // must become 62 / 187, never 63 / 188. Half-up rounding requested more
    // than the cap and the 1513 fordran: at the exact RUT cap it manufactured
    // begärt > betalt and blocked a correct invoice; below the cap (ROT 30 %)
    // it over-requested by up to a krona. The helper öre-rounds before
    // truncating so float noise (62.499999...) cannot drop a whole krona.
    begart: truncateToWholeKronor(credited),
    // What the buyer paid, öre dropped (5 §), not pris - begärt: a credit
    // with öre (a foreign invoice) would state a krona never paid. Begärt +
    // betalt never exceeds PrisForArbete, as the e-tjänst requires.
    betalt: truncateToWholeKronor(price - credited),
  }
}

/** A grön teknik claim for one installation type at `percent` of its cost. */
export function gronTeknikClaimAmounts(
  percent: number,
  lines: readonly ClaimLine[],
  toSek: ToSek = kronor,
): ClaimAmounts {
  const price = lines.reduce((sum, l) => sum + toSek(l.line_total ?? 0) + toSek(l.vat_amount ?? 0), 0)
  const credited = lines.reduce((sum, l) => sum + toSek(l.deduction_amount ?? 0), 0)
  const betalt = truncateToWholeKronor(price - credited)
  // 7 §: the payout is at most the rate's share of what the buyer paid
  // (three seventeenths for solar cells at 15 %, the same amount at 50 %).
  // An invoice that credited whole kronor never reaches it; an older one
  // with öre can, by a krona.
  const rateBp = Math.round(percent * 10_000)
  const shareOfPaid = Math.max(0, Math.floor((betalt * rateBp) / (10_000 - rateBp)))
  return {
    pris: truncateToWholeKronor(price),
    betalt,
    begart: Math.min(truncateToWholeKronor(credited), gronTeknikClaimCeiling(percent, price), shareOfPaid),
  }
}

/** One claim on an invoice, with the rate its ceiling in 7 § follows. */
export interface DeductionClaim extends ClaimAmounts {
  type: DeductionType
  /** The installation type for grön teknik; null for ROT and RUT. */
  workType: string | null
  /** The kind's rate of the claim's price, in basis points. */
  rateBp: number
}

/** The rate a ROT or RUT claim takes of its arbetskostnad, in basis points. */
export const HUS_RATE_BP: Record<HusDeductionType, number> = {
  rot: Math.round(ROT_PERCENT * 10_000),
  rut: Math.round(RUT_PERCENT * 10_000),
}

/** Every claim on a kronor invoice, in the order the files state them. */
export function deductionClaims(items: readonly ClaimLine[]): DeductionClaim[] {
  const priced = items.filter((item) => item.line_type !== 'text')
  return DEDUCTION_TYPES.flatMap((type): DeductionClaim[] => {
    const lines = priced.filter((item) => item.deduction_type === type)
    if (lines.length === 0) return []
    if (type !== 'gron_teknik') {
      const { pris, betalt, begart } = husClaimAmounts(type, lines)
      return [{ type, workType: null, rateBp: HUS_RATE_BP[type], pris, betalt, begart }]
    }
    return GRON_TEKNIK_WORK_TYPES.flatMap((def): DeductionClaim[] => {
      const typeLines = lines.filter((item) => item.work_type?.trim() === def.code)
      if (typeLines.length === 0) return []
      return [{
        type,
        workType: def.code,
        rateBp: Math.round(def.percent * 10_000),
        ...gronTeknikClaimAmounts(def.percent, typeLines),
      }]
    })
  })
}
