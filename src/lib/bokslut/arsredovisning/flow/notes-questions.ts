/**
 * The questions the Noter step asks (steg 6 of the nine-step årsredovisning):
 * the four statutory disclosures nothing in the books can answer, read from
 * and saved to the same narrative fields the one-page årsredovisning saves
 * (POST .../arsredovisning/narrative, workflow-schemas.ts). A Ja or Nej per
 * question replaces its "Jag har kontrollerat ..." checkbox: the answer is
 * stored as the same confirmation, and the question stays open until it is.
 *
 * UI only. What the notes print stays in build-data.ts and
 * register-disclosures.ts, and what blocks a lock in completeness.ts; this
 * file reads their output and builds the requests the one-page view sends.
 */
import type { z } from 'zod'
import { parseAmountInput } from '@/lib/money'
import { holdsMissingMedelantal } from '@/lib/salary/medelantal'
import { cashFlowPrinciples } from '../cash-flow-content'
import type { EditableNoteKey } from '../note-overrides'
import { effectiveDisclosureTexts } from '../register-disclosures'
import type { ArsredovisningData, NoteEntry } from '../types'
import type { NarrativeUpdateSchema } from '../workflow-schemas'

/** A partial narrative save: only the fields sent change (the route upserts them). */
export type NarrativePatch = z.input<typeof NarrativeUpdateSchema>

export type NotesQuestionKey = 'long_term_debt' | 'securities_pledged' | 'contingent_liabilities' | 'parent_company'

export const NOTES_QUESTION_KEYS = [
  'long_term_debt',
  'securities_pledged',
  'contingent_liabilities',
  'parent_company',
] as const satisfies readonly NotesQuestionKey[]

/** The completeness issue each question settles (completeness.ts, disclosureChecks). */
export const NOTES_QUESTION_CODES: Readonly<Record<NotesQuestionKey, string>> = {
  long_term_debt: 'AR-NOTE-LONG-DEBT-UNCONFIRMED',
  securities_pledged: 'AR-NOTE-SECURITIES-UNCONFIRMED',
  contingent_liabilities: 'AR-NOTE-CONTINGENT-UNCONFIRMED',
  parent_company: 'AR-NOTE-PARENT-UNCONFIRMED',
}

/** This year's medelantal anställda, asked for in its note when it cannot be counted from Löner (completeness.ts). */
export const AVERAGE_EMPLOYEES_CODE = 'AR-NOTE-EMPLOYEES-UNKNOWN'

/** Whether the step asks this issue as a question of its own (else it is listed). */
export function isNotesQuestionCode(code: string): boolean {
  return code === AVERAGE_EMPLOYEES_CODE || (Object.values(NOTES_QUESTION_CODES) as string[]).includes(code)
}

/**
 * What the books' builder calls the notes the step's questions and fields
 * print in (build-data.ts, K2 and K3 alike). The step shows a question inside
 * its note; a note it cannot find leaves the question under "Fler upplysningar".
 */
const NOTE_TITLES = {
  principles: 'Redovisnings- och värderingsprinciper',
  average_employees: 'Medelantal anställda',
  long_term_debt: 'Långfristiga skulder',
  securities_pledged: 'Ställda säkerheter',
  contingent_liabilities: 'Eventualförpliktelser',
  parent_company: 'Koncernförhållanden',
} as const satisfies Readonly<Record<NotesQuestionKey | 'average_employees' | 'principles', string>>

export type NoteSubject = keyof typeof NOTE_TITLES

/** The question or field a printed note carries, or null for a note made from the books alone. */
export function noteSubject(note: Pick<NoteEntry, 'title'>): NoteSubject | null {
  for (const [subject, title] of Object.entries(NOTE_TITLES) as [NoteSubject, string][]) {
    if (note.title === title) return subject
  }
  return null
}

/** Where a note's text comes from, as the step labels it. */
export type NoteSource = 'answer' | 'register' | 'payroll' | 'own_figure' | 'asset_register' | 'framework' | 'own_text' | null

