/**
 * The K3 disclosure matrix's questions in the nine-step årsredovisning
 * (disclosures/k3-mindre.ts), each asked once, in the step that prints its
 * answer (disclosures/editor-model.ts, k3QuestionStep), with the steps' own
 * controls and saved as it is answered:
 *
 * - Förvaltningsberättelse: what the förvaltningsberättelse prints, and
 *   under Förändring av eget kapital the equity verifikat to classify, the
 *   comment, the choice of a statement of its own and the comparison year's
 *   stated changes;
 * - Noter: the principles inside the note Redovisnings- och
 *   värderingsprinciper; the K3 confirmations on ställda säkerheter and
 *   eventualförpliktelser inside the question on the same note; every other
 *   note's question inside the note it prints, else with the notes' other
 *   questions, as a K2 note's question is asked.
 *
 * The answers stay the matrix's (the narrative's disclosure_answers and the
 * equity fields), the ones the one-page view's K3 editor reads and writes:
 * only where and how they are asked differs. What prints and what blocks a
 * lock stay in the matrix (disclosures/index.ts) and completeness.ts.
 *
 * A K2 year asks the notes its books call for and only the person can write
 * (disclosures/k2.ts) the same way, in Noter.
 */
import { statedEquityRowsTie } from '../balance-file-equity'
import { DISCLOSURE_REQUIREMENTS } from '../disclosures'
import {
  contentApplies,
  editableDisclosures,
  equityEditorEntries,
  k3QuestionStep,
  statedEquityRowsOf,
  takesText,
  type StatedEquityDraft,
} from '../disclosures/editor-model'
import type { DisclosureAnswer, DisclosureAnswers, DisclosureEvaluation, DisclosurePlacement } from '../disclosures'
import type { EquityMovementKind } from '../equity-kinds'
import type { BalanceFileEquityPost, EquitySpecificationYear } from '../equity-specification'
import type { K3ForvaltningsberattelseItem, ArsredovisningData, NoteEntry } from '../types'
import type { NarrativePatch } from './notes-questions'

/**
 * The K3 confirmations the Noter step asks inside its question on the same
 * note, so the note has one question: how ställda säkerheter are valued
 * (K3 8.6A) with "Har bolaget ställda säkerheter?", how eventualförpliktelser
 * are valued (K3 21.16A, 21.17A) with "Har bolaget eventualförpliktelser?".
 */
export const K3_NOTE_CONFIRMATIONS = {
  securities_pledged: 'not.stallda_sakerheter_k3',
  contingent_liabilities: 'not.eventualforpliktelser_k3',
} as const satisfies Readonly<Record<'securities_pledged' | 'contingent_liabilities', string>>

const ASKED_IN_NOTE_QUESTIONS: ReadonlySet<string> = new Set(Object.values(K3_NOTE_CONFIRMATIONS))

/**
 * The K3 questions asked where the requirements of a placement print, in
 * the matrix's order: Förvaltningsberättelse asks the management report's,
 * note 1 the principles', the Noter step's other questions the notes' (the
 * confirmations of K3_NOTE_CONFIRMATIONS left to their note's question). The
 * editor's list (editableDisclosures): what the books cannot answer.
 */
export function k3Questions(
  evaluations: readonly DisclosureEvaluation[] | undefined,
  placement: DisclosurePlacement,
): DisclosureEvaluation[] {
  return editableDisclosures(evaluations ?? []).filter(
    (evaluation) => evaluation.placement === placement && !ASKED_IN_NOTE_QUESTIONS.has(evaluation.id),
  )
}

/** The K3 confirmation the question on this note asks too, when the year has one to give. */
export function k3NoteConfirmation(
  evaluations: readonly DisclosureEvaluation[] | undefined,
  key: keyof typeof K3_NOTE_CONFIRMATIONS,
): DisclosureEvaluation | null {
  return editableDisclosures(evaluations ?? []).find((evaluation) => evaluation.id === K3_NOTE_CONFIRMATIONS[key]) ?? null
}

/**
 * The K3 question a printed note carries: the one whose answer the note
 * prints (model.ts prints a matrix note as its requirement's title over its
 * text), asked under it as a K2 note's question is. Null for any other note.
 */
export function k3QuestionInNote(
  asked: readonly DisclosureEvaluation[],
  note: Pick<NoteEntry, 'title' | 'body'>,
): DisclosureEvaluation | null {
  return (
    asked.find(
      (evaluation) =>
        evaluation.status === 'met' && evaluation.content !== null && evaluation.title === note.title && evaluation.content === note.body,
    ) ?? null
  )
}

/** Where a note stood in the Noter step: the key of its block (k3NoteBlockKeys), its number, title and place in the list. */
export interface K3NotePlace {
  key: string
  number: number
  title: string
  index: number
}

