import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchTrialBalanceChart, generateTrialBalance } from '@/lib/reports/trial-balance'
import { generateKassaflodesanalysWithStatement } from '@/lib/reports/kassaflodesanalys'
import { cashFlowKronor } from '@/lib/bokslut/ixbrl/k3-cash-flow-kronor'
import { CashFlowTaxAllocationError } from '@/lib/reports/cash-flow-tax'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { dbError } from '@/lib/errors/db-error'
import { listAssets } from '@/lib/bokslut/assets/asset-service'
import { fiscalPeriodMonths } from '@/lib/bokslut/assets/tax-depreciation'
import { registerWriteDownsByAccount, writeDownMovement } from '@/lib/bokslut/assets/value-adjustments'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { LATENT_TAX_DEFAULT_RATE } from '@/lib/bokslut/tax-provision/latent-tax-calculator'
import { isZeroOre, roundOre, sumOre } from '@/lib/money'
import { pickPreviousFiscalPeriod } from '@/lib/core/bookkeeping/period-service'
import {
  K2_BR_MAPPINGS,
  k2BrPostForAccount,
  k2LegalFormOf,
  mapTrialBalancesToK2,
  type K2LegalForm,
  type K2MappingResult,
  type TrialBalancePair,
} from '@/lib/bokslut/ixbrl/k2-mapper'
import {
  K3_BALANSRAKNING_TILLGANGAR,
  k2AssetPostLabel,
  k3AssetPostLabel,
  statementConcepts,
} from '@/lib/bokslut/ixbrl/document/statements'
import { roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import { buildBrRows, buildRrRows } from './statement-rows'
import { shareCapitalMismatch } from './share-capital-note'
import { printedLongTermDebtPosts } from './note-references'
import { holdsOnlyOpeningBalances, loadBalanceFileYears } from './balance-file-year'
import { loadResultBeforeDisposition, type ComparisonPair, type ResultBeforeDisposition } from './result-before-disposition'
import { normalizePreviousYearEquityMovements } from './balance-file-equity'
import {
  missingOverviewYears,
  unplacedOverviewYears,
  withStatedOverviewYears,
  type OverviewYearsState,
} from './flerarsoversikt-years'
import { normalizeStatedOverviewYears } from './stated-overview-year'
import { getNarrative, listFixedAssetNoteRows, type NarrativeRow } from './narrative-service'
import { getAnnualReportProfile } from './profile-service'
import { SIGNING_STATUSES } from './signature-pages'
import { formatPdfKronor } from './pdf-format'
import { dispositionText } from './disposition-text'
import { loadRegisterNotes, type RegisterNotes } from '@/lib/commitments/disclosures'
import {
  effectiveDisclosureTexts,
  registerOverrideWarnings,
  type RegisterDisclosureTexts,
} from './register-disclosures'
import { applyNoteOverrides, normalizeNoteOverrides } from './note-overrides'
import {
  comparisonFiguresState,
  normalizeComparisonFigures,
  statedPreviousAmounts,
  type ComparisonFiguresState,
} from './comparison-figures'
import { orderK2Notes, orderK3Notes } from './k3-note-order'
import { contractRevenueNotes } from './k3-contract-revenue-notes'
import {
  contingentLiabilityFigures,
  pledgedSecurityFigures,
  specifiedNoteBody,
  TAX_ALLOCATION_RESERVES_POST,
  taxAllocationReservesNote,
} from './k3-specified-notes'
import { financeLeaseFact } from './disclosures/k3-leasing'
import { capitalisedFinanceLeasesOfYear } from '@/lib/bokslut/leasing/register'
import { contractRevenueOfYear, type ContractRevenueYearFigures } from '@/lib/bokslut/pagaende-arbeten/register'
import { contractRevenueDisclosures } from '@/lib/bokslut/pagaende-arbeten/disclosures'
import {
  buildK3RedovisningsPrinciper,
  depreciatesPerComponent,
  depreciationPrincipleAssets,
  financialInstrumentHoldings,
} from './k3-noter-builder'
import { loadK3DeferredTaxState, type K3DeferredTaxState } from './k3-deferred-tax'
import { readDevelopmentModel } from '@/lib/bokslut/assets/development-model'
import { developmentAssetsOfYear } from '@/lib/bokslut/development-fund'
import { isReceivedDividendAccount } from '@/lib/reports/kassaflodesanalys-statement'
import { PUBLIC_GRANT_ACCOUNT_RANGE } from '@/lib/bookkeeping/bas-data/forening-gift-and-grant-accounts'
import {
  buildRollforward,
  depreciationPrincipleLines,
  depreciationPrinciples,
  holdsWriteDowns,
  type AnlaggningAsset,
} from './anlaggningstillgangar-note'
import {
  alignCarryingWithBalanceSheet,
  buildK2FixedAssetTables,
  depreciationByPost,
  fixedAssetNoteBody,
  fixedAssetNoteCarryingTotal,
  normalizeFixedAssetNoteRows,
  postsWithStatedRows,
  fixedAssetPostTieOut,
  isFixedAssetRevaluationRow,
  statedRevaluationIssues,
  carriedFromEarlierYears,
  carriedIntoK3Year,
  fixedAssetGrossOpeningDifferences,
  k2KoncessionerSplit,
  k2KoncessionerSplitWithoutK2Amounts,
  statedTranslationIssues,
  understatedRevaluationNotices,
  statedWriteDownIssues,
  unstatedWriteDownReleases,
  K2_FIXED_ASSET_NOTE_POSTS,
  K2_KONCESSIONER,
  K2_KONCESSIONER_SPLIT_POST,
  K3_FIXED_ASSET_NOTE_POSTS,
  type CarriedOpening,
  type EarlierYearRows,
  type FixedAssetGrossOpeningDifference,
  type FixedAssetNotePost,
  type FixedAssetNoteRows,
  type FixedAssetNoteTable,
  type GrossOpening,
  type StatedTranslation,
  type WriteDownsOutsideRegister,
} from './k2-fixed-asset-note'
import {
  componentsAsAssets,
  computeAssetNoteFigures,
  hasComponentRows,
  loadPostedComponentSplits,
  loadPostedSchedules,
  loadTransitionSplitOpenings,
  noteAsset,
} from './asset-note-figures'
import {
  k2EquityPosts,
  loadEquityEntries,
  loadEquitySpecification,
  revaluationReserveYear,
  withoutRevaluationFacts,
  type EquitySpecification,
} from './equity-specification'
import { loadK3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'
import { isK3TransitionVoucher } from '@/lib/bokslut/k3-transition/transition'
import { k3BrPostForAccount, k3EquityPosts, toK3Presentation, type K3MappingResult } from './k3-presentation'
import { inYearOpeningWarnings, moveInYearOpenings, type InYearOpeningOutcome } from './in-year-opening'
import { EQUITY_REQUIREMENT_ID, K3_TRANSITION_KIND, USER_CLASSIFIABLE_KINDS, type EquityMovementKind } from './equity-kinds'
import {
  collectDisclosureFacts,
  DISCLOSURE_REQUIREMENTS,
  disclosureNotes,
  evaluateK2Disclosures,
  normalizeDisclosureAnswers,
  revaluationReserveChanged,
  type DisclosureAnswers,
  type DisclosureEvaluation,
  type DisclosureFacts,
  type FinanceLeaseFact,
  type LeasedAssetsFact,
} from './disclosures'
import { HOLDING_REVALUATION_ACCOUNTS, holdingRevaluations } from './financial-asset-revaluations'
import {
  bookedDepreciation,
  buildFinancialFixedAssetsNote,
  buildTangibleImpairmentNote,
  combinedAccountsInLedgerNoteWarnings,
  costDebitsByPost,
  depreciationAccountsOf,
  FINANCIAL_ASSET_ACCOUNTS,
  financialMoveWithinPostWarnings,
  grossMovementsByPost,
  grossOpeningsByPost,
  hasBothWriteDownMovements,
  holdingRevaluationWarnings,
  holdingsRevaluedInYear,
  holdsFinancialFixedAssets,
  holdsFixedAssetImpairments,
  holdsShareImpairments,
  sharedAccountWarnings,
  tangibleImpairmentBalance,
  withoutDepreciation,
  withoutInternalMovements,
  withoutSharedDepreciation,
  writeDownsOnHoldings,
  writeDownsOnHoldingsWarnings,
  writeDownsOutsideRegisterByPost,
} from './ledger-fixed-asset-notes'
import { MEDELANTAL_MISSING_NOTE, type YearMedelantal } from '@/lib/salary/medelantal'
import type { AnnualReportMetricsYear, AnnualReportProfile, AnnualReportSizeMetrics } from './compliance-types'
import { loadMedelantalOfYear, payAccountsOf, statedMedelantal } from './medelantal-of-year'
import type { PreviousYearGap } from './eligibility'
import { ANNUAL_MEETING_MONTHS, deadlineAfterYearEnd } from '@/lib/tax/annual-report-deadlines'
import type {
  ArsredovisningData,
  EgenKapitalRow,
  FlerarsoversiktRow,
  NoteEntry,
  ArsredovisningKassaflodesanalys,
  MemberDisclosures,
} from './types'
import type { Asset, TrialBalanceRow } from '@/types'

import {
  hasK3ArsredovisningDocument,
  isEntityType,
  keepsShareRegister,
  preparesArsredovisning,
  supportsAccountingFramework,
  writesArsredovisningUnderEfl,
} from '@/lib/company/entity-type'
import { isDeclaredFirstFiscalYearName } from '@/lib/company/compute-fiscal-period'
import {
  getFiscalPeriodFramework,
  previousYearFrameworkOf,
  type AccountingFrameworkSource,
  type PreviousYearFramework,
} from '@/lib/company/accounting-framework'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'

/** Warning when the K3 kassaflödesanalys cannot be generated. Exported so
 *  buildCanonicalAnnualReport can drop it when the statement is omitted by
 *  choice (cash-flow-omission.ts): a failure to build a statement the
 *  document leaves out is not something the user has to fix. */
export const K3_CASH_FLOW_FAILED_WARNING =
  'Kassaflödesanalysen kunde inte skapas automatiskt. Kontrollera att ingående och utgående saldo på 19xx finns och kör om bokslutet.'
export const K3_CASH_FLOW_TAX_ALLOCATION_WARNING = getErrorMessage(new CashFlowTaxAllocationError())

/**
 * No aktiekapital and antal aktier in the settings, so the Aktiekapital note
 * is left out: the same sentence in the K2 and the K3 document. ÅRL 5 kap.
 * 34 § asks a större företag for the number of shares and the kvotvärde; for
 * a mindre företag, and so for every K2 company, the note is voluntary.
 */
const SHARE_CAPITAL_NOTE_OMITTED_WARNING =
  'Aktiekapitalnoten utelämnas eftersom uppgifter om aktiekapital saknas i Inställningar → Företaget → Företagsuppgifter. För ett mindre företag är noten frivillig; ett större företag ska ange antal aktier och kvotvärde (ÅRL 5 kap. 34 §).'

/** The K3 notice enumerating what the PDF contains. */
export function k3ContentsNotice(hasCashFlow: boolean): string {
  return (
    'Bolaget redovisar enligt K3 (BFNAR 2012:1). Soliditeten är beräknad med 79,4 % av obeskattade reserver inräknat i eget kapital. PDF:en innehåller '
    + (hasCashFlow ? 'kassaflödesanalys, förändring av eget kapital och utökade noter' : 'förändring av eget kapital och utökade noter')
    + ': granska innehållet mot er specifika redovisning innan inlämning.'
  )
}

/**
 * The statements an annual report was built from, handed on so the iXBRL
 * input reuses them instead of building its own trial balances and mapping
 * (buildIxbrlInput). Not part of ArsredovisningData: the data is versioned
 * and hashed, the statements are only how it was computed.
 */
export interface AnnualReportStatements {
  /** The K2 mapping of the current year against the comparison year. */
  mapping: K2MappingResult
  /**
   * K3 only: the same statements with K3's own posts and sums
   * (toK3Presentation), as the K3 report prints them and its iXBRL tags
   * them. Absent for K2.
   */
  k3Presentation?: K3MappingResult
  /**
   * The comparison year (the year ending the day before this one starts,
   * pickPreviousFiscalPeriod), null when there is none. `loaded` is false when its trial balances could not be built:
   * the statements then carry no comparison column.
   */
  comparison: { id: string; period_start: string; period_end: string; loaded: boolean } | null
  /** Medelantal anställda of the year and of the comparison year, null without a comparison year in the statements. */
  medelantal: { current: YearMedelantal; previous: YearMedelantal | null }
  /** The two years before the report's, held against the size limits (eligibility.ts). */
  size: AnnualReportSizeMetrics
}

/** Registered share capital behind the Aktiekapital note (ÅRL 5 kap. 14 §). */
export interface ShareCapital {
  aktiekapital: number
  antalAktier: number
}

/**
 * What a K3 report hands the model for the steps that need the size class
 * and the compliance profile (model.ts): the facts of the books for the
 * disclosure matrix, the user's answers, what Accounted knows about the
 * previous year's framework (the first-K3-year check), and the deferred tax
 * the K3 scope checks hold against the balance sheet (k3-deferred-tax.ts).
 */
export interface K3BuildContext {
  facts: Omit<DisclosureFacts, 'publicCompany'>
  answers: DisclosureAnswers
  previousYear: PreviousYearFramework
  /** The previous year holds no bookkeeping or only its ingående balans, or its figures could not be read: the size class cannot rest on them. */
  previousYearGap?: PreviousYearGap | null
  deferredTax: K3DeferredTaxState
}

export interface ArsredovisningBuild {
  data: ArsredovisningData
  statements: AnnualReportStatements
  /** K3 only: the inputs of the disclosure matrix and the K3 scope checks. */
  k3?: K3BuildContext | null
  /** The figures the Aktiekapital note prints, so the iXBRL document can tag
   *  its amount; null when there is no such note. */
  shareCapital?: ShareCapital | null
  /** Where the year's framework comes from (accounting-framework.ts): a
   *  company default or fallback is not a confirmed choice for the year. */
  frameworkSource?: AccountingFrameworkSource
  /**
   * K2: the comparison column post by post, the books' figure and the one
   * the person stated (comparison-figures.ts), for the editor. Null when the
   * report has no comparison column that can be stated. Not part of the
   * data: the data carries only what is stated.
   */
  comparisonFigures?: ComparisonFiguresState | null
  /**
   * The years the flerårsöversikt has room for whose figures are not in the
   * books, and what the person stated for them (flerarsoversikt-years.ts),
   * for the editor. Not part of the data: the data's rows carry only what is
   * stated.
   */
  overviewYears?: OverviewYearsState | null
}

/**
 * Pre-populate the K2 årsredovisning data for a fiscal period. Loads:
 *   - Income statement + balance sheet for the current period
 *   - Up to 3 prior periods for the flerårsöversikt
 *   - Asset register so noter can list avskrivningstider per category
 *   - Active employees count for medelantal anställda
 *   - Equity-account movements for förändring av eget kapital
 *
 * Manually-authored fields (description, important_events,
 * resultatdisposition, ställda säkerheter, eventualförpliktelser) are
 * pre-filled with sensible boilerplate the user can replace. The narrative
 * editor in the UI persists overrides via /api/.../arsredovisning POST.
 */
export async function buildArsredovisningData(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  overrides: Partial<ArsredovisningData['forvaltningsberattelse']> = {},
): Promise<ArsredovisningData> {
  return (await buildArsredovisningReport(supabase, companyId, fiscalPeriodId, overrides)).data
}

/**
 * buildArsredovisningData plus the statements it was computed from. Every
 * trial balance is built once per period and variant, all of them on one
 * read of the chart of accounts.
 */
export async function buildArsredovisningReport(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  overrides: Partial<ArsredovisningData['forvaltningsberattelse']> = {},
): Promise<ArsredovisningBuild> {
  // The RR/BR are rendered at ÅRL post level from the same K2 risbs mapping
  // that drives the iXBRL filing, never from per-account report rows.
  // Bolagsverket rejects balans-/resultaträkningar med kontonummer, so the
  // statement data must not carry account-level granularity at all. Two TB
  // variants per year (see TrialBalancePair): the FULL trial balance drives
  // the BR (2099 booked), the PRE-CLOSING one drives the RR (class 3-8
  // still open).
  // One chart read for every trial balance below; the read runs alongside
  // the first wave, as each balance's own read did.
  const chart = fetchTrialBalanceChart(supabase, companyId)
  const [periodResult, settingsResult, companyResult, periodList, tbFull, tbPreClosing, narrative, yearFramework, employeesResult] = await Promise.all([
    supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end, previous_period_id, closing_entry_id, is_closed')
      .eq('id', fiscalPeriodId)
      .eq('company_id', companyId)
      .single(),
    supabase
      .from('company_settings')
      .select('company_name, org_number, registered_office, entity_type')
      .eq('company_id', companyId)
      .maybeSingle(),
    // Source-of-truth for entity_type lives on companies.
    // company_settings.entity_type is a legacy mirror.
    supabase
      .from('companies')
      .select('entity_type')
      .eq('id', companyId)
      .maybeSingle(),
    fetchAllRows(({ from, to }) =>
      supabase
        .from('fiscal_periods')
        .select('id, name, period_start, period_end, is_closed, opening_balance_entry_id')
        .eq('company_id', companyId)
        .order('period_start', { ascending: false })
        .range(from, to),
    ),
    generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include', chart }),
    generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'exclude-final', chart }),
    // Load persisted narrative overrides: replaces the URL-query-param
    // carry from earlier phases. Caller-supplied overrides (passed in via
    // the second arg) still win, so the API can layer per-request edits on
    // top of the saved baseline if needed. A failed read fails the build:
    // the narrative holds what the user wrote and the stated rows of the
    // anläggningstillgångar note, and a report built without them would be
    // another document that still ties.
    getNarrative(supabase, companyId, fiscalPeriodId),
    // The framework of THIS räkenskapsår (BFNAR 2012:4), never the company's
    // current choice: a later switch must not rebuild an earlier year.
    getFiscalPeriodFramework(supabase, companyId, fiscalPeriodId),
    // The employment windows of everyone in Löner, for medelantal anställda.
    supabase.from('employees').select('employment_start, employment_end, employment_degree, employment_type').eq('company_id', companyId),
  ])

  const period = requireFiscalPeriod(periodResult)
  // Without them the document would carry no company name, organisationsnummer or legal form.
  if (settingsResult.error) throw dbError(settingsResult.error)
  if (companyResult.error) throw dbError(companyResult.error)
  // A failed read is not "nobody employed".
  if (employeesResult.error) throw dbError(employeesResult.error)
  const accountingFramework = yearFramework.framework
  const settings = settingsResult.data
  // Avtal och åtaganden (Bolaget rollout): the registers write the
  // säkerheter, eventualförpliktelser and parent texts; the narrative's
  // free text overrides them (register-disclosures.ts). Null outside the
  // rollout and when nothing is registered, which leaves the document as
  // it was.
  const registerNotes = await loadRegisterNotes(supabase, companyId, period.period_end)
  const registerTexts = registerNotes?.texts ?? null
  const companyRow = companyResult.data as { entity_type?: string | null } | null
  const companyName = settings?.company_name ?? 'Bolaget'
  const orgNumber = settings?.org_number ?? ''
  // Default to 'unknown' (not 'aktiebolag') when entity_type isn't set:   // otherwise the K2 guard in buildK2Noter would claim K2 for every
  // unconfigured company, which is exactly the false-assertion the guard
  // was added to prevent. Prefer the companies row over company_settings
  // since the multi-tenant refactor made companies the source of truth.
  const entityType =
    companyRow?.entity_type
    ?? (settings as { entity_type?: string } | null)?.entity_type
    ?? 'unknown'
  // company_settings stores the address as flat columns (address_line1,
  // postal_code, city): there is no `address` json column. Selecting one
  // made the whole settings query fail, so every ÅR fell back to "Bolaget"
  // with an empty org number.
  //
  // Säte is its own column (registered_office), never the postal town
  // (`city`): the two differ whenever the post goes to another town than the
  // municipality of the seat. Without a säte the report carries none, and
  // completeness refuses to finalise it (AR-COMPANY-REGISTERED-OFFICE).
  const registeredOffice =
    (settings as { registered_office?: string | null } | null)?.registered_office?.trim() || null

  // Previous fiscal year → jämförelsesiffror (ÅRL 3:5 §). Resolved from the
  // already-fetched period list; a year whose trial balance cannot be read
  // leaves the draft without a comparison year and holds the report.
  const statementWarnings: string[] = []
  // Faults in the statements that make the document wrong as filed: completeness blocks on them.
  const statementErrors: string[] = []
  // The year ending the day before this one starts (pickPreviousFiscalPeriod):
  // the link when it is adjacent, the date otherwise, never across a gap.
  const prevPeriodRow = pickPreviousFiscalPeriod(period, (periodList ?? []) as PeriodRow[])
  // The year before that one: the size class is judged on both.
  const earlierPeriodRow = prevPeriodRow ? pickPreviousFiscalPeriod(prevPeriodRow, (periodList ?? []) as PeriodRow[]) : null
  // One equity table for every year the document presents (ÅRL 3 kap.
  // 10 a-10 b §§): the flerårsöversikt maps its earlier years with it too.
  const legalForm = k2LegalFormOf(entityType)
  // K2: the comparison figures the person stated in place of the books'
  // (comparison-figures.ts). The column then prints them, and what the books
  // say about the comparison year is not said of it.
  const statedFigures =
    accountingFramework === 'k2' && prevPeriodRow ? normalizeComparisonFigures(narrative?.comparison_figures, legalForm) : {}
  const statesComparison = Object.keys(statedFigures).length > 0

  // Flerårsöversikt window: the current period + up to 3 prior (oldest
  // first). Resolved here so the prior-period trial balances it needs can
  // share one parallel wave with the comparative-year pair instead of being
  // fetched sequentially (and, for the previous year, twice).
  const sortedPeriods = [...((periodList ?? []) as PeriodRow[])].sort((a, b) =>
    a.period_start.localeCompare(b.period_start),
  )
  const currentIdx = sortedPeriods.findIndex((p) => p.id === fiscalPeriodId)
  const overviewSlice =
    currentIdx === -1 ? [] : sortedPeriods.slice(Math.max(0, currentIdx - 3), currentIdx + 1)

  // Every prior period needed by the comparatives and/or the flerårsöversikt
  // gets its TB pair fetched exactly once. Comparative RR figures need the
  // same statutory view as the current year: keep booked depreciation,
  // appropriations, and tax, excluding only the result-closing entry (also
  // when the previous system booked it and it arrived by SIE import). A
  // failed pair downgrades to null: the year then has no figures, and the
  // report is held.
  const tbTargets = new Map<string, PeriodRow>()
  if (prevPeriodRow) tbTargets.set(prevPeriodRow.id, prevPeriodRow)
  for (const p of overviewSlice) {
    if (p.id !== fiscalPeriodId) tbTargets.set(p.id, p)
  }
  const tbPairs = new Map<string, TrialBalancePair | null>()
  await Promise.all(
    [...tbTargets.values()].map(async (p) => {
      try {
        const [full, preClosing] = await Promise.all([
          generateTrialBalance(supabase, companyId, p.id, { closingEntry: 'include', chart }),
          generateTrialBalance(supabase, companyId, p.id, { closingEntry: 'exclude-final', chart }),
        ])
        tbPairs.set(p.id, { full: full.rows, preClosing: preClosing.rows })
      } catch {
        tbPairs.set(p.id, null)
      }
    }),
  )
  // A prior year that came in as an SIE balance file (#IB, #UB, #RES and no
  // #VER) holds only its ingående balans in the books. Its figures are read
  // from the file, nothing is booked in the year (balance-file-year.ts), and
  // the report says where they are from. A file that cannot be read blocks
  // the report: the books alone would give that year's opening as its close.
  const balanceFileCandidates = [...tbTargets.values()].flatMap((p) => {
    const rows = tbPairs.get(p.id)?.full as TrialBalanceRow[] | undefined
    return rows && holdsOnlyOpeningBalances(rows)
      ? [{ periodId: p.id, period_start: p.period_start, period_end: p.period_end, booksRows: rows }]
      : []
  })
  const balanceFileYears = await loadBalanceFileYears(supabase, companyId, balanceFileCandidates)
  const reportedYears = await yearsWithLockedReport(supabase, companyId, balanceFileCandidates.map((year) => year.periodId))
  /** Why a year gives no figures of its own (PreviousYearGap); null when it gives them. */
  const gapOf = (year: PeriodRow): PreviousYearGap | null => {
    const pair = tbPairs.get(year.id)
    const balanceFile = balanceFileYears.get(year.id)?.kind
    if (!pair || balanceFile === 'failed') return 'unreadable'
    if (pair.full.length === 0 && pair.preClosing.length === 0) return 'empty'
    if (balanceFile === 'read') return null
    // Nothing happened in the year, or its bookkeeping is somewhere else: the books read the same.
    // Its own årsredovisning, locked on these books, has said that they are the year's.
    return holdsOnlyOpeningBalances(pair.full as TrialBalanceRow[]) && !reportedYears.has(year.id) ? 'opening_balances' : null
  }
  for (const [periodId, year] of balanceFileYears) {
    if (year.kind === 'read') tbPairs.set(periodId, year.pair)
    // Its figures are in the file: what the books hold of the year would print as 0 kr.
    if (year.kind === 'failed') tbPairs.set(periodId, null)
    // An older year's file is spoken of with the flerårsöversikt, the one place that year shows.
    if (periodId !== prevPeriodRow?.id) continue
    const { name } = prevPeriodRow
    if (year.kind === 'read') {
      statementWarnings.push(
        `Räkenskapsåret ${name} har bara ingående balanser i Accounted, så dess belopp är hämtade ur den importerade SIE-filens utgående balanser och resultat (${year.filename}). Stäm av jämförelsesiffrorna mot föregående års fastställda årsredovisning.`,
      )
    } else if (year.kind === 'not_used') {
      // An empty year already has its own warning below (saknar bokföring).
      if (balanceFileCandidates.find((c) => c.periodId === periodId)?.booksRows.length) {
        statementWarnings.push(
          `Räkenskapsåret ${name} har bara ingående balanser i Accounted, så dess belopp visar årets ingående balanser och ett resultat på 0 kr. Den importerade SIE-filen (${year.filename}) kan inte användas i stället: ${year.reason}. Bokför året eller importera det med verifikationer innan årsredovisningen lämnas in.`,
        )
      }
    } else {
      const missing = statesComparison
        ? 'jämförelsetalen som angetts för det kan inte skrivas ut'
        : 'årets jämförelsesiffror kan inte tas fram'
      statementErrors.push(
        `Den importerade SIE-filen för räkenskapsåret ${name} (${year.filename}) kunde inte läsas, så ${missing}. Försök igen, och kontakta supporten om felet kvarstår.`,
      )
    }
  }

  // A comparison year whose books moved its result on to balanserat resultat
  // on the closing day is read as it stood before the stämma decided
  // (result-before-disposition.ts), and the report says so.
  let previousResult: ResultBeforeDisposition | null = null
  const bookedPreviousTb = prevPeriodRow ? tbPairs.get(prevPeriodRow.id) ?? null : null
  if (prevPeriodRow && bookedPreviousTb && balanceFileYears.get(prevPeriodRow.id)?.kind !== 'read') {
    previousResult = await loadResultBeforeDisposition(
      supabase, companyId, prevPeriodRow, bookedPreviousTb as ComparisonPair, legalForm,
    )
    if (previousResult) {
      tbPairs.set(prevPeriodRow.id, previousResult.pair)
      statementWarnings.push(
        `${formatPdfKronor(roundWhole(previousResult.moved))} kr av jämförelseårets resultat fördes om till balanserat resultat redan på årets sista dag i bokföringen (verifikat ${previousResult.vouchers.join(', ')}). Jämförelsetalen visar beloppet som Årets resultat, eftersom stämman beslutar om resultatet först efter årets slut. Stäm av jämförelsetalen mot föregående års fastställda årsredovisning.`,
      )
    }
  }

  const previousTb = prevPeriodRow ? tbPairs.get(prevPeriodRow.id) ?? null : null
  const previousYearGap = prevPeriodRow ? gapOf(prevPeriodRow) : null
  if (prevPeriodRow && !previousTb && balanceFileYears.get(prevPeriodRow.id)?.kind !== 'failed') {
    // The year is in Accounted, so its column is not known rather than
    // absent: the report is held, as an older year of the flerårsöversikt
    // that cannot be read holds it, and never locked without the column.
    // Stated figures need that year's books too, for the posts left unstated.
    const missing = statesComparison
      ? 'jämförelsetalen som angetts för det kan inte skrivas ut.'
      : 'jämförelsetalen saknas. ÅRL 3 kap. 5 § kräver föregående års belopp för varje post.'
    statementErrors.push(
      `Bokföringen för räkenskapsåret ${prevPeriodRow.name} kunde inte hämtas, så ${missing} Försök igen, och kontakta supporten om felet kvarstår.`,
    )
  }
  // A previous year that exists but holds no bookkeeping in Accounted (the
  // year was done in another system and klarmarkerad here) yields an all-zero
  // comparison column, not a missing one. ÅRL 3 kap. 5 § requires the prior
  // year's amount for every post, so say so instead of printing 0 kr silently
  // (observed 2026-09-04: 25 000 kr aktiekapital shown as 0 kr).
  if (
    prevPeriodRow &&
    previousTb &&
    previousTb.full.length === 0 &&
    previousTb.preClosing.length === 0
  ) {
    statementWarnings.push(
      `Föregående räkenskapsår (${prevPeriodRow.name}) saknar bokföring i Accounted, så jämförelsesiffrorna visar 0 kr. ÅRL 3 kap. 5 § kräver föregående års belopp för varje post. Bokför eller SIE-importera året innan årsredovisningen lämnas in; ett klarmarkerat år öppnas igen under Inställningar > Bokföring och skatt > Räkenskapsår.`,
    )
  }
  const isForening = writesArsredovisningUnderEfl(entityType)
  // A year with no closing entry yet still has its result on the result
  // accounts: it is previewed with Årets resultat from the income statement
  // as the books stand (mapping.currentYearDerived). Completeness
  // keeps such a report from being locked until the close is booked
  // (AR-YEAR-NOT-CLOSED). A closed year is read as booked, as before.
  const currentYearOpen = period.is_closed !== true && !period.closing_entry_id
  const currentPair: TrialBalancePair = { full: tbFull.rows, preClosing: tbPreClosing.rows }
  const mapping = mapTrialBalancesToK2(currentPair, previousTb, {
    legalForm,
    currentYearOpen,
    ...(statesComparison && previousTb ? { statedPrevious: statedPreviousAmounts(statedFigures, legalForm) } : {}),
  })
  // The comparison column as the books give it: the mapping itself unless
  // figures are stated.
  const booksMapping =
    mapping.previousStated && previousTb ? mapTrialBalancesToK2(currentPair, previousTb, { legalForm, currentYearOpen }) : mapping
  // The editor's view of the column: each post as the books give it and as
  // stated. Only a K2 report with a comparison year read from its books has
  // one; the stated figures replace that reading.
  const comparisonFigures: ComparisonFiguresState | null =
    accountingFramework === 'k2' && prevPeriodRow && previousTb
      ? comparisonFiguresState({
          year: prevPeriodRow.name,
          closed: prevPeriodRow.is_closed === true,
          legalForm,
          books: booksMapping,
          stated: mapping.previousStated ? statedFigures : {},
        })
      : null
  // A comparison year with only its ingående balans in the books: nothing
  // happened in it, or its bookkeeping is somewhere else, and the books read
  // the same. Said, as for an older year of the flerårsöversikt. A year with
  // an SIE file in place is spoken of above, and a stated column is not the books.
  if (prevPeriodRow && previousYearGap === 'opening_balances' && !statesComparison && !balanceFileYears.has(prevPeriodRow.id)) {
    const stated = comparisonFigures && !comparisonFigures.refused ? ', eller ange dess jämförelsetal,' : ''
    const reopened = prevPeriodRow.is_closed ? '; ett klarmarkerat år öppnas igen under Inställningar > Bokföring och skatt > Räkenskapsår' : ''
    statementWarnings.push(
      `Räkenskapsåret ${prevPeriodRow.name} har bara ingående balanser i Accounted, så dess belopp visar årets ingående balanser och ett resultat på 0 kr. ÅRL 3 kap. 5 § kräver föregående års belopp för varje post. Om företaget hade verksamhet det året: bokför året eller importera det med verifikationer${stated} innan årsredovisningen lämnas in${reopened}.`,
    )
  }
  // Figures were stated while the comparison year was closed and it has been
  // opened since: they still print in place of the books, which may now be
  // corrected. Said, never dropped on a guess.
  if (mapping.previousStated && prevPeriodRow && prevPeriodRow.is_closed !== true) {
    statementWarnings.push(
      `Räkenskapsåret ${prevPeriodRow.name} är inte längre avslutat, men jämförelsetalen som angetts för det skrivs fortfarande ut i stället för bokföringen. Ta bort de angivna beloppen om bokföringen för ${prevPeriodRow.name} ska gälla.`,
    )
  }
  const previousPeriod =
    prevPeriodRow && previousTb
      ? {
          id: prevPeriodRow.id,
          name: prevPeriodRow.name,
          period_start: prevPeriodRow.period_start,
          period_end: prevPeriodRow.period_end,
        }
      : null

  // Medelantal anställda of the two years (medelantalOfYear), read once: the
  // note, the iXBRL document and the size limits take the figures from here.
  // What an earlier year stated is on that year's own årsredovisning.
  const register = employeesResult.data ?? []
  const medelantal = await loadMedelantalOfYear(supabase, companyId, {
    ...period,
    override: narrative?.medelantal_anstallda_override,
    register,
    payAccounts: payAccountsOf(tbPreClosing.rows),
  })
  const previousMedelantal =
    previousPeriod && previousTb
      ? await loadMedelantalOfYear(supabase, companyId, {
          ...previousPeriod,
          override: await statedMedelantal(supabase, companyId, previousPeriod.id),
          register,
          payAccounts: comparisonPay(previousTb.preClosing),
        })
      : null
  /**
   * The accounts the comparison year paid for work on, null when nothing in
   * Accounted says whether it did: a year kept in another system, whose 0 kr
   * are no figures. Personalkostnader the person stated in place of the books
   * has no accounts; 0 kr there is no pay, also where a stated column leaves
   * the post out for a year without books.
   */
  function comparisonPay(preClosing: TrialBalancePair['preClosing']): readonly string[] | null {
    const printed = mapping.rr.Personalkostnader?.previous ?? 0
    const inBooks = booksMapping.rr.Personalkostnader?.previous ?? 0
    if (statesComparison && (previousYearGap || printed !== inBooks)) return printed > 0 ? null : []
    return previousYearGap ? null : payAccountsOf(preClosing)
  }

  // The size class is judged on the two years before this one (eligibility.ts).
  const previousRows = previousTb ? (previousTb.full as TrialBalanceRow[]) : null
  // Whether the oldest year in the books, the comparison year or this one, is the company's first.
  let previousIsFirst = false
  let currentIsFirst = false
  const size: AnnualReportSizeMetrics = {
    previous: prevPeriodRow && sizeYear(prevPeriodRow, {
      gap: mapping.previousStated ? null : previousYearGap,
      medelantal: previousMedelantal,
      total: mapping.totals.tillgangar.previous,
      sales: mapping.rr.Nettoomsattning.previous,
      closedOn: () => ownOpeningTotal(sortedPeriods[currentIdx], tbFull.rows, legalForm),
    }),
    earlier: null,
  }
  if (earlierPeriodRow) {
    const earlierTb = tbPairs.get(earlierPeriodRow.id) ?? { full: [], preClosing: [] }
    const gap = gapOf(earlierPeriodRow)
    const { rr, totals } = mapTrialBalancesToK2(earlierTb, null, { currentIsPriorYear: true, legalForm })
    size.earlier = sizeYear(earlierPeriodRow, {
      gap,
      medelantal: await loadMedelantalOfYear(supabase, companyId, {
        ...earlierPeriodRow,
        override: await statedMedelantal(supabase, companyId, earlierPeriodRow.id),
        register,
        payAccounts: gap ? null : payAccountsOf(earlierTb.preClosing),
      }),
      total: totals.tillgangar.current,
      sales: rr.Nettoomsattning.current,
      closedOn: previousRows && (() => ownOpeningTotal(prevPeriodRow, previousRows, legalForm)),
    })
  } else if (prevPeriodRow && prevPeriodRow === sortedPeriods[0]) {
    const { previous_year_framework: reportBefore } = await getAnnualReportProfile(supabase, companyId, prevPeriodRow.id)
    previousIsFirst = isFirstYear(prevPeriodRow, reportBefore, previousRows)
    if (previousIsFirst) size.earlier = BEFORE_THE_FIRST_YEAR
  } else if (currentIdx === 0) {
    const { previous_year_framework: reportBefore } = await getAnnualReportProfile(supabase, companyId, fiscalPeriodId)
    currentIsFirst = isFirstYear(sortedPeriods[0], reportBefore, tbFull.rows)
  }

  // Merge precedence: caller overrides → persisted narrative → boilerplate
  const persistedDescription = narrative?.description ?? undefined
  const persistedEvents = narrative?.important_events ?? undefined
  const persistedRd = narrative?.resultatdisposition ?? undefined
  const persistedAgmDate = narrative?.agm_date ?? null

  const flerarsoversikt = buildFlerarsoversikt(overviewSlice, fiscalPeriodId, mapping, tbPairs, legalForm, accountingFramework === 'k3')

  // K3's own posts (K3 4.3, ÅRL bilaga 1), carved out of the K2 posts. The
  // K2 mapping stays the source of every total; the K3 statements, their
  // iXBRL and the resultatdisposition read the posts from here. A K2 report
  // never passes here.
  const k3Presentation =
    accountingFramework === 'k3'
      ? toK3Presentation(mapping, { full: tbFull.rows, preClosing: tbPreClosing.rows }, previousTb)
      : null
  const balanceSheetMapping = k3Presentation ?? mapping
  // The balansräkning prints the rubrik Långfristiga skulder: its note is about those posts.
  const longTermDebtPrinted = printedLongTermDebtPosts(balanceSheetMapping).length > 0

  const egen_kapital_changes = buildEquityChanges(mapping)
  // K3: a comparison year read from an SIE balance file has no verifikat;
  // its specification reads the results the file states and the movements
  // the user stated for it (balance-file-equity.ts). A K2 report prints the
  // year alone and reads neither.
  const previousFileYear = k3Presentation && prevPeriodRow ? balanceFileYears.get(prevPeriodRow.id) : undefined
  const previousYearMovements = k3Presentation
    ? normalizePreviousYearEquityMovements(narrative?.previous_year_equity_movements)
    : {}
  // K3: the company's transition to K3 (K3 kapitel 35), read by the
  // first-year check and its note (facts.transition) and, below, by the
  // equity specification: every voucher it booked (isK3TransitionVoucher),
  // in this year or the comparison year, is the effect of the change of
  // principle (K3_TRANSITION_KIND).
  const k3Transition = accountingFramework === 'k3' ? await loadK3TransitionForYear(supabase, companyId, period) : null
  // ÅRL 6 kap. 2 § andra stycket, K3 6.3: the changes in equity from the
  // year's verifikat, tied to the balance sheet below. One builder for K2
  // and K3 (equity-specification.ts); the K2 iXBRL equity table reads it too.
  const equity_specification = await loadEquitySpecification(supabase, companyId, {
    posts: k3Presentation ? k3EquityPosts(legalForm) : k2EquityPosts(legalForm),
    current: previousResult?.nextYear({ period, tbRows: tbFull.rows }) ?? { period, tbRows: tbFull.rows, firstYear: currentIsFirst },
    // A stated comparison column has no books year behind it: this year
    // opens on it, and its own changes are not read (a K2 report prints this
    // year's alone). The books' column tells the stated part of the opening
    // apart from what the books themselves moved.
    ...(mapping.previousStated ? { comparisonStated: { books: booksMapping.br } } : {}),
    previous: prevPeriodRow && previousTb && !mapping.previousStated
      ? {
          period: prevPeriodRow,
          tbRows: previousTb.full as TrialBalanceRow[],
          // K3 prints the comparison year too. A K2 report prints this year
          // alone, and keeps what it stores of the year before as it was, so
          // that it still is the version that was signed.
          firstYear: k3Presentation !== null && previousIsFirst,
          ...(previousResult ? { readEntries: previousResult.readEntries } : {}),
          ...(previousFileYear?.kind === 'read'
            ? { balanceFile: { result: previousFileYear.results.current, previousResult: previousFileYear.results.previous } }
            : {}),
        }
      : null,
    balanceSheet: balanceSheetMapping,
    currentYearDerived: Boolean(mapping.currentYearDerived),
    overrides: equityMovementOverridesFrom(narrative?.equity_movement_overrides),
    recordedKind: k3Transition
      ? (entry) => (isK3TransitionVoucher(entry, k3Transition) ? K3_TRANSITION_KIND : undefined)
      : undefined,
    placement: k3Presentation && narrative?.equity_statement_separate ? 'separate_statement' : 'management_report',
    // A report names the rows as its regelverk's taxonomy does, as its iXBRL
    // document must (build-input.ts), and a K3 report shows the rows K3's
    // eget kapital matrix has of its own; the report says so itself, so a
    // version locked before those labels keeps the ones it was signed with.
    rowLabels: accountingFramework,
    // K3: the user's comment on the changes, the text of the requirement's answer.
    comment: accountingFramework === 'k3' ? k3DisclosureAnswers(narrative)[EQUITY_REQUIREMENT_ID]?.text : null,
    previousYearMovements,
  })
  const memberDisclosures = isForening ? memberDisclosuresFrom(narrative) : null
  const proposedDividend = narrative?.proposed_dividend ?? 0
  // The resultatdisposition states the posts of the balance sheet it stands
  // beside, which the iXBRL document tags with the same concepts in the same
  // context (TA §2.7.3): a K3 report's balanserat resultat is K3's, without
  // fond för verkligt värde (2096, a post of its own).
  const retainedEarnings = balanceSheetMapping.br['BalanseratResultat']?.current ?? 0
  const sharePremiumReserve = balanceSheetMapping.br['Overkursfond']?.current ?? 0
  const currentYearResult = balanceSheetMapping.br['AretsResultatEgetKapital']?.current ?? 0
  const distributableEquity = balanceSheetMapping.totals.frittEgetKapital.current

  // Duplicate-value consistency with the RR (mirrors build-input.ts). Since
  // #1116 buildFlerarsoversikt maps every year through mapTrialBalancesToK2
  // on the pre-closing trial balance (Nettoomsattning = 3000-3799), so this
  // is not a class-3 correction: it pins the current and previous year to
  // the very mapping the RR is built from, so the FB table ties to the RR
  // two pages later by construction rather than by a second computation.
  // Older years have no RR in the document and keep their own mapping.
  if (flerarsoversikt.length > 0) {
    const lastIdx = flerarsoversikt.length - 1
    flerarsoversikt[lastIdx] = {
      ...flerarsoversikt[lastIdx],
      net_revenue: mapping.rr['Nettoomsattning']?.current ?? 0,
      result_after_financial: mapping.totals.resultatEfterFinansiellaPoster.current,
    }
    if (lastIdx > 0 && previousPeriod && flerarsoversikt[lastIdx - 1].year === previousPeriod.name) {
      flerarsoversikt[lastIdx - 1] = {
        ...flerarsoversikt[lastIdx - 1],
        net_revenue: mapping.rr['Nettoomsattning']?.previous ?? 0,
        result_after_financial: mapping.totals.resultatEfterFinansiellaPoster.previous ?? 0,
        // A stated column is not the books: its soliditet is the column's.
        ...(mapping.previousStated ? { soliditet_pct: calculateSoliditet(mapping, 'previous') } : {}),
      }
    }
  }

  // The years before the comparison year that are not in the books, as the
  // person states them (flerarsoversikt-years.ts). A year whose figures could
  // not be read just now has them: it is never typed over.
  const statedOverviewYears = normalizeStatedOverviewYears(narrative?.flerarsoversikt_years)
  const recordedYears = [...tbTargets.values()]
    .sort((a, b) => b.period_start.localeCompare(a.period_start))
    .map((year) => {
      const gap = gapOf(year)
      return {
        id: year.id,
        name: year.name,
        period_start: year.period_start,
        period_end: year.period_end,
        has_figures: gap === null || gap === 'unreadable',
        first: year.id === prevPeriodRow?.id
          ? previousIsFirst
          : isFirstYear(year, null, (tbPairs.get(year.id)?.full as TrialBalanceRow[] | undefined) ?? null),
      }
    })
  const missingYears = missingOverviewYears(period, recordedYears, statedOverviewYears)
  const overviewYears: OverviewYearsState = {
    missing: missingYears,
    previous_year_missing: !prevPeriodRow && (currentIdx > 0 || opensOnEarlierYear(tbFull.rows)),
    unplaced: unplacedOverviewYears(missingYears, recordedYears, statedOverviewYears),
    recorded: recordedYears,
  }
  const overviewRows = withStatedOverviewYears(flerarsoversikt, overviewSlice, missingYears, accountingFramework === 'k3')
  // An older year the books give no figures for would print 0 kr in silence.
  // Only a row that prints as the books give it is spoken of: a stated year
  // stands in the place of one, and can push the oldest out of the table. The
  // comparison year is the statements' own column, with its gaps said above.
  for (const [index, year] of overviewSlice.entries()) {
    if (year.id === fiscalPeriodId || year.id === prevPeriodRow?.id || !overviewRows.includes(flerarsoversikt[index])) continue
    const gap = gapOf(year)
    const file = balanceFileYears.get(year.id)
    if (gap === 'unreadable') {
      statementErrors.push(
        `Beloppen för räkenskapsåret ${year.name} kunde inte hämtas${file ? ` ur den importerade SIE-filen (${file.filename})` : ''}, så flerårsöversikten kan inte visa dem. Försök igen, och kontakta supporten om felet kvarstår.`,
      )
    } else if (file?.kind === 'read') {
      statementWarnings.push(
        `Räkenskapsåret ${year.name} har bara ingående balanser i Accounted, så dess belopp i flerårsöversikten är hämtade ur den importerade SIE-filens utgående balanser och resultat (${file.filename}). Stäm av dem mot den fastställda årsredovisningen för det året.`,
      )
    } else if (gap || file?.kind === 'not_used') {
      const unusedFile = file?.kind === 'not_used' ? ` Den importerade SIE-filen (${file.filename}) kan inte användas i stället: ${file.reason}.` : ''
      statementWarnings.push(
        `Räkenskapsåret ${year.name} har inga bokförda händelser i Accounted, så flerårsöversikten visar 0 kr i nettoomsättning och resultat för det.${unusedFile} Om företaget hade verksamhet det året: skriv in årets belopp under Flerårsöversikt, eller importera året om det inte går att skriva in där.`,
      )
    }
  }
  for (const { stated, name } of missingYears) {
    // Stated while the year was reported under K2, which does not show it.
    if (accountingFramework !== 'k3' || !stated || stated.balance_sheet_total !== undefined) continue
    statementWarnings.push(`Balansomslutningen saknas för ${name}, som är inskrivet för hand i flerårsöversikten. Fyll i den under Flerårsöversikt.`)
  }
  for (const year of overviewYears.unplaced) {
    statementWarnings.push(
      `Flerårsöversikten visar inte det inskrivna året ${year.period_start} till ${year.period_end}: det passar inte ihop med de andra åren. Kontrollera åren under Flerårsöversikt, och ta bort det inskrivna året om det inte ska vara med.`,
    )
  }

  // K3 vs K2 split: K3 has a richer note set + a kassaflöde + a separate
  // equity-changes statement. The 18a/b warning that flagged "K3 noter not
  // yet emitted" is removed below now that we actually emit them.
  //
  // Kassaflödesanalys + separate equity-changes statement, K3 only. K2
  // mindre företag is exempt from kassaflödesanalys (BFNAR 2016:10 punkt
  // 5.2) and keeps equity changes inside förvaltningsberättelsen. The K3
  // noter and the kassaflödesanalys are independent reads, so they share
  // one round trip; the kassaflöde failure warning still lands AFTER the
  // noter warnings so the warnings array order is unchanged.
  let noter: NoteEntry[]
  let noterWarnings: string[]
  // Faults that make the document wrong as filed: completeness blocks on them.
  let noterErrors: string[] = []
  let k2Disclosures: DisclosureEvaluation[] = []
  let shareCapital: ShareCapital | null = null
  let k3Assets: Asset[] = []
  let k3FixedAssetNoteFromRegister = false
  let k3FixedAssetImpairments = false
  let k3ShareImpairments = false
  let k3RevaluedInYear = false
  let k3FinanceLeases: FinanceLeaseFact | null = null
  let k3LeasedAssets: LeasedAssetsFact | undefined
  let k3ContractRevenueYear: ContractRevenueYearFigures | null = null
  let kassaflodesanalys: ArsredovisningKassaflodesanalys | undefined
  if (accountingFramework === 'k3') {
    const [noterResult, cashFlowSettled] = await Promise.all([
      buildK3Noter(
        supabase,
        companyId,
        entityType,
        period.period_start,
        period.period_end,
        narrative,
        tbFull.rows,
        fiscalPeriodId,
        (periodList ?? []) as PeriodRow[],
        registerNotes,
        medelantal,
        k3Presentation?.br ?? null,
        longTermDebtPrinted,
      ),
      // K3 kapitel 7, with the previous year beside it when there is one.
      generateKassaflodesanalysWithStatement(supabase, companyId, fiscalPeriodId, {
        includePreviousYear: true,
        detailsByPost: (account) => k3BrPostForAccount(account, legalForm),
      }).then(
        (cashFlow) => ({ ok: true as const, cashFlow }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ])
    // The company's own note texts, in K3's note order (k3-note-order.ts,
    // ÅRL 5 kap. 3 §, K3 8.2).
    noter = orderK3Notes(applyNoteOverrides(noterResult.notes, normalizeNoteOverrides(narrative?.note_overrides), 'k3'))
    noterWarnings = noterResult.warnings
    noterErrors = noterResult.errors
    shareCapital = noterResult.shareCapital
    k3Assets = noterResult.assets
    k3FixedAssetNoteFromRegister = noterResult.fixedAssetNoteFromRegister
    k3FixedAssetImpairments = noterResult.fixedAssetImpairments
    k3ShareImpairments = noterResult.shareImpairments
    k3RevaluedInYear = noterResult.revaluedInYear
    k3FinanceLeases = noterResult.financeLeases
    k3LeasedAssets = noterResult.leasedAssets
    k3ContractRevenueYear = noterResult.contractRevenueYear
    if (cashFlowSettled.ok) {
      const { cashFlow } = cashFlowSettled
      // A comparison year only beside the report's jämförelseår: when that
      // year's trial balance could not be read, the report has none, and the
      // statement carries none either, so the PDF, the flow and the iXBRL
      // file all leave the column out.
      const statement =
        previousPeriod || !cashFlow.statement.previous
          ? cashFlow.statement
          : { ...cashFlow.statement, previous: null, previous_status: 'unavailable' as const }
      // The chapter 7 statement, and its whole kronor as every copy of the
      // document prints them, the result line following the
      // resultaträkning's printed rörelseresultat.
      kassaflodesanalys = {
        period_start: cashFlow.period_start,
        period_end: cashFlow.period_end,
        statement,
        kronor: cashFlowKronor(statement, mapping.totals.rorelseresultat),
      }
    } else {
      // A partial SIE import can leave 1xxx without an IB row: the report
      // throws. Surface as a warning instead of blocking the whole ÅR.
      noterWarnings.push(cashFlowSettled.error instanceof CashFlowTaxAllocationError
        ? K3_CASH_FLOW_TAX_ALLOCATION_WARNING
        : K3_CASH_FLOW_FAILED_WARNING)
    }
  } else {
    const k2Noter = await buildK2Noter(
      supabase,
      companyId,
      entityType,
      period.period_start,
      period.period_end,
      narrative,
      tbFull.rows,
      fiscalPeriodId,
      (periodList ?? []) as PeriodRow[],
      medelantal,
      yearFramework.change_reason,
      registerTexts,
      mapping.br,
      longTermDebtPrinted,
    )
    k2Disclosures = k2DisclosuresOfYear(narrative, tbFull.rows, equity_specification)
    // The company's own text of note 1, for a form that prepares an
    // årsredovisning. Not in a year that switched to K2: its note 1 states
    // the reasons (BFNAR 2012:4 punkt 3), and an own text would replace them.
    const takesOwnText =
      isEntityType(entityType) && preparesArsredovisning(entityType) && !yearFramework.change_reason?.trim()
    const k2Notes = takesOwnText
      ? applyNoteOverrides(k2Noter.notes, normalizeNoteOverrides(narrative?.note_overrides), 'k2')
      : k2Noter.notes
    // In the order of the posts they are about (k3-note-order.ts, ÅRL 5 kap. 3 §).
    noter = orderK2Notes([...k2Notes, ...disclosureNotes(k2Disclosures)], mapping)
    noterWarnings = k2Noter.warnings
    noterErrors = k2Noter.errors
    shareCapital = k2Noter.shareCapital
  }

  const resultatrakning = buildRrRows(k3Presentation ?? mapping)
  const brRows = buildBrRows(balanceSheetMapping)
  const shareCapitalRow = brRows.equityLiabilities.find((row) => row.semantic_key === 'balance_sheet_share_capital')?.current ?? null
  const shareCapitalWarning = shareCapital ? shareCapitalMismatch(shareCapital.aktiekapital, shareCapitalRow) : null

  // K3: the inputs of the disclosure matrix and of the K3 scope checks,
  // evaluated by the model once the size class and the profile are known.
  let k3: K3BuildContext | null = null
  if (accountingFramework === 'k3') {
    const equityRow = brRows.equityLiabilities.find((row) => row.semantic_key === 'balance_sheet_equity_total')?.current ?? null
    // The principles' facts read beside the books: the company's recorded
    // model for own development (K3 18.7), the register's own development
    // in the year as the fond för utvecklingsutgifter reads it, and the
    // pågående arbeten register's year as its notes read it (K3 23.29).
    const [previousYear, deferredTax, developmentExpenditureModel] = await Promise.all([
      previousYearFrameworkOf(supabase, companyId, prevPeriodRow?.id ?? null),
      loadK3DeferredTaxState(supabase, companyId, period, tbFull.rows, k3Assets),
      readDevelopmentModel(supabase, companyId),
    ])
    const { publicCompany: _publicCompany, ...facts } = collectDisclosureFacts({
      tbFullRows: tbFull.rows,
      tbPreClosingRows: tbPreClosing.rows,
      assets: k3Assets,
      equitySpecification: equity_specification,
      fixedAssetNoteFromRegister: k3FixedAssetNoteFromRegister,
      revaluedInYear: k3RevaluedInYear,
      financeLeases: k3FinanceLeases,
      leasedAssets: k3LeasedAssets,
      contractRevenueUppdrag: k3ContractRevenueYear?.contracts.length ?? 0,
      equityBelowHalfShareCapital:
        shareCapitalRow !== null && equityRow !== null && shareCapitalRow > 0 && equityRow * 2 < shareCapitalRow,
      publicCompany: null,
      transition: k3Transition,
      developmentExpenditureModel,
      ownDevelopment: developmentAssetsOfYear(k3Assets, period).own.length > 0,
      impairments: k3FixedAssetImpairments,
      shareImpairments: k3ShareImpairments,
      publicGrantAccounts: [PUBLIC_GRANT_ACCOUNT_RANGE],
      isDividendAccount: isReceivedDividendAccount,
      // One reading of the register's year: the one the notes on 1620 and
      // 2450 give (contractRevenueNotes), so the principle and the notes
      // name the same uppdrag and method.
      contractRegister: k3ContractRevenueYear
        ? {
            contracts: k3ContractRevenueYear.contracts,
            disclosures: contractRevenueDisclosures(k3ContractRevenueYear, k3ContractRevenueYear.contracts),
          }
        : null,
    })
    k3 = { facts, answers: k3DisclosureAnswers(narrative), previousYear, previousYearGap, deferredTax }
  }
  const balansrakning = {
    assets: brRows.assets,
    total_assets: mapping.totals.tillgangar.current,
    total_assets_previous: mapping.totals.tillgangar.previous,
    equity_liabilities: brRows.equityLiabilities,
    total_equity_liabilities: mapping.totals.egetKapitalSkulder.current,
    total_equity_liabilities_previous: mapping.totals.egetKapitalSkulder.previous,
  }

  // mapping.warnings carry the compliance-critical signals (unmapped
  // accounts whose balances are MISSING from the document, RR ≠ 2099,
  // obalans, reclass review nudges), surfacing them pre-download is what
  // keeps a non-fileable PDF from reaching Bolagsverket.
  const warnings: string[] = [
    ...statementWarnings,
    ...balanceSheetMapping.warnings,
    ...noterWarnings,
    ...(shareCapitalWarning ? [shareCapitalWarning] : []),
    ...equity_specification.warnings,
    ...registerOverrideWarnings(narrative, registerTexts),
  ]
  // A form K2 is not offered for (enskild firma, ideell förening, the K3-only
  // bostadsrättsförening) is still built from the K2 template here.
  if (isEntityType(entityType) && !supportsAccountingFramework(entityType, 'K2')) {
    warnings.push(
      'Den här årsredovisningen skapas med K2-mallen (BFNAR 2016:10) som standard. För K3- eller annan företagsform kan strukturen behöva justeras manuellt innan inlämning.',
    )
  }
  if (isForening && accountingFramework === 'k3') {
    warnings.push(
      'K3-dokumentet för ekonomisk förening använder aktiebolagets uppställning för förändringar i eget kapital: granska insatsposterna manuellt innan inlämning.',
    )
  }
  if (isEntityType(entityType) && hasK3ArsredovisningDocument(entityType) && accountingFramework === 'k3') {
    // Soliditet now reflects the K3 split (79,4 % equity portion of 21xx is
    // folded into eget kapital). 18e/f provides the K3 noter, kassaflöde
    // and separate equity-changes statement so the PDF is now substantively
    // K3-compliant; we keep a soft notice here so the filer remembers to
    // verify the document against their specific obligations before sending
    // to Bolagsverket.
    // The enumeration is conditional on what was actually produced: when
    // the kassaflödesanalys could not be generated we already pushed "kunde
    // inte genereras" above, and claiming the PDF contains one in the very
    // next warning would contradict it on the same screen.
    warnings.push(k3ContentsNotice(Boolean(kassaflodesanalys)))
  }
  if (entityType === 'unknown') {
    warnings.push(
      'Företagsform saknas i inställningarna (Inställningar → Bokföring och skatt → Moms och skatt), och bara supporten kan ändra den: kontakta supporten för att få rätt redovisningsprinciper i not 1.',
    )
  }
  // The adopting meeting is the årsstämma of an aktiebolag (ABL 7 kap. 10 §)
  // or the ordinarie föreningsstämma of an ekonomisk förening (EFL 6 kap.
  // 9 §); both fall within six months of the fiscal year end.
  const meetingLabel = isForening ? 'föreningsstämma' : 'årsstämma'
  const meetingRule = isForening ? 'EFL 6 kap. 9 §' : 'ABL 7 kap. 10 §'
  if (!persistedAgmDate) {
    warnings.push(
      `Datum för ${meetingLabel} saknas. Fastställelseintyget i PDF:en lämnas tomt på datumraden tills det fylls i nedan.`,
    )
  } else {
    // ABL 7 kap. 10 § (for a förening, meetingRule above): the meeting is
    // held after the räkenskapsår ends and within 6 months of period end. A
    // date before period_end is logically impossible; after the deadline is a
    // legally defective fastställelseintyg.
    if (persistedAgmDate <= period.period_end) {
      warnings.push(
        `Datum för ${meetingLabel} (${persistedAgmDate}) ligger på eller före räkenskapsårets slut (${period.period_end}): fastställelseintyget blir juridiskt felaktigt. Kontrollera datumet.`,
      )
    } else {
      // The last day of the sixth month, the limit the page and the deadline
      // calendar show: a year ending 31 December runs to 30 June.
      const deadlineIso = deadlineAfterYearEnd(period.period_end, ANNUAL_MEETING_MONTHS)
      if (persistedAgmDate > deadlineIso) {
        warnings.push(
          `Datum för ${meetingLabel} (${persistedAgmDate}) är efter 6-månadersgränsen (${deadlineIso}). ${isForening ? 'Ordinarie föreningsstämma' : 'Årsstämman'} ska hållas inom 6 månader från räkenskapsårets slut (${meetingRule}).`,
        )
      }
    }
  }

  const data: ArsredovisningData = {
    company: {
      name: companyName,
      org_number: orgNumber,
      entity_type: entityType,
      registered_office: registeredOffice,
    },
    fiscal_period: {
      id: period.id,
      name: period.name,
      period_start: period.period_start,
      period_end: period.period_end,
    },
    previous_period: previousPeriod,
    accounting_framework: accountingFramework,
    // Only while the year's result is not closed: an absent key keeps the
    // content hash of every closed year's report unchanged.
    ...(mapping.currentYearDerived
      ? {
          result_pending_close: {
            result: mapping.currentYearDerived.result,
            carried_in: mapping.currentYearDerived.carriedIn,
          },
        }
      : {}),
    forvaltningsberattelse: {
      description:
        overrides.description ??
        persistedDescription ??
        (isForening
          ? `${companyName} bedriver verksamhet enligt ändamålet i föreningens stadgar.`
          : `${companyName} bedriver verksamhet enligt verksamhetsbeskrivningen i bolagsordningen.`),
      important_events:
        overrides.important_events ??
        persistedEvents ??
        'Inga väsentliga händelser utöver löpande verksamhet har inträffat under räkenskapsåret.',
      kontrollbalans_required: overrides.kontrollbalans_required ?? false,
      flerarsoversikt: overviewRows,
      // The year's choice to state the flerårsöversikt in tkr. Only present
      // when on: an absent key keeps the content hash of every other report.
      ...(narrative?.flerarsoversikt_tkr === true ? { flerarsoversikt_tkr: true } : {}),
      egen_kapital_changes,
      // The board's own text, else a sentence that states the table's
      // amounts: never "balanseras i ny räkning" beside a dividend.
      resultatdisposition:
        overrides.resultatdisposition ??
        dispositionText(persistedRd, { proposed_dividend: proposedDividend, total: distributableEquity }),
      proposed_dividend: proposedDividend,
      resultatdisposition_amounts: {
        retained_earnings: retainedEarnings,
        share_premium_reserve: sharePremiumReserve,
        current_year_result: currentYearResult,
        total: distributableEquity,
        proposed_dividend: proposedDividend,
        carried_forward: distributableEquity - proposedDividend,
      },
      agm_date: persistedAgmDate,
      // Only present for an ekonomisk förening: an absent key keeps the
      // content hash of every existing aktiebolag report unchanged.
      ...(memberDisclosures ? { member_disclosures: memberDisclosures } : {}),
      agm_disposition_outcome: narrative?.agm_disposition_outcome ?? null,
      agm_disposition_decision: narrative?.agm_disposition_decision ?? null,
    },
    resultatrakning,
    warnings,
    // Present only when there is one: an absent key keeps the content hash of
    // every report without a fault unchanged.
    ...(statementErrors.length + noterErrors.length > 0 ? { errors: [...statementErrors, ...noterErrors] } : {}),
    balansrakning,
    noter,
    kassaflodesanalys,
    equity_specification: accountingFramework === 'k3' ? equity_specification : withoutRevaluationFacts(equity_specification),
    // Only when the books ask for one: an absent key keeps the content hash
    // of every other K2 report unchanged.
    ...(k2Disclosures.length > 0 ? { k2_disclosures: k2Disclosures } : {}),
    signatures: [], // populated by signature-flow service in a later phase step
    disclosures: {
      long_term_debt_over_five_years: narrative?.long_term_debt_over_five_years ?? null,
      securities_pledged: narrative?.securities_pledged ?? null,
      contingent_liabilities: narrative?.contingent_liabilities ?? null,
      parent_company_name: narrative?.parent_company_name ?? null,
      parent_company_org_number: narrative?.parent_company_org_number ?? null,
      parent_company_city: narrative?.parent_company_city ?? null,
      // Present only when a register has something to say: an absent key
      // keeps the content hash of every other report unchanged.
      ...(registerTexts ? { from_registers: registerTexts } : {}),
      medelantal_anstallda_override: narrative?.medelantal_anstallda_override ?? null,
      ...(memberDisclosures
        ? {
            member_count_change: memberDisclosures.member_count_change,
            insatser_repayable_next_year: memberDisclosures.insatser_repayable_next_year,
            forlagsinsatser_dividend_right: memberDisclosures.forlagsinsatser_dividend_right,
            forlagsinsatser_redeemable_two_years: memberDisclosures.forlagsinsatser_redeemable_two_years,
          }
        : {}),
      omit_kassaflodesanalys: narrative?.omit_kassaflodesanalys ?? false,
      kassaflodesanalys_omission_confirmed:
        narrative?.kassaflodesanalys_omission_confirmed ?? false,
      // The answers to the notes above, for the page that asks them.
      ...(k2Disclosures.length > 0 ? { disclosure_answers: answersTo(k2Disclosures, narrative) } : {}),
      // K3 only, so a K2 report's data and content hash are unchanged.
      ...(accountingFramework === 'k3'
        ? {
            disclosure_answers: k3DisclosureAnswers(narrative),
            equity_movement_overrides: equityMovementOverridesFrom(narrative?.equity_movement_overrides),
            equity_statement_separate: narrative?.equity_statement_separate ?? false,
            // Only when stated, so the content hash of every other K3 report is unchanged.
            ...(Object.keys(previousYearMovements).length > 0 ? { previous_year_equity_movements: previousYearMovements } : {}),
          }
        : {}),
      // Only when the column prints them, so the content hash of every other report is unchanged.
      ...(mapping.previousStated ? { comparison_figures: statedFigures } : {}),
      confirmations: {
        long_term_debt_over_five_years:
          narrative?.long_term_debt_over_five_years_confirmed ?? false,
        securities_pledged: narrative?.securities_pledged_confirmed ?? false,
        contingent_liabilities: narrative?.contingent_liabilities_confirmed ?? false,
        parent_company: narrative?.parent_company_confirmed ?? false,
      },
    },
  }
  return {
    data,
    statements: {
      mapping,
      ...(k3Presentation ? { k3Presentation } : {}),
      comparison: prevPeriodRow
        ? {
            id: prevPeriodRow.id,
            period_start: prevPeriodRow.period_start,
            period_end: prevPeriodRow.period_end,
            loaded: previousTb !== null,
          }
        : null,
      medelantal: { current: medelantal, previous: previousMedelantal },
      size,
    },
    shareCapital,
    k3,
    frameworkSource: yearFramework.source,
    comparisonFigures,
    overviewYears,
  }
}

/**
 * The stored answers to the K3 disclosure matrix. A text the user wrote for
 * the note on väsentliga händelser efter balansdagen before the matrix
 * existed (note_overrides) stands as the answer until the matrix question is
 * answered, so no user text is dropped.
 */
function k3DisclosureAnswers(
  narrative: { disclosure_answers?: unknown; note_overrides?: unknown } | null | undefined,
): DisclosureAnswers {
  const answers = normalizeDisclosureAnswers(narrative?.disclosure_answers)
  const legacyEventsAfter = normalizeNoteOverrides(narrative?.note_overrides).vasentliga_handelser_efter_balansdagen
  if (answers[EVENTS_AFTER_REQUIREMENT] || !legacyEventsAfter) return answers
  return { ...answers, [EVENTS_AFTER_REQUIREMENT]: { applies: true, text: legacyEventsAfter } }
}

const EVENTS_AFTER_REQUIREMENT = 'not.handelser_efter_balansdagen'

/**
 * The notes a K2 year owes that only the person can write
 * (disclosures/k2.ts), from the year's books and its stored answers.
 */
function k2DisclosuresOfYear(
  narrative: { disclosure_answers?: unknown } | null | undefined,
  tbFullRows: TrialBalanceRow[],
  specification: EquitySpecification,
): DisclosureEvaluation[] {
  return evaluateK2Disclosures({
    facts: {
      revaluationReserveChanged: revaluationReserveChanged(tbFullRows, specification),
      revaluationReserveYear: revaluationReserveYear(specification),
    },
    answers: normalizeDisclosureAnswers(narrative?.disclosure_answers),
  })
}

/** The stored answers to these requirements and no others. */
function answersTo(
  evaluations: readonly DisclosureEvaluation[],
  narrative: { disclosure_answers?: unknown } | null | undefined,
): DisclosureAnswers {
  const stored = normalizeDisclosureAnswers(narrative?.disclosure_answers)
  return Object.fromEntries(evaluations.flatMap(({ id }) => (stored[id] ? [[id, stored[id]]] : [])))
}

/** The stored classifications, keeping only kinds a user may assign. */
function equityMovementOverridesFrom(value: unknown): Record<string, EquityMovementKind> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const allowed = new Set<string>(USER_CLASSIFIABLE_KINDS)
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, EquityMovementKind] => typeof entry[1] === 'string' && allowed.has(entry[1]),
    ),
  )
}

