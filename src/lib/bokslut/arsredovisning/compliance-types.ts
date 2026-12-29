import type { ComparisonFiguresState } from './comparison-figures'
import type { PreviousYearGap } from './eligibility'
import type { OverviewYearsState } from './flerarsoversikt-years'
import type { ArsredovisningData } from './types'
import type { IxbrlArsredovisningInput } from '@/lib/bokslut/ixbrl/types'
import type { AccountingFramework } from '@/types'
import type { AccountingFrameworkSource } from '@/lib/company/accounting-framework'
import type { AuditorOpinion } from './workflow-schemas'

export const ANNUAL_REPORT_SCHEMA_VERSION = '1.0' as const

export type AnnualReportFramework = AccountingFramework
export type AnnualReportValidationStage = 'draft' | 'signing' | 'filing'

export type ParentGroupSize = 'none' | 'small' | 'large'

/**
 * Facts that determine whether the selected framework may be used. Nullable
 * booleans are intentional: an unanswered eligibility question must never be
 * interpreted as a legal assertion that the condition does not apply.
 */
export interface AnnualReportProfile {
  id: string | null
  company_id: string
  fiscal_period_id: string
  is_public_limited_company: boolean | null
  is_in_liquidation: boolean | null
  securities_traded_on_regulated_market: boolean | null
  is_parent_company: boolean | null
  parent_group_size: ParentGroupSize | null
  prepares_consolidated_accounts: boolean | null
  has_foreign_branch: boolean | null
  has_crypto_assets: boolean | null
  has_share_based_payments: boolean | null
  has_convertible_debt: boolean | null
  building_revenue_share_pct: number | null
  has_material_deferred_tax: boolean | null
  /** K3: the framework of the previous årsredovisning when Accounted cannot tell (none: no previous one). */
  previous_year_framework: 'k2' | 'k3' | 'none' | null
  /** K3: temporary differences other than obeskattade reserver (K3 29). */
  has_other_temporary_differences: boolean | null
  reporting_currency: 'SEK' | 'EUR'
  auditor_report_required: boolean | null
  auditor_report_included: boolean
  /** Registered revisionsbolag elected as revisor; null for a natural person. */
  auditor_firm_name: string | null
  /** What the revisionsberättelse says, for the revisorspåteckning; null until answered. */
  auditor_opinion: AuditorOpinion | null
  dividend_prudence_confirmed: boolean | null
  narrative_confirmed_at: string | null
  k2_assessment_confirmed_at: string | null
  signer_roster_confirmed_at: string | null
  updated_at: string | null
}

export interface AnnualReportDisclosureState {
  long_term_debt_over_five_years_confirmed: boolean
  securities_pledged_confirmed: boolean
  contingent_liabilities_confirmed: boolean
  parent_company_confirmed: boolean
  agm_disposition_outcome: 'proposal_approved' | 'alternative_decision' | null
  agm_disposition_decision: string | null
}

/** What one räkenskapsår says of the size limits (ÅRL 1 kap. 3 §). A figure Accounted does not know is null, never 0. */
export interface AnnualReportMetricsYear {
  name: string
  /** Why the books of the year do not give its figures; null when they do. */
  gap: PreviousYearGap | null
  /** Comparison figures are stated only for a year that is closed (comparison-figures.ts). */
  is_closed: boolean
  employees: number | null
  balance_sheet_total: number | null
  /** As the resultaträkning prints it. */
  net_revenue: number | null
  /** For twelve months, when the year is longer or shorter: "12 månader/räkenskapsårets längd i antal månader × nettoomsättning" (BFNAR 2006:11, kommentaren till punkt 5 c). */
  net_revenue_12_months: number | null
}

/**
 * The years the size is judged on: "de två räkenskapsår som närmast föregår
 * det räkenskapsår som räkenskapshandlingarna avser" (BFNAR 2006:11 punkt 6),
 * so never the report's own. Null for a year Accounted does not hold.
 */
export interface AnnualReportSizeMetrics {
  previous: AnnualReportMetricsYear | null
  earlier: AnnualReportMetricsYear | null
}

export type AnnualReportIssueSeverity = 'error' | 'warning' | 'info'

/**
 * Where a finding's remediation starts when it starts outside the
 * årsredovisning: the year-end (bokslut) of the year, the company lock date
 * under Inställningar, Bokföring och skatt, or the year under Inställningar,
 * Räkenskapsår, to unlock it or to open it again.
 */
