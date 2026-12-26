/**
 * Where a räkenskapsår's årsredovisning stands and what comes next, from
 * the closed year to registrering at Bolagsverket: the page's steps
 * (workflow-steps.ts) computed from what is stored, the blockers, the locked
 * version and its signers, the årsstämma's decision, the filing, and the
 * next step (status-next-step.ts).
 *
 * The inputs are the ones the page reads (GET .../arsredovisning, the
 * signatures, the versions, the version's BankID signing requests, the saved
 * AGM fields), with nothing unsaved: the server holds no unsaved edits, and
 * the version locked for signing is the one the page's steps count. Filing
 * state comes from arsredovisning_submissions, written by the bolagsverket
 * extension; the table is core schema, so this reads it whether or not the
 * extension is loaded. The årsredovisning's handlings and the
 * revisionsberättelse filed after it are read apart
 * (bolagsverket-submissions.ts). Read-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { appLink } from '@/lib/api/app-link'
import { listSigningRequests, signingAvailability } from '@/lib/signing/requests'
import {
  ANNUAL_MEETING_MONTHS,
  BOLAGSVERKET_FILING_MONTHS,
  deadlineAfterYearEnd,
} from '@/lib/tax/annual-report-deadlines'
import { ACTIVE_SUBMISSION_STATUSES, ARSREDOVISNING_HANDLING_TYPES } from './bolagsverket-submissions'
import { getAnnualReportCapabilities } from './capabilities'
import type { AnnualReportComplianceIssue, AnnualReportVersionSummary } from './compliance-types'
import { buildCanonicalAnnualReport } from './model'
import { getAgmDecision } from './narrative-service'
import { listSignatureRequests, type SignatureRequest } from './signature-service'
import { deriveArsredovisningSigningTrack } from './signing-track'
import { arsredovisningNextStep, type ArsredovisningNextStep, type SigningRequestSummary, type SubmissionSummary } from './status-next-step'
import { listAnnualReportVersions } from './version-service'
import { isAuditorRole } from './workflow-schemas'
import {
  deriveAnnualReportWorkflow,
  isAgmRecorded,
  stepForIssue,
  type AnnualReportStep,
  type AnnualReportStepKey,
  type AnnualReportWorkflow,
} from './workflow-steps'

export interface ArsredovisningStatus {
  fiscal_period_id: string
  period: { start: string; end: string }
  framework: string | null
  year_closed: boolean
  steps: AnnualReportStep[]
  next: ArsredovisningNextStep | null
  registered: boolean
  blockers: Array<{ code: string; step: AnnualReportStepKey; message: string; remediation: string | null }>
  version: {
    annual_report_version_id: string
    version_number: number
    status: AnnualReportVersionSummary['status']
    finalized_at: string | null
    /** Who signs the fastställelseintyg, as the version names them: names and role only. */
    certificate_signer: { first_name: string; last_name: string; role: string } | null
  } | null
  signers: Array<{
    signature_id: string
    role: string
    signer_name: string
    status: SignatureRequest['status']
    signed_at: string | null
    signing_method: SignatureRequest['signing_method']
  }>
  signing_request: SigningRequestSummary | null
  agm: {
    date: string | null
    disposition_outcome: 'proposal_approved' | 'alternative_decision' | null
    disposition_decision: string | null
    recorded: boolean
    due_by: string
  }
  filing: {
    due_by: string
    digital_filing_eligible: boolean
    /** Whether Accounted files it with Bolagsverket itself, and why not when it does not. */
    connected_filing: { enabled: boolean; reason: string | null }
    submission: SubmissionSummary | null
    revisionsberattelse: SubmissionSummary | null
  }
  app_url: string
}

type Failure = Extract<OperationOutcome<never>, { ok: false }>

async function loadPeriod(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<{ period_start: string; period_end: string; is_closed: boolean | null; closing_entry_id: string | null } | null> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end, is_closed, closing_entry_id')
    .eq('company_id', companyId)
    .eq('id', fiscalPeriodId)
    .maybeSingle()
  if (error) throw new Error(`Failed to load fiscal period: ${error.message}`)
  return (data as { period_start: string; period_end: string; is_closed: boolean | null; closing_entry_id: string | null } | null) ?? null
}

