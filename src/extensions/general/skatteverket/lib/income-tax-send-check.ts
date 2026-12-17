import { hasEnded } from '@/lib/dates/iso'
import { agreesInBooks, comparedAmount } from '@/lib/reports/declaration-tie'
import type { INK2Declaration } from '@/lib/reports/ink2/types'
import type { Ink3Underlag } from '@/lib/reports/ink3/types'
import { withoutSruAddressProblem } from '@/lib/reports/income-tax-xbrl'
import { SKV_STATUS_FINAL_TAX, type StoredIncomeTaxStatus } from './income-tax-status'

/**
 * What the send step checks of a year's INK2 or INK3 before it goes to
 * Skatteverket, beyond the figures the XBRL builders refuse: the product
 * "ska, i utformningen av sin tjänst, sträva efter att underlätta för
 * Slutanvändaren att skicka in korrekta uppgifter" (Allmänna villkor
 * Inkomstdeklaration 2-4 avsnitt 5).
 *
 *   Refused: a räkenskapsår that has not ended, and a year whose result is
 *   not moved to eget kapital, so that the balance sheet does not tie as it is
 *   filed. The declaration pages show both kinds of year, with the result
 *   added for the check only, so the figures can be followed during the year;
 *   what is filed has no such addition.
 *
 *   Asked: a return Skatteverket already has, or whose status could not be
 *   read, and every warning of the declaration page. The person may know the
 *   answer (the part is not needed, the figure is right), so they decide,
 *   having seen them.
 */

/** What the underlag says about itself. */
export interface IncomeTaxUnderlagCheck {
  /** The declaration page's warnings, in Swedish, less what only the SRU file needs. */
  warnings: string[]
  /** How much of årets resultat the balance sheet that is filed lacks, with its öre; 0 when none is filed (INK3SUF alone). */
  resultNotInEquity: number
  /** The räkenskapsår is closed, so the result has been moved wrong rather than not yet. */
  isClosed: boolean
}

export function ink2UnderlagCheck(declaration: INK2Declaration): IncomeTaxUnderlagCheck {
  return {
    warnings: withoutSruAddressProblem(declaration, declaration.warnings),
    resultNotInEquity: declaration.resultNotInEquity,
    isClosed: declaration.fiscalYear.isClosed,
  }
}

export function ink3UnderlagCheck(underlag: Ink3Underlag): IncomeTaxUnderlagCheck {
  return {
    warnings: underlag.warnings,
    resultNotInEquity: underlag.blanketter.includes('INK3R') ? underlag.resultNotInEquity : 0,
    isClosed: underlag.fiscalYear.isClosed,
  }
}

/** Why a räkenskapsår that is still running cannot be sent, or null once it has ended. */
export function yearNotEndedSv(raTom: string, today: string): string | null {
  if (hasEnded(raTom, today)) return null
  return `Räkenskapsåret slutar ${raTom}. Deklarationen kan skickas till Skatteverket när året är slut.`
}

/** Why the year cannot be sent until its result is moved to eget kapital, or null when it is. */
export function resultNotCarriedSv({ resultNotInEquity, isClosed }: Omit<IncomeTaxUnderlagCheck, 'warnings'>): string | null {
  if (agreesInBooks(resultNotInEquity, 0)) return null
  return (
    `Årets resultat är inte rätt fört till eget kapital: det skiljer ${comparedAmount(Math.abs(resultNotInEquity))}, ` +
    `så balansräkningen i deklarationen går inte ihop. ${isClosed ? 'Kontrollera bokslutet' : 'Gör klart bokslutet'}, ` +
    'och skicka deklarationen sedan.'
  )
}

/** What is asked about the year at Skatteverket: it has a return, it has decided the tax, or its status could not be read. */
export const FILED_QUESTIONS = ['filed', 'final_tax', 'unread'] as const
export type FiledQuestion = (typeof FILED_QUESTIONS)[number]

/** The question the status before the upload (statusBeforeUpload) leaves, or null when Skatteverket has no return. */
export function filedQuestion({ status, upToDate }: {
  status: Pick<StoredIncomeTaxStatus, 'current' | 'filed'> | null
  upToDate: boolean
}): FiledQuestion | null {
  if (status?.current?.status === SKV_STATUS_FINAL_TAX) return 'final_tax'
  if (status?.filed) return 'filed'
  return upToDate ? null : 'unread'
}

/** What the person is asked to confirm before the return is sent. */
export interface IncomeTaxSendQuestions {
  filed: FiledQuestion | null
  warnings: string[]
}

/**
 * The questions still open after what the person has confirmed, or null when
 * the return may be sent. A confirmation holds the exact texts that were
 * shown: a warning the person never saw (the books moved on in between) and
 * a state at Skatteverket that has changed are asked about again.
 */
export function openSendQuestions(
  asked: IncomeTaxSendQuestions,
  confirmed: Partial<IncomeTaxSendQuestions> | undefined,
): IncomeTaxSendQuestions | null {
  const seen = new Set(confirmed?.warnings ?? [])
  const filedOpen = asked.filed !== null && asked.filed !== (confirmed?.filed ?? null)
  const warningsOpen = asked.warnings.some((warning) => !seen.has(warning))
  return filedOpen || warningsOpen ? asked : null
}
