import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import type { ProposedDisposition } from '../types'
import { isYearTaxAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import {
  BOLAGSSKATT_RATE,
  bolagsskattAfterGift,
  taxableResultInWholeTens,
} from '@/lib/reports/ink2/corporate-tax'

// Re-exported so existing importers (deferred tax, K3 transition) keep their path.
export { BOLAGSSKATT_RATE }

export interface BolagsskattInput {
  /** Resultat före skatt after every disposition: the ledger's (readYearResult)
   *  plus those proposed but not posted yet, so a previewed tax matches what
   *  the sequential commit books. */
  resultBeforeTax: number
  /** Manual adjustments to taxable result that the calculator can't derive.
   *  Each is a SEK amount that ADDS to taxable result (so e.g. non-deductible
   *  representation costs are positive; non-taxable dividend income is negative). */
  manualAdjustments?: {
    /** e.g. ej avdragsgilla kostnader: representation > schablon, böter, gåvor. */
    nonDeductibleExpenses?: number
    /** e.g. skattefria intäkter: näringsbetingad utdelning. */
    nonTaxableIncome?: number
    /** Outnyttjat underskott från föregående beskattningsår (INK2S 4.14 a):
     *  deducted when the year's överskott is computed, IL 40 kap. 2 §. */
    deficitCarryforward?: number
    /** Schablonintäkt on periodiseringsfond opening balance (statslåneräntan
     *  × ingående saldo, adjusted for a year that is not twelve months).
     *  Computed by fondSchablonintakt (dispositions-proposal-builder) so
     *  callers can pass it through. */
    schablonintaktPeriodiseringsfond?: number
    /** INK2S 4.6d: uppräkning on periodiseringsfonder återförda this year. */
    uppraekningPeriodiseringsfond?: number
    /** INK2S 4.7 and 4.8 a/c: the share sales' effect on the taxable result (shareSaleTaxEffect). */
    shareSales?: number
    /** Other adjustments: free-form. */
    other?: number
  }
  /** The underlag för skattereduktion gåva the year claims (INK2 1.16): its reduction comes off the tax, not the base. */
  giftUnderlag?: number
}

export interface BolagsskattComputation {
  resultBeforeTax: number
  nonDeductibleExpenses: number
  nonTaxableIncome: number
  deficitCarryforward: number
  schablonintaktPeriodiseringsfond: number
  uppraekningPeriodiseringsfond: number
  shareSaleAdjustment: number
  otherAdjustments: number
  taxableResult: number
  /** Taxable result before tax, floored to a whole 10 SEK and clamped at zero. */
  taxableResultClamped: number
  taxRate: number
  /** The tax on the taxable result, before the skattereduktion för gåva. */
  taxBeforeGiftReduction: number
  /** The underlag för skattereduktion gåva, and what of its reduction the tax takes. */
  giftUnderlag: number
  giftReduction: number
  /** The tax to book. */
  taxAmount: number
}

/**
 * Return the effective tax expense on the year's tax accounts (8900, 8910 and its
 * underkonton, isYearTaxAccount) for an open fiscal period.
 * Trial balance already nets storno and correction entries, which makes this
 * suitable as the idempotency check before a new tax voucher is posted.
 */
export async function getBookedBolagsskatt(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<number> {
  const trialBalance = await generateTrialBalance(supabase, companyId, fiscalPeriodId, {
    // The contract above is an OPEN period, where no closing entry exists, so
    // 'include' and 'exclude-final' agree. Left as 'include' to keep the tax
    // path byte-identical: DECISIONS.md archive 2026-07-29 records that this call chain
    // already caused a too-high-tax customer bug once.
    closingEntry: 'include',
  })
  const amount = trialBalance.rows
    .filter((row) => isYearTaxAccount(row.account_number))
    .reduce((sum, row) => sum + row.closing_debit - row.closing_credit, 0)
  return roundOre(Math.max(0, amount))
}

/**
 * Compute bolagsskatt 20.6 % on the company's taxable result: resultat före
 * skatt plus the manual adjustments the user provided (non-deductible
 * expenses, schablonintäkt, etc.). The resulting taxable result is rounded
 * down to the nearest whole 10 SEK before applying the tax rate, per IL 1 kap
 * 7 §. A skattereduktion för gåva is then set off against the tax and lowers
 * the year's tax cost (K2 punkt 9.14 andra stycket).
 *
 * If the period shows a loss, no tax is proposed: Swedish AB accumulate
 * inrullat underskott for future offset, but that bookkeeping is handled
 * separately in NE/INK2 rather than as a current-year provision.
 */
export function calculateBolagsskatt(input: BolagsskattInput): ProposedDisposition {
  const { resultBeforeTax } = input
  const adjustments = input.manualAdjustments ?? {}
  const nonDeductibleExpenses = adjustments.nonDeductibleExpenses ?? 0
  const nonTaxableIncome = adjustments.nonTaxableIncome ?? 0
  const deficitCarryforward = adjustments.deficitCarryforward ?? 0
  const schablonintaktPeriodiseringsfond = adjustments.schablonintaktPeriodiseringsfond ?? 0
  const uppraekningPeriodiseringsfond = adjustments.uppraekningPeriodiseringsfond ?? 0
  const shareSaleAdjustment = adjustments.shareSales ?? 0
  const otherAdjustments = adjustments.other ?? 0

  // roundOre the sum before it is floored below: five independently sourced
  // doubles can land just under a whole ten (715.21 + 19196.29 + 1515.44 +
  // 19658.68 + 15024.38 is 56109.99999999999), and the floor to tens then
  // takes the base 10 kr low instead of 1 (#2597). It also keeps the value
  // stored on the computation record, which the UI shows, free of drift.
  const taxableResult = roundOre(
    resultBeforeTax +
    nonDeductibleExpenses -
    nonTaxableIncome -
    deficitCarryforward +
    schablonintaktPeriodiseringsfond +
    uppraekningPeriodiseringsfond +
    shareSaleAdjustment +
    otherAdjustments,
  )

  // Round down to a whole 10 SEK before applying the rate. Negative taxable
  // result means no tax provision (handled as inrullat underskott in INK2).
  const taxableResultClamped = taxableResultInWholeTens(taxableResult)
  const giftUnderlag = input.giftUnderlag ?? 0
  const {
    before: taxBeforeGiftReduction,
    reduction: giftReduction,
    tax: taxAmount,
  } = bolagsskattAfterGift(taxableResult, giftUnderlag)

  const computation: BolagsskattComputation = {
    resultBeforeTax,
    nonDeductibleExpenses,
    nonTaxableIncome,
    deficitCarryforward,
    schablonintaktPeriodiseringsfond,
    uppraekningPeriodiseringsfond,
    shareSaleAdjustment,
    otherAdjustments,
    taxableResult,
    taxableResultClamped,
    taxRate: BOLAGSSKATT_RATE,
    taxBeforeGiftReduction,
    giftUnderlag,
    giftReduction,
    taxAmount,
  }

  if (taxAmount === 0) {
    // No tax proposal for loss-year, but expose computation so the UI can show
    // why nothing was booked.
    return {
      kind: 'bolagsskatt',
      label: 'Bolagsskatt 20,6 %',
      description:
        taxableResult <= 0
          ? 'Ingen skatt: året visar förlust eller noll resultat. Underskottet rullas in i nästa år (hanteras i INK2).'
          : giftReduction > 0
            ? 'Skattereduktionen för gåva tar hela skatten. Ingen skatt att bokföra. Det som blir över får inte sparas till nästa år.'
            : 'Skattemässigt resultat blev noll efter justeringar. Ingen skatt att bokföra.',
      amount: 0,
      lines: [],
      warnings: [],
      computation: computation as unknown as Record<string, unknown>,
    }
  }

  return {
    kind: 'bolagsskatt',
    label: 'Bolagsskatt 20,6 %',
    description: giftReduction > 0
      ? 'Skatt på årets skattemässiga resultat efter skattereduktion för gåva. Debet 8910, kredit 2512.'
      : 'Skatt på årets skattemässiga resultat. Debet 8910, kredit 2512.',
    amount: taxAmount,
    lines: [
      {
        account_number: '8910',
        debit_amount: taxAmount,
        credit_amount: 0,
        line_description: `Bolagsskatt 20,6 % på ${taxableResultClamped} kr`
          + (giftReduction > 0 ? `, minus skattereduktion för gåva ${giftReduction} kr` : ''),
      },
      {
        account_number: '2512',
        debit_amount: 0,
        credit_amount: taxAmount,
        line_description: 'Beräknad inkomstskatt',
      },
    ],
    warnings: [],
    computation: computation as unknown as Record<string, unknown>,
  }
}
