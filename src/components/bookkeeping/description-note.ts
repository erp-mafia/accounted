const SEPARATOR = ' · '

/** A verifikat's text with what was written about its underlag after it. */
export function withDescriptionNote(description: string, note: string | null): string {
  return [description, note].filter(Boolean).join(SEPARATOR)
}

/** The text without the note, when it still stands there as it was given; else the text as it is. */
function withoutNote(description: string, note: string): string {
  const text = SEPARATOR + description
  const given = SEPARATOR + note
  const at = text.indexOf(given)
  const after = text.slice(at + given.length)
  if (at < 0 || (after && !after.startsWith(SEPARATOR))) return description
  return (text.slice(0, at) + after).slice(SEPARATOR.length)
}

/** The note the form was last given, and whether the person has made it theirs. */
export interface GivenNote {
  text: string | null
  /** Changed or removed by the person: never taken out, and never put back. */
  edited: boolean
}

/**
 * The text and the note when another note is given, because its receipt was
 * taken off the booking or attached again: a note as it was given goes with
 * its receipt and comes back with it. One the person changed is theirs.
 */
export function followNote(
  description: string,
  given: GivenNote,
  note: string | null,
): { description: string; given: GivenNote } {
  const without = given.text === null ? description : withoutNote(description, given.text)
  const edited = given.text === null ? given.edited : without === description
  return {
    description: edited ? description : withDescriptionNote(without, note),
    given: { text: note, edited },
  }
}
