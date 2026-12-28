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
  /** What the fund opens on, was raised and lowered by, and closes on, whole kronor (equity-specification.ts). */
  revaluationReserveYear: ReadonlyArray<{ label: string; amount: number }>
}

/** The fund's year as its note prints it, an amount per line. */
function reserveLines({ revaluationReserveYear }: K2DisclosureFacts): string[] {
  return revaluationReserveYear.map(({ label, amount }) => `${label} ${formatNoteKronor(amount)} kr`)
}

export const K2_REQUIREMENTS: ReadonlyArray<DisclosureRequirement<K2DisclosureFacts>> = [
  {
    ...REVALUATION_RESERVE_NOTE,
    code: 'AR-NOTE-REVALUATION-RESERVE',
    sources: ['ÅRL 5 kap. 11 §', 'K2 4.12'],
    frameworks: ['k2'],
    sizes: ['smaller'],
    // The paragraph's four points less the amounts the note prints itself.
    textLabel:
      'Ange hur det som har satts av till fonden har behandlats skattemässigt, hur det som har förts från fonden har använts, och det värde tillgångarna skulle ha haft i balansräkningen utan uppskrivning.',
    hint: ({ facts }) => `Noten skriver själv ut fondens belopp: ${reserveLines(facts).join('; ')}.`,
    render: ({ facts }, answer) => {
      const text = answer.text?.trim()
      return text ? `${reserveLines(facts).join('\n')}\n\n${text}` : null
    },
  },
]