export interface NotesAnswers {
  /** Per question: Ja, Nej, or null while the question is open (not confirmed). */
  answers: Record<NotesQuestionKey, boolean | null>
  /** What the registers in Avtal och åtaganden say, printed when nothing is typed over them. */
  register: {
    securities_pledged: string | null
    contingent_liabilities: string | null
    parent_company: string | null
  }
  /** The texts and the parent as typed on the årsredovisning (not the register's). */
  typed: {
    securities_pledged: string
    contingent_liabilities: string
    long_term_debt: number | null
    parent_name: string
    parent_org_number: string
    parent_city: string
    average_employees: number | null
  }
}

/**
 * The answers as the report holds them. A confirmed question reads Ja when
 * its note says something (the typed text, else the register's; a debt
 * amount above zero; a parent company) and Nej when it prints "Inga".
 */
export function notesAnswers(report: ArsredovisningData): NotesAnswers {
  const disclosures = report.disclosures
  const registers = disclosures.from_registers ?? null
  const printed = effectiveDisclosureTexts(disclosures, registers)
  const confirmed = disclosures.confirmations
  const debt = disclosures.long_term_debt_over_five_years
  return {
    answers: {
      long_term_debt: confirmed.long_term_debt_over_five_years ? (debt ?? 0) > 0 : null,
      securities_pledged: confirmed.securities_pledged ? Boolean(printed.securities_pledged) : null,
      contingent_liabilities: confirmed.contingent_liabilities ? Boolean(printed.contingent_liabilities) : null,
      parent_company: confirmed.parent_company ? Boolean(printed.parent_company_name) : null,
    },
    register: {
      securities_pledged: registers?.securities_pledged ?? null,
      contingent_liabilities: registers?.contingent_liabilities ?? null,
      parent_company: registers?.parent_company?.name ?? null,
    },
    typed: {
      securities_pledged: disclosures.securities_pledged ?? '',
      contingent_liabilities: disclosures.contingent_liabilities ?? '',
      long_term_debt: debt,
      parent_name: disclosures.parent_company_name ?? '',
      parent_org_number: disclosures.parent_company_org_number ?? '',
      parent_city: disclosures.parent_company_city ?? '',
      average_employees: disclosures.medelantal_anstallda_override,
    },
  }
}

/** Where the step says a note's text comes from. */
export function noteSource(note: NoteEntry, answers: NotesAnswers): NoteSource {
  const subject = noteSubject(note)
  if (subject === 'average_employees') {
    if (answers.typed.average_employees !== null) return 'own_figure'
    return holdsMissingMedelantal([note]) ? null : 'payroll'
  }
  if (subject === 'securities_pledged' || subject === 'contingent_liabilities') {
    return answers.typed[subject].trim() || !answers.register[subject] ? 'answer' : 'register'
  }
  if (subject === 'parent_company') {
    return answers.typed.parent_name.trim() || !answers.register.parent_company ? 'answer' : 'register'
  }
  if (subject === 'long_term_debt') return 'answer'
  if (note.key && note.generated_body !== undefined) return 'own_text'
  if (subject === 'principles') return 'framework'
  if (note.fixedAssets?.length || note.depreciationPrinciples?.length) return 'asset_register'
  return null
}

/**
 * The save a text answer (ställda säkerheter, eventualförpliktelser) makes.
 * Ja with a text stores the text; Ja without one is no answer yet, unless the
 * register's text is there to print. Nej stores no text and prints "Inga."
 * Null when Nej cannot be stored: the register's text would still print (the
 * typed text only ever replaces it), so the register has to change instead.
 */
export function textAnswerPatch(
  key: 'securities_pledged' | 'contingent_liabilities',
  answer: boolean,
  text: string,
  registerText: string | null,
): NarrativePatch | null {
  if (!answer) return registerText ? null : textPatch(key, null, true)
  const typed = text.trim()
  return typed ? textPatch(key, typed, true) : textPatch(key, null, Boolean(registerText))
}

function textPatch(
  key: 'securities_pledged' | 'contingent_liabilities',
  text: string | null,
  confirmed: boolean,
): NarrativePatch {
  return key === 'securities_pledged'
    ? { securities_pledged: text, securities_pledged_confirmed: confirmed }
    : { contingent_liabilities: text, contingent_liabilities_confirmed: confirmed }
}

