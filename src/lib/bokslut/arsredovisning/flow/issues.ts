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
import {
  PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE,
  PREVIOUS_YEAR_EQUITY_UNSTATED_CODE,
  PREVIOUS_YEAR_EQUITY_UNTIED_CODE,
} from '../balance-file-equity'
import type { AnnualReportComplianceIssue } from '../compliance-types'
import {
  DISCLOSURE_REQUIREMENTS,
  K2_EDITOR_CODES,
  K2_REQUIREMENTS,
  K3_EDITOR_CODES,
  type DisclosureRequirement,
} from '../disclosures'
import { answeredInK3Editor, k3QuestionStep } from '../disclosures/editor-model'
import { DEPARTURES_CHANGED_ON_ONE_PAGE } from '../disclosures/k3-mindre'
import type { ArsredovisningData } from '../types'
import { K3_DRAFT_ONLY_CODE } from '../workflow-steps'
import type { AnnualReportFlowStepKey } from './steps'

export type FlowIssueKind = 'question' | 'approval' | 'deviation'

/**
 * What an issue's kind reads from the report besides the issue: for K3,
 * whether Accounted holds a year before this one (k3-first-year.ts, k3PreviousYear).
 * Without it every issue is read by its code alone.
 */
export type FlowIssueReport = Pick<ArsredovisningData, 'k3_previous_year'>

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

/**
 * A K3 year whose previous year gives no figures, so its size is not known
 * (eligibility.ts). While Accounted holds no year before this one it is an
 * answer, Steg 1's first-year question (company-questions.ts): "Ingen,
 * första året" settles it, and any other answer leaves the previous year to
 * be brought into Accounted. Once Accounted holds that year, without figures
 * of its own or with figures that could not be read, no answer settles it:
 * the books do, so it is a deviation with what to do about it. Not knowing
 * whether Accounted holds the year reads as holding it.
 */
const K3_SIZE_UNKNOWN_CODE = 'AR-K3-SIZE-UNKNOWN'

/**
 * A K2 year whose size rests on a figure of an earlier year that is not
 * known (eligibility.ts), and is given on that year. No answer on Steg 1
 * settles it, so it is shown there without holding the step.
 */
const K2_SIZE_UNKNOWN_CODE = 'AR-K2-SIZE-UNKNOWN'

export function flowIssueKind(issue: Pick<AnnualReportComplianceIssue, 'code'>, report?: FlowIssueReport): FlowIssueKind {
  if (Object.hasOwn(APPROVAL_CONFIRMATIONS, issue.code)) return 'approval'
  if (issue.code === K3_SIZE_UNKNOWN_CODE) return report?.k3_previous_year?.held === false ? 'question' : 'deviation'
  if (issue.code === K2_SIZE_UNKNOWN_CODE) return 'deviation'
  // The K3 disclosure matrix's open questions, texts and equity
  // classifications are answers too (K3_EDITOR_CODES), and so are the notes
  // a K2 year's person writes (K2_EDITOR_CODES), asked in the step that
  // prints them (flowStepAnswering).
  if (
    QUESTION_CODES.has(issue.code)
    || K3_EDITOR_CODES.has(issue.code)
    || K2_EDITOR_CODES.has(issue.code)
    || issue.code.endsWith('-UNKNOWN')
  ) {
    return 'question'
  }
  return 'deviation'
}

/**
 * A year outside what Accounted's K3 document covers. Every K3 check that
 * finds one names its code AR-K3-...-UNSUPPORTED: the scope checks
 * (eligibility.ts: a larger company, a return to K3 after K2, a
 * moderföretag with koncernredovisning, a first K3 year that chose the 35.27
 * relief and carries deferred tax) and the K3 disclosure matrix
 * (disclosures/, a requirement's `unsupported`: no going concern, fair
 * value). Deferred tax is otherwise not one: the year-end computes it, and
 * its findings lead back there (way_out). No answer in
 * the nine steps settles one, so it holds the step that shows it (Företaget
 * for the scope, Noter or Förvaltningsberättelse for a disclosure): the step
 * is not approved, and the person is not led through the rest of a year
 * Accounted cannot finish. The suffix is the one definition, so a new check
 * named that way holds with no list to keep in step; no K2 code has it.
 */