interface PeriodRow {
  id: string
  name: string
  period_start: string
  period_end: string
  is_closed: boolean | null
  opening_balance_entry_id: string | null
}

/**
 * What a year says of the size limits (ÅRL 1 kap. 3 §), from the figures its
 * statements print. A year whose books give none says nothing of its sales: 0
 * kr would put it under every limit. What a year with only its ingående balans
 * closed on is read from the year after it. With nobody employed, and nothing
 * that says it closed on another total than it opened on, nothing happened in
 * it; otherwise its bookkeeping is somewhere else, and while the year after it
 * cannot be read nobody knows which.
 */
function sizeYear(
  year: PeriodRow,
  { gap, medelantal, total, sales, closedOn }: {
    gap: PreviousYearGap | null
    medelantal: YearMedelantal | null
    total: number | null
    sales: number | null
    /** Null when the year after it could not be read. */
    closedOn: (() => number | null) | null
  },
): AnnualReportMetricsYear {
  const employees = medelantal?.figure ?? null
  const closing = gap === 'opening_balances' && closedOn ? closedOn() : null
  const known = !gap || (gap === 'opening_balances' && closedOn !== null && employees === 0 && (closing ?? total) === total)
  const sold = known ? sales : null
  return {
    name: year.name,
    gap,
    is_closed: year.is_closed === true,
    employees,
    balance_sheet_total: known ? total : closing,
    net_revenue: sold,
    net_revenue_12_months: sold === null ? null : (12 * sold) / fiscalPeriodMonths(year.period_start, year.period_end),
  }
}

