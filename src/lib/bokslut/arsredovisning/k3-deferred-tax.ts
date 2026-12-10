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
 * The year-end computes the deferred tax (deferred-tax-service.ts): the
 * register's real property on its tax plan, a loss carryforward judged
 * recoverable (29.29) and differences entered by hand. The principle the
 * document states is only true of deferred tax computed that way for the
 * balansdag: it covers every temporary difference (29.19) at the amounts
 * and rates of the balansdag (29.25), and a skattefordran is assessed
 * again on every balansdag (29.30), so last year's figure does not stand in
 * for this year's. The scope checks therefore hold the balance sheet
 * against the computation of this year: the year's own deferred tax
 * posting, or else the closing the year-end's deferred tax step computes
 * from the inputs saved for the year. With neither, nothing was computed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { realPropertyAwaitingTaxPlan, taxPlanReachesYear } from '@/lib/bokslut/assets/building-tax-service'
import { closingDeficitOnLedger } from '@/lib/bokslut/dispositions-proposal-builder'
import {
  computeDeferredTaxItems,
  postedDeferredTax,
  readDeferredTaxAssessment,
} from '@/lib/bokslut/tax-provision/deferred-tax-service'
import type { Asset, FiscalPeriod, TrialBalanceRow } from '@/types'
import { K3_SPLITS } from './k3-presentation'

/**
 * What stands behind the deferred tax of the year: its own deferred tax
 * posting, the year-end's computation from the inputs saved for the year,
 * or nothing.
 */
export type K3DeferredTaxBasis = 'posted' | 'inputs' | 'none'

export interface K3DeferredTaxState {
  /**
   * The net deferred tax the balance sheet carries on the balansdag: the
   * uppskjuten skatteskuld less the uppskjuten skattefordran, kronor and
   * öre. Positive is a liability.
   */
  balanceSheet: number
  basis: K3DeferredTaxBasis
  /**
   * The net deferred tax the year's computation closes at: the items of the
   * year's own posting, or else the closing of the deferred tax step
   * (computeDeferredTaxItems; with no inputs saved, the register's real
   * property only). Positive is a liability.
   */
  computed: number
  /**
   * The year still takes the deferred tax step and a tax plan stated now:
   * neither it nor a later year is closed, locked or behind the company
   * lock date (taxPlanReachesYear).
   */
  yearOpen: boolean
  /** The register's real property held on the balansdag still waiting on a tax plan for the year (realPropertyAwaitingTaxPlan), by name. */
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

/**
 * The net deferred tax the balance sheet's two posts carry, from the year's
 * FULL trial balance (closing entries included), as the balance sheet reads
 * it. Positive is a liability.
 */
export function deferredTaxOnBalanceSheet(tbRows: readonly TbRow[]): number {
  // Debit-positive: the skatteskuld's credit balance is negative here.
  const skuld = closingDebit(tbRows, 'UppskjutenSkatteskuld')
  const fordran = closingDebit(tbRows, 'UppskjutenSkattefordran')
  return roundOre(0 - skuld - fordran)
}

/**
 * The state for the year: the trial balance and the register as build-data
 * read them, the rest read here. The underskott the bolagsskatt computation
 * closes the year at is read only when the year's inputs recognise the loss.
 */
export async function loadK3DeferredTaxState(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>,
  tbRows: readonly TbRow[],
  assets: readonly Asset[],
): Promise<K3DeferredTaxState> {
  const [posted, yearOpen, awaitingPlan] = await Promise.all([
    postedDeferredTax(supabase, companyId, period),
    taxPlanReachesYear(supabase, companyId, period),
    realPropertyAwaitingTaxPlan(supabase, companyId, period, assets),
  ])
  const state = {
    balanceSheet: deferredTaxOnBalanceSheet(tbRows),
    yearOpen,
    withoutTaxPlan: awaitingPlan.map((asset) => asset.name),
  }
  if (posted.postedThisYear) {
    return {
      ...state,
      basis: 'posted',
      computed: roundOre(posted.byKind.reduce((sum, row) => sum + row.closing, 0)),
    }
  }
  const { assessment, saved } = await readDeferredTaxAssessment(supabase, companyId, period.id)
  const closingDeficit = saved && assessment.loss_recognised
    ? await closingDeficitOnLedger(supabase, companyId, period.id)
    : 0
  const { closing } = await computeDeferredTaxItems(supabase, companyId, period, { assessment, closingDeficit, assets })
  return { ...state, basis: saved ? 'inputs' : 'none', computed: closing }
}