const OUTSIDE_SUPPORT_CODE = /^AR-K3-.+-UNSUPPORTED$/

/** Whether an issue says the year is outside what Accounted's K3 document covers. */
export function isOutsideSupportCode(code: string): boolean {
  return OUTSIDE_SUPPORT_CODE.test(code)
}

/** A step's deviations that hold its approval: the year is outside what Accounted supports. */
export function outsideSupport(issues: Pick<FlowStepIssues, 'deviations'>): AnnualReportComplianceIssue[] {
  return issues.deviations.filter((issue) => isOutsideSupportCode(issue.code))
}

/** The requirements the person answers, K3's (K3_EDITOR_CODES) and K2's (K2_EDITOR_CODES), by their completeness code. */
const ANSWERED_BY_CODE: ReadonlyMap<string, Pick<DisclosureRequirement, 'title' | 'placement'>> = new Map(
  [...DISCLOSURE_REQUIREMENTS.filter(answeredInK3Editor), ...K2_REQUIREMENTS].map(({ code, title, placement }) => [
    code,
    { title, placement },
  ]),
)

/** The K3 requirements an answer can make unsupported, by that code (a requirement's `unsupported`). */
const K3_UNSUPPORTED_BY_CODE: ReadonlyMap<string, DisclosureRequirement> = new Map(
  DISCLOSURE_REQUIREMENTS.flatMap((requirement) =>
    requirement.unsupported ? [[requirement.unsupported.code, requirement] as const] : [],
  ),
)

/**
 * The step of the nine that answers a question: for a K3 question the step
 * that prints its answer, Förvaltningsberättelse or Noter
 * (disclosures/editor-model.ts, k3QuestionStep), which asks it in place.
 * Null for any other question, answered where it is shown or on the
 * one-page årsredovisning.
 */
export function flowStepAnswering(issue: Pick<AnnualReportComplianceIssue, 'code'>): AnnualReportFlowStepKey | null {
  const requirement = ANSWERED_BY_CODE.get(issue.code)
  return requirement ? k3QuestionStep(requirement.placement) : null
}

/** The two steps that ask the K3 questions, named as the step rail names them (annualReportFlow.steps in sv.json). */
const K3_STEP_NAMES: Readonly<Record<'notes' | 'directors_report', string>> = {
  notes: 'Noter',
  directors_report: 'Förvaltningsberättelse',
}

/**
 * Where the nine steps ask a K3 question: under its requirement's title (the
 * title over each question, k3-questions.tsx) in the step that prints its
 * answer, a principle inside the note on the principles.
 */
function k3AskedWhere(requirement: Pick<DisclosureRequirement, 'title' | 'placement'>): string {
  const step = K3_STEP_NAMES[k3QuestionStep(requirement.placement)]
  return requirement.placement === 'principles'
    ? `under ${requirement.title} i noten Redovisnings- och värderingsprinciper i steget ${step}`
    : `under ${requirement.title} i steget ${step}`
}

/** Where the nine steps state the comparison year's changes in equity: under its heading in Förvaltningsberättelse (K3PreviousEquity). */
const PREVIOUS_YEAR_EQUITY_STATED_IN_STEPS = `under Jämförelseårets förändringar i eget kapital i steget ${K3_STEP_NAMES.directors_report}`

/**
 * An issue as the nine steps say it. The checks say where the one-page view
 * takes a K3 answer: its K3 editor, headed K3-upplysningar, which saves with
 * its own button. The steps ask each answer in the step that prints it and
 * save it as it is given (flow/k3-questions.ts), so they name that place: an
 * open question's, the question an answer that stops the document is
 * changed at, where the comparison year's changes in equity are stated.
 * Every other issue reads as the checks wrote it.
 */
