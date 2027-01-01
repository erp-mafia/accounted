/**
 * Lämna in, the last of the nine steps: where each thing that finishes the
 * year stands, read from what the page already loads (the locked version,
 * the saved årsstämma, Bolagsverket's submissions and the INK2 deadline in
 * the calendar).
 *
 * Reading only: whether the stämma is recorded is isAgmRecorded
 * (workflow-steps.ts), the deadlines are the calendar's (deadline-config.ts),
 * and what Bolagsverket answered is the bolagsverket extension's. Pure and
 * client-safe.
 */
import { getFiscalYearLabel } from '@/lib/tax/deadline-config'
import type { TaxDeadlineType } from '@/types'
import { kontrolleraStopsFiling } from '../bolagsverket-submissions'
import type { AnnualReportCapabilities } from '../capabilities'
import type {
  AnnualReportComplianceIssue,
  AnnualReportEligibilityResult,
  AnnualReportVersionSummary,
} from '../compliance-types'

// ── Digital filing ─────────────────────────────────────────────────

/**
 * Whether Lämna in offers the digital filing: the release gate open, for a
 * report Accounted makes an iXBRL document of (capabilities.ts), whose
 * framework is filed digitally (no AR-DIGITAL-FRAMEWORK, eligibility.ts).
 * The server's answers decide, never the framework here: a K2 report of a
 * form Bolagsverket's taxonomy covers, a K3 report once its release flags
 * are on. A company's own K3 switch builds the K3 document but never files
 * it (ixbrl/k3-release.ts), so that K3 report goes on paper.
 */
export function digitalFilingOffered(compliance: {
  capabilities: Pick<AnnualReportCapabilities, 'ixbrl_preview' | 'connected_filing'>
  eligibility: Pick<AnnualReportEligibilityResult, 'digital_issues'>
}): boolean {
  return (
    compliance.capabilities.connected_filing.release_gate_open &&
    compliance.capabilities.ixbrl_preview.enabled &&
    digitalFrameworkIssue(compliance.eligibility.digital_issues) === null
  )
}

/** Why a K3 report is not filed digitally yet (eligibility.ts, AR-DIGITAL-FRAMEWORK); null when nothing says so. */
export function digitalFrameworkIssue(
  digitalIssues: readonly AnnualReportComplianceIssue[],
): AnnualReportComplianceIssue | null {
  return digitalIssues.find((issue) => issue.code === 'AR-DIGITAL-FRAMEWORK') ?? null
}

// ── The INK2 deadline ──────────────────────────────────────────────

/** A deadline row as GET /api/deadlines lists it (the fields read here). */
export interface DeadlineRowLike {
  id: string
  due_date: string
  is_completed: boolean
  completed_at: string | null
  tax_deadline_type: string | null
  tax_period: string | null
}

/** The calendar's deadline types for an INK2 return. */
const INK2_DEADLINE_TYPES: ReadonlySet<string> = new Set<TaxDeadlineType>([
  'inkomstdeklaration_ab',
  'inkomstdeklaration_ekonomisk_forening',
])

/**
 * The year's label as the deadline calendar writes it (getFiscalYearLabel):
 * "2026" for a year that ends in December 2026, "2025/2026" for one that
 * ends in June 2026. Null for a date it cannot read.
 */
export function fiscalYearLabelOf(periodEnd: string): string | null {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(periodEnd)
  if (!match) return null
  return getFiscalYearLabel(Number(match[2]), Number(match[1]))
}

/**
 * The calendar's INK2 deadline for the year that ends on `periodEnd`
 * (YYYY-MM-DD): the generator labels it by the month and year the year ends
 * in (fiscalYearLabelOf). Null when the calendar has none for the year.
 */
export function ink2DeadlineForYear<T extends DeadlineRowLike>(rows: readonly T[], periodEnd: string): T | null {
  const label = fiscalYearLabelOf(periodEnd)
  if (label === null) return null
  return (
    rows.find(
      (row) => row.tax_deadline_type !== null && INK2_DEADLINE_TYPES.has(row.tax_deadline_type) && row.tax_period === label,
    ) ?? null
  )
}

// ── Bolagsverket ────────────────────────────────────────────────────

