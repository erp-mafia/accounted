import type { ArsredovisningUpplysningar } from './arsredovisning-upplysningar'
import type { Ink2InputCode } from './inputs'

/**
 * The boxes of the upplysningar om årsredovisningen on INK2S (SFL 31 kap.
 * 9 §) and which of them an answer ticks. Pure, with type imports only: the
 * INK2 page reads it too, and ./inputs would bring Zod into its first load.
 */

/** The yes/no upplysningar om årsredovisningen and their box pairs. */
export const INK2_UPPLYSNING_PAIRS = {
  uppdragstagare: { yes: '8040', no: '8041' },
  revision: { yes: '8044', no: '8045' },
} as const satisfies Record<string, { yes: Ink2InputCode; no: Ink2InputCode }>

export type Ink2Upplysning = keyof typeof INK2_UPPLYSNING_PAIRS

/** A pair's answer in saved field values: true (ja box), false (nej box) or null. */
export function upplysningAnswer(fieldValues: Record<string, unknown>, upplysning: Ink2Upplysning): boolean | null {
  const { yes, no } = INK2_UPPLYSNING_PAIRS[upplysning]
  if (fieldValues[yes] === true) return true
  if (fieldValues[no] === true) return false
  return null
}

/** One ticked box of an answered pair: its code, the question and the answer it gives. */
export interface UpplysningBox {
  code: string
  upplysning: Ink2Upplysning
  answer: boolean
}

/**
 * The ticked box of each answered pair in the form's order, 8040 or 8041 then
 * 8044 or 8045; none for an unanswered one. What the SRU file and the XBRL
 * instance file (upplysningarBoxes) and the Granska step shows, from one rule.
 */
export function upplysningarTicked(upplysningar: ArsredovisningUpplysningar): UpplysningBox[] {
  return (Object.keys(INK2_UPPLYSNING_PAIRS) as Ink2Upplysning[]).flatMap((upplysning) => {
    const answer = upplysningar[upplysning]
    if (answer === null) return []
    const { yes, no } = INK2_UPPLYSNING_PAIRS[upplysning]
    return [{ code: answer ? yes : no, upplysning, answer }]
  })
}