/** A K3 question typed in while the step is open, and the note it stood in then (null: with the other questions). */
export interface K3QuestionHeld {
  id: string
  note: K3NotePlace | null
}

/**
 * The key of each note's block in the Noter step: its title, and how many
 * notes before it have the same title. A note keeps its block when a note
 * before it comes or goes and the numbers move, so a question typed in
 * under it keeps its field and the focus.
 */
export function k3NoteBlockKeys(notes: readonly Pick<NoteEntry, 'title'>[]): string[] {
  const seen = new Map<string, number>()
  return notes.map((note) => {
    const before = seen.get(note.title) ?? 0
    seen.set(note.title, before + 1)
    return `${note.title}#${before}`
  })
}

/**
 * Where the Noter step asks its note questions: each in the note that
 * prints it (k3QuestionInNote), the rest with the notes' other questions,
 * in the matrix's order. `inNotes` follows the notes, a question or null for
 * each. A question typed in stays where it stood until the step is left:
 * moved while it is typed in, its field would lose the focus and what is
 * typed next; moved when the field is left, the click that left it would
 * land on whatever moved under the pointer. One typed in with the other
 * questions stays there once a save prints its note. One typed in under its
 * note stays in the note's block once a save prints the note otherwise or
 * not at all: in the block where it still stands, else in a stand-in for
 * it where it stood (`standIns`).
 */
export function k3NoteQuestionPlaces(
  asked: readonly DisclosureEvaluation[],
  notes: readonly Pick<NoteEntry, 'title' | 'body'>[],
  held: readonly K3QuestionHeld[],
): {
  inNotes: (DisclosureEvaluation | null)[]
  standIns: (K3NotePlace & { evaluation: DisclosureEvaluation })[]
  apart: DisclosureEvaluation[]
} {
  const keptApart = new Set(held.flatMap((question) => (question.note ? [] : [question.id])))
  const inNotes = notes.map((note) => {
    const carried = k3QuestionInNote(asked, note)
    return carried && keptApart.has(carried.id) ? null : carried
  })
  const keys = k3NoteBlockKeys(notes)
  const standIns: (K3NotePlace & { evaluation: DisclosureEvaluation })[] = []
  for (const question of held) {
    const evaluation = asked.find((asking) => asking.id === question.id)
    if (!question.note || !evaluation || inNotes.some((carried) => carried?.id === question.id)) continue
    const at = keys.indexOf(question.note.key)
    if (at === -1) standIns.push({ ...question.note, evaluation })
    else if (inNotes[at] === null) inNotes[at] = evaluation
  }
  const kept = new Set([
    ...inNotes.flatMap((evaluation) => (evaluation ? [evaluation.id] : [])),
    ...standIns.map((standIn) => standIn.evaluation.id),
  ])
  return { inNotes, standIns, apart: asked.filter((evaluation) => !kept.has(evaluation.id)) }
}

/**
 * The K3 question whose answer an issue is about, when the step asks it: a
 * question still open, or an answer that stops the document (its
 * `unsupported` code), so the step can lead to it.
 */
export function k3QuestionFor(
  asked: readonly DisclosureEvaluation[],
  code: string,
): DisclosureEvaluation | null {
  return asked.find((evaluation) => evaluation.code === code) ?? null
}

/**
 * What the förvaltningsberättelse prints of the matrix that no question of
 * the step asks (model.ts heads each printed text with its requirement's
 * title): shown as it prints. A question shows its own text in its field.
 */
export function k3TextsNotAsked(
  texts: readonly K3ForvaltningsberattelseItem[] | undefined,
  asked: readonly Pick<DisclosureEvaluation, 'title'>[],
): K3ForvaltningsberattelseItem[] {
  const titles = new Set(asked.map((evaluation) => evaluation.title))
  return (texts ?? []).filter((item) => !titles.has(item.heading))
}

/**
 * The equity verifikat Förvaltningsberättelse asks about, as the K3 editor
 * lists them (equityEditorEntries, by the classifications stored), those to
 * classify in date order: a verifikat answered keeps its place when the
 * report is read again, where the editor's list moves it last.
 */
export function k3EquityEntries(
  year: Pick<EquitySpecificationYear, 'unclassified' | 'user_classified' | 'loss_cover_transfers'> | null,
  stored: Readonly<Record<string, EquityMovementKind | undefined>>,
): ReturnType<typeof equityEditorEntries> {
  const { classify, lossCover } = equityEditorEntries(year, stored)
  const byDate = <T extends { entry_date: string; voucher: string | null; journal_entry_id: string }>(a: T, b: T) =>
    a.entry_date.localeCompare(b.entry_date)
    || (a.voucher ?? '').localeCompare(b.voucher ?? '', 'sv', { numeric: true })
    || a.journal_entry_id.localeCompare(b.journal_entry_id)
  return { classify: [...classify].sort(byDate), lossCover }
}

