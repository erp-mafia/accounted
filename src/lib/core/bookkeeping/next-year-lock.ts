import { periodLockVerdict, type PeriodLockFacts } from './period-status'

/**
 * Why the year-end close cannot book in the next year, or null when it can:
 * that year is closed or locked, and the period-lock trigger refuses every
 * verifikat in it. Every close books there, whatever the legal form (the
 * ingående balans, and the omföring for a form that carries its result), and
 * it does so after this year is locked and closed. Asked before anything is
 * posted, so the close never stops halfway.
 *
 * The way out for a year whose bokslut was made in an earlier program is
 * Klarmarkera: it closes this year without booking anything in the next one.
 *
 * The company lock date is not asked about here: one that covers the next
 * year's first day covers this year's last day too, which readiness and the
 * staging refuse on their own (COMPANY_LOCK_DATE).
 *
 * The year is named by its dates, not its name: a name is text a user typed.
 */
export function nextYearLockSentences(
  next: PeriodLockFacts & { period_start: string; period_end: string },
): { sv: string; en: string } | null {
  const { status } = periodLockVerdict(next.period_start, null, next).status
  if (status === 'open') return null
  const [stateSv, openSv, stateEn, openEn] =
    status === 'closed'
      ? ['stängt', 'Öppna det året igen', 'closed', 'Reopen that year']
      : ['låst', 'Lås upp det året', 'locked', 'Unlock that year']
  return {
    sv:
      `Nästa räkenskapsår (${next.period_start} till ${next.period_end}) är ${stateSv}, så bokslutet kan inte bokföra dess ingående balans. ` +
      `${openSv} under Inställningar → Räkenskapsår och gör sedan bokslutet. ` +
      'Är bokslutet för det här året redan gjort i ett tidigare program: välj Klarmarkera för det här året i stället.',
    en:
      `The next fiscal year (${next.period_start} to ${next.period_end}) is ${stateEn}, so the year-end closing cannot book its opening balances. ` +
      `${openEn} under Settings → Fiscal years, then run the closing. ` +
      'If the closing for this year was already made in an earlier program, mark this year as closed in a previous system (Klarmarkera) instead.',
  }
}
