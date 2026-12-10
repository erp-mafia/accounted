import { truncateToWholeKronor, wholeKronaPercentage } from '@/lib/money'
import { SLP_RATE } from '@/lib/bookkeeping/slp-lines'
import type { EgenavgiftCategory } from './egenavgifter-calculator'
import type { EfDeclarationItem } from './types'

/**
 * NE R38 and R39: the owner's own pension savings and the särskild löneskatt
 * on them (Skatteverket, "Fylla i NE-bilagan, Skattemässiga justeringar").
 *
 *   R38: "Utgifter för eget pensionssparande ska du ha bokfört mot eget
 *        kapital, som eget uttag. Du gör avdraget genom att fylla i beloppet
 *        i R38. Detta belopp ska du även föra över till Inkomstdeklaration 1,
 *        punkt 10.6."
 *   R39: "Här fyller du därför i 24,26 procent av beloppet i R38."
 *   R13: "Om du har bokfört pensionsförsäkringspremier ska beloppet skrivas
 *        in här. Den som betalat premien drar av det belopp som får dras av
 *        i R38."
 *   Passive: "Om du driver passiv näringsverksamhet får du inte göra avdrag
 *        för pensionssparande."
 *
 * The amount is the owner's: it is booked as an eget uttag, so the books do
 * not name it. The 35 % and 10 prisbasbelopp limit depends on which year's
 * income the owner reckons from and on pension rights the app cannot see, so
 * it is shown in Skatteverket's words rather than computed. Whether a premium
 * was booked as a cost instead cannot be read either (R13 here takes only the
 * accounts the chart names as not deductible), so the R13 text is shown with
 * every entered premium.
 *
 * NEVER produces a journal entry: the avdrag is declaration-only.
 */
export interface PensionssparandeInput {
  /** What the owner paid in premiums or on a pensionssparkonto, kronor. */
  amount?: number
  category?: EgenavgiftCategory
}

export interface PensionssparandeResult {
  r38: number
  r39: number
  item: EfDeclarationItem | null
}

/** Skatteverket's limit, quoted: shown whenever an avdrag is claimed. */
export const PENSIONSSPARANDE_LIMIT =
  'Avdraget får vara högst 35 procent av inkomsten av näringsverksamheten före avdrag i R38, R39 och R43 och högst 10 prisbasbelopp, räknat på årets eller föregående års inkomst (Skatteverket). Kontrollera att beloppet ryms.'

/** The passive refusal, in Skatteverket's words. */
export const PENSIONSSPARANDE_PASSIVE =
  'Vid passiv näringsverksamhet får du inte göra avdrag för pensionssparande (Skatteverket). R38 och R39 är därför 0.'

/**
 * Skatteverket's R13 text, quoted: a premium booked as a cost is added back
 * in R13, or the avdrag is too large (twice over when R38 takes it too).
 */
export const PENSIONSSPARANDE_BOOKED_AS_COST =
  'Skatteverket om R13: "Om du har bokfört pensionsförsäkringspremier ska beloppet skrivas in här. Den som betalat premien drar av det belopp som får dras av i R38." En premie som är bokförd som kostnad och inte som eget uttag ska alltså också föras in i R13, annars blir avdraget för stort. Förhandsvisningens R13 tar bara med de konton som kontoplanen anger som ej avdragsgilla.'

export function calculatePensionssparande(input: PensionssparandeInput): PensionssparandeResult {
  const entered = Math.max(0, truncateToWholeKronor(input.amount ?? 0))
  if (entered === 0) return { r38: 0, r39: 0, item: null }

  if (input.category === 'passive') {
    return {
      r38: 0,
      r39: 0,
      item: {
        kind: 'pensionssparande',
        label: 'Eget pensionssparande: inget avdrag',
        description: PENSIONSSPARANDE_PASSIVE,
        amount: 0,
        ne_ruta: 'R38',
        computation: { entered, r38: 0, r39: 0, category: input.category },
        warnings: [PENSIONSSPARANDE_PASSIVE, PENSIONSSPARANDE_BOOKED_AS_COST],
      },
    }
  }

  const r38 = entered
  const r39 = wholeKronaPercentage(r38, SLP_RATE * 100)
  return {
    r38,
    r39,
    item: {
      kind: 'pensionssparande',
      label: 'Eget pensionssparande',
      description: `Avdrag ${r38} kr i NE R38, förs även till Inkomstdeklaration 1 punkt 10.6. Särskild löneskatt 24,26 % (${r39} kr) dras av i R39.`,
      amount: r38,
      ne_ruta: 'R38',
      computation: { entered, r38, slpRate: SLP_RATE, r39 },
      warnings: [PENSIONSSPARANDE_LIMIT, PENSIONSSPARANDE_BOOKED_AS_COST],
    },
  }
}
