import type { NoteConceptText } from './types'

/**
 * A K3 note whose text is several disclosures (note 1: the framework, then
 * one principle per paragraph) carries its parts with the concept each is
 * tagged with in the iXBRL document (NoteEntry.conceptTexts). The body the
 * PDF prints is the parts joined by a blank line, so the two documents hold
 * the same text.
 */

/** The body the parts make: their texts, a blank line between. */
export function noteBodyOf(parts: readonly NoteConceptText[]): string {
  return parts.map((part) => part.text).join('\n\n')
}

/**
 * The note's parts while its body is still exactly theirs, else null: the
 * user replaced the text (note-overrides.ts), and no part says what the new
 * text discloses.
 */
export function currentConceptTexts(note: {
  body: string
  conceptTexts?: readonly NoteConceptText[]
}): readonly NoteConceptText[] | null {
  const parts = note.conceptTexts
  return parts && parts.length > 0 && noteBodyOf(parts) === note.body ? parts : null
}
