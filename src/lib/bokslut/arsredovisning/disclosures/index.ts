/**
 * The disclosure matrix (see types.ts): every requirement of the
 * årsredovisning with its source, when it applies and how it is met, and
 * the one evaluation the document, the completeness check and the editor
 * read.
 *
 * Extension point for later phases: add a requirement list (P4: the större
 * företag entries, `sizes: ['larger']`; an ekonomisk förening K3 list) to
 * DISCLOSURE_REQUIREMENTS, and feed facts through DisclosureFacts (facts.ts).
 * Ids and codes are stable: answers are stored under the id, agents and the
 * UI match on the code.
 */
import type { AccountingFramework } from '@/types'
import type { AnnualReportComplianceIssue } from '../compliance-types'
import type { NoteEntry } from '../types'
import { answeredInK3Editor } from './editor-model'
import type { DisclosureFacts } from './facts'
import { K2_REQUIREMENTS, type K2DisclosureFacts } from './k2'
import { K3_LEASING_REQUIREMENTS } from './k3-leasing'
import { K3_MINDRE_REQUIREMENTS } from './k3-mindre'
import type {
  DisclosureAnswer,
  DisclosureAnswers,
  DisclosureContext,
  DisclosureEvaluation,
  DisclosureRequirement,
  DisclosureSize,
} from './types'

export type * from './types'
export { K2_REQUIREMENTS, type K2DisclosureFacts } from './k2'
export { collectDisclosureFacts, revaluationReserveChanged, temporaryDifferenceSignals, type DisclosureFacts, type FinanceLeaseFact, type LeasedAssetsFact } from './facts'

/** Every requirement the product knows, in document order within each placement. */
// The key ratio definitions close note 1, as in Bolagsverket's K3 example 1:
// the leasing principles come before them.
const closesNoteOne = (requirement: DisclosureRequirement) => requirement.id === 'pr.nyckeltal'
export const DISCLOSURE_REQUIREMENTS: readonly DisclosureRequirement[] = [
  ...K3_MINDRE_REQUIREMENTS.filter((requirement) => !closesNoteOne(requirement)),
  ...K3_LEASING_REQUIREMENTS,
  ...K3_MINDRE_REQUIREMENTS.filter(closesNoteOne),
]

/**
 * The completeness codes the person settles in the K3 editor
 * (answeredInK3Editor): its questions, texts and equity classifications.
 * A requirement's unsupported code is never among them.
 */
export const K3_EDITOR_CODES: ReadonlySet<string> = new Set(
  DISCLOSURE_REQUIREMENTS.filter(answeredInK3Editor).map((requirement) => requirement.code),
)

/** The completeness codes of the notes a K2 year's person writes (k2.ts). */
export const K2_EDITOR_CODES: ReadonlySet<string> = new Set(K2_REQUIREMENTS.map((requirement) => requirement.code))

/** The requirements for a framework and size class. */
export function requirementsFor(framework: AccountingFramework, size: DisclosureSize): DisclosureRequirement[] {
  return DISCLOSURE_REQUIREMENTS.filter((r) => r.frameworks.includes(framework) && r.sizes.includes(size))
}

const EMPTY: DisclosureAnswer = {}

function hasText(answer: DisclosureAnswer): boolean {
  return Boolean(answer.text?.trim())
}

/** Whether what the requirement asks for (beyond "does it apply") is given. */
function contentGiven<Facts>(
  requirement: DisclosureRequirement<Facts>,
  answer: DisclosureAnswer,
  ctx: DisclosureContext<Facts>,
): boolean {
  // A generated requirement is met unless the books say the generator
  // could not produce it (satisfiedByFacts false).
  if (requirement.producer === 'generated') return requirement.satisfiedByFacts?.(ctx) ?? true
  if (requirement.satisfiedByFacts?.(ctx)) return true
  if (requirement.producer === 'confirmed') return answer.confirmed === true
  // typed with amounts: the required amounts; the text is the user's own addition.
  if (requirement.amounts && requirement.amounts.length > 0) {
    return requirement.amounts.every((field) => !field.required || typeof answer.amounts?.[field.key] === 'number')
  }
  // typed: a choice (one that prints no text of its own also needs the
  // typed text), or the typed text.
  if (requirement.choices && requirement.choices.length > 0) {
    const choice = requirement.choices.find((c) => c.value === answer.choice)
    if (!choice) return false
    return choice.text !== null || hasText(answer)
  }
  return hasText(answer)
}

