/**
 * The Förvaltningsberättelse step's help with the one text most companies
 * have to write themselves: väsentliga händelser under räkenskapsåret (ÅRL 6
 * kap. 1 §, K2 punkt 4.9). A suggestion is a sentence in the document's
 * language whatever the language on screen, put into the field for the
 * person to read and change: it saves like typed text, and approving the
 * step is what confirms it. A suggestion never replaces what the person
 * wrote.
 */
import { editableDisclosures } from '../disclosures/editor-model'
import type { DisclosureEvaluation } from '../disclosures/types'

/**
 * The completeness issues the step's two text fields answer (completeness.ts):
 * an empty verksamhetsbeskrivning and an empty väsentliga händelser.
 */
export const DIRECTORS_REPORT_TEXT_CODES = {
  description: 'AR-MANAGEMENT-DESCRIPTION',
  important_events: 'AR-MANAGEMENT-EVENTS',
} as const

/** Whether the step asks this issue through one of its text fields (else it is listed). */
export function isDirectorsReportTextCode(code: string): boolean {
  return (Object.values(DIRECTORS_REPORT_TEXT_CODES) as string[]).includes(code)
}

export const IMPORTANT_EVENT_SUGGESTIONS = ['none', 'hire', 'investment', 'customer'] as const

export type ImportantEventSuggestion = (typeof IMPORTANT_EVENT_SUGGESTIONS)[number]

/** Each suggestion as it reads in the årsredovisning. */
export const IMPORTANT_EVENT_SENTENCES: Readonly<Record<ImportantEventSuggestion, string>> = {
  none: 'Inga väsentliga händelser har inträffat under räkenskapsåret.',
  hire: 'Under räkenskapsåret har bolaget anställt personal.',
  investment: 'Under räkenskapsåret har bolaget gjort en större investering.',
  customer: 'Under räkenskapsåret har bolaget tecknat avtal med en ny större kund.',
}

/** What the report prints when no events text is saved (build-data.ts). */
export const GENERATED_EVENTS_TEXT = 'Inga väsentliga händelser utöver löpande verksamhet har inträffat under räkenskapsåret.'

/** A text that only says nothing happened: the generated one or the "none" suggestion. */
function saysNothingHappened(text: string): boolean {
  return text === GENERATED_EVENTS_TEXT || text === IMPORTANT_EVENT_SENTENCES.none
}

/** The suggestions the field offers: "none" only while nothing else is written. */
export function importantEventSuggestions(current: string): ImportantEventSuggestion[] {
  const text = current.trim()
  return IMPORTANT_EVENT_SUGGESTIONS.filter((suggestion) => suggestion !== 'none' || !text || saysNothingHappened(text))
}

/**
 * The field after a suggestion is picked: a text that only says nothing
 * happened is replaced; an event is added after anything else written, which
 * stays as it is ("none" then changes nothing). A sentence already in the
 * text is not added twice.
 */
export function withImportantEvent(current: string, suggestion: ImportantEventSuggestion): string {
  const sentence = IMPORTANT_EVENT_SENTENCES[suggestion]
  const text = current.trim()
  if (!text || saysNothingHappened(text)) return sentence
  if (suggestion === 'none' || text.includes(sentence)) return current
  return `${text} ${sentence}`
}

/**
 * The longest text the narrative route stores in either field (the
 * description and important_events limits in workflow-schemas.ts): the
 * fields stop there, and a suggestion that would pass it is not added.
 */
export const DIRECTORS_REPORT_TEXT_MAX_LENGTH = 4000

/**
 * withImportantEvent, or null when the text would then pass the field's
 * limit: the save would be refused, so the step says the suggestion does not
 * fit instead of adding it.
 */
export function withImportantEventWithin(current: string, suggestion: ImportantEventSuggestion): string | null {
  const next = withImportantEvent(current, suggestion)
  return next.length > DIRECTORS_REPORT_TEXT_MAX_LENGTH ? null : next
}

/**
 * The K3 questions for the förvaltningsberättelse still unanswered. The K3
 * editor in steg 6 asks them with the other K3 questions
 * (editableDisclosures), so steg 7 sends the person there.
 */
export function openK3ManagementReportQuestions(
  evaluations: readonly DisclosureEvaluation[] | undefined,
): DisclosureEvaluation[] {
  return editableDisclosures(evaluations ?? []).filter(
    (evaluation) => evaluation.placement === 'management_report' && evaluation.status === 'missing',
  )
}