/** The years, of these, whose own årsredovisning is locked in Accounted. */
async function yearsWithLockedReport(supabase: SupabaseClient, companyId: string, periodIds: string[]): Promise<ReadonlySet<string>> {
  if (periodIds.length === 0) return new Set()
  const { data, error } = await supabase
    .from('annual_report_versions')
    .select('fiscal_period_id')
    .eq('company_id', companyId)
    .in('fiscal_period_id', periodIds)
    .in('status', [...SIGNING_STATUSES])
  if (error) throw dbError(error)
  return new Set((data ?? []).map((version) => version.fiscal_period_id as string))
}

/**
 * The balansomslutning of a year's own ingående balans, which is what the year
 * before it closed on (ÅRL 2 kap. 4 § första stycket 7). A year without one
 * opens on what these books carry on: null, for that says nothing of its own.
 */
function ownOpeningTotal(year: PeriodRow | null | undefined, rows: readonly TrialBalanceRow[], legalForm: K2LegalForm): number | null {
  if (!year?.opening_balance_entry_id) return null
  const full = rows.map((row) => ({ ...row, closing_debit: row.opening_debit, closing_credit: row.opening_credit }))
  return mapTrialBalancesToK2({ full, preClosing: [] }, null, { currentIsPriorYear: true, legalForm }).totals.tillgangar.current
}

