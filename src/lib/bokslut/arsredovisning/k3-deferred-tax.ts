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
 * balansdag: on the temporary differences and loss carryforwards there are
 * on the balansdag (29.14, 29.17-29.19), at the tax rates decided before it
 * (29.25), with a skattefordran assessed again on every balansdag (29.30),
 * so last year's figure does not stand in for this year's. The scope checks
 * therefore hold the balance sheet against what the year-end's deferred tax
 * step computes for the year now, from the inputs saved for the year or
 * from none: one rule, whether or not the year has posted its deferred tax.
 * A posting the computation has moved away from since (a tax plan stated,
 * the inputs saved again) no longer passes; the posting only decides the
 * way back.
 *
 * The first K3 year after K2 is held by the same rule. A mindre företag that
 * does not restate its comparatives makes the transition on the first day
 * of that year (K3 35.7 andra stycket: "tidpunkten för övergång i stället
 * första dagen på det räkenskapsår som detta allmänna råd tillämpas"), and
 * the transition books the opening deferred tax that day against equity
 * (35.11: "Finns det skillnader mellan de redovisningsprinciper som ett
 * företag tidigare har tillämpat och principerna enligt detta allmänna råd,
 * ska de skillnadsbelopp som uppkommer redovisas direkt mot eget kapital i
 * ingångsbalansräkningen"; k3-transition/transition-service.ts). The step
 * measures the year's change from what the ledger holds (deferredTaxBalances,
 * deferredTaxPosting), the transition included, so 8940 carries only the
 * change after the transition (29.22: "Förändringar i uppskjuten
 * skatteskuld eller uppskjuten skattefordran ska redovisas i
 * resultaträkningen om inte förändringen är hänförlig till en post som
 * redovisas i eget kapital"). Under the relief in 35.27 ("En uppskjuten
 * skatteskuld eller en uppskjuten skattefordran som hänför sig till
 * temporära skillnader mellan skattemässigt värde och redovisat värde på
 * tillgångar respektive skulder behöver inte redovisas i
 * ingångsbalansräkningen, om uppgifterna inte kan tas fram utan oskälig
 * kostnad") the transition books none, and the step computes the balansdag
 * under kapitel 29 all the same (the point's kommentar: "Enligt kapitel 29
 * ska ett företag redovisa uppskjuten skatteskuld och uppskjuten
 * skattefordran som hänför sig till temporära skillnader"), its change from
 * nothing in the result. Whether that deferred tax goes through the result
 * (29.22) or against equity as a transition difference (35.11) the text
 * does not settle, so the årsredovisning refuses a first K3 year that chose
 * the relief and carries deferred tax (eligibility.ts,
 * AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED), and the bokslut says so before
 * the close. The note on the first K3 year says which was chosen (35.31;
 * disclosures/k3-mindre.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { listAssets } from '@/lib/bokslut/assets/asset-service'
import { reachableRealPropertyWithLaterTaxPlan, realPropertyAwaitingTaxPlan } from '@/lib/bokslut/assets/building-tax-service'
import { periodLockVerdict } from '@/lib/core/bookkeeping/period-status'
import { closingDeficitOnLedger } from '@/lib/bokslut/dispositions-proposal-builder'
import { computeDeferredTaxItems, readDeferredTaxAssessment } from '@/lib/bokslut/tax-provision/deferred-tax-service'
import type { DeferredTaxBalances } from '@/lib/bokslut/tax-provision/deferred-tax'
import { deferredTaxPostingYears } from '@/lib/bokslut/tax-provision/deferred-tax-postings'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { loadK3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'
import type { Asset, FiscalPeriod, TrialBalanceRow } from '@/types'
import type { AnnualReportComplianceIssue } from './compliance-types'
import { k3DeferredTaxIssues } from './eligibility'
import { K3_SPLITS } from './k3-presentation'
import { getAnnualReportProfile } from './profile-service'

/**
 * What the year's deferred tax stands on in the year-end: its own deferred
 * tax posting, inputs saved for the year without a posting, or neither. It
 * decides the way back when the balance sheet is not what the step computes
 * now: storno and post again, post, or save the inputs first.
 */
export type K3DeferredTaxBasis = 'posted' | 'inputs' | 'none'

/**
 * What stands between the year and the deferred tax step, read the way the
 * step's writes are refused (the dispositions route,
 * saveDeferredTaxAssessment, commit_deferred_tax): the company lock date
 * covering the year's last day, the day the step posts on, and the year
 * itself.
 */
export interface K3DeferredTaxStepAccess {
  /** The company lock date (bookkeeping_locked_through) when it covers the year's last day (periodLockVerdict), else null. */
  lockedThrough: string | null
  /**
   * The year itself, as the Räkenskapsår settings offer a way back from it
   * (FiscalYearsManager.tsx): 'closed' when its bokslut was made here (a
   * closing entry, also on a reopen that stopped midway), which only the
   * owner opens again (reopen_closed_fiscal_year); 'marked_closed' when it
   * was marked as closed in an earlier program, which an owner or admin
   * opens again; 'locked' when it is locked, which an owner or admin
   * unlocks; null when it is open.
   */
  year: 'closed' | 'marked_closed' | 'locked' | null
}

export interface K3DeferredTaxState {
  /**
   * The deferred tax the balance sheet carries on the balansdag, post by
   * post, kronor and öre: Avsättningar för uppskjutna skatter as a credit
   * balance (liability) and Uppskjuten skattefordran as a debit balance
   * (asset). Kept apart: the year-end posts the deferred tax net on one of
   * them (deferredTaxTarget, K3 29.32), so a balance on both is not what it
   * posts, even where the two net to what it computes.
   */
  balanceSheet: DeferredTaxBalances
  basis: K3DeferredTaxBasis
  /**
   * The net deferred tax the year-end's deferred tax step computes for the
   * year now (computeDeferredTaxItems): from the inputs saved for the year,
   * else from none (the register's real property only), with the closing
   * underskott when the inputs recognise the loss. Positive is a liability.
   */
  computed: number
  access: K3DeferredTaxStepAccess
  /** The register's real property held on the balansdag with no tax plan stated, in a year a plan stated now reaches (realPropertyAwaitingTaxPlan), by name. */
  withoutTaxPlan: string[]
  /** The same, with a tax plan stated that applies from a later year (reachableRealPropertyWithLaterTaxPlan), by name: a warning only. */
  laterTaxPlan: string[]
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
 * The deferred tax the balance sheet's two posts carry, each on its own,
 * from the year's FULL trial balance (closing entries included), as the
 * balance sheet reads it.
 */
export function deferredTaxOnBalanceSheet(tbRows: readonly TbRow[]): DeferredTaxBalances {
  return {
    // Debit-positive: the skatteskuld's credit balance is negative there.
    liability: roundOre(0 - closingDebit(tbRows, 'UppskjutenSkatteskuld')),
    asset: closingDebit(tbRows, 'UppskjutenSkattefordran'),
  }
}

/** The year's fiscal_periods row, as far as the step's way back reads it. */
interface YearRow {
  is_closed: boolean | null
  locked_at: string | null
  closing_entry_id: string | null
  closed_externally: boolean | null
}

/** What stands between the year and the deferred tax step (K3DeferredTaxStepAccess). */
export function deferredTaxStepAccess(
  period: Pick<FiscalPeriod, 'period_end'>,
  year: YearRow | null,
  lockThrough: string | null,
): K3DeferredTaxStepAccess {
  const lockDate = periodLockVerdict(period.period_end, lockThrough, null).layer === 'company_lock_date'
  return {
    lockedThrough: lockDate ? lockThrough : null,
    year: year?.closing_entry_id
      ? 'closed'
      : year?.is_closed
        ? year.closed_externally
          ? 'marked_closed'
          : 'closed'
        : year?.locked_at
          ? 'locked'
          : null,
  }
}

async function loadDeferredTaxStepAccess(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_end'>,
): Promise<K3DeferredTaxStepAccess> {
  const [{ data: year, error }, { data: settings, error: settingsError }] = await Promise.all([
    supabase
      .from('fiscal_periods')
      .select('is_closed, locked_at, closing_entry_id, closed_externally')
      .eq('id', period.id)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase.from('company_settings').select('bookkeeping_locked_through').eq('company_id', companyId).maybeSingle(),
  ])
  if (error) throw new Error(`Kunde inte läsa räkenskapsåret: ${error.message}`)
  if (settingsError) throw new Error(`Kunde inte läsa låsdatumet: ${settingsError.message}`)
  const lockThrough = (settings as { bookkeeping_locked_through?: string | null } | null)?.bookkeeping_locked_through ?? null
  return deferredTaxStepAccess(period, year as YearRow | null, lockThrough)
}

/**
 * The state for the year: the trial balance and the register as build-data
 * read them, the rest read here. The computation is the step's own
 * (computeDeferredTaxItems) on the inputs saved for the year, or the empty
 * ones; the underskott the year-end close leaves (closingDeficitOnLedger,
 * the one the dispositions route posts with, its balansdag revaluation in
 * it before the close and after) is read only when the inputs recognise the
 * loss, the one case the step counts it (deferredTaxItems).
 */
export async function loadK3DeferredTaxState(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>,
  tbRows: readonly TbRow[],
  assets: readonly Asset[],
): Promise<K3DeferredTaxState> {
  const [postingYears, access, awaitingPlan, laterPlan, { assessment, saved }] = await Promise.all([
    deferredTaxPostingYears(supabase, companyId),
    loadDeferredTaxStepAccess(supabase, companyId, period),
    realPropertyAwaitingTaxPlan(supabase, companyId, period, assets),
    reachableRealPropertyWithLaterTaxPlan(supabase, companyId, period, assets),
    readDeferredTaxAssessment(supabase, companyId, period.id),
  ])
  const closingDeficit = assessment.loss_recognised ? await closingDeficitOnLedger(supabase, companyId, period.id) : 0
  const { closing } = await computeDeferredTaxItems(supabase, companyId, period, { assessment, closingDeficit, assets })
  return {
    balanceSheet: deferredTaxOnBalanceSheet(tbRows),
    basis: postingYears.has(period.id) ? 'posted' : saved ? 'inputs' : 'none',
    computed: closing,
    access,
    withoutTaxPlan: awaitingPlan.map((asset) => asset.name),
    laterTaxPlan: laterPlan.map((asset) => asset.name),
  }
}

/**
 * The findings on the year's uppskjuten skatt that would stop the K3
 * årsredovisning, read the way it reads them (build-data.ts: the year's full
 * trial balance and the register; the year's profile and its transition to
 * K3) and decided by its own check (eligibility.ts k3DeferredTaxIssues),
 * the refusal of a first K3 year under the 35.27 relief included. The
 * bokslut reads it while
 * the year is open (readiness-aggregator.ts), so it says before the close
 * what the årsredovisning would refuse after it. Only what the bokslut
 * answers: the question on other temporary differences is answered in the
 * årsredovisning, and its warnings are said in the step itself.
 */
export async function loadK3DeferredTaxRefusals(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>,
): Promise<AnnualReportComplianceIssue[]> {
  const [trialBalance, assets, profile, transition] = await Promise.all([
    generateTrialBalance(supabase, companyId, period.id, { closingEntry: 'include' }),
    listAssets(supabase, companyId),
    getAnnualReportProfile(supabase, companyId, period.id),
    loadK3TransitionForYear(supabase, companyId, period),
  ])
  const deferredTax = await loadK3DeferredTaxState(supabase, companyId, period, trialBalance.rows, assets)
  return k3DeferredTaxIssues(profile, { deferredTax, temporaryDifferenceHints: [], transition }).filter(
    (issue) => issue.severity === 'error' && issue.code !== 'AR-K3-TEMPORARY-DIFFERENCES-UNKNOWN',
  )
}
