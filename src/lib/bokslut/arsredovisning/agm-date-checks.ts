/**
 * What the completeness check says about the årsstämma's date at the filing
 * stage: a date that cannot be read, one on or before the year end, one
 * after today, one before the board's latest signature, and a stämma held
 * after the six months ÅRL gives it.
 *
 * One definition for two readers: validateAnnualReportCompleteness
 * (completeness.ts) runs it at the filing stage, and the two places the date
 * is entered (step 9 of the flow and the one-page view's årsstämma box) show
 * it next to the date, so a wrong date is seen when it is saved, not first
 * when the filing is refused. Pure and client-safe.
 */
import { toIsoDate } from '@/lib/dates/iso'
import { ANNUAL_MEETING_MONTHS, deadlineAfterYearEnd } from '@/lib/tax/annual-report-deadlines'
import { signatureDate } from './signature-pages'
import { isAgmRecorded } from './workflow-steps'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'

/**
 * A YYYY-MM-DD day (the first ten characters of the value) as midnight UTC;
 * null for anything else, an impossible day such as 2026-02-30 included.
 * The completeness check reads every date it compares with it.
 */
export function parseIsoDate(value: string | null | undefined): Date | null {
  if (!value) return null
  const datePart = value.slice(0, 10)
  if (!ISO_DATE_RE.test(datePart)) return null
  const parsed = new Date(`${datePart}T00:00:00.000Z`)
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== datePart
    ? null
    : parsed
}

export type AgmDateIssueCode =
  | 'AR-AGM-DATE-INVALID'
  | 'AR-AGM-BEFORE-PERIOD-END'
  | 'AR-AGM-IN-FUTURE'
  | 'AR-AGM-BEFORE-SIGNATURES'
  | 'AR-AGM-DEADLINE-PASSED'

export interface AgmDateIssue {
  code: AgmDateIssueCode
  severity: 'error' | 'warning'
  message: string
  remediation?: string
}

export interface AgmDateFacts {
  /** The saved årsstämma date (forvaltningsberattelse.agm_date). */
  agmDate: string | null | undefined
  /** The räkenskapsår's last day. */
  periodEnd: string
  /** The signers' signed_at, as the report lists them (report.signatures). */
  signedAt: ReadonlyArray<string | null>
  /** Today in Sweden, YYYY-MM-DD. */
  today: string
}

/** The årsstämma date's issues, in the order the completeness check lists them; none without a date. */
export function agmDateIssues(facts: AgmDateFacts): AgmDateIssue[] {
  const issues: AgmDateIssue[] = []
  if (!facts.agmDate) return issues
  const agmDate = parseIsoDate(facts.agmDate)
  if (!agmDate) {
    issues.push({ code: 'AR-AGM-DATE-INVALID', severity: 'error', message: 'Datumet för årsstämman är ogiltigt.' })
    return issues
  }
  const periodEnd = parseIsoDate(facts.periodEnd)
  const today = parseIsoDate(facts.today)
  // signed_at is an instant: its day is the Swedish one, as the PDF and the
  // iXBRL print it (signatureDate), never its first ten UTC characters.
  const signedDates = facts.signedAt
    .map((signedAt) => parseIsoDate(signatureDate(signedAt)))
    .filter((date): date is Date => date !== null)
  if (periodEnd && agmDate <= periodEnd) {
    issues.push({ code: 'AR-AGM-BEFORE-PERIOD-END', severity: 'error', message: 'Årsstämman ligger före räkenskapsårets slut.' })
  }
  if (today && agmDate > today) {
    issues.push({ code: 'AR-AGM-IN-FUTURE', severity: 'error', message: 'Datumet för årsstämman ligger i framtiden.' })
  }
  if (signedDates.some((date) => date > agmDate)) {
    issues.push({
      code: 'AR-AGM-BEFORE-SIGNATURES',
      severity: 'error',
      message: 'Årsstämman har registrerats före den senaste underskriften av årsredovisningen.',
    })
  }
  // Six months from the year end, counted to the last day of the sixth month:
  // the limit the årsredovisning page and the deadline calendar draw.
  if (periodEnd && toIsoDate(agmDate) > deadlineAfterYearEnd(toIsoDate(periodEnd), ANNUAL_MEETING_MONTHS)) {
    issues.push({
      code: 'AR-AGM-DEADLINE-PASSED',
      severity: 'warning',
      message: 'Årsstämman hölls senare än sex månader efter räkenskapsårets slut.',
      remediation: 'Dokumentera förseningen. En sen årsredovisning ska ändå lämnas in så snart som möjligt.',
    })
  }
  return issues
}

/** An issue as the two entry points show it next to the date: the message, then what to do. */
export function agmDateIssueText(issue: Pick<AgmDateIssue, 'message' | 'remediation'>): string {
  return issue.remediation ? `${issue.message} ${issue.remediation}` : issue.message
}

/**
 * The årsstämma is held, as every reader counts it: its date and its decision
 * are saved (isAgmRecorded) and none of the date's own checks above stops the
 * date. A stämma held late is held, flagged: that check is a warning. One
 * definition for the flow's step statuses, step 9 and the one-page view, so
 * a saved date the filing would refuse reads the same everywhere.
 */
export function isAgmHeld(
  fields: Parameters<typeof isAgmRecorded>[0],
  facts: Omit<AgmDateFacts, 'agmDate'>,
): boolean {
  if (!isAgmRecorded(fields)) return false
  return !agmDateIssues({ ...facts, agmDate: fields.agm_date }).some((issue) => issue.severity === 'error')
}