/** No company, so no limit exceeded: "ett nystartat företag" is a mindre företag its two first years (BFNAR 2006:11, kommentaren till punkt 6). */
const BEFORE_THE_FIRST_YEAR: AnnualReportMetricsYear = {
  name: '', gap: null, is_closed: true, employees: 0, balance_sheet_total: 0, net_revenue: 0, net_revenue_12_months: 0,
}

/**
 * Whether the company has said that this is its first räkenskapsår: with the
 * name the year got when the company was created in Accounted, with the answer
 * on the year's own K3 årsredovisning that there was none before it, or with a
 * start on another day than the first of a month, which only a first year has
 * (BFL 3 kap. 1 and 3 §§). No year that opens on an earlier result or a debt
 * is: all that can come before the first is the capital paid in (BAS 2080-2089,
 * aktieägartillskott on 2093 and överkurs on 2097). What a year that could
 * not be read (`rows` null) opens on is not known, so it is not called the first.
 */
function isFirstYear(
  year: PeriodRow,
  reportBefore: AnnualReportProfile['previous_year_framework'],
  rows: readonly TrialBalanceRow[] | null,
): boolean {
  return (
    rows !== null &&
    (isDeclaredFirstFiscalYearName(year.name) || reportBefore === 'none' || !year.period_start.endsWith('-01'))
    && !opensOnEarlierYear(rows)
  )
}

