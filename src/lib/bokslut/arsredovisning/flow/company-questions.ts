/**
 * What Steg 1 (Företaget) of the nine-step årsredovisning asks, read from the
 * rules the eligibility check applies (eligibility.ts): which yes-or-no facts
 * about the company the year needs, and which open question (an *-UNKNOWN
 * issue) each answer settles. Placement only: the checks, their codes and
 * what blocks a lock stay in eligibility.ts and completeness.ts.
 */
import type { AnnualReportComplianceIssue, AnnualReportEligibilityResult, AnnualReportProfile } from '../compliance-types'
import { usesNewK2Restrictions } from '../eligibility'
import type { K3PreviousYear } from '../types'

/** A yes-or-no fact about the company, as the profile stores it. */
export type CompanyFactKey =
  | 'is_public_limited_company'
  | 'is_in_liquidation'
  | 'securities_traded_on_regulated_market'
  | 'is_parent_company'
  | 'has_foreign_branch'
  | 'has_crypto_assets'
  | 'has_share_based_payments'
  | 'has_convertible_debt'
  | 'has_material_deferred_tax'

/** Everything Steg 1 answers in place. */
export type CompanyQuestionKey =
  | CompanyFactKey
  | 'parent_group_size'
  | 'prepares_consolidated_accounts'
  | 'building_revenue_share_pct'
  | 'previous_year_framework'
  | 'has_other_temporary_differences'
  | 'registered_office'

/** The open questions each answer settles, as eligibility.ts and completeness.ts raise them. */
const QUESTION_CODES: Readonly<Record<CompanyQuestionKey, readonly string[]>> = {
  is_public_limited_company: ['AR-K2-PUBLIC-UNKNOWN', 'AR-K3-PUBLIC-UNKNOWN'],
  is_in_liquidation: ['AR-SCOPE-LIQUIDATION-UNKNOWN'],
  securities_traded_on_regulated_market: ['AR-K2-LISTED-UNKNOWN', 'AR-K3-LISTED-UNKNOWN'],
  is_parent_company: ['AR-K2-PARENT-UNKNOWN', 'AR-K3-PARENT-UNKNOWN'],
  has_foreign_branch: ['AR-K2-FOREIGN-BRANCH-UNKNOWN'],
  has_crypto_assets: ['AR-K2-CRYPTO-UNKNOWN'],
  has_share_based_payments: ['AR-K2-SHARE-PAYMENT-UNKNOWN'],
  has_convertible_debt: ['AR-K2-CONVERTIBLE-UNKNOWN'],
  has_material_deferred_tax: ['AR-K2-DEFERRED-TAX-UNKNOWN'],
  parent_group_size: ['AR-K2-GROUP-SIZE-UNKNOWN', 'AR-K3-GROUP-SIZE-UNKNOWN'],
  prepares_consolidated_accounts: ['AR-K2-CONSOLIDATION-UNKNOWN', 'AR-K3-CONSOLIDATION-UNKNOWN'],
  building_revenue_share_pct: ['AR-K2-PROPERTY-UNKNOWN'],
  // The size is among the step's questions only while Accounted holds no year
  // before this one (flowIssueKind): then the first-year answer settles it.
  previous_year_framework: ['AR-K3-FIRST-YEAR-UNKNOWN', 'AR-K3-SIZE-UNKNOWN'],
  has_other_temporary_differences: ['AR-K3-TEMPORARY-DIFFERENCES-UNKNOWN'],
  registered_office: ['AR-COMPANY-REGISTERED-OFFICE'],
}

export interface CompanyQuestionsInput {
  framework: 'k2' | 'k3'
  periodStart: string
  periodEnd: string
  /** Whether BFNAR 2016:10 punkt 1.1C spares the company punkt 1.1B (eligibility.k2_relief_rule). */
  k2ReliefRule: AnnualReportEligibilityResult['k2_relief_rule']
}

export interface CompanyQuestions {
  /** The facts asked together ("Gäller något av det här?"), in the order they are listed. */
  facts: CompanyFactKey[]
  /** The share of net turnover from buildings (punkt 1.1B), a percentage. */
  buildingRevenueShare: boolean
  /** K3: the previous årsredovisning's framework and the temporary differences. */
  k3: boolean
}

