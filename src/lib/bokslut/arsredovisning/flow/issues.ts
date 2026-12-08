/**
 * Where a completeness issue (completeness.ts, eligibility.ts, the K3
 * disclosure matrix) belongs in the nine-step årsredovisning, and what kind
 * of thing it asks of the person:
 *
 * - a question: an answer or a text is still missing. The step rail counts
 *   these in grey ("2 frågor"); they turn amber only once the person tried
 *   to approve the step without answering.
 * - an approval: the step's own "Godkänn och fortsätt" settles it (the K2
 *   assessment, the förvaltningsberättelse, the signer roster) by recording
 *   the same confirmation the one-page årsredovisning's buttons record, so
 *   the rail does not count it.
 * - a deviation: something in the figures or the document is off. Amber
 *   from the start, the only amber a step shows unasked.
 *
 * Placement only: the checks, their severities and what blocks a lock stay
 * where they are, in completeness.ts and the finalize path.
 */
import type { AnnualReportComplianceIssue } from '../compliance-types'
import type { AnnualReportFlowStepKey } from './steps'

export type FlowIssueKind = 'question' | 'approval' | 'deviation'

/** A confirmation of the compliance update (PATCH .../arsredovisning/compliance). */
export type FlowConfirmationField = 'k2_assessment_confirmed' | 'narrative_confirmed' | 'signer_roster_confirmed'

/**
 * Settled by the step's own approval in the nine steps, and the confirmation
 * that approval records: the one the one-page årsredovisning records with
 * its own button for the same thing.
 */
const APPROVAL_CONFIRMATIONS: Readonly<Record<string, FlowConfirmationField>> = {
  'AR-K2-ASSESSMENT-UNCONFIRMED': 'k2_assessment_confirmed',
  'AR-MANAGEMENT-UNCONFIRMED': 'narrative_confirmed',
  'AR-SIGNER-ROSTER-UNCONFIRMED': 'signer_roster_confirmed',
}

/** An answer or a text the person has not given yet (besides every *-UNKNOWN answer). */
const QUESTION_CODES: ReadonlySet<string> = new Set([
  'AR-COMPANY-REGISTERED-OFFICE',
  'AR-DIVIDEND-PRUDENCE-UNCONFIRMED',
  'AR-MANAGEMENT-DESCRIPTION',
  'AR-MANAGEMENT-DISPOSITION',
  'AR-MANAGEMENT-EVENTS',
  'AR-NOTE-CONTINGENT-UNCONFIRMED',
  'AR-NOTE-LONG-DEBT-UNCONFIRMED',
  'AR-NOTE-PARENT-UNCONFIRMED',
  'AR-NOTE-SECURITIES-UNCONFIRMED',
  'AR-K3-CASHFLOW-CONFIRMATION-MISSING',
  'AR-K3-DISCLOSURES-NOT-EVALUATED',
  'AR-K3-EQUITY-UNCLASSIFIED',
  'AR-EF-MEMBER-INFO',
  'AR-EF-MEMBER-AMOUNTS',
  'AR-SIGNERS-MISSING',
  'AR-AGM-DATE',
  'AR-AGM-DISPOSITION-OUTCOME',
  'AR-AGM-ALTERNATIVE-MISSING',
  'AR-AUDITOR-REPORT-MISSING',
])

export function flowIssueKind(issue: Pick<AnnualReportComplianceIssue, 'code'>): FlowIssueKind {
  if (Object.hasOwn(APPROVAL_CONFIRMATIONS, issue.code)) return 'approval'
  if (QUESTION_CODES.has(issue.code) || issue.code.endsWith('-UNKNOWN')) return 'question'
  return 'deviation'
}

/** Codes whose step is not the one their section names. */
const STEP_BY_CODE: Readonly<Record<string, AnnualReportFlowStepKey>> = {
  'AR-BALANCE-MISMATCH': 'balance_sheet',
  'AR-IXBRL-STATEMENT-MISMATCH': 'balance_sheet',
  'AR-K3-CASHFLOW-REQUIRED': 'balance_sheet',
  'AR-K3-CASHFLOW-CONFIRMATION-MISSING': 'balance_sheet',
  'AR-MANAGEMENT-DISPOSITION': 'disposition',
  'AR-DIVIDEND-EXCEEDS-EQUITY': 'disposition',
  'AR-DIVIDEND-PRUDENCE-UNCONFIRMED': 'disposition',
  'AR-K3-DRAFT-ONLY': 'signatures',
}

