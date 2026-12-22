import { awaitsConfirmation, confirmedFigureWarnings } from './ink2/confirmed-figures'
import type { INK2Declaration, Ink2Check } from './ink2/types'
import type { Ink3Underlag } from './ink3/types'

/**
 * The INK2 and INK3 pages as three steps, like the moms page: Kontrollera
 * (what stops the return or waits for the person), Granska (the return as it
 * is filed) and Lämna in (to Skatteverket). Presentation only: every step is
 * reachable whatever these say, and what is filed or sent is the same.
 */
export type IncomeTaxStep = 1 | 2 | 3

/** A check Kontrollera made and found nothing in: INK2's against the books, INK3's that nothing is missing. */
export type IncomeTaxPassedCheck = Ink2Check | 'complete'

/** What Kontrollera holds for the person, each list in the words the page shows. */
export interface IncomeTaxCheckItems {
  /** What stops the return: the SRU file is refused, or the return lacks something it must have. */
  toFix: string[]
  /** How many figures the books propose wait for the person's word (INK2 awaitsConfirmation). */
  toConfirm: number
  /** What the person should know before filing, and need not act on. */
  warnings: string[]
  /** The checks that passed, in the order they are said. */
  passed: readonly IncomeTaxPassedCheck[]
}

/** Kontrollera of an INK2. A figure that waits says so in its own row, so its warning is not listed again. */
export function ink2CheckItems(
  declaration: Pick<INK2Declaration, 'warnings' | 'sruBlockers' | 'confirmedFigures' | 'passedChecks'>,
): IncomeTaxCheckItems {
  const toConfirm = declaration.confirmedFigures.filter(awaitsConfirmation)
  const saidByRow = new Set(confirmedFigureWarnings(toConfirm))
  return {
    toFix: declaration.sruBlockers,
    toConfirm: toConfirm.length,
    warnings: declaration.warnings.filter((warning) => !declaration.sruBlockers.includes(warning) && !saidByRow.has(warning)),
    passed: declaration.passedChecks ?? [],
  }
}

/** Kontrollera of an INK3. What the förening has left to give is among the blockers, so none means nothing is missing. */
export function ink3CheckItems(underlag: Pick<Ink3Underlag, 'warnings' | 'blockers'>): IncomeTaxCheckItems {
  return {
    toFix: underlag.blockers,
    toConfirm: 0,
    warnings: underlag.warnings.filter((warning) => !underlag.blockers.includes(warning)),
    passed: underlag.blockers.length === 0 ? ['complete'] : [],
  }
}

/** Nothing in Kontrollera stops the return or waits for the person's word. */
export function checkStepDone({ toFix, toConfirm }: IncomeTaxCheckItems): boolean {
  return toFix.length === 0 && toConfirm === 0
}

/**
 * The step the page opens on.
 *
 * - 3 (Lämna in) straight back from BankID, which the person left for from
 *   there, and once Skatteverket has the return or an underlag waits there:
 *   what is left is there (sign, send again, see that it is filed).
 * - 1 (Kontrollera) while it holds anything: something to put right, a figure
 *   to confirm, a warning to read before filing.
 * - 2 (Granska) otherwise.
 */
export function incomeTaxLandingStep({
  cameBack,
  atSkatteverket,
  check,
}: {
  cameBack: boolean
  atSkatteverket: boolean
  check: IncomeTaxCheckItems
}): IncomeTaxStep {
  if (cameBack || atSkatteverket) return 3
  return check.toFix.length > 0 || check.toConfirm > 0 || check.warnings.length > 0 ? 1 : 2
}
