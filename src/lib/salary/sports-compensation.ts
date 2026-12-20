/**
 * Idrottsersättning: pay from an ideell förening that promotes sport to an
 * idrottsutövare (a player, trainer, referee or the like), below half a
 * prisbasbelopp in the calendar year.
 *
 *   No arbetsgivaravgifter  SAL (2000:980) 2 kap. 19 §: avgiftsfri when the
 *                           pay from the association during the year has not
 *                           reached half a prisbasbelopp
 *   No skatteavdrag         SFL (2011:1244) 10 kap. 4 § 4: when the year's
 *                           pay can be assumed to stay below the same limit
 *   Declared                FK131 with FK001 0 on the individuppgift
 *                           (Skatteverket, "Betala ut ersättning i en ideell
 *                           förening")
 *
 * employees.sports_compensation is the employer's answer that the rule
 * applies to this person. A payslip calculated with it has no skatteavdrag
 * and no avgiftsunderlag, and SPORTS_COMPENSATION_CATEGORY is frozen on the
 * row (salary_run_employees.avgifter_category), which is what the AGI reads.
 * A tick changed later does not move a calculated month, but a correction of
 * that month reads the tick of today, and says so when it changes the month.
 *
 * The limit is followed, not enforced: the calculation and the review before
 * approval warn when the year's pay (sports-compensation-year.ts) reaches it,
 * and the payslip is still calculated as the tick says. From that month the
 * avgifter are due on what was paid earlier in the year too (SAL 2 kap.
 * 24 §), which the employer corrects month by month. The warning stays after
 * the tick is gone, until no earlier month is left without avgifter.
 *
 * Pure.
 */
import { roundOre } from '@/lib/money'

/** salary_run_employees.avgifter_category of a payslip calculated as idrottsersättning. */
export const SPORTS_COMPENSATION_CATEGORY = 'sports_compensation' as const

/** Half the year's prisbasbelopp: the exemption is gone when the year's pay reaches it. */
export function sportsCompensationLimit(prisbasbelopp: number): number {
  return roundOre(prisbasbelopp / 2)
}

/** Whether the year's pay has reached the limit: "inte har uppgått till" makes the limit itself too much. */
export function reachesSportsCompensationLimit(yearPay: number, prisbasbelopp: number): boolean {
  return roundOre(yearPay) >= sportsCompensationLimit(prisbasbelopp)
}

/**
 * How the earlier months get their avgifter once the limit is reached: each
 * moves from FK131 to FK011 with FK001 still 0. No tax is withheld for a
 * month paid before the limit (Skatteverket, "Betala ut ersättning i en ideell
 * förening": "Föreningen ska bara dra skatt på lönen i augusti").
 */
export const SPORTS_COMPENSATION_CORRECT_EARLIER = {
  sv: 'Korrigera de tidigare lönekörningarna. Drogs ingen skatt i dem, sätt skatteavdraget till 0 kr (Avancerat läge): skatt dras bara från och med månaden då gränsen nåddes. Rensa där också ett avgiftsunderlag som justerats till 0 kr för hand.',
  en: 'Correct the earlier salary runs. If no tax was withheld in them, set the tax withholding to SEK 0 (Advanced mode): tax is withheld only from the month the limit was reached. Also clear a contribution basis that was adjusted to SEK 0 by hand there.',
} as const

export const SPORTS_COMPENSATION_FORM_ERROR =
  'Idrottsersättning gäller bara en allmännyttig ideell förening som främjar idrott (socialavgiftslagen 2 kap. 19 §)'

/** Avgifter typed in on a payslip that declares none (FK131): refused when saved, at the approval, and by the AGI. */
export const SPORTS_COMPENSATION_AVGIFT_ERROR =
  'Lönebeskedet är beräknat som idrottsersättning, som inte är underlag för arbetsgivaravgifter. ' +
  'Rensa justeringen av arbetsgivaravgiften i Avancerat läge. ' +
  'Ska avgifter betalas, ta bort markeringen Idrottsersättning på den anställde och beräkna om.'
