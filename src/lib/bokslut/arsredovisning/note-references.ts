/**
 * The note references of the resultaträkning and balansräkning: the Not
 * column between a line and its amounts, naming by number the notes about
 * the line. The notes on posts follow the posts' order (ÅRL 5 kap. 3 §), and
 * Bolagsverket's K2 and K3 examples print the number of the note in such a
 * column (docs/reference/bokslut/exempel/: medelantalet anställda at
 * Personalkostnader, the note on each fixed asset post at the post).
 *
 * One definition for every copy of the document: statementNoteReferences
 * reads the report's notes, in their final order and numbering, against the
 * lines the statements print (printedRows). The PDF rows carry the numbers
 * (applyNoteReferences, StatementRow.notes) and the iXBRL input carries the
 * same map (build-input.ts, IxbrlArsredovisningInput.noteReferences): the
 * reference is presentation only, never a tagged fact.
 */

import { groupPosts, printedRows, type StatementNode } from '@/lib/bokslut/ixbrl/document/statements'
import { buildBrRows, buildRrRows, statementLists, type StatementList, type StatementMapping } from './statement-rows'
import type { ArsredovisningData, NoteEntry, StatementRow } from './types'

/** The numbers of the notes on each statement line, keyed by the line's concept, in note order. */
export type NoteReferences = Readonly<Record<string, readonly number[]>>

/** What a note's references are read from. */
export type ReferencedNote = Pick<NoteEntry, 'number' | 'title' | 'fixedAssets' | 'posts'>

type PrintedRow = ReturnType<typeof printedRows>[number]

/** The printed resultaträkning and the equity and liabilities list a note may stand on. */
interface PrintedStatements {
  resultatrakning: readonly PrintedRow[]
  equityLiabilities: readonly StatementNode[]
}

const PERSONALKOSTNADER = 'Personalkostnader'
const RORELSEKOSTNADER = 'Rorelsekostnader'

/**
 * Medelantalet anställda (ÅRL 5 kap. 20 §) is a note on no post of its own:
 * it stands at Personalkostnader, as in Bolagsverket's K2 and K3 examples.
 * A resultaträkning without personalkostnader puts it at Summa
 * rörelsekostnader, which every resultaträkning prints, so the note is
 * always referred to.
 */
function medelantalLine(rows: readonly PrintedRow[]): string {
  return rows.some((row) => row.kind === 'post' && row.concept === PERSONALKOSTNADER)
    ? PERSONALKOSTNADER
    : RORELSEKOSTNADER
}

/**
 * The statement lines each note is about, by its title (the title the
 * builders and the K3 disclosure matrix give it). A note not named here is
 * on no line: the redovisnings- och värderingsprinciper and the
 * avskrivningar note (principles), ställda säkerheter and
 * eventualförpliktelser (outside the balansräkning, ÅRL 5 kap. 14-15 §§),
 * koncernförhållanden, and the matrix's text notes.
 */
const LINES_OF_NOTE: Readonly<Record<string, (note: ReferencedNote, statements: PrintedStatements) => ReadonlyArray<string | null>>> = {
  'Medelantal anställda': (_note, statements) => [medelantalLine(statements.resultatrakning)],
  // The note on each fixed asset post (ÅRL 5 kap. 8 §): every post with a table.
  'Anläggningstillgångar': (note) => (note.fixedAssets ?? []).map((table) => table.post),
  // The ledger's notes on the posts their figures belong to.
  'Nedskrivningar av anläggningstillgångar': (note) => note.posts ?? [],
  'Finansiella anläggningstillgångar': (note) => note.posts ?? [],
  Aktiekapital: () => ['Aktiekapital'],
  Uppskrivningsfond: () => ['Uppskrivningsfond'],
  // K3: the funds per year, which add up to the post.
  Periodiseringsfonder: () => ['Periodiseringsfonder'],
  // ÅRL 5 kap. 13 §: the posts under the rubrik Långfristiga skulder.
  'Långfristiga skulder': (_note, statements) => groupPosts(statements.equityLiabilities, 'langfristigaSkulder'),
}