export type AnnualReportIssueWayOut = 'bokslut' | 'lock_date' | 'unlock_year' | 'reopen_year'

export interface AnnualReportComplianceIssue {
  code: string
  severity: AnnualReportIssueSeverity
  section:
    | 'scope'
    | 'company'
    | 'management_report'
    | 'statements'
    | 'notes'
    | 'signatures'
    | 'agm'
    | 'filing'
  message: string
  remediation?: string
  /** The remediation's first step, which the flow's button opens (CompanyStep.tsx). */
  way_out?: AnnualReportIssueWayOut
}

export interface AnnualReportEligibilityResult {
  k2_eligible: boolean
  digital_filing_eligible: boolean
  size_classification: 'smaller' | 'larger' | 'unknown'
  k2_relief_rule: 'eligible' | 'not_eligible' | 'unknown'
  issues: AnnualReportComplianceIssue[]
  digital_issues: AnnualReportComplianceIssue[]
}

export interface AnnualReportValidationResult {
  stage: AnnualReportValidationStage
  ok: boolean
  error_count: number
  warning_count: number
  issues: AnnualReportComplianceIssue[]
}

export interface AnnualReportVersionValidationSnapshot extends AnnualReportValidationResult {
  digital_filing_eligible: boolean
  digital_issues: AnnualReportComplianceIssue[]
  profile: AnnualReportProfile
  disclosures: AnnualReportDisclosureState
  eligibility: AnnualReportEligibilityResult
}

export interface CanonicalAnnualReport {
  schema_version: typeof ANNUAL_REPORT_SCHEMA_VERSION
  generated_at: string
  company_id: string
  fiscal_period_id: string
  entity_type: string
  report: ArsredovisningData
  /** Where report.accounting_framework comes from (accounting-framework.ts),
   *  null when unknown. Outside the content hash. */
  framework_source: AccountingFrameworkSource | null
  /** Whether that source is a choice made for the year (an election, the
   *  year's locked årsredovisning, or a previous year that was one): a
   *  company default is not, and which framework applies is then still the
   *  owner's to decide. */
  framework_confirmed: boolean
  profile: AnnualReportProfile
  disclosures: AnnualReportDisclosureState
  eligibility: AnnualReportEligibilityResult
  validation: AnnualReportValidationResult
  ixbrl: IxbrlArsredovisningInput | null
  /**
   * K2: the comparison column post by post, the books' figure beside the one
   * stated (comparison-figures.ts), for the editor and for an agent that
   * states them. Null when the report has none that can be stated. Outside
   * the content hash: the report carries only what is stated.
   */
  comparison_figures?: ComparisonFiguresState | null
  /**
   * The years the flerårsöversikt has room for whose figures are not in the
   * books, with what the person stated for each (flerarsoversikt-years.ts),
   * for the editor and for an agent that states them. Outside the content
   * hash: the report carries only what is stated.
   */
  overview_years?: OverviewYearsState | null
}

export interface AnnualReportVersionSummary {
  id: string
  version_number: number
  status: 'draft' | 'ready_for_signature' | 'signed' | 'filed' | 'registered' | 'superseded'
  framework: AnnualReportFramework
  content_hash: string
  taxonomy_version: string | null
  entry_point: string | null
  finalized_at: string | null
  created_at: string
  digital_filing_eligible?: boolean
  certificate_signer?: {
    first_name: string
    last_name: string
    role: string
  } | null
}

export function emptyAnnualReportProfile(
  companyId: string,
  fiscalPeriodId: string,
): AnnualReportProfile {
  return {
    id: null,
    company_id: companyId,
    fiscal_period_id: fiscalPeriodId,
    is_public_limited_company: null,
    is_in_liquidation: null,
    securities_traded_on_regulated_market: null,
    is_parent_company: null,
    parent_group_size: null,
    prepares_consolidated_accounts: null,
    has_foreign_branch: null,
    has_crypto_assets: null,
    has_share_based_payments: null,
    has_convertible_debt: null,
    building_revenue_share_pct: null,
    has_material_deferred_tax: null,
    previous_year_framework: null,
    has_other_temporary_differences: null,
    reporting_currency: 'SEK',
    auditor_report_required: null,
    auditor_report_included: false,
    auditor_firm_name: null,
    auditor_opinion: null,
    dividend_prudence_confirmed: null,
    narrative_confirmed_at: null,
    k2_assessment_confirmed_at: null,
    signer_roster_confirmed_at: null,
    updated_at: null,
  }
}