/** Whether a year opens on an earlier result or a debt, which only a year before it can have left. */
function opensOnEarlierYear(rows: readonly TrialBalanceRow[]): boolean {
  return rows.some((row) => /^2(?!08|093|097)/.test(row.account_number) && !isZeroOre(row.opening_debit - row.opening_credit))
}

/**
 * The note Medelantal anställda (ÅRL 5 kap. 20 §): the figure, or that
 * Accounted does not know it (completeness then asks for it and holds the
 * lock). A figure of 0 beside an employee in the year is given as a figure:
 * the note denies the employment only when nobody was employed. A form that
 * prepares no årsredovisning has the note only with a figure to give. Shared
 * by the K2 and K3 noter builders so the two frameworks cannot disagree.
 */
export function medelantalNote(medelantal: YearMedelantal, entityType: string): Pick<NoteEntry, 'title' | 'body'> | null {
  const { figure, employed } = medelantal
  if (!figure && !(isEntityType(entityType) && preparesArsredovisning(entityType))) return null
  const subject = writesArsredovisningUnderEfl(entityType) ? 'Föreningen' : 'Bolaget'
  return {
    title: 'Medelantal anställda',
    body:
      figure === null
        ? MEDELANTAL_MISSING_NOTE
        : figure === 0 && !employed
          ? `${subject} har inte haft några anställda under räkenskapsåret.`
          : `Under räkenskapsåret har medeltalet anställda uppgått till ${figure}.`,
  }
}

export function calculateSoliditet(mapping: K2MappingResult, field: 'current' | 'previous' = 'current'): number | null {
  const totalAssets = mapping.totals.tillgangar[field]
  if (totalAssets === null || totalAssets <= 0) return null
  const adjustedEquity =
    (mapping.totals.egetKapital[field] ?? 0) +
    (mapping.totals.obeskattadeReserver[field] ?? 0) * (1 - LATENT_TAX_DEFAULT_RATE)
  return Math.round((adjustedEquity / totalAssets) * 1000) / 10
}

/**
 * Flerårsöversikt from pre-fetched trial-balance pairs. `overviewSlice` is
 * the current period + up to 3 prior, oldest first (resolved by the caller
 * so the pairs could be fetched in one parallel wave); `tbPairs` holds the
 * prior-period pairs, with null marking a period whose TB fetch failed.
 */
function buildFlerarsoversikt(
  overviewSlice: PeriodRow[],
  currentPeriodId: string,
  currentMapping: K2MappingResult,
  tbPairs: Map<string, TrialBalancePair | null>,
  legalForm: K2LegalForm,
  /** K3 adds balansomslutning (FlerarsoversiktRow.balance_sheet_total); K2's rows stay as they are. */
  k3: boolean,
): FlerarsoversiktRow[] {
  const rows: FlerarsoversiktRow[] = []
  for (const p of overviewSlice) {
    try {
      let mapping = currentMapping
      if (p.id !== currentPeriodId) {
        const pair = tbPairs.get(p.id)
        if (!pair) throw new Error('trial balance unavailable')
        // A prior year that was never closed in these books has its result
        // derived, as in the balance sheet's comparison column: soliditet
        // would otherwise be computed on equity without that year's result.
        // Same equity table as the current year: an ekonomisk förening's
        // soliditet is read from medlemsinsatser and förlagsinsatser every
        // year, never from the aktiebolag table.
        mapping = mapTrialBalancesToK2(pair, null, { currentIsPriorYear: true, legalForm })
      }
      const netRevenue = mapping.rr['Nettoomsattning']?.current ?? 0
      const resultAfterFinancial = mapping.totals.resultatEfterFinansiellaPoster.current
      // K2 flerårsöversikt defines soliditet as adjusted equity divided by
      // total assets. Adjusted equity includes the equity portion of untaxed
      // reserves even though those reserves remain a separate BR section.
      const soliditet = calculateSoliditet(mapping)
      rows.push({
        year: p.name,
        net_revenue: Math.round(netRevenue),
        result_after_financial: Math.round(resultAfterFinancial),
        soliditet_pct: soliditet,
        ...(k3 ? { balance_sheet_total: mapping.totals.tillgangar.current } : {}),
      })
    } catch {
      // The year's books could not be read: its row keeps its place without
      // figures, which are not known and never 0, and the caller holds the report.
      rows.push({
        year: p.name,
        net_revenue: null,
        result_after_financial: null,
        soliditet_pct: null,
      })
    }
  }
  return rows
}

/** ÅRL 6 kap. 3 § inputs for an ekonomisk förening, read from the narrative row. */
function memberDisclosuresFrom(
  narrative: {
    member_count_change?: string | null
    insatser_repayable_next_year?: number | null
    forlagsinsatser_dividend_right?: string | null
    forlagsinsatser_redeemable_two_years?: number | null
  } | null,
): MemberDisclosures {
  return {
    member_count_change: narrative?.member_count_change ?? null,
    insatser_repayable_next_year: narrative?.insatser_repayable_next_year ?? null,
    forlagsinsatser_dividend_right: narrative?.forlagsinsatser_dividend_right ?? null,
    forlagsinsatser_redeemable_two_years: narrative?.forlagsinsatser_redeemable_two_years ?? null,
  }
}

/**
 * Förvaltningsberättelsens "Förändring av eget kapital" table, post-level
 * labels only (no kontonummer). Only genuine equity posts (20xx) appear;
 * obeskattade reserver are NOT eget kapital and were dropped from the table
 * when the account-row version was replaced by the mapping-driven one.
 */
function buildEquityChanges(mapping: K2MappingResult): EgenKapitalRow[] {
  const posts: Array<{ label: string; concept: string; alwaysShow?: boolean }> =
    mapping.legalForm === 'ekonomisk_forening'
      ? [
          // ÅRL 3 kap. 10 b §: insatser as their own posts, no share capital.
          { label: 'Medlemsinsatser', concept: 'Medlemsinsatser', alwaysShow: true },
          { label: 'Förlagsinsatser', concept: 'Forlagsinsatser' },
          { label: 'Uppskrivningsfond', concept: 'Uppskrivningsfond' },
          { label: 'Reservfond', concept: 'Reservfond' },
          { label: 'Balanserat resultat', concept: 'BalanseratResultat', alwaysShow: true },
          { label: 'Årets resultat', concept: 'AretsResultatEgetKapital', alwaysShow: true },
        ]
      : [
          { label: 'Aktiekapital', concept: 'Aktiekapital', alwaysShow: true },
          { label: 'Ej registrerat aktiekapital', concept: 'EjRegistreratAktiekapital' },
          { label: 'Bunden överkursfond', concept: 'OverkursfondBunden' },
          { label: 'Uppskrivningsfond', concept: 'Uppskrivningsfond' },
          { label: 'Reservfond', concept: 'Reservfond' },
          { label: 'Överkursfond', concept: 'Overkursfond' },
          { label: 'Balanserat resultat', concept: 'BalanseratResultat', alwaysShow: true },
          { label: 'Årets resultat', concept: 'AretsResultatEgetKapital', alwaysShow: true },
        ]
  const rows: EgenKapitalRow[] = []
  for (const post of posts) {
    const amount = mapping.br[post.concept]?.current ?? 0
    if (amount === 0 && !post.alwaysShow) continue
    rows.push({ label: post.label, amount })
  }
  rows.push({ label: 'Summa eget kapital', amount: mapping.totals.egetKapital.current })
  return rows
}

/**
 * Map register assets to the roll-forward note input, resolving per-asset
 * depreciation figures from posted schedules (engine fallback) so the note
 * ties to the ledger. Shared by the K2 and K3 note builders. Skips the
 * schedules query entirely when the register is empty.
 *
 * An opening amount dated inside the year moves from ingående to årets
 * avskrivningar where the post's books say it was booked in the year
 * (in-year-opening.ts); `inYearOpenings` says per post what moved.
 */
async function buildRollforwardAssets(
  supabase: SupabaseClient,
  companyId: string,
  assets: Asset[],
  allPeriods: PeriodRow[],
  fiscalPeriodId: string,
  /** The year's books as moveInYearOpenings reads them. */
  books: Pick<Parameters<typeof moveInYearOpenings>[0], 'rows' | 'postOfAccount' | 'shared' | 'yearsDepreciation'>,
  /** A K3 year (fixedAssetTablesNote's underK3). */
  underK3: boolean,
): Promise<{ assets: AnlaggningAsset[]; inYearOpenings: InYearOpeningOutcome[] }> {
  if (assets.length === 0) return { assets: [], inYearOpenings: [] }
  // Only an asset with components can have been split at the transition to K3.
  const [schedules, transitionSplits] = await Promise.all([
    loadPostedSchedules(supabase, companyId),
    assets.some(hasComponentRows) ? loadTransitionSplitOpenings(supabase, companyId) : Promise.resolve([]),
  ])
  const period = allPeriods.find((row) => row.id === fiscalPeriodId)
  const splitByAsset = new Map(transitionSplits.map((split) => [split.asset_id, split]))
  // A year before a K3 transition split reads the plain asset it was then.
  const asOfPeriod = (asset: Asset) =>
    period ? noteAsset(asset, splitByAsset.get(asset.id), period.period_start) : asset
  const asRegistered = { assets: assets.map(asOfPeriod), postedSchedules: schedules }
  const componentSplits = await loadPostedComponentSplits(supabase, companyId, asRegistered.assets, schedules)
  // A K3 year reads a component asset as the components it had in the year. A
  // K2 report reads the asset row as it always has.
  const { assets: noteAssets, postedSchedules } = underK3
    ? componentsAsAssets({ ...asRegistered, componentSplits, fiscalPeriods: allPeriods })
    : asRegistered
  const computed = computeAssetNoteFigures({
    assets: noteAssets,
    postedSchedules,
    fiscalPeriods: allPeriods,
    currentPeriodId: fiscalPeriodId,
    transitionSplits,
    componentSplits,
  })
  const { figures, outcomes } = period
    ? moveInYearOpenings({ assets: noteAssets, figures: computed, period, ...books })
    : { figures: computed, outcomes: [] }
  return {
    inYearOpenings: outcomes,
    assets: noteAssets.map((a) => ({
      category: a.category,
      acquisition_date: a.acquisition_date,
      acquisition_cost: a.acquisition_cost,
      salvage_value: a.salvage_value,
      useful_life_months: a.useful_life_months,
      disposed_at: a.disposed_at,
      acquisition_type: a.acquisition_type,
      bas_asset_account: a.bas_asset_account,
      figures: figures.get(a.id) ?? { ibAck: 0, aretsAvskrivning: 0, avgaendeAck: 0 },
      // ÅRL 5 kap. 8 § p. 5: the year's nedskrivningar, from posted vouchers.
      ...(period ? { writeDowns: writeDownMovement(a, period.period_start, period.period_end) } : {}),
    })),
  }
}

/**
 * Cross-check the roll-forward note's closing book value against the
 * balansräkning (full TB net of accounts 1000-1299: immateriella +
 * materiella anläggningstillgångar; 13xx financial assets are outside the
 * note). Returns the user-facing message when they diverge by more than
 * 1 kr, which is the exact inconsistency ÅRL 5:8 § forbids in a filed
 * document. Blocking when the register holds write-downs: the note then
 * reports nedskrivningar that do not tie to the books, so the document may
 * not be locked as it stands; otherwise a warning (a register approximated
 * before onboarding can differ by design).
 */
function rollforwardTieOut(
  /** The note's closing redovisat värde over every post. */
  ubRedovisat: number,
  tbFullRows: TrialBalanceRow[],
  /** The register holds write-downs (holdsWriteDowns): a mismatch blocks. */
  registerHoldsWriteDowns: boolean,
  /**
   * Accumulated nedskrivningar booked outside the register, net debit: the
   * ledger note discloses them, so the comparison counts them once
   * (tangibleImpairmentBalance). The register's own are in the roll-forward.
   */
  impairments = 0,
): { message: string; blocking: boolean } | null {
  const tbNet = tbFullRows
    .filter((r) => r.account_number >= '1000' && r.account_number < '1300')
    .reduce((sum, r) => sum + (r.closing_debit || 0) - (r.closing_credit || 0), 0)
  if (Math.abs(ubRedovisat + impairments - tbNet) <= 1) return null
  const fmtKr = (n: number) => Math.round(n).toLocaleString('sv-SE')
  const message = `Anläggningsnotens utgående redovisade värde (${fmtKr(ubRedovisat + impairments)} kr) stämmer inte med balansräkningens bokförda värde för konto 1000-1299 (${fmtKr(tbNet)} kr). Kontrollera att anläggningsregistret är komplett och att årets avskrivningar är bokförda.`
  if (!registerHoldsWriteDowns) return { message, blocking: false }
  return {
    message: `${message} Anläggningsregistret har nedskrivningar (ÅRL 4 kap. 5 §): noten måste stämma mot balansräkningen innan årsredovisningen kan låsas. Kontrollera att nedskrivningarna och deras återföringar är bokförda på tillgångarnas konton.`,
    blocking: true,
  }
}

/**
 * What the stated rows of the years before a K3 year left in its opening
 * balances (carriedIntoK3Year): the framework of an earlier year is read
 * only when its rows reach a post K3 reads otherwise, an omräkningsdifferens
 * on koncessioner (the one K2 post that K3 splits) or a row on the K3-only
 * post, which a year now reported under K2 never showed and which is not
 * carried. A K2 year's row on koncessioner lands on the K3 post of the
 * register's assets on koncessioner's accounts that year (those held at
 * some point in it). Each split row, this year's or the latest earlier
 * year's that states it (k2KoncessionerSplit), replaces that placement of
 * its amounts for every K2 year; a nonzero one with no K2 year's amounts to
 * split blocks the document. What the register cannot place stays on
 * koncessioner, with a warning that gives the whole of what the K2 years
 * stated there, what the register placed of it and how to state the split:
 * the tie of each post to its books (fixedAssetPostTieOut) blocks the
 * document while an amount is on the wrong post. `translatedPosts` are the
 * two posts the K2 years' amounts land on, whose parts are then compared
 * with the books (fixedAssetGrossOpeningDifferences).
 */
