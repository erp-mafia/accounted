/**
 * Where the nine-step årsredovisning stands: what each content step's
 * fingerprint is made of, and each step's state on the rail, read from what
 * the page already loaded (the draft report, its completeness issues, the
 * stored approvals, the versions, the signatures and the filing).
 *
 * Pure and shared: the page draws its rail from deriveFlowSteps, and an
 * agent tool can say "steg 5 av 9, en fråga" from the same answer without a
 * second definition.
 */
import type { AnnualReportComplianceIssue, AnnualReportProfile, AnnualReportVersionSummary } from '../compliance-types'
import type { ArsredovisningData } from '../types'
import { fingerprintOf } from './fingerprint'
import { issuesByFlowStep, requiredQuestions } from './issues'
import {
  ANNUAL_REPORT_APPROVABLE_STEP_KEYS,
  ANNUAL_REPORT_FLOW_STEP_KEYS,
  type AnnualReportFlowStepKey,
  type ApprovableStepKey,
} from './steps'

/**
 * The tax computation the Skatt step shows, as the INK2S declaration reads
 * it (lib/reports/ink2): the rutor by SRU code. Null for a year the
 * declaration could not be read for; the step says so instead.
 */
export interface FlowTaxFacts {
  ink2s: Readonly<Record<string, number | string>>
}

export interface FlowContentInput {
  report: ArsredovisningData
  profile: AnnualReportProfile | null
  tax: FlowTaxFacts | null
}

/** The profile's answers the Företaget step shows; its confirmation stamps are not content. */
function companyAnswers(profile: AnnualReportProfile | null) {
  if (!profile) return null
  return {
    is_public_limited_company: profile.is_public_limited_company,
    is_in_liquidation: profile.is_in_liquidation,
    securities_traded_on_regulated_market: profile.securities_traded_on_regulated_market,
    is_parent_company: profile.is_parent_company,
    parent_group_size: profile.parent_group_size,
    prepares_consolidated_accounts: profile.prepares_consolidated_accounts,
    has_foreign_branch: profile.has_foreign_branch,
    has_crypto_assets: profile.has_crypto_assets,
    has_share_based_payments: profile.has_share_based_payments,
    has_convertible_debt: profile.has_convertible_debt,
    building_revenue_share_pct: profile.building_revenue_share_pct,
    has_material_deferred_tax: profile.has_material_deferred_tax,
    previous_year_framework: profile.previous_year_framework,
    has_other_temporary_differences: profile.has_other_temporary_differences,
    reporting_currency: profile.reporting_currency,
    auditor_report_required: profile.auditor_report_required,
    auditor_report_included: profile.auditor_report_included,
    auditor_firm_name: profile.auditor_firm_name,
    auditor_opinion: profile.auditor_opinion,
  }
}

/** What each content step shows, the value its fingerprint is taken of. */
export function flowStepContent(key: ApprovableStepKey, input: FlowContentInput): unknown {
  const { report, profile, tax } = input
  const fb = report.forvaltningsberattelse
  switch (key) {
    case 'company':
      return {
        company: report.company,
        fiscal_period: report.fiscal_period,
        previous_period: report.previous_period?.id ?? null,
        framework: report.accounting_framework,
        answers: companyAnswers(profile),
      }
    case 'income_statement':
      return { rows: report.resultatrakning, previous_period: report.previous_period?.id ?? null }
    case 'balance_sheet':
      return {
        balance_sheet: report.balansrakning,
        cash_flow: report.kassaflodesanalys ?? null,
        cash_flow_omission: report.kassaflodesanalys_omission ?? null,
      }
    case 'tax':
      return tax ? { ink2s: tax.ink2s } : null
    case 'disposition':
      return {
        text: fb.resultatdisposition,
        proposed_dividend: fb.proposed_dividend,
        amounts: fb.resultatdisposition_amounts,
        prudence_confirmed: profile?.dividend_prudence_confirmed ?? null,
      }
    case 'notes':
      return {
        notes: report.noter.map((note) => ({ number: note.number, title: note.title, body: note.body })),
        disclosures: report.disclosures,
      }
    case 'directors_report':
      return {
        description: fb.description,
        important_events: fb.important_events,
        kontrollbalans_required: fb.kontrollbalans_required,
        flerarsoversikt: fb.flerarsoversikt,
        flerarsoversikt_tkr: fb.flerarsoversikt_tkr ?? false,
        member_disclosures: fb.member_disclosures ?? null,
        equity_specification: report.equity_specification ?? null,
        k3_texts: report.k3_forvaltningsberattelse ?? null,
      }
  }
}

/**
 * What an approval stores for a step whose content could not be read when it
 * was approved (the Skatt step of a year whose declaration could not be read).
 * It never equals a computed fingerprint, so the step asks to be approved
 * again once its content can be read.
 */
export const UNREAD_STEP_FINGERPRINT = 'unread'

/**
 * The fingerprint an approval of the step stores and is compared with. Null
 * while the step's content could not be read (the tax computation of a year
 * the declaration could not be read for): nothing to compare, and an approval
 * then stores UNREAD_STEP_FINGERPRINT.
 */