/**
 * A report-build message (AR-SOURCE-WARNING, AR-SOURCE-ERROR) carries no key,
 * only its text: the step whose content the text is about, read from the
 * words it uses. A text nothing matches stays with the figures.
 */
const SOURCE_TEXT_STEPS: ReadonlyArray<readonly [RegExp, AnnualReportFlowStepKey]> = [
  [/årsstämm|föreningsstämm|fastställelseintyg/i, 'filing'],
  [/anläggningsnot|anläggningstillgång|avskrivning|nedskrivning|kassaflöde/i, 'balance_sheet'],
  [/ställda säkerheter|eventualförpliktelse|moderföretag|medelantal|aktiekapital|not(en|er)?\b/i, 'notes'],
  [/eget kapital|förvaltningsberättelse|flerårsöversikt/i, 'directors_report'],
  [/\bK3\b|regelverk/i, 'company'],
]

function stepForSourceText(message: string): AnnualReportFlowStepKey {
  for (const [pattern, step] of SOURCE_TEXT_STEPS) {
    if (pattern.test(message)) return step
  }
  return 'income_statement'
}

const MANAGEMENT_DISPOSITION_PREFIXES = ['AR-DIVIDEND-']

/** The step of the nine that shows an issue. */
export function flowStepForIssue(
  issue: Pick<AnnualReportComplianceIssue, 'code' | 'section' | 'message'>,
): AnnualReportFlowStepKey {
  const byCode = STEP_BY_CODE[issue.code]
  if (byCode) return byCode
  if (issue.code === 'AR-SOURCE-WARNING' || issue.code === 'AR-SOURCE-ERROR') {
    return stepForSourceText(issue.message)
  }
  switch (issue.section) {
    case 'scope':
    case 'company':
      return 'company'
    case 'statements':
      return 'income_statement'
    case 'management_report':
      return MANAGEMENT_DISPOSITION_PREFIXES.some((prefix) => issue.code.startsWith(prefix))
        ? 'disposition'
        : 'directors_report'
    case 'notes':
      return 'notes'
    case 'signatures':
      return 'signatures'
    case 'agm':
    case 'filing':
      return 'filing'
  }
}

export interface FlowStepIssues {
  questions: AnnualReportComplianceIssue[]
  deviations: AnnualReportComplianceIssue[]
  /** What the step's own approval confirms; never counted on the rail. */
  confirmations: AnnualReportComplianceIssue[]
}

/**
 * The issues each step shows, questions apart from deviations, and apart
 * from both what the step's approval confirms. Info-level issues are notes,
 * not findings, and are not listed.
 */
export function issuesByFlowStep(
  issues: readonly AnnualReportComplianceIssue[],
): Record<AnnualReportFlowStepKey, FlowStepIssues> {
  const empty = (): FlowStepIssues => ({ questions: [], deviations: [], confirmations: [] })
  const result: Record<AnnualReportFlowStepKey, FlowStepIssues> = {
    company: empty(),
    income_statement: empty(),
    balance_sheet: empty(),
    tax: empty(),
    disposition: empty(),
    notes: empty(),
    directors_report: empty(),
    signatures: empty(),
    filing: empty(),
  }
  for (const issue of issues) {
    if (issue.severity === 'info') continue
    const kind = flowIssueKind(issue)
    const step = result[flowStepForIssue(issue)]
    if (kind === 'approval') step.confirmations.push(issue)
    else if (kind === 'question') step.questions.push(issue)
    else step.deviations.push(issue)
  }
  return result
}

/**
 * The questions that keep a step from being approved: the ones that would
 * also keep the version from being locked (severity error). A warning-level
 * question is shown but never blocks, so the steps ask no more than the lock.
 */
export function requiredQuestions(issues: Pick<FlowStepIssues, 'questions'>): AnnualReportComplianceIssue[] {
  return issues.questions.filter((issue) => issue.severity === 'error')
}

/**
 * The compliance update approving the step records: every confirmation the
 * step's approval stands for that is still open. Empty when none is.
 */
export function approvalConfirmations(
  issues: Pick<FlowStepIssues, 'confirmations'>,
): Partial<Record<FlowConfirmationField, true>> {
  const update: Partial<Record<FlowConfirmationField, true>> = {}
  for (const issue of issues.confirmations) {
    if (Object.hasOwn(APPROVAL_CONFIRMATIONS, issue.code)) update[APPROVAL_CONFIRMATIONS[issue.code]] = true
  }
  return update
}