async function carriedFromYearsBeforeK3Year(
  supabase: SupabaseClient,
  companyId: string,
  input: {
    /** The earlier years with stated rows, oldest first. */
    earlier: Array<{ period: PeriodRow; rows: FixedAssetNoteRows }>
    /** The year's own stated rows. */
    statedRows: FixedAssetNoteRows
    assets: Asset[]
    /** The K3 balance sheet post of a BAS account. */
    postOfAccount: (account: string) => string | null
  },
): Promise<{
  carried: Map<FixedAssetNotePost, CarriedOpening>
  warnings: string[]
  errors: string[]
  translatedPosts: FixedAssetNotePost[]
}> {
  const splitOff = new Set<string>([K2_KONCESSIONER, K2_KONCESSIONER_SPLIT_POST])
  const years: EarlierYearRows[] = await Promise.all(
    input.earlier.map(async ({ period, rows }): Promise<EarlierYearRows> => {
      const koncessioner = rows[K2_KONCESSIONER]
      const translated = Boolean(koncessioner?.['cost.omrakningsdifferenser'] || koncessioner?.['depreciation.omrakningsdifferenser'])
      const revalued = Object.values(rows).some((stated) => Object.keys(stated ?? {}).some(isFixedAssetRevaluationRow))
      if (!translated && !revalued && rows[K2_KONCESSIONER_SPLIT_POST] === undefined) return { rows }
      const { framework } = await getFiscalPeriodFramework(supabase, companyId, period.id)
      if (framework !== 'k2') return { rows }
      const koncessionerAssetPosts = new Set(
        input.assets
          .filter((asset) => asset.acquisition_date <= period.period_end && (!asset.disposed_at || asset.disposed_at >= period.period_start))
          .map((asset) => input.postOfAccount(asset.bas_asset_account))
          .filter((post): post is string => post !== null && splitOff.has(post)),
      )
      return { rows, k2: { koncessionerAssetPosts } }
    }),
  )
  const split = k2KoncessionerSplit(input.statedRows, years)
  const { carried, unplaced, fromK2 } = carriedIntoK3Year(years, split)
  const labelOf = (post: FixedAssetNotePost) => k3AssetPostLabel(post) ?? post
  const what = { cost: 'anskaffningsvärden', depreciation: 'avskrivningar' } as const
  // A split row is a part of what the K2 years stated: with nothing stated,
  // it places amounts no year stated, which each post's tie to its books
  // cannot see when the two rows cancel in its value.
  const errors = k2KoncessionerSplitWithoutK2Amounts(split, fromK2).map(
    ({ row, amount }) =>
      `Anläggningsnoten: raden ${row} på posten ${labelOf(K2_KONCESSIONER_SPLIT_POST)} anger ${formatPdfKronor(amount)} kr, men inget år som redovisades enligt K2 angav omräkningsdifferenser på posten ${labelOf(K2_KONCESSIONER)}. Raden fördelar bara sådana belopp: ta bort den för året eller ange den med 0.`,
  )
  const warnings: string[] = []
  if (unplaced) {
    // One rule for every K2 year: a split row replaces the register's
    // placement of its amounts for all of them, so the warning gives the
    // whole of what the K2 years stated and what the register placed of it,
    // and names the rows still needed.
    const amountsOf = (amounts: StatedTranslation) =>
      [
        amounts.cost !== 0 ? `${what.cost} ${formatPdfKronor(amounts.cost)} kr` : null,
        amounts.depreciation !== 0 ? `${what.depreciation} ${formatPdfKronor(amounts.depreciation)} kr` : null,
      ]
        .filter(Boolean)
        .join(', ')
    const placed = [K2_KONCESSIONER_SPLIT_POST, K2_KONCESSIONER].flatMap((post) => {
      const amounts = fromK2.placed[post]
      return amounts ? [`${amountsOf(amounts)} på posten ${labelOf(post)}`] : []
    })
    const needed = (['cost', 'depreciation'] as const).filter((of) => unplaced[of] !== 0)
    const rows = needed.map((of) => `k2.${of}.omrakningsdifferenser`)
    warnings.push(
      [
        `Anläggningsnoten: de år som redovisades enligt K2 angavs omräkningsdifferenser på posten ${labelOf(K2_KONCESSIONER)}, sammanlagt ${amountsOf(fromK2.stated)}.`,
        `Enligt K3 är konto 1010-1019 en egen post, ${labelOf(K2_KONCESSIONER_SPLIT_POST)}.`,
        ...(placed.length > 0 ? [`Efter anläggningsregistret visas ${placed.join(' och ')}.`] : []),
        `För ${amountsOf(unplaced)} visar anläggningsregistret inte vilken av de två posterna beloppen hör till, och de visas på posten ${labelOf(K2_KONCESSIONER)}.`,
        `Ange den del av samtliga K2-års ${needed.map((of) => what[of]).join(' och ')} som ligger på konto 1010-1019 på posten ${labelOf(K2_KONCESSIONER_SPLIT_POST)}, med ${rows.length === 1 ? 'raden' : 'raderna'} ${rows.join(' och ')}, där ett positivt belopp betyder detsamma som på K2-årens rader. Delen kan vara större än K2-årens belopp, eller ha andra tecknet, om de andra kontona på posten ${labelOf(K2_KONCESSIONER)} gick åt andra hållet.`,
        `${rows.length === 1 ? 'Raden' : 'Var och en av raderna'} ersätter placeringen efter anläggningsregistret för alla K2-år och ska därför innehålla hela den delen, även det som anläggningsregistret redan placerat.`,
      ].join(' '),
    )
  }
  const translatedPosts = fromK2.years > 0 ? [K2_KONCESSIONER_SPLIT_POST, K2_KONCESSIONER] : []
  return { carried, warnings, errors, translatedPosts }
}

const GROSS_PART_LABEL: Record<FixedAssetGrossOpeningDifference['part'], string> = {
  cost: 'anskaffningsvärden',
  depreciation: 'avskrivningar',
  impairment: 'nedskrivningar',
  contra: 'av- och nedskrivningar',
}

/**
 * A K3 year's posts that the K2 years' omräkningsdifferenser on koncessioner
 * land on (carriedFromYearsBeforeK3Year), each tied to its books on value,
 * whose opening anskaffningsvärden, avskrivningar or nedskrivningar still
 * differ from the books (fixedAssetGrossOpeningDifferences): the split
 * between the two posts may be wrong.
 */
