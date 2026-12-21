import { roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import { formatNoteKronor } from './pdf-format'

/**
 * A K3 note of figures (NoteEntry.figures): one table of amounts, each
 * tagged with its concept in the iXBRL document, and a comment under it
 * tagged with the note's comment concept. The PDF prints the body, which is
 * the same rows and comment as text (noteFiguresBody), so the two documents
 * hold the same note.
 *
 * Built by the notes on pågående arbeten (k3-contract-revenue-notes.ts), by
 * the disclosure matrix's notes on leasing (disclosures/k3-leasing.ts) and by
 * the notes specified per type or year (k3-specified-notes.ts).
 */

export type NoteFigureRow =
  /** A line that heads the rows under it, printed untagged. */
  | { kind: 'heading'; label: string }
  | {
      kind: 'amount'
      label: string
      /** The concept the amount is tagged with; null prints it untagged. */
      concept: string | null
      /** Kronor, positive in the direction the concept's label names. */
      amount: number
      /** Printed with a minus outside the fact: an amount the note deducts. */
      deducted?: boolean
      /** The row sums the rows above it. */
      sum?: boolean
      /** The sum is of the whole note, not of the rows under the last heading: the text does not indent it. */
      ofNote?: boolean
      /** The row is one of a table of the taxonomy that the company fills in itself. */
      tuple?: NoteFigureTuple
    }

/**
 * A row the taxonomy holds as a tuple (a table row whose concepts repeat):
 * what the row is about, and its amount, are members of one tuple. The rows
 * around it, the sum among them, keep concepts of their own.
 */
export interface NoteFigureTuple {
  /** The tuple, e.g. 'EventualForpliktelserTuple'. */
  name: string
  /**
   * The member that says what the row is about: a text of the row's label,
   * or a value of a vallista that the label names in words. Null when the
   * company's data does not say which value of the vallista it is.
   */
  type: { concept: string; text: string } | { concept: string; member: string } | null
}

export interface NoteFigures {
  rows: NoteFigureRow[]
  /** The text under the table; null: none. */
  comment: string | null
  /** The concept the comment is tagged with; null prints it untagged. */
  commentConcept: string | null
}

/** An amount as the note prints it: whole kronor, a deducted amount with a minus. */
function figureText(row: Extract<NoteFigureRow, { kind: 'amount' }>): string {
  const amount = roundWhole(row.amount)
  return `${formatNoteKronor(row.deducted ? -amount : amount)} kr`
}

/** The note's body: the rows as text (indented under a heading), then the comment. */
export function noteFiguresBody(figures: NoteFigures): string {
  const lines: string[] = []
  let indent = ''
  for (const row of figures.rows) {
    if (row.kind === 'heading') {
      lines.push(row.label)
      indent = '  '
    } else {
      lines.push(`${row.ofNote ? '' : indent}${row.label}: ${figureText(row)}`)
    }
  }
  const comment = figures.comment?.trim()
  return comment ? `${lines.join('\n')}\n\n${comment}` : lines.join('\n')
}
