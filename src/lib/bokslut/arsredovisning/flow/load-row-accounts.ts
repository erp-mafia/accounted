import type { SupabaseClient } from '@supabase/supabase-js'
import type { K2LegalForm, TrialBalancePair } from '@/lib/bokslut/ixbrl/k2-mapper'
import { fetchTrialBalanceChart, generateTrialBalance, type TrialBalanceChartAccount } from '@/lib/reports/trial-balance'
import { holdsOnlyOpeningBalances, loadBalanceFileYears } from '../balance-file-year'
import { buildArsredovisningReport, type AnnualReportStatements } from '../build-data'
import { loadResultBeforeDisposition } from '../result-before-disposition'
import { annualReportRowAccounts, type AnnualReportRowAccounts } from './row-accounts'

type Chart = Promise<ReadonlyArray<TrialBalanceChartAccount>>

/**
 * The comparison year's trial balances, read as buildArsredovisningReport
 * reads them: both variants from the books, or, for a year whose books hold
 * only its opening balances, the pair read from its imported SIE file, or,
 * for a year whose books moved its result on at the closing day, the year
 * before that move (`resultMovedBack`). Null when they cannot be read: the
 * drawer then shows this year's accounts alone.
 */
async function readComparisonYear(
  supabase: SupabaseClient,
  companyId: string,
  comparison: NonNullable<AnnualReportStatements['comparison']>,
  legalForm: K2LegalForm,
  chart: Chart,
): Promise<{ pair: TrialBalancePair; resultMovedBack: boolean } | null> {
  try {
    const [full, preClosing] = await Promise.all([
      generateTrialBalance(supabase, companyId, comparison.id, { closingEntry: 'include', chart }),
      generateTrialBalance(supabase, companyId, comparison.id, { closingEntry: 'exclude-final', chart }),
    ])
    const books = { full: full.rows, preClosing: preClosing.rows }
    if (!holdsOnlyOpeningBalances(full.rows)) {
      const moved = await loadResultBeforeDisposition(supabase, companyId, comparison, books, legalForm)
      return { pair: moved?.pair ?? books, resultMovedBack: moved !== null }
    }
    const years = await loadBalanceFileYears(supabase, companyId, [
      { periodId: comparison.id, period_start: comparison.period_start, period_end: comparison.period_end, booksRows: full.rows },
    ])
    const year = years.get(comparison.id)
    return { pair: year?.kind === 'read' ? year.pair : books, resultMovedBack: false }
  } catch {
    // Safe to ignore: the comparison year's accounts are left out (previous_available false), this year's still show.
    return null
  }
}

/**
 * The accounts behind every post of a year's årsredovisning
 * (row-accounts.ts): the report as buildArsredovisningReport builds it, and
 * the trial balances it maps. Read-only.
 */
export async function loadAnnualReportRowAccounts(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<AnnualReportRowAccounts> {
  const chart = fetchTrialBalanceChart(supabase, companyId)
  const [built, full, preClosing] = await Promise.all([
    buildArsredovisningReport(supabase, companyId, fiscalPeriodId),
    generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include', chart }),
    generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'exclude-final', chart }),
  ])
  const comparison = built.statements.comparison
  const previous = comparison?.loaded
    ? await readComparisonYear(supabase, companyId, comparison, built.statements.mapping.legalForm, chart)
    : null
  return annualReportRowAccounts({
    data: built.data,
    mapping: built.statements.mapping,
    trialBalances: { current: { full: full.rows, preClosing: preClosing.rows }, previous: previous?.pair ?? null },
    previousResultMovedBack: previous?.resultMovedBack,
  })
}
