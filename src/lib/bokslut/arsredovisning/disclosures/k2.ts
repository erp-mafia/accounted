/**
 * The notes of a K2 årsredovisning (BFNAR 2016:10) that only the person can
 * write. Every other K2 note is built from the books or from an answer of
 * its own (build-data.ts, buildK2Noter); these are asked for when the books
 * say the year owes them, and the year cannot be locked without their text.
 */
import { formatNoteKronor } from '../pdf-format'
import { REVALUATION_RESERVE_NOTE } from './revaluation-reserve'
import type { DisclosureFacts } from './facts'
import type { DisclosureRequirement } from './types'

/** What the books say about the notes a K2 year may owe. */
export interface K2DisclosureFacts extends Pick<DisclosureFacts, 'revaluationReserveChanged'> {
  /** The uppskrivningsfond in the year's two balance sheets, whole kronor. */
  revaluationReserve: { opening: number; closing: number }
}

export const K2_REQUIREMENTS: ReadonlyArray<DisclosureRequirement<K2DisclosureFacts>> = [
  {
    ...REVALUATION_RESERVE_NOTE,
    code: 'AR-NOTE-REVALUATION-RESERVE',
    sources: ['ÅRL 5 kap. 11 §', 'K2 4.12'],
    frameworks: ['k2'],
    sizes: ['smaller'],
    // The paragraph's four points: the table of changes in equity holds the
    // amounts of the first three, but the note is where the law asks for them.
    textLabel:
      'Ange fondens storlek vid årets början och slut, vad som har satts av till fonden och hur det har behandlats skattemässigt, vad som har förts från fonden och hur det har använts, och det värde tillgångarna skulle ha haft i balansräkningen utan uppskrivning.',
    hint: ({ facts }) =>
      `Enligt balansräkningen var fonden ${formatNoteKronor(facts.revaluationReserve.opening)} kr vid årets början och ${formatNoteKronor(facts.revaluationReserve.closing)} kr vid årets slut.`,
  },
]