/** Evaluate one requirement. */
export function evaluateRequirement<Facts = DisclosureFacts>(
  requirement: DisclosureRequirement<Facts>,
  ctx: DisclosureContext<Facts>,
): DisclosureEvaluation {
  const answer = ctx.answers[requirement.id] ?? EMPTY
  const applicability = requirement.applicability(ctx)
  const base = {
    id: requirement.id,
    code: requirement.code,
    title: requirement.title,
    concept: requirement.concept ?? null,
    sources: requirement.sources,
    placement: requirement.placement,
    producer: requirement.producer,
    applicability,
    question: requirement.question ?? null,
    text_label: requirement.textLabel ?? null,
    confirmation: requirement.confirmation ?? null,
    choices: requirement.choices ?? [],
    hint: requirement.hint?.(ctx) ?? null,
    existing: requirement.existing ?? null,
    ...(requirement.voluntary ? { voluntary: true as const } : {}),
    ...(requirement.amounts ? { amounts: requirement.amounts } : {}),
  }
  if (applicability === 'not_applicable') {
    return { ...base, status: 'not_applicable', content: null, message: null }
  }
  if (requirement.unsupported?.when(ctx, answer)) {
    return { ...base, status: 'unsupported', content: null, message: requirement.unsupported.message, code: requirement.unsupported.code }
  }
  // Met by a field or check of its own; the matrix lists it, nothing to ask.
  if (requirement.existing) return { ...base, status: 'met', content: null, message: null }
  if (applicability === 'ask') {
    if (answer.applies === null || answer.applies === undefined) {
      // Unanswered, a voluntary disclosure is one the company does not give.
      if (requirement.voluntary) return { ...base, status: 'met', content: null, message: null }
      return { ...base, status: 'missing', content: null, message: requirement.missingMessage }
    }
    if (answer.applies === false) {
      return { ...base, status: 'met', content: requirement.renderNone ?? null, message: null }
    }
  }
  // The company's own records disagree: the person settles it, nothing is printed.
  const conflict = requirement.conflict?.(ctx, answer) ?? null
  if (conflict) return { ...base, status: 'missing', content: null, message: conflict }
  if (!contentGiven(requirement, answer, ctx)) {
    return { ...base, status: 'missing', content: null, message: requirement.missingMessage }
  }
  const figures = requirement.figures?.(ctx, answer) ?? null
  // Only where nothing is asked: an 'ask' requirement keeps its question in
  // the editor, or the answer that it applies could not be taken back.
  const fromFacts =
    requirement.producer !== 'generated' && applicability === 'applies' && requirement.satisfiedByFacts?.(ctx) === true
  return {
    ...base,
    status: 'met',
    content: requirement.render?.(ctx, answer) ?? null,
    message: null,
    ...(figures ? { figures } : {}),
    ...(fromFacts ? { from_facts: true as const } : {}),
  }
}

/** Evaluate the matrix for a report. */
export function evaluateDisclosures(ctx: DisclosureContext): DisclosureEvaluation[] {
  return requirementsFor(ctx.framework, ctx.size).map((requirement) => evaluateRequirement(requirement, ctx))
}