/**
 * The questions the year needs. Every year asks the four facts the one-page
 * view asks; a K2 year under BFNAR 2025:2 adds the four facts that exclude
 * K2, and, when the relief rule does not spare the company, the deferred tax
 * and the buildings: eligibility.ts reads those two only then.
 */
export function companyQuestions(input: CompanyQuestionsInput): CompanyQuestions {
  const facts: CompanyFactKey[] = [
    'is_public_limited_company',
    'is_in_liquidation',
    'securities_traded_on_regulated_market',
    'is_parent_company',
  ]
  const newK2Rules = input.framework === 'k2' && usesNewK2Restrictions(input.periodStart, input.periodEnd)
  if (newK2Rules) facts.push('has_foreign_branch', 'has_crypto_assets', 'has_share_based_payments', 'has_convertible_debt')
  const outsideRelief = newK2Rules && input.k2ReliefRule !== 'eligible'
  if (outsideRelief) facts.push('has_material_deferred_tax')
  return { facts, buildingRevenueShare: outsideRelief, k3: input.framework === 'k3' }
}

/** The facts answered as one: none applies, at least one does, or not every one is answered yet. */
export type CompanyFactsAnswer = 'none' | 'some' | null

export function companyFactsAnswer(
  profile: Pick<AnnualReportProfile, CompanyFactKey>,
  facts: readonly CompanyFactKey[],
): CompanyFactsAnswer {
  const values = facts.map((key) => profile[key])
  if (values.some((value) => value === true)) return 'some'
  return values.length > 0 && values.every((value) => value === false) ? 'none' : null
}

/**
 * "Nej, inget": an explicit no to every fact asked, saved as one answer. A no
 * to moderföretag clears the group's size and koncernredovisning answers as
 * well, as every save of it does (profile-service.ts).
 */
export function noFactApplies(facts: readonly CompanyFactKey[]): Partial<Record<CompanyFactKey, boolean>> {
  return Object.fromEntries(facts.map((key) => [key, false]))
}

/**
 * The open questions Steg 1 answers in place for these questions. A question
 * routed to the step that is not among them (a K2 year's size classification
 * when a comparative figure is missing) is listed as it is.
 */
export function companyQuestionCodes(questions: CompanyQuestions): ReadonlySet<string> {
  const keys: CompanyQuestionKey[] = [
    ...questions.facts,
    'parent_group_size',
    'prepares_consolidated_accounts',
    'registered_office',
  ]
  if (questions.buildingRevenueShare) keys.push('building_revenue_share_pct')
  if (questions.k3) keys.push('previous_year_framework', 'has_other_temporary_differences')
  return new Set(keys.flatMap((key) => QUESTION_CODES[key]))
}

/**
 * Whether the first-year question still has the K3 year's size to answer
 * (AR-K3-SIZE-UNKNOWN among the step's questions, which it is only while
 * Accounted holds no year before this one). It stays open after an answer
 * other than "Ingen, första året": the previous year is then to be brought
 * into Accounted, which the question says.
 */
export function firstYearAnswersSize(questions: readonly Pick<AnnualReportComplianceIssue, 'code'>[]): boolean {
  return questions.some((issue) => issue.code === 'AR-K3-SIZE-UNKNOWN')
}

/**
 * Whether importing the previous year's SIE4 file with its verifikat is the
 * way out of a K3 year's size that Accounted holds that year for but cannot
 * read (AR-K3-SIZE-UNKNOWN, then a deviation): the year holds no
 * bookkeeping, or only its ingående balans from an SIE balance file
 * (report.k3_previous_year.figures_gap). Once the import has booked the
 * verifikat the size is read from the books; a klarmarkerat year is refused
 * with the way to reopen it (sie-import.ts, closedPeriodRefusal). Figures
 * that could not be read have no such way out: a page load reads them again.
 */
export function sieImportSettlesSize(previousYear: Pick<K3PreviousYear, 'figures_gap'> | undefined): boolean {
  return previousYear?.figures_gap === 'empty' || previousYear?.figures_gap === 'opening_balances'
}

/** Whether the step's open questions still include this one. */
export function companyQuestionOpen(
  questions: readonly Pick<AnnualReportComplianceIssue, 'code'>[],
  key: CompanyQuestionKey,
): boolean {
  const codes = QUESTION_CODES[key]
  return questions.some((issue) => codes.includes(issue.code))
}