/**
 * The save the long-term debt answer makes. Ja with an amount above zero
 * stores it; Ja without one is no answer yet. 'invalid' for an amount that
 * cannot be read (the step says so and sends nothing).
 */
export function longTermDebtPatch(answer: boolean, amountInput: string): NarrativePatch | 'invalid' {
  if (!answer) return { long_term_debt_over_five_years: null, long_term_debt_over_five_years_confirmed: true }
  if (!amountInput.trim()) return { long_term_debt_over_five_years: null, long_term_debt_over_five_years_confirmed: false }
  const amount = parseAmountInput(amountInput)
  if (amount === null || amount < 0) return 'invalid'
  if (amount === 0) return { long_term_debt_over_five_years: null, long_term_debt_over_five_years_confirmed: false }
  return { long_term_debt_over_five_years: amount, long_term_debt_over_five_years_confirmed: true }
}

/** Whether a Ja to långfristiga skulder still needs its amount: none typed, or one that reads as zero (no answer). */
export function longTermDebtNeedsAmount(amountInput: string): boolean {
  return !amountInput.trim() || parseAmountInput(amountInput) === 0
}

export interface ParentCompanyFields {
  name: string
  orgNumber: string
  city: string
}

/**
 * The save the parent company answer makes. Ja with a name stores the three
 * fields; Ja without a name is no answer yet, unless the register names the
 * parent. Nej clears them. Null when Nej cannot be stored because the
 * register names a parent (as for the texts).
 */
export function parentCompanyPatch(
  answer: boolean,
  fields: ParentCompanyFields,
  registerParent: string | null,
): NarrativePatch | null {
  if (!answer) {
    if (registerParent) return null
    return {
      parent_company_name: null,
      parent_company_org_number: null,
      parent_company_city: null,
      parent_company_confirmed: true,
    }
  }
  const name = fields.name.trim()
  return {
    parent_company_name: name || null,
    parent_company_org_number: fields.orgNumber.trim() || null,
    parent_company_city: fields.city.trim() || null,
    parent_company_confirmed: Boolean(name || registerParent),
  }
}

/**
 * The save a typed medelantal anställda makes: a whole number of employees,
 * or nothing to let the note count the employees in Löner. 'invalid' for
 * anything else.
 */
export function averageEmployeesPatch(input: string): NarrativePatch | 'invalid' {
  const typed = input.trim()
  if (!typed) return { medelantal_anstallda_override: null }
  const count = Number(typed)
  if (!Number.isInteger(count) || count < 0 || count > 100_000) return 'invalid'
  return { medelantal_anstallda_override: count }
}

/** The note the K3 principle paragraphs are printed after (model.ts, applyK3Disclosures). */
const PRINCIPLES_NOTE_KEY: EditableNoteKey = 'redovisningsprinciper'

/**
 * The K3 principle paragraphs the report prints after note 1's text, own or
 * generated (applyK3Disclosures), in its order: the kassaflödesanalys's, then
 * the K3 questions'. They follow the statement and the answers and are
 * changed there, never in the note's own text.
 */
export function principleParagraphs(report: Pick<ArsredovisningData, 'k3_disclosures' | 'kassaflodesanalys'>): string[] {
  return [
    ...cashFlowPrinciples(report).map((part) => part.text),
    ...(report.k3_disclosures ?? []).flatMap((evaluation) =>
      evaluation.placement === 'principles' && evaluation.status === 'met' && evaluation.content ? [evaluation.content] : [],
    ),
  ]
}

/** A K3 note's text as the company may write over it. */
export interface OwnNoteText {
  /** What the editor starts from: the stored own text, else the generated one. */
  text: string
  /** The generated text: keeping it stores no own text. */
  generated: string
  /** Whether an own text is stored. */
  own: boolean
}

/**
 * The text of a note the company may write itself (K3, note-overrides.ts),
 * without the principle paragraphs the report adds after it: an own text
 * holding them would print them twice. Null for a note without a key, or one
 * whose text does not end with the paragraphs it should (it is not offered
 * for editing then).
 */