/** A submission as GET /api/extensions/ext/bolagsverket/submissions lists it (the fields read here). */
export interface BolagsverketSubmissionLike {
  id: string
  status: string
  handling_typ?: string | null
  annual_report_version_id: string | null
  undertecknare_namn: string | null
  bolagsverket_url: string | null
  /** What Bolagsverket's kontroll answered, kept on the attempt it stopped. */
  kontrollera_utfall?: ReadonlyArray<{ typ?: string | null }> | null
  uploaded_at: string | null
  registered_at: string | null
  created_at: string
}

/**
 * How far the årsredovisning has come at Bolagsverket, as the four points of
 * the timeline the step draws:
 * 0 sent (uploaded to the company's eget utrymme), 1 the fastställelseintyg
 * signed there, 2 received, 3 registered. `reached` is the number of points
 * passed: 0 before anything was sent, 1 while the intyg waits for its
 * signature, 3 while Bolagsverket reviews, 4 once registered.
 */
export interface BolagsverketProgress {
  reached: 0 | 1 | 3 | 4
  /** The submission the progress is read from: the newest for the version; null before any. */
  submission: BolagsverketSubmissionLike | null
  /**
   * Something for the person to act on: Bolagsverket sent a föreläggande,
   * closed the case without registering it, its kontroll found errors that
   * stop the filing, or the last sending failed or ended in an unknown state
   * (never to be sent again blindly).
   */
  attention: 'forelagd' | 'avslutad' | 'error' | 'unknown' | 'kontrollera_stopped' | null
}

const RECEIVED = new Set(['inkommen', 'komplettering', 'forelagd'])

/**
 * Where filing stands for the version the board signed. The version's own
 * status settles the ends (filed once uploaded, registered once Bolagsverket
 * says so); the newest submission of the årsredovisning (a revisionsberättelse
 * sent on its own only completes it) says what lies between.
 */
export function bolagsverketProgress(
  version: Pick<AnnualReportVersionSummary, 'id' | 'status'> | null,
  submissions: readonly BolagsverketSubmissionLike[],
): BolagsverketProgress {
  const own = submissions
    .filter((s) => s.handling_typ !== 'revisionsberattelse' && version !== null && s.annual_report_version_id === version.id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
  const submission = own[0] ?? null
  if (version?.status === 'registered' || submission?.status === 'registrerad') {
    return { reached: 4, submission, attention: null }
  }
  if (submission && RECEIVED.has(submission.status)) {
    return { reached: 3, submission, attention: submission.status === 'forelagd' ? 'forelagd' : null }
  }
  if (submission?.status === 'unknown') return { reached: version?.status === 'filed' ? 1 : 0, submission, attention: 'unknown' }
  // Before the version's own "filed": it stays filed when Bolagsverket closes the case or a later sending fails.
  if (submission?.status === 'avslutad') return { reached: 0, submission, attention: 'avslutad' }
  if (submission?.status === 'error') return { reached: 0, submission, attention: 'error' }
  if (version?.status === 'filed' || submission?.status === 'uploaded') {
    return { reached: 1, submission, attention: null }
  }
  // Bolagsverket's kontroll stopped the last attempt: nothing was sent, and
  // sending this version again stops the same way; the errors are corrected
  // in a new version.
  if (submission?.status === 'kontrollerad' && kontrolleraStopsFiling(submission.kontrollera_utfall)) {
    return { reached: 0, submission, attention: 'kontrollera_stopped' }
  }
  return { reached: 0, submission, attention: null }
}

// ── The year's four things ──────────────────────────────────────────

export interface FilingHubFacts {
  /** The årsstämma's date and decision are saved (isAgmRecorded). */
  agmRecorded: boolean
  /** Bolagsverket registered the årsredovisning. */
  registered: boolean
  /** The INK2 deadline is ticked off; null when the calendar has no deadline for the year, so nothing can be ticked. */
  ink2Filed: boolean | null
  /** The stämma's decision is booked (agm-decision-booking.ts); null when the books cannot tell. */
  decisionBooked: boolean | null
}

export interface FilingHubProgress {
  done: number
  total: number
  /** Everything counted is done: the year is finished. */
  complete: boolean
}

/**
 * How many of the things that finish the year are done. An INK2 without a
 * deadline in the calendar cannot be ticked off, and a decision the books
 * cannot tell about would never be done, so neither counts.
 */
export function filingHubProgress(facts: FilingHubFacts): FilingHubProgress {
  const counted = [facts.agmRecorded, facts.registered, facts.ink2Filed, facts.decisionBooked].filter((fact) => fact !== null)
  const done = counted.filter(Boolean).length
  return { done, total: counted.length, complete: done === counted.length }
}
