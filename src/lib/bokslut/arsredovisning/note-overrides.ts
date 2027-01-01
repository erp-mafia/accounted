import type { NoteEntry } from './types'

/**
 * User-edited note texts for the årsredovisning.
 *
 * The generated text stays the default; an override replaces only the body
 * of one note, keyed by a stable note key (never the note number, which
 * shifts with the notes present). Only text notes are editable: a note whose
 * body is computed from the books (anläggningstillgångar, medelantal,
 * uppskjutna skatter, aktiekapital) must keep tying to the statements, and
 * the ställda säkerheter / eventualförpliktelser / koncern notes already
 * have their own fields.
 *
 * A key belongs to one framework. Note 1 names the allmänna råd the year
 * follows, so a text written for a K3 year must never print in a K2 one: K2's
 * note 1 has a key of its own.
 */
export const EDITABLE_NOTE_KEYS = [
  'redovisningsprinciper',
  'vasentliga_handelser_efter_balansdagen',
  'redovisningsprinciper_k2',
] as const

export type EditableNoteKey = (typeof EDITABLE_NOTE_KEYS)[number]

type NoteFramework = 'k2' | 'k3'

/**
 * Said to an agent before it proposes a note for a K2 year: one note text can
 * be rewritten there, and no note can be added (buildK2Noter builds the
 * form's own set, which the iXBRL filing is made from).
 */
export const K2_NOTE_RULES =
  'K2: a note of your own cannot be added, and the only note text that can be rewritten is note 1, redovisnings- och värderingsprinciper (note_overrides.redovisningsprinciper_k2), which must still say that the årsredovisning follows årsredovisningslagen and BFNAR 2016:10. The other notes are filled from the books and the disclosure fields. Ställda säkerheter and eventualförpliktelser print only when there is something to state. What a note cannot hold goes in the förvaltningsberättelse texts: description (allmänt om verksamheten) or important_events (väsentliga händelser under räkenskapsåret).'

export type NoteOverrides = Partial<Record<EditableNoteKey, string>>

/** Max length of one override (API cap; the DB CHECK bounds the whole object). */
export const NOTE_OVERRIDE_MAX_LENGTH = 8000

const EDITABLE_NOTES: Record<EditableNoteKey, { framework: NoteFramework; title: string }> = {
  redovisningsprinciper: { framework: 'k3', title: 'Redovisnings- och värderingsprinciper' },
  vasentliga_handelser_efter_balansdagen: { framework: 'k3', title: 'Väsentliga händelser efter balansdagen' },
  redovisningsprinciper_k2: { framework: 'k2', title: 'Redovisnings- och värderingsprinciper' },
}

/**
 * The title the note is printed under, or null for a key that is no editable
 * note. Two keys can share a title, one per framework: those say which.
 */
export function editableNoteTitle(key: string): string | null {
  if (!isEditableNoteKey(key)) return null
  const { framework, title } = EDITABLE_NOTES[key]
  const shared = EDITABLE_NOTE_KEYS.some((other) => other !== key && EDITABLE_NOTES[other].title === title)
  return shared ? `${title} (${framework.toUpperCase()})` : title
}

/** How the year is reported (fiscal_period_frameworks). */
interface ReportedYear {
  framework: NoteFramework
  change_reason: string | null
}

/**
 * A year that switched to K2: its note 1 states the reasons (BFNAR 2012:4
 * punkt 3), and an own text would replace them, so it is not printed.
 */
export function noteOneStatesTheSwitch(year: ReportedYear): boolean {
  return year.framework === 'k2' && Boolean(year.change_reason?.trim())
}

/** Whether the year's årsredovisning prints an own text of this note. */
export function printsOwnNoteText(key: string, year: ReportedYear): boolean {
  return isEditableNoteKey(key) && EDITABLE_NOTES[key].framework === year.framework && !noteOneStatesTheSwitch(year)
}

export function isEditableNoteKey(value: string): value is EditableNoteKey {
  return (EDITABLE_NOTE_KEYS as readonly string[]).includes(value)
}

export function editableNoteKeyForTitle(title: string, framework: NoteFramework): EditableNoteKey | null {
  return (
    EDITABLE_NOTE_KEYS.find(
      (key) => EDITABLE_NOTES[key].framework === framework && EDITABLE_NOTES[key].title === title,
    ) ?? null
  )
}

/**
 * Whether the company's own K2 note 1 leaves out what it has to state: that
 * the årsredovisning follows årsredovisningslagen and BFNAR 2016:10 (K2
 * punkt 18.3 a). The rest of the text is the company's: K2 lets a company
 * state more than it has to (the comment to punkt 18.1).
 */
export function k2PrinciplesMissing(notes: readonly NoteEntry[]): boolean {
  const own = notes.find((note) => note.key === 'redovisningsprinciper_k2' && note.generated_body !== undefined)
  if (!own) return false
  return !/årsredovisningslag|(?<!\p{L})ÅRL(?!\p{L})/iu.test(own.body) || !/BFNAR\s+2016:10/i.test(own.body)
}

/**
 * Keep only known keys with non-blank text. Blank means "use the generated
 * text", so it is dropped rather than stored.
 */
export function normalizeNoteOverrides(value: unknown): NoteOverrides {
  const result: NoteOverrides = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [key, text] of Object.entries(value as Record<string, unknown>)) {
    if (!isEditableNoteKey(key) || typeof text !== 'string') continue
    if (text.trim() === '') continue
    result[key] = text
  }
  return result
}

/**
 * Tag the editable notes with their key and swap in the user's text. The
 * generated body travels along on overridden notes so the studio can offer
 * "reset to generated text" without another round trip.
 */
export function applyNoteOverrides(
  notes: NoteEntry[],
  overrides: NoteOverrides,
  framework: NoteFramework,
): NoteEntry[] {
  return notes.map((note) => {
    const key = editableNoteKeyForTitle(note.title, framework)
    if (!key) return note
    const override = overrides[key]
    if (override === undefined) return { ...note, key }
    return { ...note, key, body: override, generated_body: note.body }
  })
}