function k2TranslationOpeningWarnings(
  tables: readonly FixedAssetNoteTable[],
  booksAtOpening: (post: string) => GrossOpening,
): string[] {
  const labelOf = (post: FixedAssetNotePost) => k3AssetPostLabel(post) ?? post
  return tables.flatMap((table) => {
    if (table.post === null) return []
    const parts = fixedAssetGrossOpeningDifferences(table, booksAtOpening(table.post)).map(
      ({ part, note, books }) => `ingående ${GROSS_PART_LABEL[part]} ${formatPdfKronor(note)} kr mot bokförda ${formatPdfKronor(books)} kr`,
    )
    if (parts.length === 0) return []
    const listed = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} och ${parts[parts.length - 1]}`
    return [
      [
        `Anläggningsnoten för ${table.label}: ingående redovisat värde stämmer med bokföringen, men inte dess delar: ${listed}.`,
        `K2-årens omräkningsdifferenser på posten ${labelOf(K2_KONCESSIONER)} delas mellan den posten och posten ${labelOf(K2_KONCESSIONER_SPLIT_POST)} efter anläggningsregistret eller raderna k2.cost.omrakningsdifferenser och k2.depreciation.omrakningsdifferenser, och delningen kan vara fel: kontrollera raderna, eller ange dem om de saknas.`,
        'Ligger en del på ett annat slags konto i bokföringen än i noten, till exempel avskrivningar på anskaffningskontot, stämmer posten bara på redovisat värde, och då beror skillnaden inte på delningen.',
      ].join(' '),
    ]
  })
}

/**
 * The note on immateriella and materiella anläggningstillgångar (ÅRL 5 kap.
 * 8 §), K2 and K3 alike: one table per balance sheet post
 * (k2-fixed-asset-note.ts), every figure from one source: the register,
 * what the post's write-down accounts hold beyond the register, and the few
 * rows neither can tell apart as the user stated them. Depreciation figures
 * come from posted schedules, and each post ties to the books of its own
 * balance sheet post. Also the rows the ledger note on nedskrivningar keeps:
 * those of the posts without a table.
 */
async function fixedAssetTablesNote(
  supabase: SupabaseClient,
  companyId: string,
  year: {
    fiscalPeriodId: string
    periodStart: string
    periodEnd: string
    allPeriods: PeriodRow[]
    narrative: NarrativeRow | null
    /** The year's full trial balance (tbFull.rows). */
    tbFullRows: TrialBalanceRow[]
    /** The register as listAssets reads it. */
    assets: Asset[]
    /** A K3 year: the rows of an earlier K2 year are read by their accounts (carriedFromYearsBeforeK3Year). */
    underK3?: boolean
  },
  posts: {
    /** The posts whose note has the rows (K2_FIXED_ASSET_NOTE_POSTS, K3_FIXED_ASSET_NOTE_POSTS). */
    notePosts: readonly FixedAssetNotePost[]
    /** The balance sheet post of a BAS account, null when none covers it. */
    postOfAccount: (account: string) => string | null
    /** The label the balance sheet prints a post with. */
    labelOfPost: (post: string) => string
    /** Balance sheet order of the posts. */
    postOrder: readonly string[]
    /** The post as the balance sheet prints it. */
    balanceSheetPost: (post: string) => number | undefined
  },
  noteNumber: number,
): Promise<{
  note: NoteEntry | null
  /** The note holds assets of the register, not only rows of the ledger or stated ones. */
  fromRegister: boolean
  /** A table states årets uppskrivningar. */
  revaluedInYear: boolean
  /** The full trial balance less the write-down accounts of the posts with a table. */
  ledgerNoteRows: TrialBalanceRow[]
  registeredWriteDowns: ReturnType<typeof registerWriteDownsByAccount>
  /** The books hold nedskrivningar of these assets (holdsFixedAssetImpairments). */
  impairments: boolean
  errors: string[]
  warnings: string[]
}> {
  const { fiscalPeriodId, periodStart, periodEnd, allPeriods, narrative, tbFullRows, assets } = year
  const { notePosts, postOfAccount, labelOfPost, postOrder } = posts
  const errors: string[] = []
  const warnings: string[] = []
  const registeredWriteDowns = registerWriteDownsByAccount(assets, periodStart, periodEnd)
  // What each of a post's accounts holds (ledger-fixed-asset-notes.ts).
  const registerAccounts = {
    // Mark is never depreciated: the account its row names holds no avskrivningar.
    accumulated: new Set(assets.filter((asset) => asset.useful_life_months > 0).map((asset) => asset.bas_accumulated_account)),
    writeDown: new Set(registeredWriteDowns.keys()),
  }
  const yearsVouchers = (accounts: readonly string[]) =>
    loadEquityEntries(
      supabase,
      companyId,
      { id: fiscalPeriodId, name: '', period_start: periodStart, period_end: periodEnd, opening_balance_entry_id: null },
      accounts,
    )
  const rollforward = (accounts: Pick<Parameters<typeof moveInYearOpenings>[0], 'shared' | 'yearsDepreciation'> = {}) =>
    buildRollforwardAssets(
      supabase,
      companyId,
      assets,
      allPeriods,
      fiscalPeriodId,
      { rows: tbFullRows, postOfAccount, ...accounts },
      Boolean(year.underK3),
    )
  // A post whose in-year opening amounts could not be placed is reported by
  // the per-post tie-out below.
  let { assets: rollforwardAssets, inYearOpenings } = await rollforward()
  // One table per balance sheet post (the taxonomy tags the note per post),
  // every figure from one source (k2-fixed-asset-note.ts): the register,
  // what the post's write-down accounts hold beyond the register, and the
  // few rows neither can tell apart as the user stated them.
  const statedRows = normalizeFixedAssetNoteRows(narrative?.fixed_asset_note_rows, notePosts)
  // An omräkningsdifferens stated in an earlier year is still on the post's
  // accounts: the year opens with what the years before it stated. One read,
  // and none for a company's first year.
  const earlierPeriods = allPeriods
    .filter((earlier) => earlier.period_end < periodStart)
    .sort((a, b) => a.period_start.localeCompare(b.period_start))
  const statedByPeriod = earlierPeriods.length > 0 ? await listFixedAssetNoteRows(supabase, companyId, notePosts) : null
  let carried: Map<FixedAssetNotePost, CarriedOpening>
  let translatedPosts: readonly string[] = []
  if (year.underK3) {
    const k3 = await carriedFromYearsBeforeK3Year(supabase, companyId, {
      earlier: earlierPeriods.flatMap((earlier) => {
        const rows = statedByPeriod?.get(earlier.id)
        return rows ? [{ period: earlier, rows }] : []
      }),
      statedRows,
      assets,
      postOfAccount,
    })
    carried = k3.carried
    translatedPosts = k3.translatedPosts
    warnings.push(...k3.warnings)
    errors.push(...k3.errors)
  } else {
    carried = carriedFromEarlierYears(
      earlierPeriods.flatMap((earlier) => statedByPeriod?.get(earlier.id) ?? []),
      notePosts,
    )
  }
  const tablesWith = (outsideWriteDowns: ReadonlyMap<string, WriteDownsOutsideRegister>) =>
    buildK2FixedAssetTables({
      assets: rollforwardAssets,
      periodStart,
      periodEnd,
      stated: statedRows,
      postOfAccount,
      labelOfPost,
      postOrder,
      outsideWriteDowns,
      carried,
      notePosts,
    })
  const postRowsOf = (post: string) => tbFullRows.filter((row) => postOfAccount(row.account_number) === post)
  const onBooks = (post: string, at: 'opening' | 'closing') =>
    postRowsOf(post).reduce(
      (sum, row) =>
        sum + (at === 'opening'
          ? (row.opening_debit || 0) - (row.opening_credit || 0)
          : (row.closing_debit || 0) - (row.closing_credit || 0)),
      0,
    )
  // A write-down account that can hold avskrivningar too may hold what the
  // table has already. A post that ties with all of it read as nedskrivningar
  // is left so; in the others the year's verifikat, and then the table, say
  // what is avskrivningar (one read, and only then).
  const named = depreciationAccountsOf(tbFullRows, registerAccounts.accumulated)
  const { untiedPosts } = fixedAssetPostTieOut(
    named.shared.size > 0 ? tablesWith(writeDownsOutsideRegisterByPost(tbFullRows, registeredWriteDowns, postOfAccount)) : [],
    new Set(),
    { opening: (post) => onBooks(post, 'opening'), closing: (post) => onBooks(post, 'closing') },
  )
  const shared = new Set([...named.shared].filter((account) => untiedPosts.has(postOfAccount(account) ?? '')))
  const depreciationAccounts = { own: named.own, shared }
  const yearsDepreciation = shared.size > 0 ? bookedDepreciation(await yearsVouchers([...named.own, ...shared]), depreciationAccounts) : new Map()
  if (shared.size > 0 && inYearOpenings.length > 0) {
    const placed = await rollforward({ shared, yearsDepreciation })
    rollforwardAssets = placed.assets
    inYearOpenings = placed.inYearOpenings
  }
  const writeDownRows = withoutSharedDepreciation(tbFullRows, depreciationAccounts, {
    yearsDepreciation,
    note: depreciationByPost(tablesWith(new Map())),
    registered: registeredWriteDowns,
    postOfAccount,
  })
  let outsideWriteDowns = writeDownsOutsideRegisterByPost(writeDownRows, registeredWriteDowns, postOfAccount)
  // Write-down accounts that were both credited and debited beyond the
  // register may hold a movement between two accounts of the post, or a
  // verifikat with its storno: neither is a nedskrivning or an återföring.
  // The year's verifikat on those accounts say which (one read, and only then).
  const bothWays = [...outsideWriteDowns.values()].filter(hasBothWriteDownMovements)
  if (bothWays.length > 0) {
    const vouchers = await yearsVouchers(bothWays.flatMap((sum) => sum.accounts))
    outsideWriteDowns = withoutInternalMovements(
      outsideWriteDowns,
      vouchers.map((voucher) => withoutDepreciation(voucher, depreciationAccounts)),
    )
  }
  const fixedAssetTables = tablesWith(outsideWriteDowns)
  // A stated nedskrivning row must be booked on the post's write-down accounts.
  errors.push(...statedWriteDownIssues(statedRows, outsideWriteDowns, labelOfPost, notePosts))
  // One source per nedskrivning: a post with a table shows all of its own
  // there; the write-down accounts of the other posts go in the ledger
  // note (a write-down booked by hand is disclosed, never twice).
  const inTables = new Set(
    fixedAssetTables.flatMap((table) => (table.post ? (outsideWriteDowns.get(table.post)?.accounts ?? []) : [])),
  )
  const ledgerNoteRows = writeDownRows.filter((row) => !inTables.has(row.account_number))
  const labelOfTable = (account: string) => fixedAssetTables.find((table) => table.post !== null && table.post === postOfAccount(account))?.label
  warnings.push(
    ...sharedAccountWarnings(shared, tbFullRows, writeDownRows, labelOfTable),
    ...combinedAccountsInLedgerNoteWarnings(
      ledgerNoteRows.filter((row) => labelOfTable(row.account_number) === undefined),
      registeredWriteDowns,
    ),
  )
  let note: NoteEntry | null = null
  if (fixedAssetTables.length > 0) {
    // Each post against the books of its own balance sheet post, at the end
    // of the year and at its start, then the note as a whole as before. One
    // message per cause: the whole is not reported on top of a post with
    // stated rows that closes wrong, and a post the register alone fills is
    // named for its closing only when the whole ties (the posts then offset
    // each other). An opening balance the books did not hold is a finding of
    // its own and is always reported.
    // What the ledger note discloses for a post (net debit), when its
    // write-downs beyond the register could not go in the table.
    const inLedgerNote = (post: string, at: 'opening' | 'closing') =>
      tangibleImpairmentBalance(
        ledgerNoteRows.filter((row) => postOfAccount(row.account_number) === post),
        registeredWriteDowns,
        at,
      )
    const booked = (at: 'opening' | 'closing') => (post: string) => roundOre(onBooks(post, at) - inLedgerNote(post, at))
    // A post whose figures a user stated, this year or in one before it.
    const statedPosts = new Set<string>([...postsWithStatedRows(statedRows), ...carried.keys()])
    const perPost = fixedAssetPostTieOut(fixedAssetTables, statedPosts, {
      opening: booked('opening'),
      closing: booked('closing'),
    })
    errors.push(...perPost.errors)
    // A stated omräkningsdifferens must be booked on the post's anskaffnings-
    // or avskrivningskonton. The tie of the post's value cannot see two rows
    // that cancel, so the posts that tie are checked block by block.
    const tiedTables = fixedAssetTables.filter((table) => table.post === null || !perPost.untiedPosts.has(table.post))
    const grossMovements = grossMovementsByPost(tbFullRows, postOfAccount, registerAccounts)
    warnings.push(...understatedRevaluationNotices(tiedTables, statedRows, grossMovements))
    errors.push(
      ...statedTranslationIssues(
        tiedTables,
        statedRows,
        grossMovements,
        notePosts,
      ),
      // Nor two uppskrivning rows that cancel (K3).
      ...statedRevaluationIssues(
        tiedTables,
        statedRows,
        costDebitsByPost(tbFullRows, postOfAccount, registerAccounts),
      ),
    )
    if (!perPost.closingBlocked) {
      const tieOut = rollforwardTieOut(
        fixedAssetNoteCarryingTotal(fixedAssetTables),
        tbFullRows,
        holdsWriteDowns(rollforwardAssets),
        tangibleImpairmentBalance(ledgerNoteRows, registeredWriteDowns),
      )
      if (tieOut) (tieOut.blocking ? errors : warnings).push(tieOut.message)
      else warnings.push(...perPost.closingWarnings)
    }
    warnings.push(...perPost.openingWarnings)
    // K3: a post with opening amounts dated inside the year can tie at both
    // ends while its anskaffningsvärden and avskrivningar differ from the
    // books by the same amount, which the post's value cannot show; the K3
    // report names such a post, as it did before its note was per post. A
    // post that does not tie is reported above, once.
    if (year.underK3) {
      warnings.push(
        ...inYearOpeningWarnings(
          inYearOpenings.filter((outcome) => !perPost.untiedPosts.has(outcome.post)),
          labelOfPost,
        ),
      )
      // The K2 years' omräkningsdifferenser on koncessioner, split between
      // two posts, can be split wrong by amounts that cancel in each post's
      // value: the parts of a post that ties say so. A warning, not a block:
      // books that hold avskrivningar on the anskaffningskonto tie on value only.
      const checked = fixedAssetTables.filter(
        (table) => table.post !== null && translatedPosts.includes(table.post) && !perPost.untiedPosts.has(table.post),
      )
      if (checked.length > 0) {
        const grossOpenings = grossOpeningsByPost(tbFullRows, postOfAccount, registerAccounts)
        warnings.push(
          ...k2TranslationOpeningWarnings(checked, (post) => {
            const books = grossOpenings.get(post) ?? { cost: 0, depreciation: 0, impairment: 0, contra: 0 }
            // Less what the ledger note discloses, as for the post's value (a net debit).
            const ledgerNote = inLedgerNote(post, 'opening')
            return {
              ...books,
              impairment: books.impairment === null ? null : roundOre(books.impairment + ledgerNote),
              contra: roundOre(books.contra + ledgerNote),
            }
          }),
        )
      }
    }
    // A debit on the write-down accounts beyond the register prints as an
    // återföring unless a stated row says it left with an asset: say so.
    warnings.push(...unstatedWriteDownReleases(fixedAssetTables, statedRows, outsideWriteDowns, notePosts))
    // Checked against the books above; a table that ties to its post's
    // accounts prints the balance sheet's own figure for the post, so the
    // note and the balance sheet show one number.
    const tables = alignCarryingWithBalanceSheet(
      fixedAssetTables,
      (post) => (postRowsOf(post).length > 0 ? roundOre(onBooks(post, 'closing')) : undefined),
      posts.balanceSheetPost,
    )
    note = {
      number: noteNumber,
      title: 'Anläggningstillgångar',
      body: fixedAssetNoteBody(tables),
      fixedAssets: tables,
    }
  }
  const fromRegister = note !== null && buildRollforward(rollforwardAssets, periodStart, periodEnd).length > 0
  const revaluedInYear = fixedAssetTables.some((table) =>
    table.blocks.some((block) => block.rows.some((row) => row.key === 'revaluation.arets')),
  )
  const impairments = holdsFixedAssetImpairments(writeDownRows, registeredWriteDowns)
  return { note, fromRegister, revaluedInYear, ledgerNoteRows, registeredWriteDowns, impairments, errors, warnings }
}

/** The first day of each year in the books up to the one that starts on the day given, in order. */
const yearStartsUpTo = (periods: readonly PeriodRow[], periodStart: string) => {
  const starts = periods.map((period) => period.period_start).filter((start) => start <= periodStart).sort()
  return starts.length > 0 ? starts : [periodStart]
}

/**
 * The note on finansiella anläggningstillgångar (ÅRL 5 kap. 8 §), K2 and K3
 * alike, from the ledger (ledger-fixed-asset-notes.ts). The holdings'
 * verifikat of every year in the books tell a nedskrivning on their own
 * accounts (holding-write-downs.ts), and under K3 an uppskrivning
 * (financial-asset-revaluations.ts), from an anskaffningsvärde.
 */
async function financialFixedAssetsNote(
  supabase: SupabaseClient,
  companyId: string,
  year: {
    fiscalPeriodId: string
    periodStart: string
    periodEnd: string
    tbFullRows: TrialBalanceRow[]
    underK3: boolean
    /** The balance sheet posts as the document prints them. */
    balanceSheet: K2MappingResult['br'] | null
    /** The first day of each year in the books up to this one, in order. */
    yearStarts: readonly string[]
    /** K3: the uppskrivningar the tables of the immateriella and materiella anläggningstillgångar open on. */
    revaluationsStated?: number
  },
  noteNumber: number,
): Promise<{ note: NoteEntry | null; revaluedInYear: boolean; shareImpairments: boolean; warnings: string[] }> {
  if (!holdsFinancialFixedAssets(year.tbFullRows, year.underK3)) return { note: null, revaluedInYear: false, shareImpairments: false, warnings: [] }
  const { yearStarts } = year
  const [chart, history] = await Promise.all([
    fetchTrialBalanceChart(supabase, companyId),
    loadEquityEntries(
      supabase,
      companyId,
      { id: year.fiscalPeriodId, name: '', period_start: yearStarts[0], period_end: year.periodEnd, opening_balance_entry_id: null },
      year.underK3 ? HOLDING_REVALUATION_ACCOUNTS : FINANCIAL_ASSET_ACCOUNTS,
    ),
  ])
  const vouchers = history.filter((voucher) => voucher.entry_date >= year.periodStart)
  const revaluations = year.underK3 ? holdingRevaluations(history, yearStarts) : undefined
  const writeDowns = writeDownsOnHoldings(chart, history, yearStarts, year.underK3, revaluations)
  const note = buildFinancialFixedAssetsNote(year.tbFullRows, noteNumber, {
    underK3: year.underK3,
    vouchers,
    writeDowns,
    revaluations,
    balanceSheetPost: (post) => year.balanceSheet?.[post]?.current,
  })
  return {
    note,
    revaluedInYear: revaluations !== undefined && holdingsRevaluedInYear(year.tbFullRows, revaluations),
    shareImpairments: holdsShareImpairments(year.tbFullRows, writeDowns),
    warnings: [
      ...financialMoveWithinPostWarnings(year.tbFullRows, vouchers, year.underK3),
      ...writeDownsOnHoldingsWarnings(writeDowns),
      ...(revaluations ? holdingRevaluationWarnings(year.tbFullRows, revaluations, year.revaluationsStated ?? 0) : []),
    ],
  }
}

async function buildK2Noter(
  supabase: SupabaseClient,
  companyId: string,
  entityType: string,
  periodStart: string,
  periodEnd: string,
  narrative: NarrativeRow | null,
  tbFullRows: TrialBalanceRow[],
  fiscalPeriodId: string,
  allPeriods: PeriodRow[],
  medelantal: YearMedelantal,
  /** BFNAR 2012:4 punkt 3: the stated reasons when the year switched from K3 to K2. */
  frameworkSwitchReason: string | null = null,
  registerTexts: RegisterDisclosureTexts | null = null,
  /** The balance sheet posts as the document prints them (the mapping's br): the notes repeat them. */
  balanceSheet: K2MappingResult['br'] | null = null,
  /** The balansräkning prints posts under the rubrik Långfristiga skulder (longTermDebtNote). */
  longTermDebtPrinted = true,
): Promise<{ notes: NoteEntry[]; warnings: string[]; errors: string[]; shareCapital: ShareCapital | null }> {
  const notes: NoteEntry[] = []
  const warnings: string[] = []
  const errors: string[] = []
  let shareCapital: ShareCapital | null = null
  // Note 1: framework. Only claim K2 explicitly when we know the company is
  // an AB and using K2: otherwise emit a generic principles note so the
  // ÅR doesn't falsely assert a framework the company isn't on.
  // Every form that prepares an årsredovisning here (aktiebolag, ekonomisk
  // förening) is on K2 in this builder; an unknown or other form gets the
  // generic wording so the note never asserts a framework it is not on.
  const preparesAnnualReport = isEntityType(entityType) && preparesArsredovisning(entityType)
  const isAbK2 = isEntityType(entityType) && keepsShareRegister(entityType)
  const principles = preparesAnnualReport
    ? 'Årsredovisningen är upprättad i enlighet med Årsredovisningslagen och Bokföringsnämndens allmänna råd BFNAR 2016:10 Årsredovisning i mindre företag (K2).'
    : 'Årsredovisningen är upprättad i enlighet med Årsredovisningslagen och Bokföringsnämndens allmänna råd.'
  notes.push({
    number: 1,
    title: 'Redovisnings- och värderingsprinciper',
    // A switch of K-regelverk is a change of accounting principle, and a
    // company that left K3 for K2 states its reasons in a note (BFNAR 2012:4
    // punkt 3). It sits in the principles note, the note the iXBRL document
    // tags as RedovisningsVarderingsprinciper; without a switch the body is
    // unchanged.
    body: frameworkSwitchReason?.trim()
      ? `${principles}\n\nByte av regelverk: Från och med detta räkenskapsår tillämpar företaget BFNAR 2016:10 (K2) i stället för BFNAR 2012:1 (K3). Skälen för bytet: ${frameworkSwitchReason.trim()}`
      : principles,
  })

  // Note: aktiekapital. K2 punkt 18.x requires AB to disclose share-capital
  // structure. Read from company_settings when present; surface a warning
  // when missing so the user knows to fill it in. We also surface the
  // warning when entityType is 'unknown' since the company may in fact be
  // an AB the user just hasn't configured yet: staying silent would let
  // them download an incomplete K2 ÅR without realising.
  const maybeAb = isAbK2 || entityType === 'unknown'

  // The two reads feeding the notes below (aktiekapital settings, asset
  // register) are independent, so they share one parallel round trip instead
  // of two sequential ones. Note bodies, push order, and numbering
  // (notes.length + 1) are unchanged.
  const [settingsResult, assets] = await Promise.all([
    maybeAb
      ? supabase
          .from('company_settings')
          .select('aktiekapital, antal_aktier')
          .eq('company_id', companyId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    listAssets(supabase, companyId),
  ])

  // A failed read is not "no share capital on file".
  if (settingsResult.error) throw dbError(settingsResult.error)

  if (maybeAb) {
    type AktiekapitalShape = { aktiekapital?: number | null; antal_aktier?: number | null }
    const ak = (settingsResult.data ?? null) as AktiekapitalShape | null
    const aktiekapital = ak?.aktiekapital ?? null
    const antalAktier = ak?.antal_aktier ?? null
    // Kvotvärde is defined (ABL 1 kap 6 §) as aktiekapital / antal aktier;
    // deriving it here keeps the filed note internally consistent. The note
    // is voluntary for a mindre företag; ÅRL 5 kap. 34 § requires the number
    // of shares and the kvotvärde of a större företag, so a partial pair is
    // treated as missing (warn, no note).
    if (aktiekapital && antalAktier) {
      const kvotvarde = roundOre(aktiekapital / antalAktier)
      shareCapital = { aktiekapital, antalAktier }
      notes.push({
        number: notes.length + 1,
        title: 'Aktiekapital',
        body: [
          `Aktiekapital: ${aktiekapital.toLocaleString('sv-SE', { maximumFractionDigits: 0 })} kr.`,
          `Antal aktier: ${antalAktier.toLocaleString('sv-SE')}.`,
          `Kvotvärde per aktie: ${kvotvarde.toLocaleString('sv-SE')} kr.`,
        ].join(' '),
      })
    } else {
      // Don't write a "saknas: komplettera" placeholder into the PDF body:
      // that text would land in the Bolagsverket-filed document as a user-
      // facing error string. Omit the note and surface a warning so the UI
      // can flag it pre-download.
      warnings.push(SHARE_CAPITAL_NOTE_OMITTED_WARNING)
    }
  }

  // Avskrivningstider: derive from asset register (supplementary
  // disclosure; the statutory ÅRL 5:8 § roll-forward follows below). Per
  // balance sheet post, so the iXBRL document can tag each row as its post's
  // table of avskrivningsprinciper.
  // The register as it stood on the balance sheet date: an asset bought after
  // it is not in this year's report, and one sold after it still was.
  const heldAtYearEnd = assets
    .filter((asset) => asset.acquisition_date <= periodEnd)
    .map((asset) => (asset.disposed_at && asset.disposed_at > periodEnd ? { ...asset, disposed_at: null } : asset))
  const depreciationPeriods = depreciationPrinciples(heldAtYearEnd, {
    postOfAccount: (account) => k2BrPostForAccount(account, k2LegalFormOf(entityType)),
    labelOfPost: (post) => k2AssetPostLabel(post) ?? post,
  })
  const depreciationLines = depreciationPrincipleLines(depreciationPeriods)
  if (depreciationLines.length > 0) {
    notes.push({
      number: notes.length + 1,
      title: 'Avskrivningar',
      body: depreciationLines.join('\n'),
      ...(depreciationPeriods.rows.length > 0 ? { depreciationPrinciples: depreciationPeriods.rows } : {}),
    })
  }

  // Anläggningstillgångar roll-forward (ÅRL 5:8 §): one table per balance
  // sheet post, tied to the balansräkning post by post (fixedAssetTablesNote).
  // Hard ÅR requirement for any company with assets on the books.
  const legalForm = k2LegalFormOf(entityType)
  const fixedAssetNote = await fixedAssetTablesNote(
    supabase,
    companyId,
    { fiscalPeriodId, periodStart, periodEnd, allPeriods, narrative, tbFullRows, assets },
    {
      notePosts: K2_FIXED_ASSET_NOTE_POSTS,
      postOfAccount: (account) => k2BrPostForAccount(account, legalForm),
      labelOfPost: (post) => k2AssetPostLabel(post) ?? post,
      postOrder: K2_BR_MAPPINGS.map((mapping) => mapping.concept),
      balanceSheetPost: (post) => balanceSheet?.[post]?.current,
    },
    notes.length + 1,
  )
  errors.push(...fixedAssetNote.errors)
  warnings.push(...fixedAssetNote.warnings)
  if (fixedAssetNote.note) notes.push(fixedAssetNote.note)
  const impairmentNote = buildTangibleImpairmentNote(
    fixedAssetNote.ledgerNoteRows,
    notes.length + 1,
    fixedAssetNote.registeredWriteDowns,
    (account) => k2BrPostForAccount(account, legalForm),
  )
  if (impairmentNote) notes.push(impairmentNote)
  // The finansiella anläggningstillgångar, which the register never reaches:
  // ÅRL 5 kap. 8 § and BFNAR 2016:10 punkt 18.10 ask every post for its note.
  const financialNote = await financialFixedAssetsNote(
    supabase,
    companyId,
    { fiscalPeriodId, periodStart, periodEnd, tbFullRows, underK3: false, balanceSheet, yearStarts: yearStartsUpTo(allPeriods, periodStart) },
    notes.length + 1,
  )
  warnings.push(...financialNote.warnings)
  if (financialNote.note) notes.push(financialNote.note)

  const averageEmployees = medelantalNote(medelantal, entityType)
  if (averageEmployees) notes.push({ number: notes.length + 1, ...averageEmployees })

  // Långfristiga skulder förfallande efter mer än fem år (ÅRL 5:13 §).
  // Disclosed amount lives on arsredovisning_narratives as a manual entry;
  // loan-maturity data isn't tagged in journal lines so we can't derive it.
  const longTermDebt = longTermDebtNote(narrative?.long_term_debt_over_five_years ?? null, longTermDebtPrinted)
  if (longTermDebt) notes.push({ number: notes.length + 1, ...longTermDebt })

  // Ställda säkerheter (ÅRL 5:14 §) and eventualförpliktelser (ÅRL 5:15 §),
  // a note each. The register in Avtal och åtaganden writes them; the manual
  // text on arsredovisning_narratives overrides (register-disclosures.ts).
  // Neither says anything: no note. Both paragraphs ask only the company that
  // has them, and K2 needs no note with nothing to state (BFN:s vägledning
  // K2, the comment to punkt 18.1). The question stays open until it is
  // answered (completeness.ts), so a note left out is a stated Nej.
  const disclosed = effectiveDisclosureTexts(narrative, registerTexts)
  if (disclosed.securities_pledged) {
    notes.push({ number: notes.length + 1, title: 'Ställda säkerheter', body: disclosed.securities_pledged })
  }
  if (disclosed.contingent_liabilities) {
    notes.push({ number: notes.length + 1, title: 'Eventualförpliktelser', body: disclosed.contingent_liabilities })
  }

  // Lån till ledande befattningshavare (ÅRL 5 kap. 18 §), which 5 kap. 1 §
  // puts on a mindre företag too. The statement is stored under the
  // disclosure matrix's id, the answer the K3 document reads, so a K2 year
  // states it the same way. Not stated, or stated not to apply: no note.
  const managementLoans = managementLoansNote(narrative)
  if (managementLoans.note) notes.push({ number: notes.length + 1, ...managementLoans.note })
  if (managementLoans.error) errors.push(managementLoans.error)

  // Koncernförhållanden (BFNAR 2016:10 kap. 19). Emitted only when a parent
  // company is configured or registered: companies without one skip it.
  const parentName = disclosed.parent_company_name
  if (parentName) {
    const parts: string[] = [`Moderföretag: ${parentName}.`]
    if (disclosed.parent_company_org_number)
      parts.push(`Organisationsnummer: ${disclosed.parent_company_org_number}.`)
    if (disclosed.parent_company_city)
      parts.push(`Säte: ${disclosed.parent_company_city}.`)
    notes.push({
      number: notes.length + 1,
      title: 'Koncernförhållanden',
      body: parts.join(' '),
    })
  }

  return { notes, warnings, errors, shareCapital }
}

/**
 * The note on långfristiga skulder (ÅRL 5 kap. 13 §): how much of the posts
 * under the rubrik Långfristiga skulder falls due for payment later than
 * five years after the balansdag, K2 and K3 alike. The disclosure is about
 * those posts, so a balansräkning that prints none (no amount in either
 * year, printedLongTermDebtPosts) has no such note, unless an amount is
 * stated. The amount is the company's own (arsredovisning_narratives): the
 * books do not hold loan maturities.
 */
export function longTermDebtNote(
  amountOverFiveYears: number | null,
  postsPrinted: boolean,
): Pick<NoteEntry, 'title' | 'body'> | null {
  const stated = amountOverFiveYears !== null && amountOverFiveYears > 0
  if (!stated && !postsPrinted) return null
  return {
    title: 'Långfristiga skulder',
    body: stated
      ? `Av långfristiga skulder förfaller ${amountOverFiveYears.toLocaleString('sv-SE')} kr till betalning senare än fem år efter balansdagen.`
      : 'Inga skulder förfaller till betalning senare än fem år efter balansdagen.',
  }
}

const MANAGEMENT_LOANS_REQUIREMENT = 'not.lan_ledande'

/**
 * The K2 note on lån till ledande befattningshavare from the year's stated
 * answer. The title is the disclosure matrix's, so K2 and K3 print the same
 * heading; the body is the text the company stated. A year that says it
 * applies but states no text cannot be filed without the note, so it is an
 * error, as the K3 matrix makes it.
 */
function managementLoansNote(
  narrative: { disclosure_answers?: unknown } | null | undefined,
): { note: { title: string; body: string } | null; error: string | null } {
  const answer = normalizeDisclosureAnswers(narrative?.disclosure_answers)[MANAGEMENT_LOANS_REQUIREMENT]
  if (answer?.applies !== true) return { note: null, error: null }
  const requirement = DISCLOSURE_REQUIREMENTS.find((r) => r.id === MANAGEMENT_LOANS_REQUIREMENT)
  if (!requirement) throw new Error(`Unknown disclosure requirement ${MANAGEMENT_LOANS_REQUIREMENT}`)
  const body = answer.text?.trim()
  if (!body) {
    return {
      note: null,
      error: `${requirement.title}: noten saknar text. ${requirement.textLabel ?? ''} (ÅRL 5 kap. 18 §)`.replace(/ {2,}/g, ' '),
    }
  }
  return { note: { title: requirement.title, body }, error: null }
}

/**
 * Build the K3 note set (BFNAR 2012:1). Differs from K2 in:
 *   - Verbose redovisningsprinciper covering all K3 measurement principles
 *   - The Avskrivningar note gives a component asset's useful lives per
 *     component (K3 17.4), and the anläggningstillgångar note has
 *     balanserade utgifter för utvecklingsarbeten as a post of its own
 *   - Standard K3 placeholders for händelser efter balansdagen +
 *     eventualförpliktelser
 *
 * The aktiekapital note is shared with K2 logic: K3 punkt 18.x also
 * mandates the share-capital disclosure for AB.
 *
 * tbFullRows MUST be the FULL current-period trial balance (tbFull.rows:
 * opening balances included, year-end closing entries NOT excluded): the
 * notes read balances at the balansdag from these rows.
 */
async function buildK3Noter(
  supabase: SupabaseClient,
  companyId: string,
  entityType: string,
  periodStartIso: string,
  periodEndIso: string,
  narrative: NarrativeRow | null,
  tbFullRows: TrialBalanceRow[],
  fiscalPeriodId: string,
  allPeriods: PeriodRow[],
  registerNotes: RegisterNotes | null,
  medelantal: YearMedelantal,
  /** The K3 balance sheet posts as the document prints them (the K3 presentation's br): the notes repeat them. */
  balanceSheet: K2MappingResult['br'] | null = null,
  /** The balansräkning prints posts under the rubrik Långfristiga skulder (longTermDebtNote). */
  longTermDebtPrinted = true,
): Promise<{
  notes: NoteEntry[]
  warnings: string[]
  errors: string[]
  assets: Asset[]
  fixedAssetNoteFromRegister: boolean
  /** The books hold nedskrivningar of immateriella or materiella anläggningstillgångar. */
  fixedAssetImpairments: boolean
  /** The books hold nedskrivningar of andelar i dotter-, intresse- or gemensamt styrda företag. */
  shareImpairments: boolean
  revaluedInYear: boolean
  shareCapital: ShareCapital | null
  /** The register's capitalised finansiella leasingavtal per post, for the disclosure matrix; null when it holds none. */
  financeLeases: FinanceLeaseFact | null
  /** The leased assets in the books and the register, for the matrix's principle on leasing. */
  leasedAssets: LeasedAssetsFact
  /** The pågående arbeten register's year the notes give (contractRevenueNotes); null when none, for the matrix's principle on them. */
  contractRevenueYear: ContractRevenueYearFigures | null
}> {
  const notes: NoteEntry[] = []
  const warnings: string[] = []
  const errors: string[] = []
  let shareCapital: ShareCapital | null = null

  const isAb = isEntityType(entityType) && keepsShareRegister(entityType)
  const maybeAb = isAb || entityType === 'unknown'

  // The reads feeding the notes below (asset register, aktiekapital
  // settings, the registers of finansiella leasingavtal and of pågående
  // arbeten) are independent, so they share one parallel round trip. Note
  // bodies, push order, and numbering (notes.length + 1) are unchanged.
  const [assetsResult, settingsResult, financeLeases, contractRevenue] = await Promise.all([
    listAssets(supabase, companyId),
    maybeAb
      ? supabase
          .from('company_settings')
          .select('aktiekapital, antal_aktier')
          .eq('company_id', companyId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    capitalisedFinanceLeasesOfYear(supabase, companyId, { id: fiscalPeriodId, start: periodStartIso, end: periodEndIso }, tbFullRows),
    contractRevenueOfYear(supabase, companyId, { id: fiscalPeriodId, end: periodEndIso }),
  ])

  // A failed read is not "no share capital on file".
  if (settingsResult.error) throw dbError(settingsResult.error)

  // 1. Redovisningsprinciper. The paragraph on komponentavskrivning is there
  // only when an asset is depreciated per component (K3 17.4) in the year,
  // read as the Avskrivningar note below reads the register.
  const assets = assetsResult as Asset[]
  const hasComponents = depreciatesPerComponent(assets, periodStartIso, periodEndIso)
  // The principle on leasing is the disclosure matrix's
  // (disclosures/k3-leasing.ts): the leased assets in the books and the
  // register's capitalised leases decide it, or the company's answer.
  // The K3 balance sheet post an account is presented in: the principles'
  // finansiella instrument and the Avskrivningar note below read the same.
  const legalForm = k2LegalFormOf(entityType)
  const postOfAccount = (account: string) => k3BrPostForAccount(account, legalForm)
  notes.push(
    buildK3RedovisningsPrinciper({
      hasComponents,
      holdsLand: assets.some((a) => !a.disposed_at && a.category === 'land'),
      financialInstruments: financialInstrumentHoldings(tbFullRows, {
        postOfAccount,
        post: (concept) => balanceSheet?.[concept],
      }),
    }),
  )

  // 2. Aktiekapital (shared with K2 logic: K3 punkt 18.x mandates the same
  // disclosure for AB).
  if (maybeAb) {
    type AktiekapitalShape = {
      aktiekapital?: number | null
      antal_aktier?: number | null
    }
    const ak = (settingsResult.data ?? null) as AktiekapitalShape | null
    const aktiekapital = ak?.aktiekapital ?? null
    const antalAktier = ak?.antal_aktier ?? null
    // Kvotvärde is defined (ABL 1 kap 6 §) as aktiekapital / antal aktier;
    // deriving it here keeps the filed note internally consistent. The note
    // is voluntary for a mindre företag; ÅRL 5 kap. 34 § requires the number
    // of shares and the kvotvärde of a större företag, so a partial pair is
    // treated as missing (warn, no note). The figures go with the report as
    // under K2, so the iXBRL document tags the note's amount.
    if (aktiekapital && antalAktier) {
      const kvotvarde = roundOre(aktiekapital / antalAktier)
      shareCapital = { aktiekapital, antalAktier }
      notes.push({
        number: notes.length + 1,
        title: 'Aktiekapital',
        body: [
          `Aktiekapital: ${aktiekapital.toLocaleString('sv-SE', { maximumFractionDigits: 0 })} kr.`,
          `Antal aktier: ${antalAktier.toLocaleString('sv-SE')}.`,
          `Kvotvärde per aktie: ${kvotvarde.toLocaleString('sv-SE')} kr.`,
        ].join(' '),
      })
    } else if (isAb) {
      warnings.push(SHARE_CAPITAL_NOTE_OMITTED_WARNING)
    }
  }

  // 3. Avskrivningar (ÅRL 5 kap. 8 § andra stycket; K3 17.23 and 18.28:
  // the method and the nyttjandeperiod applied), per K3 balance sheet post,
  // immateriella included: each row a tuple of its post's table of
  // avskrivningsprinciper in the iXBRL document (depreciation-principles.ts).
  // A component asset gives its components' useful lives (K3 17.4, 17.13).
  const labelOfPost = (post: string) => k3AssetPostLabel(post) ?? k2AssetPostLabel(post) ?? post
  // A life that is not whole years prints in months: a component can be
  // depreciated over a few months (k3-components.ts).
  const depreciationPeriods = depreciationPrinciples(
    depreciationPrincipleAssets(assets, periodStartIso, periodEndIso),
    { postOfAccount, labelOfPost },
    'years-or-months',
  )
  const depreciationLines = depreciationPrincipleLines(depreciationPeriods)
  if (depreciationLines.length > 0) {
    notes.push({
      number: notes.length + 1,
      title: 'Avskrivningar',
      body: depreciationLines.join('\n'),
      ...(depreciationPeriods.rows.length > 0 ? { depreciationPrinciples: depreciationPeriods.rows } : {}),
    })
  }

  // 3b. Anläggningstillgångar (ÅRL 5 kap. 8 §): one table per K3 balance
  // sheet post in K3's order, 1010-1019 as balanserade utgifter för
  // utvecklingsarbeten, each with the post's nedskrivningar and tied to the
  // post's books (fixedAssetTablesNote, as K2).
  const fixedAssetNote = await fixedAssetTablesNote(
    supabase,
    companyId,
    {
      fiscalPeriodId,
      periodStart: periodStartIso,
      periodEnd: periodEndIso,
      allPeriods,
      narrative,
      tbFullRows,
      assets,
      underK3: true,
    },
    {
      notePosts: K3_FIXED_ASSET_NOTE_POSTS,
      postOfAccount,
      labelOfPost,
      postOrder: statementConcepts(K3_BALANSRAKNING_TILLGANGAR),
      balanceSheetPost: (post) => balanceSheet?.[post]?.current,
    },
    notes.length + 1,
  )
  errors.push(...fixedAssetNote.errors)
  warnings.push(...fixedAssetNote.warnings)
  if (fixedAssetNote.note) notes.push(fixedAssetNote.note)
  // ÅRL 5 kap. 8 §: nedskrivningar booked outside the register on a post
  // without a table, and the finansiella anläggningstillgångar the register
  // never reaches, from the ledger (ledger-fixed-asset-notes.ts).
  const impairmentNote = buildTangibleImpairmentNote(
    fixedAssetNote.ledgerNoteRows,
    notes.length + 1,
    fixedAssetNote.registeredWriteDowns,
    postOfAccount,
  )
  if (impairmentNote) notes.push(impairmentNote)
  const financialNote = await financialFixedAssetsNote(
    supabase,
    companyId,
    {
      fiscalPeriodId,
      periodStart: periodStartIso,
      periodEnd: periodEndIso,
      tbFullRows,
      underK3: true,
      balanceSheet,
      yearStarts: yearStartsUpTo(allPeriods, periodStartIso),
      revaluationsStated: sumOre(
        (fixedAssetNote.note?.fixedAssets ?? []).flatMap((table) =>
          table.blocks.filter((block) => block.key === 'revaluation').flatMap((block) => block.rows.filter((row) => row.kind === 'opening').map((row) => row.amount)),
        ),
      ),
    },
    notes.length + 1,
  )
  warnings.push(...financialNote.warnings)
  if (financialNote.note) notes.push(financialNote.note)

  // 3c. Pågående arbeten under successiv vinstavräkning: the gross amounts
  // netted per uppdrag on 1620 and 2450 (ÅRL 5 kap. 5 §, K3 23.27), from the
  // register's year, tied to the posts' books (k3-contract-revenue-notes.ts).
  const contractNotes = contractRevenueNotes({
    booked: contractRevenue.booked,
    current: contractRevenue.current,
    onBooks: (post) =>
      tbFullRows
        .filter((row) => postOfAccount(row.account_number) === post)
        .reduce((sum, row) => sum + (row.closing_debit || 0) - (row.closing_credit || 0), 0),
    printed: (post) => balanceSheet?.[post]?.current,
  })
  notes.push(...contractNotes.notes)
  errors.push(...contractNotes.errors)

  // 4. Uppskjuten skatt has no note: the amounts, their changes and the
  // differences behind them are disclosures of a större företag only (ÅRL
  // 5 kap. 36 §, K3 29.34-29.36; k3-deferred-tax.ts). The balance sheet
  // carries the posts and note 1 the principle.

  // 5. Medelantal anställda (ÅRL 5:20 §).
  const averageEmployees = medelantalNote(medelantal, entityType)
  if (averageEmployees) notes.push({ number: notes.length + 1, ...averageEmployees })

  // 6. Långfristiga skulder förfallande efter mer än fem år (ÅRL 5:13 §).
  const longTermDebt = longTermDebtNote(narrative?.long_term_debt_over_five_years ?? null, longTermDebtPrinted)
  if (longTermDebt) notes.push({ number: notes.length + 1, ...longTermDebt })

  // 6b. Periodiseringsfonder per year, when the ledger names each fund's year
  // (k3-specified-notes.ts).
  const taxAllocationReserves = taxAllocationReservesNote({
    rows: tbFullRows,
    periodEnd: periodEndIso,
    postOfAccount,
    printed: balanceSheet?.[TAX_ALLOCATION_RESERVES_POST]?.current,
  })
  if (taxAllocationReserves) notes.push(taxAllocationReserves)

  // 7. Eventualförpliktelser (K3 punkt 21: separate disclosure). The
  // register writes it, the manual text overrides (register-disclosures.ts).
  // What the register writes is specified per type, each amount tagged
  // (k3-specified-notes.ts); a text of the company's own stays its text.
  const disclosed = effectiveDisclosureTexts(narrative, registerNotes?.texts)
  const fromRegister = (key: 'securities_pledged' | 'contingent_liabilities') =>
    registerNotes && disclosed[key] !== null && disclosed[key] === registerNotes.texts[key] ? registerNotes.sums[key] : []
  notes.push({
    number: notes.length + 1,
    title: 'Eventualförpliktelser',
    ...specifiedNoteBody(contingentLiabilityFigures(fromRegister('contingent_liabilities')), disclosed.contingent_liabilities),
  })

  // 8. Ställda säkerheter (ÅRL 5:14 §), likewise.
  notes.push({
    number: notes.length + 1,
    title: 'Ställda säkerheter',
    ...specifiedNoteBody(pledgedSecurityFigures(fromRegister('securities_pledged')), disclosed.securities_pledged),
  })

  // 9. Koncernförhållanden (BFNAR 2012:1 kap. 8: moderföretagets namn,
  // organisationsnummer och säte). Emitted only when configured or registered.
  const parentName = disclosed.parent_company_name
  if (parentName) {
    const parts: string[] = [`Moderföretag: ${parentName}.`]
    if (disclosed.parent_company_org_number)
      parts.push(`Organisationsnummer: ${disclosed.parent_company_org_number}.`)
    if (disclosed.parent_company_city)
      parts.push(`Säte: ${disclosed.parent_company_city}.`)
    notes.push({
      number: notes.length + 1,
      title: 'Koncernförhållanden',
      body: parts.join(' '),
    })
  }

  // Väsentliga händelser efter balansdagen (ÅRL 5 kap. 22 §, K3 32.4) is a
  // disclosure the user answers: the disclosure matrix prints it
  // (disclosures/k3-mindre.ts, applied in model.ts), never a default "Inga".

  // The register's capitalised finansiella leasingavtal per post: the
  // disclosure matrix's note on them (disclosures/k3-leasing.ts) reads it.
  const financeLeaseNote = financeLeaseFact(financeLeases.leases, financeLeases.yearsBooked, {
    of: postOfAccount,
    label: labelOfPost,
    order: statementConcepts(K3_BALANSRAKNING_TILLGANGAR),
  })

  return {
    notes,
    warnings,
    errors,
    assets,
    fixedAssetImpairments: fixedAssetNote.impairments,
    shareImpairments: financialNote.shareImpairments,
    fixedAssetNoteFromRegister: fixedAssetNote.fromRegister,
    revaluedInYear: fixedAssetNote.revaluedInYear || financialNote.revaluedInYear,
    shareCapital,
    financeLeases: financeLeaseNote,
    leasedAssets: {
      capitalised: financeLeases.inYear || financeLeases.outsideRegister.length > 0,
      onBalansdag: financeLeases.leases.length > 0 || financeLeases.outsideRegister.length > 0,
      outsideRegister: financeLeases.outsideRegister,
      capitalisationChosen: financeLeases.capitalisationChosen,
    },
    contractRevenueYear: contractNotes.year,
  }
}