/** Where on a step a K3 question stands, for a link to it. */
export function k3QuestionAnchor(id: string): string {
  return `ar-flow-k3-${id.replace(/[^a-z0-9]+/gi, '-')}`
}

/** Where the books keep what a K3 question asks about. */
export type K3QuestionSource = 'contract_revenue' | 'development_model' | 'asset_register'

/** The pages a K3 question's source and the leasing paragraph's lead to. */
export const K3_SOURCE_HREFS: Readonly<Record<K3QuestionSource | 'leasing', string>> = {
  // Pågående arbeten under K3 kapitel 23: the method, the uppdrag and the year's booking.
  contract_revenue: '/bookkeeping/year-end/pagaende-arbeten',
  // The model for internally generated intangible assets (K3 punkt 18.7), in Inställningar, Bokföring.
  development_model: '/settings/bookkeeping',
  // The asset register: an intangible such as goodwill is kept there with its useful life (asset-service.ts, immaterial).
  asset_register: '/assets',
  // The lessee's register under K3 kapitel 20.
  leasing: '/bookkeeping/year-end/leasing',
}

const QUESTION_SOURCES: Readonly<Record<string, K3QuestionSource>> = {
  'pr.intakter_uppdrag': 'contract_revenue',
  'pr.utveckling': 'development_model',
  'pr.goodwill': 'asset_register',
}

/** The code of the K3 note on immateriella and materiella anläggningstillgångar (k3-mindre.ts). */
const FIXED_ASSET_NOTE_CODE = DISCLOSURE_REQUIREMENTS.find((requirement) => requirement.id === 'not.anlaggningstillgangar')?.code

/**
 * The page a K3 deviation is resolved on, for a link beside it: the note on
 * anläggningstillgångar is made from the asset register, and is missing
 * while the register lacks assets the ledger holds (k3-mindre.ts,
 * not.anlaggningstillgangar). Null for any other code.
 */
export function k3DeviationSource(code: string): { source: K3QuestionSource; href: string } | null {
  return FIXED_ASSET_NOTE_CODE !== undefined && code === FIXED_ASSET_NOTE_CODE
    ? { source: 'asset_register', href: K3_SOURCE_HREFS.asset_register }
    : null
}

/**
 * The leasing register, for a link in note 1 beside the principles: the
 * paragraph on leasing follows the books, a leased asset in the balance
 * sheet or none (k3-noter-builder.ts), and the register books a lessee's
 * finansiella leasingavtal as asset and liability (K3 20.5) for a company
 * that chose that against the relief in K3 20.29 (leasing/register.ts). Null
 * while the register is switched off (it answers 404 without
 * NEXT_PUBLIC_FINANCE_LEASE_ENABLED).
 */
export function k3LeasingSource(switches: { financeLease: boolean }): string | null {
  return switches.financeLease ? K3_SOURCE_HREFS.leasing : null
}

/**
 * The page a K3 question's subject is kept on, for a link beside the
 * question; null when it has none, or when its page is switched off
 * (pågående arbeten answers 404 without NEXT_PUBLIC_CONTRACT_REVENUE_ENABLED).
 */
export function k3QuestionSource(
  id: string,
  switches: { contractRevenue: boolean },
): { source: K3QuestionSource; href: string } | null {
  const source = QUESTION_SOURCES[id]
  if (!source || (source === 'contract_revenue' && !switches.contractRevenue)) return null
  return { source, href: K3_SOURCE_HREFS[source] }
}

/**
 * Whether a question shows its text field for this answer: its content
 * applies, or Ja says it does, and the answer takes typed text (a choice
 * with a text of its own takes none). A hidden field's text waits for the
 * question's next save, and does not hold the step back.
 */
export function k3TextShown(evaluation: DisclosureEvaluation, answer: DisclosureAnswer): boolean {
  return contentApplies(evaluation, answer) && takesText(evaluation, answer)
}

/**
 * An answer as the step shows it: the stored one with what was picked on
 * screen since and the text in its field. A field left untouched keeps the
 * stored text.
 */
export function k3AnswerOnScreen(
  stored: DisclosureAnswer | undefined,
  picked: Partial<DisclosureAnswer> | undefined,
  text: string | undefined,
): DisclosureAnswer {
  return { ...(stored ?? {}), ...(picked ?? {}), ...(text === undefined ? {} : { text }) }
}

/** The fields of one K3 answer a save changes. */
export type K3AnswerFields = Partial<Pick<DisclosureAnswer, 'applies' | 'choice' | 'text'>> & { confirmed?: boolean | null }

/**
 * The save of what the step changed in K3 answers (disclosure_answer_fields):
 * the fields a Ja, Nej, choice or confirmation picked and the texts still to
 * save, nothing else. The route applies them onto each answer as stored
 * when the save lands (workflow-service.ts), so a field another view or an
 * agent changed after the step read it stays. A text left blank and a
 * confirmation taken back clear their field.
 */
