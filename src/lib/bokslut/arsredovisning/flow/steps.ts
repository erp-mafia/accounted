/**
 * The nine-step årsredovisning (ANNUAL_REPORT_FLOW_COMPANY_IDS): the steps in
 * the order the document reads, the ones a person approves, and their
 * addresses. The page draws its step rail from this list, and an agent can
 * answer where the årsredovisning stands from the same one (flow/state.ts).
 *
 * The one-page årsredovisning keeps its own eight steps (workflow-steps.ts).
 * Both read and write the same document, checks, versions and signatures.
 */
import {
  booksCurrentTax,
  isEntityType,
  keepsShareRegister,
  preparesArsredovisning,
} from '@/lib/company/entity-type'

export const ANNUAL_REPORT_FLOW_STEP_KEYS = [
  'company',
  'income_statement',
  'balance_sheet',
  'tax',
  'disposition',
  'notes',
  'directors_report',
  'signatures',
  'filing',
] as const

export type AnnualReportFlowStepKey = (typeof ANNUAL_REPORT_FLOW_STEP_KEYS)[number]

/**
 * The steps a person approves with "Godkänn och fortsätt": the document's
 * content, in reading order (annual_report_step_approvals.step_key).
 * Underskrifter and Lämna in are done when the board has signed and the
 * report is filed, never by an approval.
 */
export const ANNUAL_REPORT_APPROVABLE_STEP_KEYS = [
  'company',
  'income_statement',
  'balance_sheet',
  'tax',
  'disposition',
  'notes',
  'directors_report',
] as const satisfies readonly AnnualReportFlowStepKey[]

export type ApprovableStepKey = (typeof ANNUAL_REPORT_APPROVABLE_STEP_KEYS)[number]

export function isFlowStepKey(value: unknown): value is AnnualReportFlowStepKey {
  return typeof value === 'string' && (ANNUAL_REPORT_FLOW_STEP_KEYS as readonly string[]).includes(value)
}

export function isApprovableStepKey(value: unknown): value is ApprovableStepKey {
  return typeof value === 'string' && (ANNUAL_REPORT_APPROVABLE_STEP_KEYS as readonly string[]).includes(value)
}

/** The step's address in the page URL (?steg=), in Swedish like the step names on screen. */
export const FLOW_STEP_SLUGS: Readonly<Record<AnnualReportFlowStepKey, string>> = {
  company: 'foretaget',
  income_statement: 'resultatrakning',
  balance_sheet: 'balansrakning',
  tax: 'skatt',
  disposition: 'resultatdisposition',
  notes: 'noter',
  directors_report: 'forvaltningsberattelse',
  signatures: 'underskrifter',
  filing: 'lamna-in',
}

/** The step a ?steg= value names, or null for anything else. */
export function flowStepFromSlug(slug: string | null | undefined): AnnualReportFlowStepKey | null {
  if (!slug) return null
  const match = ANNUAL_REPORT_FLOW_STEP_KEYS.find((key) => FLOW_STEP_SLUGS[key] === slug)
  return match ?? null
}

/**
 * Links written for the one-page årsredovisning point at its sections
 * (#ar-step-agm from the member signing page, #ar-step-filing from the BankID
 * panel): the step that holds the same thing in the nine steps.
 */
const ONE_PAGE_ANCHORS: Readonly<Record<string, AnnualReportFlowStepKey>> = {
  'ar-step-bokslut': 'company',
  'ar-step-scope': 'company',
  'ar-step-content': 'directors_report',
  'ar-step-board': 'signatures',
  'ar-step-lock': 'signatures',
  'ar-step-signatures': 'signatures',
  'ar-step-agm': 'filing',
  'ar-step-filing': 'filing',
}

/** The step a one-page anchor (with or without its #) points at, or null. */
export function flowStepFromOnePageAnchor(hash: string | null | undefined): AnnualReportFlowStepKey | null {
  if (!hash) return null
  const anchor = hash.startsWith('#') ? hash.slice(1) : hash
  return Object.hasOwn(ONE_PAGE_ANCHORS, anchor) ? ONE_PAGE_ANCHORS[anchor] : null
}

/**
 * The forms the nine steps are written for: an aktiebok, a bolagsstämma,
 * bolagsskatt and an årsredovisning, which today is the aktiebolag. Every
 * other form keeps the one-page årsredovisning, whatever the switch says.
 */
export function flowCoversForm(entityType: unknown): boolean {
  if (!isEntityType(entityType)) return false
  return preparesArsredovisning(entityType) && keepsShareRegister(entityType) && booksCurrentTax(entityType)
}
