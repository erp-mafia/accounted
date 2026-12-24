import type { Ink3Inputs, Ink3Treatment } from './types'

/**
 * What the INK3 page edits, and how a read of the stored inputs lands in it.
 * Pure and type-only, so a client component can import it.
 */

/** What the screen edits: amounts as typed text until saved. */
export interface Ink3Draft {
  allmannyttig: boolean | null
  treatments: Record<string, Ink3Treatment>
  values: Record<string, string | boolean>
  /** First-page rutor (1.3, 1.4, 1.7-1.15) as typed text. */
  firstPage: Record<string, string>
}

export function ink3DraftFromInputs(inputs: Ink3Inputs): Ink3Draft {
  const values: Record<string, string | boolean> = {}
  for (const [code, value] of Object.entries(inputs.fieldOverrides)) {
    values[code] = typeof value === 'number' ? String(value) : value
  }
  const firstPage: Record<string, string> = {}
  for (const [ruta, value] of Object.entries(inputs.firstPage ?? {})) firstPage[ruta] = String(value)
  return { allmannyttig: inputs.allmannyttig, treatments: { ...inputs.accountTreatments }, values, firstPage }
}

/** The screen holds changes that are not saved: the draft is not what is stored. */
export function ink3DraftUnsaved(draft: Ink3Draft, saved: Ink3Inputs): boolean {
  const stored = ink3DraftFromInputs(saved)
  return (
    draft.allmannyttig !== stored.allmannyttig ||
    entriesDiffer(draft.treatments, stored.treatments) ||
    entriesDiffer(draft.values, stored.values) ||
    entriesDiffer(draft.firstPage, stored.firstPage)
  )
}

/** Whatever the order: a figure cleared and typed again comes last. */
function entriesDiffer(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].some((key) => a[key] !== b[key])
}

/** The page between reads: what is stored, what is on screen, and what a save in flight sent. */
export interface Ink3Editing {
  saved: Ink3Inputs
  draft: Ink3Draft
  sent: Ink3Draft | null
  /** A read that landed while the save was in flight. */
  held?: Ink3Inputs
  /** What failed saves sent: stored all the same when only the answer was lost. */
  failed?: readonly Ink3Draft[]
}

/**
 * The stored inputs were read. A read that lands while a save is in flight is
 * held: it cannot tell whether it saw that save, and what it changed on screen
 * would look typed to the save's answer. That answer and the reload after it
 * bring what is stored; only a failed save takes the held read.
 */
export function ink3AfterReload(editing: Ink3Editing | null, stored: Ink3Inputs): Ink3Editing {
  if (!editing) return { saved: stored, draft: ink3DraftFromInputs(stored), sent: null }
  if (editing.sent) return { ...editing, held: stored }
  const bases = [ink3DraftFromInputs(editing.saved), ...(editing.failed ?? [])]
  const draft = bases.reduce((read, base) => keepEdits(read, editing.draft, base), ink3DraftFromInputs(stored))
  return { saved: stored, draft, sent: null }
}

/** The save answered with what it stored. */
export function ink3AfterSave(editing: Ink3Editing, stored: Ink3Inputs): Ink3Editing {
  const draft = keepEdits(ink3DraftFromInputs(stored), editing.draft, editing.sent ?? editing.draft)
  return { saved: stored, draft, sent: null }
}

/**
 * The save failed: what is on screen stays unsaved, over the newest read. That
 * read, or one still on its way, may hold what the save sent, so a figure put
 * back to its old value after Spara was pressed is an edit too.
 */
export function ink3AfterFailedSave({ saved, draft, sent, held, failed = [] }: Ink3Editing): Ink3Editing {
  const editing = { saved, draft, sent: null, failed: sent ? [...failed, sent] : failed }
  return held ? ink3AfterReload(editing, held) : editing
}

/** Ångra: the screen shows what is stored, and nothing typed before it counts as an edit. */
export function ink3AfterDiscard({ saved }: Ink3Editing): Ink3Editing {
  return { saved, draft: ink3DraftFromInputs(saved), sent: null }
}

/**
 * The draft once the stored inputs are read: the save's answer, or the
 * reload after it. What was changed since `base` (what the save sent, or
 * what was last read) stays as the person left it; everything else is as
 * `read`. So a figure typed while Spara saves or the page reloads is kept,
 * and stays unsaved.
 */
function keepEdits(read: Ink3Draft, current: Ink3Draft, base: Ink3Draft): Ink3Draft {
  return {
    allmannyttig: current.allmannyttig !== base.allmannyttig ? current.allmannyttig : read.allmannyttig,
    treatments: keepChanged(read.treatments, current.treatments, base.treatments),
    values: keepChanged(read.values, current.values, base.values),
    firstPage: keepChanged(read.firstPage, current.firstPage, base.firstPage),
  }
}

/** The stored entries, with each key changed since `base` taken from `current`: set, or cleared. */
function keepChanged<V>(
  read: Readonly<Record<string, V>>,
  current: Readonly<Record<string, V>>,
  base: Readonly<Record<string, V>>,
): Record<string, V> {
  const next = { ...read }
  for (const key of new Set([...Object.keys(current), ...Object.keys(base)])) {
    if (current[key] === base[key]) continue
    if (Object.hasOwn(current, key)) next[key] = current[key]
    else delete next[key]
  }
  return next
}