export function ownNoteText(note: NoteEntry, paragraphs: readonly string[]): OwnNoteText | null {
  if (!note.key) return null
  const added = note.key === PRINCIPLES_NOTE_KEY && paragraphs.length > 0 ? `\n\n${paragraphs.join('\n\n')}` : ''
  if (added && !note.body.endsWith(added)) return null
  const text = added ? note.body.slice(0, -added.length) : note.body
  return { text, generated: note.generated_body ?? text, own: note.generated_body !== undefined }
}

/**
 * The stored own texts of a report's notes by note key, as an editor of
 * several notes at once starts from them (the one-page årsredovisning): each
 * without the principle paragraphs printed after it (ownNoteText). A note not
 * offered for editing is left out.
 */
export function ownNoteTexts(
  report: Pick<ArsredovisningData, 'noter' | 'k3_disclosures' | 'kassaflodesanalys'>,
): Record<string, string> {
  const paragraphs = principleParagraphs(report)
  const texts: Record<string, string> = {}
  for (const note of report.noter) {
    const own = ownNoteText(note, paragraphs)
    if (own?.own && note.key) texts[note.key] = own.text
  }
  return texts
}

/**
 * The stored own texts in the narrative route's GET answer. `{ data: null }`
 * (no narrative stored yet) and a narrative without the map hold none. Null
 * for an answer that cannot be read (cut short, or another shape): the save
 * replaces the whole map, so a map that could not be read is never sent back
 * as an empty one, which would remove the other notes' own texts.
 */
export function storedNoteOverrides(body: unknown): Record<string, string> | null {
  if (typeof body !== 'object' || body === null || !('data' in body)) return null
  const data = (body as { data: unknown }).data
  if (data === null) return {}
  if (typeof data !== 'object' || Array.isArray(data)) return null
  const overrides = (data as { note_overrides?: unknown }).note_overrides
  if (overrides === undefined || overrides === null) return {}
  if (typeof overrides !== 'object' || Array.isArray(overrides)) return null
  const stored: Record<string, string> = {}
  for (const [key, text] of Object.entries(overrides)) {
    // A null text is a note without an own text, as the save writes it.
    if (text === null) continue
    if (typeof text !== 'string') return null
    stored[key] = text
  }
  return stored
}

/**
 * The save of one note's own text: the stored own texts (the narrative
 * route's GET) with this one changed, since the route replaces the whole map
 * on a save. They are read as stored, not from the notes: a note's body holds
 * more than its own text, and a stored text can stand for a note the report
 * no longer keys (the legacy väsentliga händelser efter balansdagen text the
 * K3 questions read as their answer). A blank text (or null) goes back to
 * the generated one.
 */
export function noteTextPatch(stored: Readonly<Record<string, string>>, key: string, text: string | null): NarrativePatch {
  const overrides: Record<string, string | null> = { ...stored }
  overrides[key] = storedOwnText(text)
  return { note_overrides: overrides as NarrativePatch['note_overrides'] }
}

/** An own text as a save stores it: blank (or null) goes back to the generated text. */
function storedOwnText(text: string | null): string | null {
  return text !== null && text.trim() ? text : null
}

/**
 * The save of the own texts an editor of several notes changed at once (the
 * one-page årsredovisning saves them with its other fields): the stored own
 * texts with each note whose text differs from what the editor loaded
 * changed, as noteTextPatch changes one. A note left as loaded keeps its
 * stored text, also one another tab saved meanwhile, and so does a stored
 * text no note on the page shows (the legacy one the K3 questions read).
 * Null when no note was changed: the save then sends no own texts.
 */
export function editedNoteTextsPatch(
  stored: Readonly<Record<string, string>>,
  loaded: Readonly<Record<string, string>>,
  edited: Readonly<Record<string, string>>,
): NarrativePatch | null {
  const keys = [...new Set([...Object.keys(loaded), ...Object.keys(edited)])]
  const changed = keys.filter((key) => loaded[key] !== edited[key])
  if (changed.length === 0) return null
  const overrides: Record<string, string | null> = { ...stored }
  for (const key of changed) overrides[key] = storedOwnText(edited[key] ?? null)
  return { note_overrides: overrides as NarrativePatch['note_overrides'] }
}
