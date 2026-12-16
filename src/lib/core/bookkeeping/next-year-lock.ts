import { periodLockVerdict, type PeriodLockFacts } from './period-status'
import { PERIOD_HAS_UNFINISHED_SIE_IMPORT } from './sie-import-hold'

/** The refusal, with the code each door answers it by. */
export interface NextYearRefusal {
  /** The readiness check's blocker. */
  blocker: 'NEXT_PERIOD_LOCKED' | 'NEXT_PERIOD_IMPORT_UNFINISHED'
  /** The registry's code, for a door that refuses before readiness has run. */
  errorCode: 'YEAR_END_NEXT_YEAR_LOCKED' | typeof PERIOD_HAS_UNFINISHED_SIE_IMPORT
  sv: string
  en: string
}

/**
 * Why the year-end close cannot book in the next year, or null when it can.
 * A closed or locked year takes no verifikat (enforce_period_lock), and one an
 * SIE import still holds takes no ingående balans until the import is finished
 * or undone (guard_sie_held_entry). Every close books there, whatever the
 * legal form (the ingående balans, and the omföring for a form that carries
 * its result), and it does so after this year is locked and closed. Asked
 * before anything is posted, so the close never stops halfway.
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
export function nextYearRefusal(
  next: PeriodLockFacts & { period_start: string; period_end: string; import_hold?: string | null },
): NextYearRefusal | null {
  const { status } = periodLockVerdict(next.period_start, null, next).status
  if (status === 'open') {
    if (!next.import_hold) return null
    return {
      blocker: 'NEXT_PERIOD_IMPORT_UNFINISHED',
      errorCode: PERIOD_HAS_UNFINISHED_SIE_IMPORT,
      sv:
        `En SIE-import för nästa räkenskapsår (${next.period_start} till ${next.period_end}) är inte klar, så bokslutet kan inte bokföra dess ingående balans. ` +
        'Vänta tills importen är klar, eller öppna den via Visa import överst på sidan och tryck Fortsätt eller Ångra import. Gör sedan bokslutet.',
      en:
        `An SIE import for the next fiscal year (${next.period_start} to ${next.period_end}) is not finished, so the year-end closing cannot book its opening balances. ` +
        'Wait until the import is done, or open it with View import at the top of the page and resume or undo it. Then run the closing.',
    }
  }
  const [stateSv, openSv, stateEn, openEn] =
    status === 'closed'
      ? ['stängt', 'Öppna det året igen', 'closed', 'Reopen that year']
      : ['låst', 'Lås upp det året', 'locked', 'Unlock that year']
  return {
    blocker: 'NEXT_PERIOD_LOCKED',
    errorCode: 'YEAR_END_NEXT_YEAR_LOCKED',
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