function submissionSummary(row: Record<string, unknown>): SubmissionSummary {
  return {
    submission_id: String(row.id),
    annual_report_version_id: (row.annual_report_version_id as string | null) ?? null,
    status: String(row.status),
    environment: String(row.environment),
    handling_typ: (row.handling_typ as string | null) ?? null,
    uploaded_at: (row.uploaded_at as string | null) ?? null,
    registered_at: (row.registered_at as string | null) ?? null,
    error_message: (row.error_message as string | null) ?? null,
    bolagsverket_url: (row.bolagsverket_url as string | null) ?? null,
    created_at: String(row.created_at),
  }
}

/**
 * The period's Bolagsverket submissions: the årsredovisning's (an open one
 * first: Bolagsverket holds at most one open, else the newest) and the
 * newest revisionsberättelse filed on its own after it.
 */
async function loadSubmissions(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<{ arsredovisning: SubmissionSummary | null; revisionsberattelse: SubmissionSummary | null }> {
  const { data, error } = await supabase
    .from('arsredovisning_submissions')
    .select('id, annual_report_version_id, status, environment, handling_typ, uploaded_at, registered_at, error_message, bolagsverket_url, created_at')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) throw new Error(`Failed to load Bolagsverket submissions: ${error.message}`)
  const rows = ((data ?? []) as Array<Record<string, unknown>>).map(submissionSummary)
  const arsredovisning = rows.filter((row) => (ARSREDOVISNING_HANDLING_TYPES as readonly (string | null)[]).includes(row.handling_typ))
  const open = arsredovisning.find((row) => (ACTIVE_SUBMISSION_STATUSES as readonly string[]).includes(row.status))
  return {
    arsredovisning: open ?? arsredovisning[0] ?? null,
    revisionsberattelse: rows.find((row) => row.handling_typ === 'revisionsberattelse') ?? null,
  }
}

/** The version the workflow counts as locked for signing: its lock step names it. */
function lockedVersion(
  workflow: AnnualReportWorkflow,
  versions: ReadonlyArray<AnnualReportVersionSummary>,
): AnnualReportVersionSummary | null {
  const detail = workflow.steps.find((candidate) => candidate.key === 'lock')?.detail
  return detail?.kind === 'version' ? (versions.find((version) => version.version_number === detail.number) ?? null) : null
}

function failed(error: unknown): Failure {
  // The report builder throws 'Fiscal period not found' for a missing or foreign period.
  const message = error instanceof Error ? error.message : ''
  if (/fiscal period not found/i.test(message)) return { ok: false, code: 'PERIOD_NOT_FOUND' }
  return { ok: false, code: 'UNKNOWN_ERROR', error }
}

