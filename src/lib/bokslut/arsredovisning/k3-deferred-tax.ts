/**
 * Uppskjuten skatt in the K3 årsredovisning of a mindre företag (BFNAR
 * 2012:1 kapitel 29), and what the K3 scope checks read about it
 * (eligibility.ts).
 *
 * The document carries deferred tax in two places: the balance sheet's own
 * posts, Uppskjuten skattefordran and Avsättningar för uppskjutna skatter
 * (K3 29.19 sista stycket, 29.31; k3-presentation.ts), and the principle in
 * the redovisningsprinciper (K3 8.3 andra stycket, ÅRL 5 kap. 4 §;
 * k3-noter-builder.ts). It has no note on deferred tax: the amounts and
 * their changes (ÅRL 5 kap. 36 §), the temporary differences and loss
 * carryforwards behind them (K3 29.34, 29.35) and the tax reconciliation
 * (29.36) are disclosures of a större företag only, 29.33 is repealed
 * (BFNAR 2016:9), and a mindre företag that applies K3 does not give the
 * disclosures ÅRL requires only of större företag (BFN:s vägledning K3,
 * Inledning).
 *
 * The year-end computes the deferred tax and posts it with its items
 * (deferred-tax-service.ts): the register's real property on its tax plan,
 * a loss carryforward judged recoverable (29.29) and differences entered by
 * hand. The principle the document states is only true of deferred tax
 * computed that way, so the scope checks hold the balance sheet against the
 * posted items and look for real property without a tax plan.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { realPropertyWithoutTaxPlan } from '@/lib/bokslut/assets/building-tax'
import { postedDeferredTaxByKind, type DeferredTaxByKind } from '@/lib/bokslut/tax-provision/deferred-tax-service'
import type { Asset, FiscalPeriod, TrialBalanceRow } from '@/types'
import { K3_SPLITS } from './k3-presentation'

export interface K3DeferredTaxState {
  /**
   * The net deferred tax the balance sheet carries on the balansdag: the
   * uppskjuten skatteskuld less the uppskjuten skattefordran, kronor and
   * öre. Positive is a liability.
   */
  balanceSheet: number
  /** The net deferred tax of the posted items (postedDeferredTaxByKind). Positive is a liability. */
  items: number
  /** Any deferred tax is booked: posted items for the year or an earlier one, or a balance on either post. */
  booked: boolean
  /** The register's assets that take a tax plan, held on the balansdag, whose plan does not reach the year (names). */
  withoutTaxPlan: string[]
}

type TbRow = Pick<TrialBalanceRow, 'account_number' | 'closing_debit' | 'closing_credit'>

/** A K3 post's closing balance on its BAS ranges (k3-presentation.ts K3_SPLITS), debit-positive. */
function closingDebit(rows: readonly TbRow[], concept: 'UppskjutenSkatteskuld' | 'UppskjutenSkattefordran'): number {
  const ranges = K3_SPLITS.find((split) => split.concept === concept)?.ranges ?? []
  return roundOre(
    rows
      .filter((row) => ranges.some((range) => row.account_number >= range.start && row.account_number <= range.end))
      .reduce((sum, row) => sum + (row.closing_debit || 0) - (row.closing_credit || 0), 0),
  )
}

export function k3DeferredTaxState(input: {
  /** The year's FULL trial balance (closing entries included), as the balance sheet reads it. */
  tbRows: readonly TbRow[]
  byKind: DeferredTaxByKind
  assets: readonly Asset[]
  period: Pick<FiscalPeriod, 'period_start' | 'period_end'>
}): K3DeferredTaxState {
  // Debit-positive: the skatteskuld's credit balance is negative here.
  const skuld = closingDebit(input.tbRows, 'UppskjutenSkatteskuld')
  const fordran = closingDebit(input.tbRows, 'UppskjutenSkattefordran')
  return {
    balanceSheet: roundOre(0 - skuld - fordran),
    items: roundOre(input.byKind.reduce((sum, row) => sum + row.closing, 0)),
    booked: input.byKind.length > 0 || Math.abs(skuld) >= 0.005 || Math.abs(fordran) >= 0.005,
    withoutTaxPlan: realPropertyWithoutTaxPlan(input.assets, input.period).map((item) => item.name),
  }
}

/** The state for the year: the posted items read here, the trial balance and the register as build-data read them. */
export async function loadK3DeferredTaxState(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>,
  tbRows: readonly TbRow[],
  assets: readonly Asset[],
): Promise<K3DeferredTaxState> {
  const byKind = await postedDeferredTaxByKind(supabase, companyId, period)
  return k3DeferredTaxState({ tbRows, byKind, assets, period })
}
