import { roundOre } from '@/lib/money'

/**
 * Swedish benefit value calculations (förmånsbeskattning).
 * Implements Skatteverket's rules for taxable benefits.
 */

export interface BenefitStep {
  label: string
  formula: string
  input: Record<string, number | string>
  output: number
}

// ============================================================
// Bike Benefit (Cykelförmån)
// ============================================================

/**
 * Annual tax-free allowance for cykelförmån, in SEK.
 * Per Skatteverket schablon effective from 2022: the first 3 000 kr/year of
 * a bike benefit is tax-free; the excess is taxable. The employer must offer
 * the benefit on equal terms to all employees.
 */
export const BIKE_BENEFIT_TAX_FREE_ALLOWANCE = 3000

/**
 * Calculate monthly taxable cykelförmån from an annual market value.
 *
 * taxable_annual  = max(0, annual_market_value - 3000)
 * taxable_monthly = taxable_annual / 12
 *
 * `annualMarketValue` is the yearly värde av förmånen, typically the
 * marknadsmässiga hyran or the subscription cost the employer pays.
 */
export function calculateBikeBenefit(annualMarketValue: number): {
  monthlyValue: number
  annualTaxable: number
  taxFreePortion: number
  steps: BenefitStep[]
} {
  const r = (x: number) => roundOre(x)
  const annual = Math.max(0, annualMarketValue)
  const taxFreePortion = Math.min(annual, BIKE_BENEFIT_TAX_FREE_ALLOWANCE)
  const annualTaxable = r(annual - taxFreePortion)
  const monthlyValue = r(annualTaxable / 12)

  return {
    monthlyValue,
    annualTaxable,
    taxFreePortion,
    steps: [{
      label: 'Cykelförmån (schablon)',
      formula: 'max(0, årligt marknadsvärde − 3 000 kr skattefritt) / 12',
      input: {
        annual_market_value: annual,
        tax_free_allowance: BIKE_BENEFIT_TAX_FREE_ALLOWANCE,
        annual_taxable: annualTaxable,
      },
      output: monthlyValue,
    }],
  }
}

// ============================================================
// The month a standing benefit ends in
// ============================================================

/**
 * The standing benefits one employee's pay counts on `payday`, out of those
 * that have begun by then: the ones whose last day is the payday or later.
 *
 * A bilförmån falls away by whole calendar months: its value is lowered only
 * for a month entirely without the car (IL 61 kap. 9 §), and a single day
 * with it is the whole month (SKV M 2014:18, 3.4.2). So a car handed back
 * earlier in the payday's month still counts, unless another car stayed
 * longer: a change of car within a month is valued as one car (SKV A 2022:37,
 * 2.5), and the dates alone do not tell it from two cars held side by side.
 */
export function benefitsOnPayday<T extends { benefit_type: string; valid_to: string | null }>(
  begun: readonly T[],
  payday: string,
): T[] {
  const lastDay = (benefit: T) => benefit.valid_to ?? '9999-12-31'
  const lastCarDay = begun.filter((benefit) => benefit.benefit_type === 'car').map(lastDay).sort().at(-1)
  const monthStart = `${payday.slice(0, 7)}-01`
  return begun.filter((benefit) => {
    const isLastCar = benefit.benefit_type === 'car' && lastDay(benefit) === lastCarDay
    return lastDay(benefit) >= (isLastCar ? monthStart : payday)
  })
}