export function k3AnswerFieldsSave(changes: Readonly<Record<string, K3AnswerFields>>): NarrativePatch {
  const sent: Record<string, K3AnswerFields> = {}
  for (const [id, fields] of Object.entries(changes)) {
    const out: K3AnswerFields = { ...fields }
    if (typeof out.text === 'string' && !out.text.trim()) out.text = null
    if (out.confirmed === false) out.confirmed = null
    sent[id] = out
  }
  return { disclosure_answer_fields: sent as NarrativePatch['disclosure_answer_fields'] }
}

/** A post's rows in the step, compared as what they say. */
export function k3StatedRowsKey(rows: StatedEquityDraft[string]): string {
  return JSON.stringify(rows ?? [])
}

/**
 * The save of the comparison year's stated rows from Förvaltningsberättelse:
 * the posts edited in the step whose rows are not stored from it as they
 * stand (`sent`: each post's rows as its last stored save from the step
 * sent them, k3StatedRowsKey), each as the step shows it: every row it has,
 * and null for each row the step showed in it that it no longer has
 * (`shown`: the post's kinds when it was first edited and every kind put in
 * it since). The route merges row by row (workflow-service.ts), so a post
 * the step did not change stays as stored, also one another editor stated
 * after the step was opened, and so does a row the step never showed. A
 * changed post whose rows cannot be read, or that has rows not summing to
 * what the file does not show of its change, blocks the save.
 */
export function k3PreviousEquityPatch(
  edited: StatedEquityDraft,
  shown: ReadonlyMap<string, ReadonlySet<string>>,
  sent: Readonly<Record<string, string>>,
  posts: readonly BalanceFileEquityPost[],
): { patch: Record<string, Record<string, number | null>>; blocked: string[] } {
  const patch: Record<string, Record<string, number | null>> = {}
  const blocked: string[] = []
  for (const [post, draft] of Object.entries(edited)) {
    if (sent[post] === k3StatedRowsKey(draft)) continue
    const stated = statedEquityRowsOf(draft)
    const target = posts.find((filePost) => filePost.concept === post)
    if (!stated || (Object.keys(stated).length > 0 && !statedEquityRowsTie(target, stated))) {
      blocked.push(post)
      continue
    }
    const rows: Record<string, number | null> = {}
    for (const kind of shown.get(post) ?? []) if (!(kind in stated)) rows[kind] = null
    Object.assign(rows, stated)
    if (Object.keys(rows).length > 0) patch[post] = rows
  }
  return { patch, blocked }
}

/** The answer ids the Förvaltningsberättelse step asks (k3QuestionStep). */
const DIRECTORS_REPORT_ANSWER_IDS: ReadonlySet<string> = new Set(
  DISCLOSURE_REQUIREMENTS.filter((requirement) => k3QuestionStep(requirement.placement) === 'directors_report').map(
    (requirement) => requirement.id,
  ),
)

type ReportDisclosures = ArsredovisningData['disclosures']

/** The narrative fields the K3 equity questions of Förvaltningsberättelse save. */
const DIRECTORS_REPORT_FIELDS = ['equity_movement_overrides', 'equity_statement_separate', 'previous_year_equity_movements'] as const

/**
 * What of the report's disclosures each of the two steps asks, for the
 * content its approval is a fingerprint of (state.ts): an answer given in
 * Förvaltningsberättelse is not a change to Noter. A K2 report holds none
 * of the equity fields (build-data.ts adds them to a K3 year only) and its
 * answers are to notes, so Noter keeps all of its disclosures, unchanged,
 * and Förvaltningsberättelse none.
 */
export function k3AnswersByStep(disclosures: ReportDisclosures): {
  notes: ReportDisclosures
  directorsReport: Record<string, unknown> | undefined
} {
  const answers = disclosures.disclosure_answers
  const fields = DIRECTORS_REPORT_FIELDS.filter((field) => disclosures[field] !== undefined)
  if (fields.length === 0) return { notes: disclosures, directorsReport: undefined }
  const split = (ofDirectorsReport: boolean): DisclosureAnswers =>
    Object.fromEntries(
      Object.entries(answers ?? {}).filter(([id]) => DIRECTORS_REPORT_ANSWER_IDS.has(id) === ofDirectorsReport),
    )
  const notes: ReportDisclosures = { ...disclosures, ...(answers === undefined ? {} : { disclosure_answers: split(false) }) }
  const directorsReport: Record<string, unknown> = answers === undefined ? {} : { disclosure_answers: split(true) }
  for (const field of fields) {
    delete notes[field]
    directorsReport[field] = disclosures[field]
  }
  return { notes, directorsReport }
}