export function flowStepFingerprint(key: ApprovableStepKey, input: FlowContentInput): string | null {
  if (key === 'tax' && !input.tax) return null
  return fingerprintOf(flowStepContent(key, input))
}

/** Every content step's fingerprint as the page shows them now. */
export function flowStepFingerprints(input: FlowContentInput): Record<ApprovableStepKey, string | null> {
  return Object.fromEntries(
    ANNUAL_REPORT_APPROVABLE_STEP_KEYS.map((key) => [key, flowStepFingerprint(key, input)]),
  ) as Record<ApprovableStepKey, string | null>
}

/**
 * The version that froze the content: out for signature, signed, filed or
 * registered. While one stands, the content steps show it and are not
 * approved again; a change then means a new version.
 */
export function lockingVersion(
  versions: readonly AnnualReportVersionSummary[],
): AnnualReportVersionSummary | null {
  const locked = versions.filter((version) =>
    version.status === 'ready_for_signature' ||
    version.status === 'signed' ||
    version.status === 'filed' ||
    version.status === 'registered',
  )
  if (locked.length === 0) return null
  return locked.reduce((latest, version) => (version.version_number > latest.version_number ? version : latest))
}

/** Where the board's signatures stand: not sent, sent and waiting, or all signed. */
export type FlowSignaturesState = 'open' | 'waiting' | 'done'

/** Where filing stands: nothing filed, filed and waiting on Bolagsverket, or done. */
export type FlowFilingState = 'open' | 'waiting' | 'done'

export interface FlowFacts {
  /** The stored approvals: the fingerprint each approved step had then. */
  approvals: Readonly<Partial<Record<ApprovableStepKey, string>>>
  /** What each content step shows now; null for content that could not be read. */
  fingerprints: Readonly<Record<ApprovableStepKey, string | null>>
  /** The draft's completeness issues. */
  issues: readonly AnnualReportComplianceIssue[]
  /** A version froze the content (lockingVersion). */
  locked: boolean
  signatures: FlowSignaturesState
  filing: FlowFilingState
}

/**
 * - approved: the step was approved as it reads now.
 * - changed: it was approved, then its content changed.
 * - open: not approved yet.
 * - waiting: Underskrifter or Lämna in wait on others (the board, Bolagsverket).
 * - done: signed, filed, or frozen in a locked version.
 */
export type FlowStepStatus = 'approved' | 'changed' | 'open' | 'waiting' | 'done'

export interface FlowStepState {
  key: AnnualReportFlowStepKey
  status: FlowStepStatus
  /** Answers or texts still missing (grey on the rail until the person tries to approve). */
  questions: number
  /** Of those, the ones that keep the step from being approved (requiredQuestions). */
  required: number
  /** Real deviations in the figures or the document (amber). */
  deviations: number
}

export function deriveFlowSteps(facts: FlowFacts): FlowStepState[] {
  const byStep = issuesByFlowStep(facts.issues)
  return ANNUAL_REPORT_FLOW_STEP_KEYS.map((key) => {
    const stepIssues = byStep[key]
    const { questions, deviations } = stepIssues
    return {
      key,
      status: stepStatus(key, facts, stepIssues.confirmations.length > 0),
      questions: questions.length,
      required: requiredQuestions(stepIssues).length,
      deviations: deviations.length,
    }
  })
}

/**
 * A content step approved as it reads now is approved, unless the
 * confirmation its approval recorded is open again (a later text save
 * clears the förvaltningsberättelse's): then it reads as changed, so the
 * open confirmation never hides behind a green step.
 */
function stepStatus(key: AnnualReportFlowStepKey, facts: FlowFacts, confirmationOpen: boolean): FlowStepStatus {
  if (key === 'signatures') return facts.signatures === 'done' ? 'done' : facts.signatures === 'waiting' ? 'waiting' : 'open'
  if (key === 'filing') return facts.filing === 'done' ? 'done' : facts.filing === 'waiting' ? 'waiting' : 'open'
  if (facts.locked) return 'done'
  const approved = facts.approvals[key]
  if (!approved) return 'open'
  // Content that could not be read this time keeps its approval: nothing shows it changed.
  const current = facts.fingerprints[key]
  return (current === null || approved === current) && !confirmationOpen ? 'approved' : 'changed'
}

/** A step that needs nothing more from the person (approved, frozen or done). */
export function flowStepSettled(state: FlowStepState): boolean {
  return state.status === 'approved' || state.status === 'done'
}

/** The step to open when the page opens: the first one not settled, else Lämna in. */
export function firstOpenFlowStep(states: readonly FlowStepState[]): AnnualReportFlowStepKey {
  return states.find((state) => !flowStepSettled(state))?.key ?? 'filing'
}

/** Every content step is approved as it reads now, so the document can go for signature. */
export function contentApproved(states: readonly FlowStepState[]): boolean {
  return states
    .filter((state) => (ANNUAL_REPORT_APPROVABLE_STEP_KEYS as readonly string[]).includes(state.key))
    .every(flowStepSettled)
}