export async function getArsredovisningStatus(
  ctx: Pick<OperationContext, 'supabase' | 'companyId'>,
  fiscalPeriodId: string,
  now: Date = new Date(),
): Promise<OperationOutcome<ArsredovisningStatus>> {
  const { supabase, companyId } = ctx
  try {
    const period = await loadPeriod(supabase, companyId, fiscalPeriodId)
    if (!period) return { ok: false, code: 'PERIOD_NOT_FOUND' }

    const [model, versions, slots, agmFields, submissions] = await Promise.all([
      buildCanonicalAnnualReport(supabase, companyId, fiscalPeriodId, { stage: 'draft', includeIxbrl: false }),
      listAnnualReportVersions(supabase, companyId, fiscalPeriodId),
      listSignatureRequests(supabase, companyId, fiscalPeriodId),
      getAgmDecision(supabase, companyId, fiscalPeriodId),
      loadSubmissions(supabase, companyId, fiscalPeriodId),
    ])
    const submission = submissions.arsredovisning

    const issues: AnnualReportComplianceIssue[] = model.validation.issues
    const agm = {
      agm_date: agmFields?.agm_date ?? null,
      agm_disposition_outcome: agmFields?.agm_disposition_outcome ?? null,
      agm_disposition_decision: agmFields?.agm_disposition_decision ?? null,
    }
    const yearClosed = Boolean(period.is_closed || period.closing_entry_id)
    const workflow = deriveAnnualReportWorkflow({
      yearClosed,
      issues,
      signerRosterConfirmed: Boolean(model.profile.signer_roster_confirmed_at),
      unsavedContent: false,
      unsavedAgm: false,
      signers: slots,
      versions,
      agmRecorded: isAgmRecorded(agm),
    })

    const signable = lockedVersion(workflow, versions)
    const boundSlots = signable ? slots.filter((slot) => slot.annual_report_version_id === signable.id) : []
    // The roster lists unbound slots while any wait for the next lock: those are shown then.
    const shownSlots = boundSlots.length > 0 ? boundSlots : slots
    // The version's BankID requests as the page reads them: newest first, each as a reader sees it now.
    const requests = signable
      ? await listSigningRequests({ supabase, companyId }, { annualReportVersionId: signable.id, now: now.getTime() })
      : []
    const track = deriveArsredovisningSigningTrack(boundSlots, requests)
    // Whether the board can be sent a BankID request, as the page and the request door ask it; only the signatures step reads it.
    const bankIdAvailable =
      workflow.next?.action === 'register_signatures' ? (await signingAvailability(supabase, companyId)).arsredovisning : false
    const latestRequest = requests[0] ?? null
    const signingRequest: SigningRequestSummary | null = latestRequest
      ? { signing_request_id: latestRequest.signing_request_id, status: latestRequest.state, expires_at: latestRequest.expires_at }
      : null
    // A locked version is filed on the verdict it was locked with, whatever the books say since (bolagsverket submission-service.ts).
    const digitalFilingEligible = Boolean(signable ? signable.digital_filing_eligible : model.eligibility.digital_filing_eligible)
    const connectedFiling = getAnnualReportCapabilities(
      model.entity_type, model.report.accounting_framework, { ...model.eligibility, digital_filing_eligible: digitalFilingEligible }, model.company_id,
    ).connected_filing

    const next = arsredovisningNextStep({
      workflow,
      framework: model.report.accounting_framework ?? null,
      connectedFiling: connectedFiling.enabled,
      version: signable,
      slots: boundSlots,
      signing: {
        available: bankIdAvailable,
        track: track.kind,
        open: track.kind === 'bankid' && track.open !== null,
        latest: latestRequest
          ? {
              state: latestRequest.state,
              declined_by: latestRequest.signers.find((signer) => signer.status === 'declined')?.name ?? null,
            }
          : null,
      },
      auditorOpinionGiven:
        Boolean(model.profile.auditor_opinion) ||
        boundSlots.some((slot) => isAuditorRole(slot.role) && slot.status === 'signed'),
      submission,
      revisionsberattelse: submissions.revisionsberattelse,
    })
    const registered = submission?.status === 'registrerad' || signable?.status === 'registered'

    // The same link the file tools give: absolute where the install knows its origin, else the path.
    const appUrl = appLink(`/bookkeeping/year-end/arsredovisning?${new URLSearchParams({ period: fiscalPeriodId })}`)

    return {
      ok: true,
      data: {
        fiscal_period_id: fiscalPeriodId,
        period: { start: period.period_start, end: period.period_end },
        framework: model.report.accounting_framework ?? null,
        year_closed: yearClosed,
        steps: workflow.steps,
        next,
        registered,
        blockers: issues
          .filter((issue) => issue.severity === 'error')
          .map((issue) => ({
            code: issue.code,
            step: stepForIssue(issue),
            message: issue.message,
            remediation: issue.remediation ?? null,
          })),
        version: signable
          ? {
              annual_report_version_id: signable.id,
              version_number: signable.version_number,
              status: signable.status,
              finalized_at: signable.finalized_at ?? null,
              certificate_signer: signable.certificate_signer
                ? {
                    first_name: signable.certificate_signer.first_name,
                    last_name: signable.certificate_signer.last_name,
                    role: signable.certificate_signer.role,
                  }
                : null,
            }
          : null,
        signers: shownSlots.map((slot) => ({
          signature_id: slot.id,
          role: slot.role,
          signer_name: slot.signer_name,
          status: slot.status,
          signed_at: slot.signed_at ?? null,
          signing_method: slot.signing_method ?? null,
        })),
        signing_request: signingRequest,
        agm: {
          date: agm.agm_date,
          disposition_outcome: agm.agm_disposition_outcome,
          disposition_decision: agm.agm_disposition_decision,
          recorded: isAgmRecorded(agm),
          due_by: deadlineAfterYearEnd(period.period_end, ANNUAL_MEETING_MONTHS),
        },
        filing: {
          due_by: deadlineAfterYearEnd(period.period_end, BOLAGSVERKET_FILING_MONTHS),
          digital_filing_eligible: digitalFilingEligible,
          connected_filing: { enabled: connectedFiling.enabled, reason: connectedFiling.reason },
          submission,
          revisionsberattelse: submissions.revisionsberattelse,
        },
        app_url: appUrl,
      },
    }
  } catch (error) {
    return failed(error)
  }
}
