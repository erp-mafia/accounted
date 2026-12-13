/**
 * How much of the year's friskvårdsbidrag an employee has used, said where an
 * utlägg on 7699 is booked: on the Utlägg page, in the Underlag dialog and in
 * the proposal an agent stages.
 *
 * The rule (Skatteverket, "Personalvårdsförmån, motion och friskvård", IL 11
 * kap. 11-12 §§):
 *   - an employer may pay out at most 5 000 kr a year to an employee against
 *     receipts; the amount of each year is salary_payroll_config.friskvard_cap;
 *   - above it the employee is taxed on the whole benefit, not the excess, and
 *     the employer pays arbetsgivaravgifter on it;
 *   - an activity counts in the year the employee paid for it. One paid in
 *     November or December may be reimbursed with the next year's bidrag when
 *     the payroll routines put it there, and counts in that year then;
 *   - an activity the employer chooses and pays itself is a naturaförmån with
 *     no fixed limit, so a purchase on the company's own card is not counted.
 *
 * What is counted is the gross amount of the employee's utlägg on 7699 with a
 * receipt date in the year, repaid or not: what the company pays out. 7699 is
 * Övriga personalkostnader, so the sentences name the account. Nothing is
 * refused: the rest is the person's to judge. The register is the source, so
 * the count follows it: a receipt split over accounts counts whole under the
 * one account its claim is stored with, a rättelse of the verifikat does not
 * move it, and a proposal waiting for approval is not in it yet.
 *
 * Pure, and imported by the client; the read is friskvard-allowance-read.ts.
 */
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { sumOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'

/** 7699, the account friskvård is booked on (the personnel_wellness template). */
export const FRISKVARD_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'staff_wellness')

/** The allowance of one employee and year, and what their registered utlägg have used of it. */
export interface FriskvardAllowance {
  year: number
  limit_sek: number
  used_sek: number
}

/** The allowance with the utlägg being booked counted in. */
export interface FriskvardAllowanceAfter {
  year: number
  limit_sek: number
  used_before_sek: number
  used_after_sek: number
  over_limit: boolean
}

/** Whether an utlägg on this account by this claimant counts against an allowance. The owner's own has no employee. */
export function countsAsFriskvard(expenseAccount: string | null | undefined, employeeId: string | null | undefined): boolean {
  return !!employeeId && expenseAccount === FRISKVARD_ACCOUNT
}

export function friskvardAfter(allowance: FriskvardAllowance, amountSek: number): FriskvardAllowanceAfter {
  const usedAfter = sumOre([allowance.used_sek, amountSek])
  return {
    year: allowance.year,
    limit_sek: allowance.limit_sek,
    used_before_sek: allowance.used_sek,
    used_after_sek: usedAfter,
    over_limit: usedAfter > allowance.limit_sek,
  }
}

/** A receipt that may belong to the next year's bidrag instead. */
export function mayCountNextYear(expenseDate: string): boolean {
  return Number(expenseDate.slice(5, 7)) >= 11
}

/**
 * The allowance in words for the doors without a screen of their own (the
 * approval card, the agent, the API). The page says the same from its own
 * messages (expense_claims.friskvard_*).
 */
export function friskvardSentences(
  after: FriskvardAllowanceAfter,
  claimantName: string,
  expenseDate: string,
): { sv: string; en: string } {
  const used = formatCurrency(after.used_after_sek)
  const limit = formatCurrency(after.limit_sek)
  const sv = [
    `Friskvård ${after.year}: med det här utlägget har ${claimantName} utlägg på ${FRISKVARD_ACCOUNT} för ${used}. Skattefritt upp till ${limit} per år.`,
  ]
  const en = [
    `Friskvård ${after.year}: with this claim, ${claimantName} has expense claims of ${used} on ${FRISKVARD_ACCOUNT}. Tax-free up to ${limit} a year.`,
  ]
  if (after.over_limit) {
    sv.push('Betalas mer än så ut som friskvårdsbidrag för året är hela beloppet skattepliktigt för den anställda, inte bara det som är över.')
    en.push('If more than that is paid out as friskvårdsbidrag for the year, the whole amount is taxable for the employee, not only the part above.')
    if (mayCountNextYear(expenseDate)) {
      sv.push('Ett kvitto från november eller december kan höra till nästa års bidrag om era lönerutiner gör att det ersätts då. Här räknas det på kvittots år.')
      en.push("A receipt from November or December may belong to the next year's allowance if your payroll routines mean it is reimbursed then. Here it counts in the year of the receipt.")
    }
  }
  return { sv: sv.join(' '), en: en.join(' ') }
}
