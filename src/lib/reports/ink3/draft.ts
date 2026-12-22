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
  return JSON.stringify(draft) !== JSON.stringify(ink3DraftFromInputs(saved))
}

/**
 * The draft once the stored inputs are read: the save's answer, or the
 * reload after it. What was changed since `base` (what the save sent, or
 * what was last read) stays as the person left it; everything else reads as
 * stored. So a figure typed while Spara saves or the page reloads is kept,
 * and stays unsaved.
 */
export function ink3DraftAfterRead(stored: Ink3Inputs, current: Ink3Draft, base: Ink3Draft): Ink3Draft {
  const read = ink3DraftFromInputs(stored)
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