export function inFlowTerms(issue: AnnualReportComplianceIssue): AnnualReportComplianceIssue {
  const answered = ANSWERED_BY_CODE.get(issue.code)
  if (answered && issue.remediation !== undefined) {
    return { ...issue, remediation: `Svara ${k3AskedWhere(answered)}; svaret sparas direkt.` }
  }
  const unsupported = K3_UNSUPPORTED_BY_CODE.get(issue.code)
  if (unsupported && issue.message.includes(DEPARTURES_CHANGED_ON_ONE_PAGE)) {
    const changed = `Har svaret getts av misstag, ändra det ${k3AskedWhere(unsupported)}; svaret sparas direkt.`
    return { ...issue, message: issue.message.replace(DEPARTURES_CHANGED_ON_ONE_PAGE, changed) }
  }
  if (
    (issue.code === PREVIOUS_YEAR_EQUITY_UNSTATED_CODE || issue.code === PREVIOUS_YEAR_EQUITY_UNTIED_CODE)
    && issue.remediation?.includes(PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE)
  ) {
    return {
      ...issue,
      remediation: issue.remediation.replace(PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE, PREVIOUS_YEAR_EQUITY_STATED_IN_STEPS),
    }
  }
  return issue
}

/** Codes whose step is not the one their section names. */
const STEP_BY_CODE: Readonly<Record<string, AnnualReportFlowStepKey>> = {
  'AR-BALANCE-MISMATCH': 'balance_sheet',
  // Stated comparison figures (comparison-figures.ts): the resultaträkning
  // shows the column first, and the balance sheet holds what does not balance.
  'AR-COMPARISON-STATED': 'income_statement',
  'AR-COMPARISON-RESULT-MISMATCH': 'income_statement',
  'AR-COMPARISON-UNBALANCED': 'balance_sheet',
  'AR-IXBRL-STATEMENT-MISMATCH': 'balance_sheet',
  'AR-K3-CASHFLOW-REQUIRED': 'balance_sheet',
  'AR-K3-CASHFLOW-CONFIRMATION-MISSING': 'balance_sheet',
  'AR-K3-CASHFLOW-NOT-RECONCILED': 'balance_sheet',
  'AR-K3-CASHFLOW-TIE': 'balance_sheet',
  'AR-K3-CASHFLOW-UNCLASSIFIED': 'balance_sheet',
  'AR-K3-CASHFLOW-NO-CONCEPT': 'balance_sheet',
  'AR-K3-CASHFLOW-LIKVIDA-MEDEL': 'balance_sheet',
  'AR-MANAGEMENT-DISPOSITION': 'disposition',
  'AR-DIVIDEND-EXCEEDS-EQUITY': 'disposition',
  'AR-DIVIDEND-PRUDENCE-UNCONFIRMED': 'disposition',
  'AR-K3-DRAFT-ONLY': 'signatures',
  // A comparison year read from an SIE balance file: its changes in equity
  // are stated under Förändring av eget kapital in Förvaltningsberättelse.
  [PREVIOUS_YEAR_EQUITY_UNSTATED_CODE]: 'directors_report',
  [PREVIOUS_YEAR_EQUITY_UNTIED_CODE]: 'directors_report',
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
 * Whether the K3 document is a granskningsutkast (completeness.ts,
 * AR-K3-DRAFT-ONLY). The nine steps say so above every step
 * (AnnualReportFlow), so no step lists or counts it as its own finding, and
 * nothing leads to the signing a draft never gets.
 */
export function isK3DraftOnly(issues: readonly Pick<AnnualReportComplianceIssue, 'code'>[]): boolean {
  return issues.some((issue) => issue.code === K3_DRAFT_ONLY_CODE)
}

/**
 * The issues each step shows, questions apart from deviations, and apart
 * from both what the step's approval confirms, for the report they are of
 * (flowIssueKind), each as the steps say it (inFlowTerms). Info-level issues
 * are notes, not findings, and are not listed; nor is the granskningsutkast,
 * said above every step (isK3DraftOnly).
 */
export function issuesByFlowStep(
  issues: readonly AnnualReportComplianceIssue[],
  report?: FlowIssueReport,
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
  for (const found of issues) {
    if (found.severity === 'info' || found.code === K3_DRAFT_ONLY_CODE) continue
    const issue = inFlowTerms(found)
    const kind = flowIssueKind(issue, report)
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