/** The notes a K2 year owes that only the person can write (k2.ts), evaluated: empty when the books ask for none. */
export function evaluateK2Disclosures(ctx: { facts: K2DisclosureFacts; answers: DisclosureAnswers }): DisclosureEvaluation[] {
  return K2_REQUIREMENTS.map((requirement) =>
    evaluateRequirement(requirement, { framework: 'k2', size: 'smaller', ...ctx }),
  ).filter((evaluation) => evaluation.status !== 'not_applicable')
}

/**
 * The notes the matrix prints: each met note's title over its text, with the
 * concept the iXBRL document tags it with and, for a note of figures, its
 * table and comment (note-figures.ts). Numbered where they are put in order
 * (k3-note-order.ts).
 */
export function disclosureNotes(evaluations: readonly DisclosureEvaluation[]): NoteEntry[] {
  return evaluations.flatMap((e) =>
    e.placement === 'note' && e.status === 'met' && e.content
      ? [
          {
            number: 0,
            title: e.title,
            body: e.content,
            ...(e.concept ? { concept: e.concept } : {}),
            ...(e.figures ? { figures: e.figures } : {}),
          },
        ]
      : [],
  )
}

/**
 * Where the one-page view answers a requirement of each framework: its
 * editor (K3DisclosureEditor), under the heading it has there, which saves
 * with its own button.
 */
const ANSWERED_ON_ONE_PAGE: Readonly<Record<AccountingFramework, string>> = {
  k2: 'Skriv texten under Noter att skriva och klicka på Spara noterna.',
  k3: 'Svara under K3-upplysningar och klicka på Spara K3-upplysningar.',
}

/** Completeness issues: one error per requirement that is missing or not supported. */
export function disclosureIssues(
  evaluations: readonly DisclosureEvaluation[],
  framework: AccountingFramework = 'k3',
): AnnualReportComplianceIssue[] {
  return evaluations
    .filter((e) => e.status === 'missing' || e.status === 'unsupported')
    .map((e) => ({
      code: e.code,
      severity: 'error' as const,
      section: e.placement === 'management_report' ? ('management_report' as const) : ('notes' as const),
      message: e.message ?? `${e.title}: uppgift saknas.`,
      // Where the one-page view answers it. The nine steps ask it in the
      // step that prints its answer and say so instead (flow/issues.ts,
      // inFlowTerms). What the editor does not answer says in its message
      // where it is fixed (the asset register), or is not supported.
      remediation: e.status === 'missing' && answeredInK3Editor(e) ? ANSWERED_ON_ONE_PAGE[framework] : undefined,
    }))
}

/** Stored answers, keeping only known ids, the answer fields and the amounts each requirement asks for. */
export function normalizeDisclosureAnswers(value: unknown): DisclosureAnswers {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const known = new Set(DISCLOSURE_REQUIREMENTS.map((r) => r.id))
  const amountFields = new Map(DISCLOSURE_REQUIREMENTS.map((r) => [r.id, r.amounts ?? []]))
  const out: Record<string, DisclosureAnswer> = {}
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!known.has(id) || !raw || typeof raw !== 'object') continue
    const answer = raw as Record<string, unknown>
    const normalized: DisclosureAnswer = {}
    if (typeof answer.applies === 'boolean') normalized.applies = answer.applies
    if (typeof answer.text === 'string' && answer.text.trim()) normalized.text = answer.text
    if (typeof answer.choice === 'string' && answer.choice) normalized.choice = answer.choice
    if (answer.confirmed === true) normalized.confirmed = true
    const stated = answer.amounts && typeof answer.amounts === 'object' ? (answer.amounts as Record<string, unknown>) : {}
    const amounts: Record<string, number> = {}
    for (const field of amountFields.get(id) ?? []) {
      const amount = stated[field.key]
      if (typeof amount === 'number' && Number.isFinite(amount)) amounts[field.key] = amount
    }
    if (Object.keys(amounts).length > 0) normalized.amounts = amounts
    if (Object.keys(normalized).length > 0) out[id] = normalized
  }
  return out
}
