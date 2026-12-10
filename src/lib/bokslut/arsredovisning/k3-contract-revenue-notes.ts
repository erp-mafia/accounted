import { roundOre } from '@/lib/money'
import { roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import { contractRevenueDisclosures } from '@/lib/bokslut/pagaende-arbeten/disclosures'
import type { ContractRevenueYearFigures } from '@/lib/bokslut/pagaende-arbeten/register'
import { noteFiguresBody, type NoteFigures } from './note-figures'
import type { NoteEntry } from './types'

/**
 * The notes on pågående arbeten of a K3 year (K3 kapitel 23), from the
 * register's year (pagaende-arbeten/register.ts, contractRevenueOfYear):
 * its figures as they stand when they tie to the books, since a restatement
 * that leaves each net unchanged books nothing new, else its latest
 * booking, held against the books.
 *
 * Under successiv vinstavräkning the upparbetade intäkt of each uppdrag is
 * reduced by what has been invoiced on it, K3 (BFNAR 2012:1) 23.27:
 * "Upparbetade intäkter för vart och ett av uppdragen ska minskas med de
 * belopp som fakturerats." The net is an asset on Upparbetad men ej
 * fakturerad intäkt (1620) or a liability on Fakturerad men ej upparbetad
 * intäkt (2450). That is a kvittning, an avvikelse from ÅRL 2 kap. 4 §
 * första stycket 6 (K3 kapitel 8, kommentaren: "Exempel på avvikelse genom
 * kvittning finns i punkterna 21.10 och 23.27"), and the 23.27 kommentar
 * says what it takes: "Enligt 5 kap. 5 § andra stycket ÅRL ska en upplysning
 * lämnas i not om de bruttobelopp som kvittas mot varandra". ÅRL 5 kap. 5 §
 * asks too for the skälen for the avvikelse and an assessment of its effect
 * on ställning and resultat, and binds the mindre företag as well
 * (5 kap. 1 §: "Mindre och större företag ska i noter lämna upplysningar
 * enligt 4-24 §§").
 *
 * One note per balance sheet post, as the K3 element list (K3 aktiebolag
 * 2021-10-31, rev 2026-08-31, sheet Noter) has them: NotUpparbetadEjFaktureradIntakt
 * and NotFaktureradEjUpparbetadIntakt, each with its gross amounts, the
 * redovisat värde (the post itself, which the note repeats) and a comment
 * of its own concept. One column: a mindre företag gives jämförelsetal only
 * in a note on merged posts (K3 3.5 kommentaren).
 *
 * The färdigställandemetod books the incurred costs (1471) and the invoiced
 * amounts (2431) gross (calculator.ts): it nets nothing and has no such
 * note. The amounts of 23.30 (upparbetade intäkter, fakturerade belopp and
 * innehållna belopp of the uppdrag in progress) are a större företag's.
 */

export const ACCRUED_REVENUE_NOTE_TITLE = 'Upparbetad men ej fakturerad intäkt'
export const BILLED_IN_ADVANCE_NOTE_TITLE = 'Fakturerad men ej upparbetad intäkt'

const NETTING = 'Enligt K3 punkt 23.27 har den upparbetade intäkten på varje uppdrag minskats med det belopp som fakturerats på uppdraget.'

interface ContractRevenueNoteInput {
  /** The register's latest booking of the year; null when it booked nothing. */
  booked: ContractRevenueYearFigures | null
  /** The register's figures as they stand, when they are the year's (currentContractRevenueYear); null otherwise. */
  current: ContractRevenueYearFigures | null
  /** What the post's accounts hold on the balansdag, unrounded, debit positive. */
  onBooks: (post: string) => number
  /** The post as the balance sheet prints it (whole kronor); undefined when it does not print it. */
  printed: (post: string) => number | undefined
}

interface NoteSpec {
  title: string
  post: string
  /** The post is a liability: its value is the credit balance. */
  credit: boolean
  /** The gross amount the post starts from, and the one deducted from it. */
  gross: { label: string; concept: string; amount: number }
  deducted: { label: string; concept: string; amount: number }
  commentConcept: string
  /** Which uppdrag the note holds, when it needs saying. */
  holds: string | null
  /** What the balance sheet would carry more of without the kvittning. */
  higherBy: string
}

/** The nets the year's successiv positions give on 1620 (debit positive) and 2450 (credit positive), each against the post's books. */
function postsTie(year: ContractRevenueYearFigures, onBooks: (post: string) => number): boolean {
  const { assets, liabilities } = contractRevenueDisclosures(year, year.contracts).nettedGross
  return (
    roundOre(assets.upparbetat - assets.fakturerat) === roundOre(onBooks('UpparbetadEjFaktureradIntakt'))
    && roundOre(liabilities.fakturerat - liabilities.upparbetat) === roundOre(-onBooks('FaktureradEjUpparbetadIntakt'))
  )
}

/**
 * The notes, their errors, and the register's year they give: the figures
 * as they stand when they tie to the books, else the latest booking, else
 * the figures. A method changed to the färdigställandemetod nets nothing,
 * so its figures tie only once 1620 and 2450 are cleared: until that
 * change is booked, the balance sheet still carries the successiv booking,
 * and the note on its gross amounts stays (ÅRL 5 kap. 5 §, K3 23.27).
 */
export function contractRevenueNotes(
  input: ContractRevenueNoteInput,
): { notes: NoteEntry[]; errors: string[]; year: ContractRevenueYearFigures | null } {
  const { current } = input
  const year =
    current && postsTie(current, input.onBooks) ? current : (input.booked ?? current)
  if (!year || year.method !== 'successiv') return { notes: [], errors: [], year }
  const { assets, liabilities } = contractRevenueDisclosures(year, year.contracts).nettedGross
  const notes: NoteEntry[] = []
  const errors: string[] = []

  const note = (spec: NoteSpec) => {
    if (spec.gross.amount === 0 && spec.deducted.amount === 0) return
    const carrying = roundOre(spec.gross.amount - spec.deducted.amount)
    const onBooks = roundOre((spec.credit ? -1 : 1) * input.onBooks(spec.post))
    const ties = carrying === onBooks
    if (!ties) {
      // The year is not booked as the register states it, the booking was
      // reversed, or the post holds more than the register booked: the
      // gross amounts behind the rest are not known.
      errors.push(
        `${spec.title}: balansräkningen tar upp ${roundWhole(onBooks)} kr men registret över pågående arbeten anger ${roundWhole(carrying)} kr. Noten ska ange bruttobeloppen bakom hela posten (ÅRL 5 kap. 5 §, K3 punkt 23.27): bokför året i registret igen, eller rätta det som bokförts på posten utanför registret.`,
      )
    }
    // The redovisat värde is the post: the balance sheet's own figure when the note ties to it.
    const printed = input.printed(spec.post)
    const figures: NoteFigures = {
      rows: [
        { kind: 'amount', label: spec.gross.label, concept: spec.gross.concept, amount: spec.gross.amount },
        { kind: 'amount', label: spec.deducted.label, concept: spec.deducted.concept, amount: spec.deducted.amount, deducted: true },
        { kind: 'amount', label: 'Redovisat värde', concept: spec.post, amount: ties && printed !== undefined ? printed : carrying, sum: true },
      ],
      comment: [
        NETTING,
        spec.holds,
        'Kvittningen påverkar inte resultatet.',
        `Utan den hade både tillgångarna och skulderna varit högre med ${spec.higherBy} ovan.`,
      ]
        .filter(Boolean)
        .join(' '),
      commentConcept: spec.commentConcept,
    }
    notes.push({ number: 0, title: spec.title, body: noteFiguresBody(figures), figures })
  }

  note({
    title: ACCRUED_REVENUE_NOTE_TITLE,
    post: 'UpparbetadEjFaktureradIntakt',
    credit: false,
    gross: { label: 'Upparbetad intäkt', concept: 'UpparbetadEjFaktureradIntaktUpparbetat', amount: assets.upparbetat },
    deducted: { label: 'Fakturerat belopp', concept: 'UpparbetadEjFaktureradIntaktFakturerat', amount: assets.fakturerat },
    commentConcept: 'NotUpparbetadEjFaktureradIntaktKommentar',
    holds: null,
    higherBy: 'det fakturerade beloppet',
  })
  note({
    title: BILLED_IN_ADVANCE_NOTE_TITLE,
    post: 'FaktureradEjUpparbetadIntakt',
    credit: true,
    gross: { label: 'Fakturerat belopp', concept: 'FaktureradEjUpparbetadIntaktFakturerat', amount: liabilities.fakturerat },
    deducted: { label: 'Upparbetad intäkt', concept: 'FaktureradEjUpparbetadIntaktUpparbetat', amount: liabilities.upparbetat },
    commentConcept: 'NotFaktureradEjUpparbetadIntaktKommentar',
    holds: 'På uppdragen i noten är det fakturerade beloppet större än den upparbetade intäkten.',
    higherBy: 'den upparbetade intäkten',
  })
  return { notes, errors, year }
}