function printed(list: StatementList, mapping: StatementMapping): PrintedRow[] {
  return printedRows(list.nodes, list.amounts, mapping.totals)
}

/** What the statements print: every line in order going down the report, and the lists a note's lines are read from. */
interface PrintedReport {
  /** The concept of each printed post and sum: the resultaträkning, then the tillgångar, then eget kapital och skulder. */
  downThePage: string[]
  statements: PrintedStatements
}

function printedReport(mapping: StatementMapping): PrintedReport {
  const lists = statementLists(mapping)
  const resultatrakning = printed(lists.resultatrakning, mapping)
  const downThePage = [
    ...resultatrakning,
    ...printed(lists.assets, mapping),
    ...printed(lists.equityLiabilities, mapping),
  ].flatMap((row) => (row.kind === 'heading' ? [] : [row.concept]))
  return { downThePage, statements: { resultatrakning, equityLiabilities: lists.equityLiabilities.nodes } }
}

/** The printed lines a note is about, in the order they stand going down the report; none for a note on no line. */
function linesOfNote(note: ReferencedNote, report: PrintedReport): string[] {
  const lines = new Set(LINES_OF_NOTE[note.title]?.(note, report.statements) ?? [])
  return report.downThePage.filter((line) => lines.has(line))
}

/**
 * The note references of a report's statements: each line a note is about,
 * among the lines the statements print, with the note's number. A line
 * several notes are about lists them in note order.
 */
export function statementNoteReferences(notes: readonly ReferencedNote[], mapping: StatementMapping): NoteReferences {
  const report = printedReport(mapping)
  const references: Record<string, number[]> = {}
  for (const note of [...notes].sort((a, b) => a.number - b.number)) {
    for (const line of linesOfNote(note, report)) references[line] = [...(references[line] ?? []), note.number]
  }
  return references
}

/**
 * Where each note is first referred to going down the report: the position
 * of its first printed line among all the lines the statements print, or
 * null for a note on no printed line. The K2 note order follows it
 * (k3-note-order.ts, orderK2Notes), so the Not column counts upwards.
 */
export function firstReferencedLines(notes: readonly ReferencedNote[], mapping: StatementMapping): Array<number | null> {
  const report = printedReport(mapping)
  return notes.map((note) => {
    const [first] = linesOfNote(note, report)
    return first === undefined ? null : report.downThePage.indexOf(first)
  })
}

/**
 * The posts under the rubrik Långfristiga skulder that the balansräkning
 * prints: none when the rubrik is not printed (no amount in either year).
 */
export function printedLongTermDebtPosts(mapping: StatementMapping): string[] {
  const { equityLiabilities } = statementLists(mapping)
  const posts = new Set(groupPosts(equityLiabilities.nodes, 'langfristigaSkulder'))
  return printed(equityLiabilities, mapping).flatMap((row) =>
    row.kind === 'post' && posts.has(row.concept) ? [row.concept] : [],
  )
}

/**
 * Put the note references on the report's statement rows, once its notes
 * stand in their final order and numbering (model.ts, after the K3
 * disclosure matrix has added its notes). `statements` are the ones the rows
 * were built from (build-data.ts): the K3 presentation for a K3 report.
 */
export function applyNoteReferences(
  report: Pick<ArsredovisningData, 'noter' | 'resultatrakning' | 'balansrakning'>,
  statements: { mapping: StatementMapping; k3Presentation?: StatementMapping },
): void {
  const mapping = statements.k3Presentation ?? statements.mapping
  const references = statementNoteReferences(report.noter, mapping)
  report.resultatrakning = buildRrRows(mapping, references)
  const balansrakning = buildBrRows(mapping, references)
  report.balansrakning.assets = balansrakning.assets
  report.balansrakning.equity_liabilities = balansrakning.equityLiabilities
}

/**
 * Whether the statements print the Not column: when a line carries a note
 * reference. A version saved before the column existed carries none and
 * prints as it was signed.
 */
export function printsNoteColumn(rows: readonly StatementRow[]): boolean {
  return rows.some((row) => (row.notes?.length ?? 0) > 0)
}
