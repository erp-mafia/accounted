/**
 * Submission orchestration for digital inlämning av årsredovisning.
 *
 * Flow (GUIDE §4.2/§5.3): skapa-inlamningtoken → [avtalstext gate] →
 * kontrollera → inlamning till eget utrymme → handelseprenumeration. The
 * undertecknare then signs the fastställelseintyg with e-legitimation AT
 * Bolagsverket (never in our app); webhooks/polling drive the status from
 * there: uploaded → inkommen → (förelagd ↔ komplettering)* →
 * registrerad | avslutad.
 *
 * Personnummer are transient: used for the API calls and never persisted.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { eventBus } from '@/lib/events/bus'
import { companyOrgNumber } from '@/lib/company/org-number'
import { dbError } from '@/lib/errors/db-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { credentialUnread } from '@/lib/auth/credential-unread'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { generateIxbrlDocument, embedKontrollsumma } from '@/lib/bokslut/ixbrl/document/generate'
import { k3IxbrlReleased } from '@/lib/bokslut/ixbrl/k3-release'
import { K3_AB_RISBS_2021_10_31 } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'
import { preflightRefusalCode, runPreflightChecks } from '@/lib/bokslut/ixbrl/validate/rules'
import { validateIxbrlWithArelle } from '@/lib/bokslut/ixbrl/validate/arelle-client'
import type { IxbrlArsredovisningInput } from '@/lib/bokslut/ixbrl/types'
import { certificateRole } from '@/lib/bokslut/ixbrl/certificate-role'
import {
  overlayFaststallelseintyg,
  overlayRevisorspateckning,
  overlayVersionSignatures,
} from '@/lib/bokslut/arsredovisning/version-ixbrl'
import {
  ACTIVE_SUBMISSION_STATUSES,
  ARSREDOVISNING_HANDLING_TYPES,
  kontrolleraStopsFiling,
} from '@/lib/bokslut/arsredovisning/bolagsverket-submissions'
import type { AnnualReportVersionSummary } from '@/lib/bokslut/arsredovisning/compliance-types'
import { lockingVersion } from '@/lib/bokslut/arsredovisning/flow/state'
import { BolagsverketApiError, BolagsverketClient, bolagsverketErrorDetail, extractFelkod } from './client'
import type { ExtensionLogger } from '@/lib/extensions/types'
import { noticeFirstProdFiling } from './first-filing-notice'
import { BolagsverketSubmissionError, MAX_HANDLING_BYTES } from './submission-error'
import type {
  ArsredovisningSubmission,
  HandelseMeddelande,
  HandlingTyp,
  KontrolleraUtfall,
  SubmissionStatus,
} from '../types'
import { todayIsoStockholm } from '@/lib/dates/iso'

/** Statuses that mean "Bolagsverket currently holds an open filing for this period" (defined in core). */
export { ACTIVE_SUBMISSION_STATUSES }

/** Defined beside the extension's entry, which needs them without loading this module. */
export { BolagsverketSubmissionError, MAX_HANDLING_BYTES }

export function hashPnr(companyId: string, pnr: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${companyId}:${pnr.replace(/\D/g, '')}`)
    .digest('hex')
}

/**
 * SECURITY: `avsandarePnr` and `undertecknare.pnr` are plaintext personnummer,
 * needed only for the Bolagsverket API calls. They must NEVER reach a log sink:
 * log structured fields (companyId, fiscalPeriodId, submissionId) and never
 * the params object itself. No personnummer-derived value is needed for the
 * filing audit trail; hashPnr exists only for integrations that need a keyed,
 * non-enumerable correlation reference.
 */
export interface SubmitParams {
  companyId: string
  userId: string
  fiscalPeriodId: string
  annualReportVersionId: string
  /** Avsändarens personnummer (12 siffror): required by skapa-inlamningtoken. */
  avsandarePnr: string
  /** Undertecknare of fastställelseintyget. */
  undertecknare: {
    pnr: string
    fornamn: string
    efternamn: string
    roll: string
    epost: string
  }
  kvittensEpost?: string[]
  /**
   * notifieringEpostadresser (API 2.1): told that a handling was uploaded.
   * For an årsredovisning whose revisionsberättelse is kompletteras, the
   * revisor's address, so the revisor knows a revisionsberättelse is expected.
   */
  notifieringEpost?: string[]
  /** User accepted the current avtalstext (avtalstextAndrad value). */
  acceptedAvtalstextAndrad?: string
  /** Upload even when kontrollera returns warn-level utfall (GUIDE §4.2.2). */
  ignoreWarnings?: boolean
}

type UploadOutcome =
  | {
      outcome: 'kontrollera_stopped'
      submissionId: string
      utfall: KontrolleraUtfall[]
    }
  | {
      outcome: 'uploaded'
      submissionId: string
      handlingTyp: HandlingTyp
      idnummer: string
      sha256: string
      url: string
      utfall: KontrolleraUtfall[]
    }
  | {
      outcome: 'state_unknown'
      submissionId: string
      idnummer: string | null
      url: string | null
      message: string
    }

type AvtalRequired = { outcome: 'avtal_required'; avtalstext: string; avtalstextAndrad: string }

export type SubmitResult =
  | AvtalRequired
  | { outcome: 'preflight_failed'; issues: ReturnType<typeof runPreflightChecks>['issues'] }
  | UploadOutcome

export type SubmitRevisionsberattelseResult = AvtalRequired | UploadOutcome

/** The two handling types an årsredovisning goes up as (API 2.1 Handling.typ), defined in core. */
export { ARSREDOVISNING_HANDLING_TYPES }

/**
 * Which handling the årsredovisning is uploaded as (Bolagsverket API 2.1,
 * Handling.typ): `arsredovisning_komplett` when the revisionsberättelse is in
 * the same file or none is required, `arsredovisning_kompletteras` when a
 * revisionsberättelse follows as its own file. Accounted never puts the
 * revisionsberättelse in the årsredovisning's file (the revisor writes it), so
 * a company with a revisionsberättelse (required, or a revisor in the roster)
 * always files kompletteras.
 */
export function arsredovisningHandlingTyp(
  input: Pick<IxbrlArsredovisningInput, 'revisorspateckning'>,
): (typeof ARSREDOVISNING_HANDLING_TYPES)[number] {
  const pateckning = input.revisorspateckning
  return pateckning && (pateckning.required || pateckning.revisorer.length > 0)
    ? 'arsredovisning_kompletteras'
    : 'arsredovisning_komplett'
}

interface ServiceDeps {
  supabase: SupabaseClient
  client: BolagsverketClient
  /** Absolute base URL of this install, for the webhook subscription. */
  appUrl: string
  /** Extension logger: non-fatal failures must be visible, never swallowed. */
  log: ExtensionLogger
}

/** Best-effort: persist a failure on the submission row so it is visible. */
async function markSubmissionError(
  supabase: SupabaseClient,
  log: ExtensionLogger,
  submissionId: string,
  err: unknown,
  remoteUploadStarted = false,
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err)
  const { error } = await supabase
    .from('arsredovisning_submissions')
    .update({
      status: remoteUploadStarted ? 'unknown' : 'error',
      error_message: message.slice(0, 2_000),
    })
    .eq('id', submissionId)
  if (error) {
    log.error('could not mark submission as error', { submissionId, dbError: error.message })
  }
}

/**
 * How long a submission may stay in sending before the request behind it is
 * certainly gone: 20 minutes. Sending is set just before the upload call,
 * which the client gives up on after 90 seconds (client.ts), and no request
 * that files runs longer than 800 seconds (the extension route's
 * maxDuration; an MCP approval has 300). Past that the function was cut off
 * between the upload and its answer, and the margin covers clocks that
 * differ between servers.
 */
export const STALE_SENDING_MS = 20 * 60 * 1000

export const STALE_SENDING_MESSAGE =
  'Inlämningen avbröts innan Bolagsverkets svar hann sparas, så det är oklart om Bolagsverket tog emot årsredovisningen. Uppdatera status och skicka inte igen förrän det är utrett.'

/**
 * A submission left in sending whose request can no longer be running
 * (STALE_SENDING_MS) becomes unknown: the document may have reached
 * Bolagsverket, so it is never sent again blindly, and the page says to
 * check the status first. Run where the status is read (GET /submissions)
 * and refreshed (POST /poll-events), with the caller's client: a viewer's
 * read moves nothing (RLS). Never throws: the read goes on whatever happens.
 */
export async function settleStaleSending(
  supabase: SupabaseClient,
  companyId: string,
  log: Pick<ExtensionLogger, 'warn'>,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_SENDING_MS).toISOString()
  let moved: Array<{ id: string }>
  try {
    const { data, error } = await supabase
      .from('arsredovisning_submissions')
      .update({ status: 'unknown', error_message: STALE_SENDING_MESSAGE })
      .eq('company_id', companyId)
      .eq('status', 'sending')
      .lt('upload_started_at', cutoff)
      .select('id')
    if (error) throw new Error(error.message)
    moved = (data as Array<{ id: string }> | null) ?? []
  } catch (err) {
    log.warn('could not move a stale sending submission to unknown', {
      companyId,
      dbError: err instanceof Error ? err.message : String(err),
    })
    return 0
  }
  if (moved.length > 0) {
    log.warn('stale sending submission moved to unknown: its request was cut off before Bolagsverket answered', {
      companyId,
      submissionIds: moved.map((row) => row.id),
    })
  }
  return moved.length
}

/**
 * The 10-digit orgnr the API expects (no dash, no century). A company without
 * one is refused with SKV_ORG_NUMBER_MISSING before Bolagsverket is called:
 * its sentences name only the number and where it is filled in, and no
 * Bolagsverket code names a missing number.
 */
export async function getOrgnr(supabase: SupabaseClient, companyId: string): Promise<string> {
  const orgNumber = await companyOrgNumber(supabase, companyId)
  if (!orgNumber) {
    throw new BolagsverketSubmissionError('SKV_ORG_NUMBER_MISSING', getErrorEntry('SKV_ORG_NUMBER_MISSING')!.message_en)
  }
  return orgNumber
}

/**
 * Avtalstext gate (GUIDE §4.2): the user must have accepted THIS version of
 * the text for THIS company before kontrollera/inlämning may run. Returns
 * the text to show when it is not accepted yet, null when the call may go on.
 */
async function avtalGate(
  supabase: SupabaseClient,
  params: { companyId: string; userId: string; acceptedAvtalstextAndrad?: string },
  token: { avtalstext: string; avtalstextAndrad: string },
): Promise<AvtalRequired | null> {
  const { data: acceptance, error: acceptanceError } = await supabase
    .from('bolagsverket_avtal_acceptances')
    .select('id')
    .eq('company_id', params.companyId)
    .eq('user_id', params.userId)
    .eq('avtalstext_andrad', token.avtalstextAndrad)
    .maybeSingle()
  if (acceptanceError) {
    throw new Error(`Kunde inte kontrollera avtalsgodkännandet: ${acceptanceError.message}`)
  }
  const acceptedNow = params.acceptedAvtalstextAndrad === token.avtalstextAndrad
  if (!acceptance && !acceptedNow) {
    return {
      outcome: 'avtal_required',
      avtalstext: token.avtalstext,
      avtalstextAndrad: token.avtalstextAndrad,
    }
  }
  if (!acceptance && acceptedNow) {
    const { error: acceptanceInsertError } = await supabase.from('bolagsverket_avtal_acceptances').insert({
      company_id: params.companyId,
      user_id: params.userId,
      avtalstext_andrad: token.avtalstextAndrad,
    })
    if (acceptanceInsertError) {
      throw new Error(`Kunde inte spara avtalsgodkännandet: ${acceptanceInsertError.message}`)
    }
  }
  return null
}

/** A signer slot of the version with the evidence of its signature. */
export interface VersionSignatureEvidence {
  signer_name: string
  role: string
  signed_at: string | null
  status: string
  signing_method: string | null
  evidence_reference: string | null
}

/**
 * The version's signer slots with their evidence. Refuses unless every slot,
 * the revisor's påteckning included, is signed with evidence: the version is
 * signed only when all of them are (trigger
 * complete_annual_report_version_signing). submitArsredovisning reads them
 * to render; the filing preview runs the same check.
 */
export async function loadVersionSignatureEvidence(
  supabase: SupabaseClient,
  params: Pick<SubmitParams, 'companyId' | 'fiscalPeriodId' | 'annualReportVersionId'>,
): Promise<VersionSignatureEvidence[]> {
  const { data: signatureRows, error: signatureError } = await supabase
    .from('arsredovisning_signature_requests')
    .select('signer_name, role, signed_at, status, signing_method, evidence_reference, pateckning_opinion, pateckning_firm_name')
    .eq('company_id', params.companyId)
    .eq('fiscal_period_id', params.fiscalPeriodId)
    .eq('annual_report_version_id', params.annualReportVersionId)
  if (signatureError) {
    throw new Error(`Failed to load signature evidence: ${signatureError.message}`)
  }
  const signatures = (signatureRows ?? []) as VersionSignatureEvidence[]
  // Every slot, the revisor's påteckning included, must carry evidence: the
  // version is signed only when all of them are (trigger
  // complete_annual_report_version_signing).
  if (
    signatures.length === 0 ||
    signatures.some(
      (signature) =>
        signature.status !== 'signed' ||
        !signature.signed_at ||
        !signature.signing_method ||
        !signature.evidence_reference,
    )
  ) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_SIGNATURE_EVIDENCE_INCOMPLETE',
      'Every required signer must have version-bound signature evidence.',
      { annual_report_version_id: params.annualReportVersionId },
    )
  }
  return signatures
}

/** The signed version a filing renders from, as checkArsredovisningFilable loaded it. */
export interface FilableVersionRow {
  id: string
  status: string
  version_number: number
  content_hash: string
  ixbrl_data: unknown
  entry_point: string | null
  /**
   * Written with the iXBRL at the lock (version-service.ts takes it from the
   * entry point), so a version that passed the iXBRL check carries it.
   */
  taxonomy_version: string
  validation_summary: unknown
}

/**
 * The checks a filing makes before Bolagsverket is called: the org number, a
 * signed version with iXBRL that is eligible for connected filing, the K3
 * switch, no årsredovisning already open with Bolagsverket for the period,
 * and that the version is the year's newest locked one. submitArsredovisning
 * runs them first; a door that previews a filing (the MCP door's staging,
 * services.previewArsredovisningFiling) runs the same ones, so it refuses
 * what the filing would refuse without calling Bolagsverket.
 */
export async function checkArsredovisningFilable(
  supabase: SupabaseClient,
  params: Pick<SubmitParams, 'companyId' | 'fiscalPeriodId' | 'annualReportVersionId'>,
): Promise<{ orgnr: string; versionRow: FilableVersionRow }> {
  const orgnr = await getOrgnr(supabase, params.companyId)

  const { data: versionRow, error: versionError } = await supabase
    .from('annual_report_versions')
    .select(
      'id, status, version_number, content_hash, ixbrl_data, entry_point, taxonomy_version, validation_summary',
    )
    .eq('id', params.annualReportVersionId)
    .eq('company_id', params.companyId)
    .eq('fiscal_period_id', params.fiscalPeriodId)
    .maybeSingle()
  if (versionError || !versionRow) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_VERSION_NOT_FOUND',
      'The annual report version does not exist for this company and period.',
    )
  }
  if (versionRow.status !== 'signed' || !versionRow.ixbrl_data) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_VERSION_NOT_SIGNED',
      'The annual report version must be signed and contain iXBRL before submission.',
      { annual_report_version_id: versionRow.id, status: versionRow.status },
    )
  }
  const validationSnapshot = versionRow.validation_summary as {
    digital_filing_eligible?: boolean
    digital_issues?: unknown[]
  }
  if (validationSnapshot.digital_filing_eligible !== true) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_DIGITAL_INELIGIBLE',
      'The immutable annual report version is not eligible for connected filing.',
      { issues: validationSnapshot.digital_issues ?? [] },
    )
  }
  // The K3 flag is a kill switch: a K3 version locked while it was on is
  // not filed once it is off. It reads the release flags alone: a company's
  // own K3 switch locks and signs a K3 version but never files it.
  if (versionRow.entry_point === K3_AB_RISBS_2021_10_31.id && !k3IxbrlReleased()) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_K3_FILING_CLOSED',
      'Connected filing of K3 annual reports is switched off (NEXT_PUBLIC_K3_IXBRL_ENABLED).',
      { annual_report_version_id: versionRow.id },
    )
  }

  // 0. Double-submission guard: once an upload reached Bolagsverket, a retry
  //    would file a second handling (and store a second audit document).
  //    Refuse while an årsredovisning for this period is still open with the
  //    authority. Rows in draft/kontrollerad/error/registrerad/avslutad do
  //    not block, nor does the separate revisionsberättelse. A pre-upload
  //    retry reuses its idempotency row.
  const { data: activeRows, error: activeSubmissionError } = await supabase
    .from('arsredovisning_submissions')
    .select('id, status')
    .eq('company_id', params.companyId)
    .eq('fiscal_period_id', params.fiscalPeriodId)
    .in('handling_typ', [...ARSREDOVISNING_HANDLING_TYPES])
    .in('status', [...ACTIVE_SUBMISSION_STATUSES])
    .limit(1)
  if (activeSubmissionError) {
    throw new Error(`Kunde inte kontrollera tidigare inlämningar: ${activeSubmissionError.message}`)
  }
  const active = (activeRows as Array<{ id: string; status: string }> | null)?.[0]
  if (active) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_SUBMISSION_EXISTS',
      `An active submission (${active.status}) already exists for this fiscal period.`,
      { submission_id: active.id, status: active.status },
    )
  }

  // Only the year's newest locked version is filed (lockingVersion, the one
  // the flow shows): a signed version a later lock replaced is not, even
  // where older data still holds both as live versions.
  const { data: periodVersions, error: periodVersionsError } = await supabase
    .from('annual_report_versions')
    .select('id, version_number, status')
    .eq('company_id', params.companyId)
    .eq('fiscal_period_id', params.fiscalPeriodId)
  if (periodVersionsError) {
    throw new Error(`Kunde inte läsa årsredovisningens versioner: ${periodVersionsError.message}`)
  }
  const newest = lockingVersion(
    (periodVersions ?? []) as Array<Pick<AnnualReportVersionSummary, 'id' | 'version_number' | 'status'>>,
  )
  if (newest?.id !== versionRow.id) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_VERSION_NOT_NEWEST',
      'Only the newest locked annual report version can be filed.',
      {
        annual_report_version_id: versionRow.id,
        version_number: versionRow.version_number,
        newest_version_id: newest?.id ?? null,
        newest_version_number: newest?.version_number ?? null,
        newest_status: newest?.status ?? null,
      },
    )
  }
  return { orgnr, versionRow: versionRow as FilableVersionRow }
}

/**
 * The document a filing sends, before it is rendered: the signed version's
 * iXBRL input with its signature evidence, the årsstämma recorded since (the
 * fastställelseintyg) and the revisor's påteckning laid over it.
 * submitArsredovisning renders it; checkFilingPreflight checks it without
 * calling Bolagsverket.
 */
async function filingDocumentInput(
  supabase: SupabaseClient,
  params: Pick<SubmitParams, 'companyId' | 'fiscalPeriodId'>,
  versionRow: FilableVersionRow,
  signatures: VersionSignatureEvidence[],
): Promise<IxbrlArsredovisningInput> {
  // Render from the immutable, signed version. Signature evidence is stored
  // separately from the content snapshot and overlaid here.
  const input = structuredClone(versionRow.ixbrl_data) as IxbrlArsredovisningInput
  // Every signature was checked (loadVersionSignatureEvidence): the version is fully signed.
  overlayVersionSignatures(input, signatures, { complete: true })
  await overlayFaststallelseintyg(
    supabase,
    params.companyId,
    params.fiscalPeriodId,
    input,
    todayIsoStockholm(),
  )
  // The revisorspåteckning (ABL 9 kap. 28 §) is given after the board
  // signed: put the revisor slots and the profile's opinion on top.
  await overlayRevisorspateckning(supabase, params.companyId, params.fiscalPeriodId, input, signatures)
  return input
}

/**
 * Accounted's checks before filing (runPreflightChecks) on the document as
 * the filing would send it, without calling Bolagsverket. The MCP door's
 * staging runs them, so a stämma recorded wrong is refused there rather than
 * at the approval, after Bolagsverket's token call. Refuses with
 * BOLAGSVERKET_AGM_NOT_RECORDED when only the årsstämma's record fails, else
 * BOLAGSVERKET_PREFLIGHT_FAILED (preflightRefusalCode); details.issues lists
 * what failed.
 */
export async function checkFilingPreflight(
  supabase: SupabaseClient,
  params: Pick<SubmitParams, 'companyId' | 'fiscalPeriodId'>,
  versionRow: FilableVersionRow,
  signatures: VersionSignatureEvidence[],
): Promise<void> {
  const preflight = runPreflightChecks(await filingDocumentInput(supabase, params, versionRow, signatures))
  if (!preflight.ok) {
    throw new BolagsverketSubmissionError(
      preflightRefusalCode(preflight.issues),
      'The annual report fails the checks run before filing.',
      { issues: preflight.issues },
    )
  }
}

export async function submitArsredovisning(
  deps: ServiceDeps,
  params: SubmitParams,
): Promise<SubmitResult> {
  const { supabase, client, log } = deps
  const { orgnr, versionRow } = await checkArsredovisningFilable(supabase, params)

  // 1. Token (also carries the avtalstext we must gate on).
  const token = await client.createInlamningToken(params.avsandarePnr, orgnr)

  // 2. Avtalstext gate.
  const avtal = await avtalGate(supabase, params, token)
  if (avtal) return avtal

  // 3. The document as it is sent: the signed version with its signature
  //    evidence, the årsstämma and the revisor's påteckning.
  const signatures = await loadVersionSignatureEvidence(supabase, params)
  const input = await filingDocumentInput(supabase, params, versionRow, signatures)
  const normalizeSignerText = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('sv')
  // Roles compare in the taxonomy's vocabulary: the filing form offers the
  // roles Bolagsverket accepts, while the locked roster may say
  // "Styrelseordförande" or "VD" for the same capacity.
  if (
    normalizeSignerText(input.faststallelseintyg.signerFirstName) !==
      normalizeSignerText(params.undertecknare.fornamn) ||
    normalizeSignerText(input.faststallelseintyg.signerLastName) !==
      normalizeSignerText(params.undertecknare.efternamn) ||
    normalizeSignerText(certificateRole(input.faststallelseintyg.signerRole)) !==
      normalizeSignerText(certificateRole(params.undertecknare.roll))
  ) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_CERTIFICATE_SIGNER_MISMATCH',
      'The certificate signer must match the signer locked into the annual report version.',
      { annual_report_version_id: params.annualReportVersionId },
    )
  }
  const preflight = runPreflightChecks(input)
  if (!preflight.ok) {
    return { outcome: 'preflight_failed', issues: preflight.issues }
  }
  let { xhtml } = generateIxbrlDocument(input)

  // 4. Kontrollsumma (TA §4.5, recommended): tag the checksum into <head> so
  //    the kvittens email carries a verifiable hash. Non-fatal on failure.
  let kontrollsumma: string | null = null
  try {
    const checksumToken = await client.createChecksumToken(params.avsandarePnr, orgnr)
    const checksum = await client.createChecksum(
      checksumToken.token,
      Buffer.from(xhtml, 'utf8').toString('base64'),
    )
    kontrollsumma = checksum.kontrollsumma
    xhtml = embedKontrollsumma(xhtml, checksum.kontrollsumma, checksum.algoritm)
  } catch (err) {
    kontrollsumma = null
    log.warn('kontrollsumma generation failed: continuing without embedded checksum', {
      companyId: params.companyId,
      fiscalPeriodId: params.fiscalPeriodId,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // Validate the final bytes after the optional checksum was embedded. The
  // recorded artifact hash must identify the same XHTML that is archived and
  // uploaded, otherwise the validation evidence cannot prove what was filed.
  const artifactHash = createHash('sha256').update(xhtml).digest('hex')
  const { error: localValidationError } = await supabase
    .from('annual_report_validation_runs')
    .insert({
      company_id: params.companyId,
      fiscal_period_id: params.fiscalPeriodId,
      version_id: params.annualReportVersionId,
      user_id: params.userId,
      validation_layer: 'local',
      status: 'passed',
      validator_version: 'accounted-preflight-1',
      artifact_hash: artifactHash,
      issues: preflight.issues,
    })
  if (localValidationError) {
    throw new Error(`Kunde inte spara lokal validering: ${localValidationError.message}`)
  }

  const arelle = await validateIxbrlWithArelle(xhtml)
  const { error: arelleValidationError } = await supabase
    .from('annual_report_validation_runs')
    .insert({
      company_id: params.companyId,
      fiscal_period_id: params.fiscalPeriodId,
      version_id: params.annualReportVersionId,
      user_id: params.userId,
      validation_layer: 'arelle',
      status: arelle.status,
      validator_version: arelle.validator_version,
      artifact_hash: artifactHash,
      issues: arelle.issues,
    })
  if (arelleValidationError) {
    throw new Error(`Kunde inte spara Arelle-validering: ${arelleValidationError.message}`)
  }
  if (arelle.status === 'unavailable') {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_ARELLE_UNAVAILABLE',
      'Arelle validation is unavailable. Connected filing is blocked.',
      { issues: arelle.issues },
    )
  }
  if (arelle.status === 'failed') {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_ARELLE_FAILED',
      'Arelle found blocking taxonomy validation errors.',
      { issues: arelle.issues },
    )
  }

  const handlingTyp = arsredovisningHandlingTyp(input)
  const result = await uploadHandling(deps, {
    companyId: params.companyId,
    userId: params.userId,
    fiscalPeriodId: params.fiscalPeriodId,
    annualReportVersionId: params.annualReportVersionId,
    // The komplett key is unchanged from before kompletteras existed, so a
    // pre-upload retry of an older attempt still finds its row.
    requestKeySeed: `${params.companyId}:${params.annualReportVersionId}:${client.environment}:${handlingTyp}`,
    handlingTyp,
    taxonomyVersion: versionRow.taxonomy_version,
    entryPoint: input.entryPointId,
    xhtml,
    documentName: `arsredovisning-${input.period.end}-inlamnad.xhtml`,
    token: token.token,
    undertecknare: {
      pnr: params.undertecknare.pnr,
      namn: `${params.undertecknare.fornamn} ${params.undertecknare.efternamn}`,
      epost: params.undertecknare.epost,
    },
    kvittensEpost: params.kvittensEpost,
    notifieringEpost: params.notifieringEpost,
    kontrollsumma,
    ignoreWarnings: params.ignoreWarnings,
  })
  if (result.outcome === 'uploaded') {
    await afterUpload(deps, params, orgnr, result)
  } else if (result.outcome === 'state_unknown') {
    // The document may have reached Bolagsverket: subscribe, so the
    // händelser about it are kept and the status refresh can follow it.
    await followFiling(deps, params, orgnr, result.submissionId)
  }
  return result
}

/**
 * The revisionsberättelse as its own handling (API 2.1 Handling.typ
 * `revisionsberattelse`), after the årsredovisning went up as
 * `arsredovisning_kompletteras`. The file is the revisor's: their software
 * produces the revisionsberättelse in iXBRL against Bolagsverket's
 * revisionsberättelse taxonomy, and the revisor signs it at Bolagsverket
 * (`undertecknare` is the revisor). Accounted checks that it is such a file,
 * validates the exact bytes against the taxonomy with Arelle (the same path
 * as the årsredovisning, failing closed), archives them, runs kontrollera and
 * uploads it. The content is the revisor's responsibility, so Accounted's own
 * preflight rules do not apply to it.
 */
export interface SubmitRevisionsberattelseParams {
  companyId: string
  userId: string
  fiscalPeriodId: string
  /** Avsändarens personnummer (12 siffror): whose eget utrymme the file lands in. */
  avsandarePnr: string
  /** The revisor, who signs the revisionsberättelse at Bolagsverket. */
  undertecknare: {
    pnr: string
    fornamn: string
    efternamn: string
    epost: string
  }
  /** The revisionsberättelse, iXBRL XHTML in UTF-8, as the revisor delivered it. */
  xhtml: string
  kvittensEpost?: string[]
  /** Told that the revisionsberättelse was uploaded (e.g. the company's contact). */
  notifieringEpost?: string[]
  acceptedAvtalstextAndrad?: string
  ignoreWarnings?: boolean
}

/**
 * What a revisionsberättelse file must look like before it is sent: XHTML
 * with an ix:header that references a revisionsberättelse taxonomy
 * (xbrl.taxonomier.se/se/fr/ar/<rapport>/<version>/<entry>.xsd, e.g. rar or
 * rarc), within the size limit. Returns the entry point and version for the
 * submission row.
 */
export function inspectRevisionsberattelse(xhtml: string): { entryPoint: string; taxonomyVersion: string } {
  const bytes = Buffer.byteLength(xhtml, 'utf8')
  const ref = xhtml.match(
    /<link:schemaRef[^>]*xlink:href="https?:\/\/xbrl\.taxonomier\.se\/se\/fr\/ar\/[a-z]+\/(\d{4}-\d{2}-\d{2})\/([a-z0-9-]+)\.xsd"/i,
  )
  if (
    bytes === 0 ||
    bytes >= MAX_HANDLING_BYTES ||
    !/<html[\s>]/i.test(xhtml) ||
    !/<ix:header[\s>]/i.test(xhtml) ||
    !ref
  ) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_RB_INVALID_FILE',
      'The file is not an iXBRL audit report referencing the Bolagsverket audit report taxonomy.',
      { bytes },
    )
  }
  return { entryPoint: ref[2], taxonomyVersion: ref[1] }
}

export async function submitRevisionsberattelse(
  deps: ServiceDeps,
  params: SubmitRevisionsberattelseParams,
): Promise<SubmitRevisionsberattelseResult> {
  const { supabase, client } = deps
  const { entryPoint, taxonomyVersion } = inspectRevisionsberattelse(params.xhtml)
  const orgnr = await getOrgnr(supabase, params.companyId)

  // The årsredovisning it completes: uploaded as kompletteras and still open
  // with Bolagsverket (an uncertain upload is reconciled first).
  const { data: arRows, error: arError } = await supabase
    .from('arsredovisning_submissions')
    .select('id, annual_report_version_id, status')
    .eq('company_id', params.companyId)
    .eq('fiscal_period_id', params.fiscalPeriodId)
    .eq('environment', client.environment)
    .eq('handling_typ', 'arsredovisning_kompletteras')
    .in('status', ['uploaded', 'inkommen', 'forelagd', 'komplettering'])
    .order('created_at', { ascending: false })
    .limit(1)
  if (arError) throw new Error(`Kunde inte läsa årsredovisningens inlämning: ${arError.message}`)
  const arsredovisning = (
    arRows as Array<{ id: string; annual_report_version_id: string | null; status: string }> | null
  )?.[0]
  if (!arsredovisning) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_RB_NO_ARSREDOVISNING',
      'No annual report uploaded as arsredovisning_kompletteras is open for this fiscal period.',
    )
  }

  const { data: activeRows, error: activeError } = await supabase
    .from('arsredovisning_submissions')
    .select('id, status')
    .eq('company_id', params.companyId)
    .eq('fiscal_period_id', params.fiscalPeriodId)
    .eq('handling_typ', 'revisionsberattelse')
    .in('status', [...ACTIVE_SUBMISSION_STATUSES])
    .limit(1)
  if (activeError) throw new Error(`Kunde inte kontrollera tidigare inlämningar: ${activeError.message}`)
  const active = (activeRows as Array<{ id: string; status: string }> | null)?.[0]
  if (active) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_SUBMISSION_EXISTS',
      `An active audit report submission (${active.status}) already exists for this fiscal period.`,
      { submission_id: active.id, status: active.status },
    )
  }

  // Taxonomy validation before anything reaches Bolagsverket, as for the
  // årsredovisning: an error or an unavailable validator stops the upload.
  // The run is kept with the årsredovisning version it completes; its
  // artifact_hash is the revisionsberättelse's own.
  const fileHash = createHash('sha256').update(params.xhtml).digest('hex')
  const arelle = await validateIxbrlWithArelle(params.xhtml, { filename: 'revisionsberattelse.xhtml' })
  if (arsredovisning.annual_report_version_id) {
    const { error: runError } = await supabase.from('annual_report_validation_runs').insert({
      company_id: params.companyId,
      fiscal_period_id: params.fiscalPeriodId,
      version_id: arsredovisning.annual_report_version_id,
      user_id: params.userId,
      validation_layer: 'arelle',
      status: arelle.status,
      validator_version: arelle.validator_version,
      artifact_hash: fileHash,
      issues: arelle.issues,
    })
    if (runError) throw new Error(`Kunde inte spara Arelle-validering: ${runError.message}`)
  }
  if (arelle.status === 'unavailable') {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_ARELLE_UNAVAILABLE',
      'Arelle validation is unavailable. Filing the audit report is blocked.',
      { issues: arelle.issues },
    )
  }
  if (arelle.status === 'failed') {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_RB_ARELLE_FAILED',
      'Arelle found blocking taxonomy validation errors in the audit report.',
      { issues: arelle.issues },
    )
  }

  const token = await client.createInlamningToken(params.avsandarePnr, orgnr)
  const avtal = await avtalGate(supabase, params, token)
  if (avtal) return avtal

  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('period_end')
    .eq('id', params.fiscalPeriodId)
    .eq('company_id', params.companyId)
    .maybeSingle()
  if (periodError || !period) throw new Error('Räkenskapsåret hittades inte.')

  const result = await uploadHandling(deps, {
    companyId: params.companyId,
    userId: params.userId,
    fiscalPeriodId: params.fiscalPeriodId,
    annualReportVersionId: arsredovisning.annual_report_version_id,
    requestKeySeed: `${params.companyId}:${params.fiscalPeriodId}:${client.environment}:revisionsberattelse:${fileHash}`,
    handlingTyp: 'revisionsberattelse',
    taxonomyVersion,
    entryPoint,
    xhtml: params.xhtml,
    documentName: `revisionsberattelse-${(period as { period_end: string }).period_end}-inlamnad.xhtml`,
    token: token.token,
    undertecknare: {
      pnr: params.undertecknare.pnr,
      namn: `${params.undertecknare.fornamn} ${params.undertecknare.efternamn}`,
      epost: params.undertecknare.epost,
    },
    kvittensEpost: params.kvittensEpost,
    notifieringEpost: params.notifieringEpost,
    kontrollsumma: null,
    ignoreWarnings: params.ignoreWarnings,
  })
  if (result.outcome === 'uploaded') {
    await afterUpload(deps, params, orgnr, result)
  } else if (result.outcome === 'state_unknown') {
    // The document may have reached Bolagsverket: subscribe, so the
    // händelser about it are kept and the status refresh can follow it.
    await followFiling(deps, params, orgnr, result.submissionId)
  }
  return result
}

interface UploadHandlingArgs {
  companyId: string
  userId: string
  fiscalPeriodId: string
  annualReportVersionId: string | null
  /** Hashed into request_key: one idempotency row per identical attempt. */
  requestKeySeed: string
  handlingTyp: HandlingTyp
  taxonomyVersion: string
  entryPoint: string
  xhtml: string
  documentName: string
  token: string
  undertecknare: { pnr: string; namn: string; epost: string }
  kvittensEpost?: string[]
  notifieringEpost?: string[]
  kontrollsumma: string | null
  ignoreWarnings?: boolean
}

/**
 * The felkoder Teknisk guide v3.6 places before the document is stored:
 * Lämna in checks the company and the file, then stores it in eget utrymme
 * (p.19), and its format validation runs "innan dokumentet lagras i eget
 * utrymme" (5.3.4.3, p.20). They are the format and validation codes (4001-
 * 4011, 5001-5015), a wrong token (7003), malicious code (7004), a company
 * the service cannot take (7006, 7007), an unapproved user (9003) and a
 * malformed request (9004), as Appendix A lists them (6.2, p.25-26). Not
 * here: 7002 (the token could not be removed), which only the call that uses
 * the token up can return, possibly after the document was stored, and 9000-
 * 9002 (no answer from an underlying system), which leave that open.
 */
const REFUSED_BEFORE_STORING = new Set<number>([
  4001, 4002, 4003, 4004, 4005, 4006, 4007, 4008, 4010, 4011,
  5001, 5002, 5003, 5004, 5005, 5006, 5007, 5008, 5009, 5010,
  5011, 5012, 5013, 5014, 5015,
  7003, 7004, 7006, 7007,
  9003, 9004,
])

/**
 * Bolagsverket refused the upload before storing the document: a 400 or 404
 * (the client errors Appendix A 6.1 lists) carrying one of the felkoder
 * above. The attempt then failed like one before the upload, and a new one
 * may follow. Anything else leaves it open whether the document arrived and
 * stays unknown: a 5xx, a timeout, a broken connection or an answer that
 * cannot be read (client.ts gives those status 0 or the 2xx it read), any
 * other 4xx, a 400 or 404 without a felkod, and 7002 or 9000-9002.
 */
function uploadRefused(err: unknown): err is BolagsverketApiError {
  if (!(err instanceof BolagsverketApiError)) return false
  if (err.status !== 400 && err.status !== 404) return false
  const felkod = extractFelkod(err.body)
  return felkod !== null && REFUSED_BEFORE_STORING.has(Number(felkod))
}

/**
 * Steps 5-8, shared by the årsredovisning and the revisionsberättelse:
 * persist the attempt, kontrollera, archive the exact bytes, upload to eget
 * utrymme, record the receipt. Failures before the upload become error, and
 * so does an upload Bolagsverket refused (uploadRefused); otherwise, once the
 * upload started, an uncertain outcome becomes unknown and a retry is
 * blocked until it is reconciled.
 */
async function uploadHandling(deps: ServiceDeps, args: UploadHandlingArgs): Promise<UploadOutcome> {
  const { supabase, client, log } = deps
  const fileBase64 = Buffer.from(args.xhtml, 'utf8').toString('base64')
  const requestKey = createHash('sha256').update(args.requestKeySeed).digest('hex')
  const { data: existingRequest, error: existingRequestError } = await supabase
    .from('arsredovisning_submissions')
    .select('id, status')
    .eq('company_id', args.companyId)
    .eq('environment', client.environment)
    .eq('request_key', requestKey)
    .maybeSingle()
  if (existingRequestError) {
    throw new Error(`Kunde inte kontrollera inlämningens idempotensnyckel: ${existingRequestError.message}`)
  }
  const submissionPayload = {
    company_id: args.companyId,
    user_id: args.userId,
    fiscal_period_id: args.fiscalPeriodId,
    annual_report_version_id: args.annualReportVersionId,
    request_key: requestKey,
    handling_typ: args.handlingTyp,
    taxonomy_version: args.taxonomyVersion,
    entry_point: args.entryPoint,
    environment: client.environment,
    status: 'draft',
    undertecknare_namn: args.undertecknare.namn,
    undertecknare_epost: args.undertecknare.epost,
    undertecknare_pnr_hash: null,
    avsandare_pnr_hash: null,
    kontrollsumma: args.kontrollsumma,
    error_message: null,
  }

  // 5. Persist before talking to Bolagsverket. A stopped kontrollera or a
  //    pre-upload error reuses the same idempotency row, which makes the
  //    explicit "continue despite warnings" action work without creating a
  //    second filing attempt for identical content.
  let submissionRow: { id: string } | null = null
  if (existingRequest) {
    if (!['draft', 'kontrollerad', 'error'].includes(existingRequest.status)) {
      throw new BolagsverketSubmissionError(
        'BOLAGSVERKET_SUBMISSION_EXISTS',
        'This exact document already has a submission attempt.',
        { submission_id: existingRequest.id, status: existingRequest.status },
      )
    }
    const { data, error } = await supabase
      .from('arsredovisning_submissions')
      .update({ ...submissionPayload, status: 'draft' })
      .eq('id', existingRequest.id)
      .eq('company_id', args.companyId)
      .select('id')
      .single()
    if (error || !data) {
      throw new Error(`Kunde inte återuppta inlämningsförsöket: ${error?.message ?? 'okänt fel'}`)
    }
    submissionRow = data as { id: string }
  } else {
    const { data, error } = await supabase
      .from('arsredovisning_submissions')
      .insert({ ...submissionPayload, status: 'draft' })
      .select('id')
      .single()
    if (error || !data) {
      throw new Error(`Kunde inte spara inlämningsförsöket: ${error?.message ?? 'okänt fel'}`)
    }
    submissionRow = data as { id: string }
  }
  const submissionId = submissionRow.id

  let svar: Awaited<ReturnType<BolagsverketClient['lamnaIn']>>
  let utfall: KontrolleraUtfall[]
  let remoteUploadStarted = false
  let refusalRecorded = false
  try {
    // 6. Kontrollera (layer 3): always run; surface utfall to the user.
    const kontrollSvar = await client.kontrollera(args.token, fileBase64, args.handlingTyp)
    utfall = kontrollSvar.utfall ?? []
    const { error: kontrollUpdateError } = await supabase
      .from('arsredovisning_submissions')
      .update({ status: 'kontrollerad', kontrollera_utfall: utfall })
      .eq('id', submissionId)
    if (kontrollUpdateError) {
      throw new Error(`Kunde inte spara Bolagsverkets kontrollresultat: ${kontrollUpdateError.message}`)
    }
    if (utfall.length > 0 && (kontrolleraStopsFiling(utfall) || !args.ignoreWarnings)) {
      return { outcome: 'kontrollera_stopped', submissionId, utfall }
    }

    // 7. Store the exact uploaded bytes as räkenskapsinformation (7-year
    //    retention, Accounting Guard Rail #7) BEFORE upload.
    const buffer = Buffer.from(args.xhtml, 'utf8')
    let doc: Awaited<ReturnType<typeof uploadDocument>>
    try {
      doc = await uploadDocument(
        supabase,
        args.userId,
        args.companyId,
        {
          name: args.documentName,
          buffer: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer,
          type: 'application/xhtml+xml',
        },
        { upload_source: 'system' },
      )
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await supabase
        .from('arsredovisning_submissions')
        .update({ archive_status: 'failed', error_message: message.slice(0, 2_000) })
        .eq('id', submissionId)
      throw new Error(`Dokumentarkivering misslyckades: ${message}`)
    }
    const dokumentId = doc.id
    const { error: archiveUpdateError } = await supabase
      .from('arsredovisning_submissions')
      .update({ dokument_id: dokumentId, archive_status: 'stored' })
      .eq('id', submissionId)
    if (archiveUpdateError) {
      throw new Error(`Kunde inte koppla det arkiverade dokumentet: ${archiveUpdateError.message}`)
    }

    // 8. Lämna in till eget utrymme.
    const uploadStartedAt = new Date().toISOString()
    const { error: sendingUpdateError } = await supabase
      .from('arsredovisning_submissions')
      .update({ status: 'sending', upload_started_at: uploadStartedAt })
      .eq('id', submissionId)
    if (sendingUpdateError) {
      throw new Error(`Kunde inte låsa inlämningsförsöket före uppladdning: ${sendingUpdateError.message}`)
    }
    remoteUploadStarted = true
    try {
      svar = await client.lamnaIn(args.token, {
        undertecknare: args.undertecknare.pnr,
        epostadresser: [args.undertecknare.epost],
        kvittensepostadresser: args.kvittensEpost,
        notifieringEpostadresser: args.notifieringEpost,
        fileBase64,
        typ: args.handlingTyp,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (uploadRefused(err)) {
        const { error: refusedUpdateError } = await supabase
          .from('arsredovisning_submissions')
          .update({ status: 'error', error_message: message.slice(0, 2_000) })
          .eq('id', submissionId)
        if (!refusedUpdateError) {
          log.warn('Bolagsverket refused the upload: a new attempt may follow', {
            submissionId,
            companyId: args.companyId,
            upstreamStatus: err.status,
            error: message,
          })
          refusalRecorded = true
          throw err // the route's error mapping names Bolagsverket's answer
        }
        // Before the migration that lets sending become error (20261209124513),
        // the row is kept from staying in sending: unknown, as before.
        log.error('could not record the refused upload as error: marking it unknown', {
          submissionId,
          dbError: refusedUpdateError.message,
        })
      }
      await supabase
        .from('arsredovisning_submissions')
        .update({ status: 'unknown', error_message: message.slice(0, 2_000) })
        .eq('id', submissionId)
      log.error('Bolagsverket upload outcome is unknown: retry blocked', {
        submissionId,
        companyId: args.companyId,
        ...bolagsverketErrorDetail(err),
      })
      return {
        outcome: 'state_unknown',
        submissionId,
        idnummer: null,
        url: null,
        message:
          'Bolagsverkets mottagande kunde inte bekräftas. Försök inte igen innan status har stämts av.',
      }
    }

    const uploadedAt = new Date().toISOString()
    const externalReceipt = {
      idnummer: svar.handlingsinfo.idnummer,
      sha256_checksumma: svar.handlingsinfo.sha256checksumma,
      url: svar.url,
      received_at: uploadedAt,
    }
    const { error: uploadUpdateError } = await supabase
      .from('arsredovisning_submissions')
      .update({
        status: 'uploaded',
        idnummer: svar.handlingsinfo.idnummer,
        sha256_checksumma: svar.handlingsinfo.sha256checksumma,
        bolagsverket_url: svar.url,
        dokument_id: dokumentId,
        external_receipt: externalReceipt,
        uploaded_at: uploadedAt,
      })
      .eq('id', submissionId)
    if (uploadUpdateError) {
      log.error('failed to persist uploaded state after successful inlämning: marking unknown', {
        submissionId,
        idnummer: svar.handlingsinfo.idnummer,
        dbError: uploadUpdateError.message,
      })
      const serviceClient = createServiceClientNoCookies()
      const { error: recoveryError } = await serviceClient
        .from('arsredovisning_submissions')
        .update({
          status: 'unknown',
          idnummer: svar.handlingsinfo.idnummer,
          sha256_checksumma: svar.handlingsinfo.sha256checksumma,
          bolagsverket_url: svar.url,
          dokument_id: dokumentId,
          external_receipt: externalReceipt,
          uploaded_at: uploadedAt,
          error_message: `Uppladdningen lyckades men lokal status kunde inte bekräftas: ${uploadUpdateError.message}`.slice(0, 2_000),
        })
        .eq('id', submissionId)
      if (recoveryError) {
        log.error('could not persist unknown state after successful remote upload', {
          submissionId,
          dbError: recoveryError.message,
        })
      }
      // Bolagsverket has the document, whatever the local status says.
      await offerFirstFilingNotice(deps, args, submissionId, svar.handlingsinfo.idnummer)
      return {
        outcome: 'state_unknown',
        submissionId,
        idnummer: svar.handlingsinfo.idnummer,
        url: svar.url,
        message:
          'Bolagsverket tog emot dokumentet men Accounted kunde inte bekräfta lokal status. Skicka inte igen.',
      }
    }
    // The årsredovisning's version is filed; the revisionsberättelse only
    // completes it.
    if (args.handlingTyp !== 'revisionsberattelse' && args.annualReportVersionId) {
      const { error: versionStatusError } = await supabase
        .from('annual_report_versions')
        .update({ status: 'filed' })
        .eq('id', args.annualReportVersionId)
        .eq('company_id', args.companyId)
        .eq('status', 'signed')
      if (versionStatusError) {
        log.error('failed to mark annual report version as filed', {
          submissionId,
          annualReportVersionId: args.annualReportVersionId,
          dbError: versionStatusError.message,
        })
      }
    }
  } catch (err) {
    if (!refusalRecorded) await markSubmissionError(supabase, log, submissionId, err, remoteUploadStarted)
    throw err // preserved for the route's error mapping (5xx / upstream status)
  }

  await offerFirstFilingNotice(deps, args, submissionId, svar.handlingsinfo.idnummer)

  return {
    outcome: 'uploaded',
    submissionId,
    handlingTyp: args.handlingTyp,
    idnummer: svar.handlingsinfo.idnummer,
    sha256: svar.handlingsinfo.sha256checksumma,
    url: svar.url,
    utfall,
  }
}

/**
 * Bolagsverket confirmed the upload: the first one in production, per
 * framework, is told to the team, so the team can tell Bolagsverket (never
 * throws).
 */
async function offerFirstFilingNotice(
  deps: ServiceDeps,
  args: UploadHandlingArgs,
  submissionId: string,
  idnummer: string,
): Promise<void> {
  await noticeFirstProdFiling(
    {
      environment: deps.client.environment,
      submissionId,
      companyId: args.companyId,
      handlingTyp: args.handlingTyp,
      idnummer,
      fiscalPeriodId: args.fiscalPeriodId,
      // The version, not the submission row, picks the framework's notice.
      annualReportVersionId: args.annualReportVersionId,
    },
    deps.log,
  )
}

/** Event + händelseprenumeration after a confirmed upload. */
async function afterUpload(
  deps: ServiceDeps,
  params: { companyId: string; userId: string; fiscalPeriodId: string },
  orgnr: string,
  result: Extract<UploadOutcome, { outcome: 'uploaded' }>,
): Promise<void> {
  await eventBus.emit({
    type: 'arsredovisning.uploaded',
    payload: {
      submissionId: result.submissionId,
      fiscalPeriodId: params.fiscalPeriodId,
      idnummer: result.idnummer,
      environment: deps.client.environment,
      userId: params.userId,
      companyId: params.companyId,
    },
  })

  // 9. Subscribe to händelser (idempotent; extends TTL 6 months: GUIDE §4.3).
  await followFiling(deps, params, orgnr, result.submissionId)
}

/** Subscribe to the company's händelser after an upload; never fails the upload. */
async function followFiling(
  deps: ServiceDeps,
  params: { companyId: string; userId: string },
  orgnr: string,
  submissionId: string,
): Promise<void> {
  try {
    await ensureSubscription(deps, params.companyId, params.userId, orgnr)
  } catch (err) {
    // Non-fatal: the status refresh (POST /poll-events) creates the
    // subscription when the company has none, then polls hamta-handelser.
    deps.log.warn('handelseprenumeration could not be created/renewed: the status refresh creates it', {
      submissionId,
      companyId: params.companyId,
      ...bolagsverketErrorDetail(err),
    })
  }
}

/**
 * Create the company's händelseprenumeration, or extend it by six months
 * (GUIDE §4.3), and answer the URL it registers. After a confirmed upload
 * (afterUpload), and from the status refresh when the company has none yet
 * (POST /poll-events), so a filing whose subscription failed is still
 * followed.
 */
export async function ensureSubscription(
  deps: ServiceDeps,
  companyId: string,
  userId: string,
  orgnr: string,
): Promise<{ url: string }> {
  const { client, appUrl } = deps
  if (!/^https?:\/\//.test(appUrl)) {
    // A relative/empty base URL would register a broken webhook endpoint at
    // Bolagsverket. Fail fast: the caller logs this as a subscription failure.
    throw new Error(
      'NEXT_PUBLIC_APP_URL saknas eller är inte en absolut URL: kan inte registrera webhook hos Bolagsverket.',
    )
  }
  const url = `${appUrl.replace(/\/$/, '')}/api/extensions/ext/bolagsverket/webhook`
  // auth_secret authenticates Bolagsverket's deliveries to our webhook, so it
  // is withheld from end-user roles and the row is written by the server
  // only: every read and write of a subscription runs on the service role,
  // scoped to the company the caller's submission already resolved.
  const serviceClient = createServiceClientNoCookies()
  const { data: existing, error: existingError } = await serviceClient
    .from('bolagsverket_subscriptions')
    .select('id, auth_secret')
    .eq('company_id', companyId)
    .eq('orgnr', orgnr)
    .eq('url', url)
    .eq('environment', client.environment)
    .maybeSingle()
  // Not read is not missing: a new secret would be registered over the one
  // that is stored, and every delivery after that refused.
  if (existingError) throw credentialUnread('The Bolagsverket subscription', existingError)
  // Org-number reuse is allowed in this product, and Bolagsverket dedupes
  // subscriptions per (url, orgnr): registering a NEW secret here would
  // overwrite the delivery auth another company sharing this orgnr already
  // depends on, 401-ing their webhooks. Reuse any existing secret for the
  // same (orgnr, url, environment) across ALL companies (service client:
  // RLS would hide other tenants' rows) so everyone sharing the orgnr
  // authenticates the same deliveries.
  let sharedSecret: string | null = null
  if (!existing) {
    const { data: shared, error: sharedError } = await serviceClient
      .from('bolagsverket_subscriptions')
      .select('auth_secret')
      .eq('orgnr', orgnr)
      .eq('url', url)
      .eq('environment', client.environment)
      .limit(1)
      .maybeSingle()
    if (sharedError) throw credentialUnread('The Bolagsverket subscription', sharedError)
    sharedSecret = (shared as { auth_secret?: string } | null)?.auth_secret ?? null
  }
  const secret =
    (existing as { auth_secret?: string } | null)?.auth_secret ??
    sharedSecret ??
    randomBytes(24).toString('base64url')
  await client.createSubscription(url, orgnr, secret)
  const expires = new Date()
  expires.setMonth(expires.getMonth() + 6)
  if (existing) {
    await serviceClient
      .from('bolagsverket_subscriptions')
      .update({ subscribed_at: new Date().toISOString(), expires_at: expires.toISOString() })
      .eq('id', (existing as { id: string }).id)
      .eq('company_id', companyId)
  } else {
    await serviceClient.from('bolagsverket_subscriptions').insert({
      company_id: companyId,
      user_id: userId,
      orgnr,
      url,
      auth_secret: secret,
      environment: client.environment,
      expires_at: expires.toISOString(),
    })
  }
  return { url }
}

/** Bolagsverket ärendestatus → our submission status. */
const STATUS_MAP: Record<string, SubmissionStatus> = {
  arsred_inkommen: 'inkommen',
  arsred_forelaggande_skickat: 'forelagd',
  arsred_komplettering_inkommen: 'komplettering',
  arsred_registrerad: 'registrerad',
  arsred_avslutad_ej_registrerad: 'avslutad',
}

/** The database's no to a new status: the state machine's (P0001) or a constraint's (class 23). */
const REFUSED_STEP = /^(?:P0001|23[0-9A-Z]{3})$/

export interface WebhookHandlingResult {
  status: number
  body: { ok: boolean; reason?: string }
}

type HandelseSubmissionRow = Pick<
  ArsredovisningSubmission,
  'id' | 'status' | 'fiscal_period_id' | 'user_id' | 'company_id' | 'annual_report_version_id'
> & { handling_typ?: HandlingTyp }

/**
 * The company's årsredovisning whose upload ended unknown without an
 * idnummer, matched to a message about a document no row holds by the
 * document's kontrollsumma. Bolagsverket computed it over the file before
 * the upload (skapa-kontrollsumma), the file carries it, and the message
 * about the received document repeats it (handlingsinfo.kontrollsumma
 * .digest), with no upplysning when the file's own checksum held. The
 * checksum covers the document's content (the org number and the year
 * included), so an equal one is the same document. Taken only when exactly
 * one id-less unknown årsredovisning of the company, in the environment the
 * message came from, carries that kontrollsumma and its upload began before
 * the message; anything less certain is left unknown, never guessed and
 * never sent again. A row without a kontrollsumma (its creation failed, or a
 * revisionsberättelse) cannot be matched this way. Answers the row and the
 * time its upload began; throws when it could not be read whether there is one.
 */
async function unknownUploadByKontrollsumma(
  serviceClient: SupabaseClient,
  companyId: string,
  message: HandelseMeddelande,
  digest: string,
  environments: readonly string[] | undefined,
  log?: Pick<ExtensionLogger, 'warn' | 'error'>,
): Promise<{ row: HandelseSubmissionRow; uploadStartedAt: string } | null> {
  let query = serviceClient
    .from('arsredovisning_submissions')
    .select('id, status, fiscal_period_id, user_id, company_id, annual_report_version_id, handling_typ, upload_started_at')
    .eq('company_id', companyId)
    .eq('status', 'unknown')
    .is('idnummer', null)
    .eq('kontrollsumma', digest)
    .in('handling_typ', [...ARSREDOVISNING_HANDLING_TYPES])
  if (environments && environments.length > 0) query = query.in('environment', [...environments])
  const { data, error } = await query.limit(2)
  if (error) throw dbError(error, 'Could not look for an unknown upload by its kontrollsumma')
  const candidates = (data as Array<HandelseSubmissionRow & { upload_started_at: string | null }> | null) ?? []
  // Two uploads of the same document cannot be told apart, whenever they began.
  if (candidates.length > 1) {
    log?.warn('several unknown uploads carry the kontrollsumma of a händelse: none is matched', {
      companyId,
      submissionIds: candidates.map((row) => row.id),
    })
    return null
  }
  const [candidate] = candidates
  const messageTime = Date.parse(message.tid)
  if (
    !candidate ||
    candidate.upload_started_at === null ||
    Number.isNaN(messageTime) ||
    Date.parse(candidate.upload_started_at) > messageTime
  ) {
    return null
  }
  // Taken only while its version is still the one this upload sent: signed,
  // or filed or registered by a message about the same document read at the
  // same moment. Otherwise a later lock replaced it (an upload that ended
  // unknown leaves its version signed, and a lock supersedes a signed
  // version): taking the row would make it inkommen or registrerad, which
  // blocks no new filing, while its version stays superseded, so the newer
  // version would be offered for filing as a second årsredovisning for the
  // year. Left unknown, the row keeps blocking that filing, as before, and a
  // person reconciles it.
  if (!candidate.annual_report_version_id) {
    log?.error('an unknown upload matched by its kontrollsumma names no annual report version: reconcile it by hand', {
      companyId,
      submissionId: candidate.id,
    })
    return null
  }
  const { data: version, error: versionError } = await serviceClient
    .from('annual_report_versions')
    .select('status')
    .eq('id', candidate.annual_report_version_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (versionError) throw dbError(versionError, 'Could not read the version of an unknown upload matched by its kontrollsumma')
  const versionStatus = (version as { status?: string } | null)?.status ?? null
  if (versionStatus !== 'signed' && versionStatus !== 'filed' && versionStatus !== 'registered') {
    log?.error('an upload that ended unknown reached Bolagsverket after its version was replaced: reconcile it by hand', {
      companyId,
      submissionId: candidate.id,
      versionId: candidate.annual_report_version_id,
      versionStatus,
    })
    return null
  }
  const { upload_started_at: _uploadStartedAt, ...row } = candidate
  return { row, uploadStartedAt: candidate.upload_started_at }
}

/**
 * Move a reconciled submission's version forward: signed to filed once
 * Bolagsverket has the document, filed to registered once it registered it.
 * An update that moved no row found the version already there (two messages
 * about the same document at once) or somewhere a filing cannot be, such as
 * superseded by a later lock: the second is a divergence from what
 * Bolagsverket holds, said at error level so a person reconciles it. Never
 * throws: the submission has its new status by now, so the message would pass
 * it by when it came again, and its events would never be sent.
 */
async function moveVersionForward(
  serviceClient: SupabaseClient,
  move: { companyId: string; versionId: string; submissionId: string; from: 'signed' | 'filed'; to: 'filed' | 'registered' },
  failedMessage: string,
  log?: Pick<ExtensionLogger, 'warn' | 'error'>,
): Promise<void> {
  const { data: moved, error } = await serviceClient
    .from('annual_report_versions')
    .update({ status: move.to })
    .eq('id', move.versionId)
    .eq('company_id', move.companyId)
    .eq('status', move.from)
    .select('id')
  if (error) {
    log?.warn(failedMessage, { submissionId: move.submissionId, versionId: move.versionId, dbError: error.message })
    return
  }
  if (((moved as Array<{ id: string }> | null) ?? []).length > 0) return
  const { data: current, error: currentError } = await serviceClient
    .from('annual_report_versions')
    .select('status')
    .eq('id', move.versionId)
    .eq('company_id', move.companyId)
    .maybeSingle()
  if (currentError) {
    log?.error('the annual report version of a submission Bolagsverket reports on was not moved, and where it is could not be read: check it by hand', {
      submissionId: move.submissionId,
      versionId: move.versionId,
      companyId: move.companyId,
      from: move.from,
      to: move.to,
      dbError: currentError.message,
    })
    return
  }
  const status = (current as { status?: string } | null)?.status ?? null
  const alreadyThere = move.to === 'filed' ? status === 'filed' || status === 'registered' : status === 'registered'
  if (alreadyThere) return
  log?.error('a submission Bolagsverket reports on could not move its annual report version forward: reconcile it by hand', {
    submissionId: move.submissionId,
    versionId: move.versionId,
    companyId: move.companyId,
    from: move.from,
    to: move.to,
    versionStatus: status,
  })
}

/**
 * Apply one händelsemeddelande to the submission rows. Used by both the
 * webhook receiver and the polling fallback. `serviceClient` is the
 * cookieless service-role client: all queries still filter by company.
 *
 * The ärende status covers the årsredovisning and, when it was filed
 * kompletteras, its separate revisionsberättelse: a message names the
 * handlings it concerns by idnummer, and every matching row moves. The
 * version and the registered/förelagd events follow the årsredovisning only,
 * so a case with two handlings notifies once. An årsredovisning whose upload
 * ended unknown has no idnummer: it is matched by its kontrollsumma
 * (unknownUploadByKontrollsumma) and takes the message's idnummer, with the
 * time its upload began as uploaded_at (the document arrived through that
 * one request), and its version becomes filed, since Bolagsverket has it.
 * `environments` are the Bolagsverket environments the message came from
 * (the subscription's, or the polling client's), for that match.
 *
 * Throws when a filing could not be read or its new status not be saved, so
 * that the message comes again (a row that has the status by then is passed
 * by). Only a step the database refuses is logged and passed by: it would
 * refuse it again.
 */
export async function applyHandelse(
  serviceClient: SupabaseClient,
  message: HandelseMeddelande,
  matchedCompanyIds: string[],
  log?: Pick<ExtensionLogger, 'warn' | 'error'>,
  environments?: readonly string[],
): Promise<void> {
  const mapped = STATUS_MAP[message.data.status]
  if (!mapped) return // 'test' or future statuses: nothing to apply

  const handlings = (message.data.handlingsinfo ?? []).filter(
    (info) => info.handling === 'arsredovisning' || info.handling === 'revisionsberattelse',
  )
  const idnummerList = handlings.map((info) => info.idnummer)

  for (const companyId of matchedCompanyIds) {
    // Correlate by document idnummer when the message carries one (it does
    // for arsredovisning events); otherwise fall back to the latest active
    // årsredovisning for the company.
    const base = serviceClient
      .from('arsredovisning_submissions')
      .select('id, status, fiscal_period_id, user_id, company_id, annual_report_version_id, handling_typ, idnummer')
      .eq('company_id', companyId)
    const filtered =
      idnummerList.length > 0
        ? base.in('idnummer', idnummerList)
        : base
            .in('handling_typ', [...ARSREDOVISNING_HANDLING_TYPES])
            .in('status', ['unknown', 'uploaded', 'inkommen', 'forelagd', 'komplettering'])
    const { data: rows, error: rowsError } = await filtered
      .order('created_at', { ascending: false })
      .limit(idnummerList.length > 0 ? idnummerList.length : 1)
    if (rowsError) throw dbError(rowsError, 'Could not read the filings a händelse is about')
    const found = (rows as Array<HandelseSubmissionRow & { idnummer?: string | null }> | null) ?? []
    const submissions: Array<HandelseSubmissionRow & { adopt?: { idnummer: string; uploadedAt: string } }> = found
      // A message that names no document is never tied to an upload whose
      // arrival is unknown: only the kontrollsumma below can do that.
      .filter((row) => idnummerList.length > 0 || row.status !== 'unknown' || Boolean(row.idnummer))
      .map(({ idnummer: _idnummer, ...row }) => row)
    const heldIdnummer = new Set(found.map((row) => row.idnummer ?? null))
    const arsredovisning = handlings.find((info) => info.handling === 'arsredovisning')
    const digest = arsredovisning?.kontrollsumma?.upplysning ? null : arsredovisning?.kontrollsumma?.digest
    if (arsredovisning && digest && !heldIdnummer.has(arsredovisning.idnummer)) {
      const unknownUpload = await unknownUploadByKontrollsumma(serviceClient, companyId, message, digest, environments, log)
      if (unknownUpload) {
        submissions.push({
          ...unknownUpload.row,
          adopt: { idnummer: arsredovisning.idnummer, uploadedAt: unknownUpload.uploadStartedAt },
        })
      }
    }

    for (const submission of submissions) {
      if (submission.status === mapped) continue
      const isArsredovisning = submission.handling_typ !== 'revisionsberattelse'

      const update: Record<string, unknown> = { status: mapped }
      if (submission.adopt) {
        // The receipt the version's filed status asks for (idnummer, uploaded_at).
        update.idnummer = submission.adopt.idnummer
        update.uploaded_at = submission.adopt.uploadedAt
      }
      if (mapped === 'registrerad') update.registered_at = new Date().toISOString()
      const { error } = await serviceClient
        .from('arsredovisning_submissions')
        .update(update)
        .eq('id', submission.id)
      if (error && !REFUSED_STEP.test(error.code)) throw dbError(error, 'Could not save the new status of a filing')
      if (error) {
        // Don't apply, but never silently: a divergence between our status and
        // Bolagsverket's must be investigable.
        log?.warn('handelse rejected: submission status not updated', {
          submissionId: submission.id,
          companyId,
          fromStatus: submission.status,
          toStatus: mapped,
          bolagsverketStatus: message.data.status,
          dbError: error.message,
        })
        continue
      }

      await eventBus.emit({
        type: 'arsredovisning.status_changed',
        payload: {
          submissionId: submission.id,
          fiscalPeriodId: submission.fiscal_period_id,
          previousStatus: submission.status,
          status: mapped,
          bolagsverketStatus: message.data.status,
          userId: submission.user_id,
          companyId: submission.company_id,
        },
      })
      if (!isArsredovisning) continue
      // An upload that ended unknown never marked its version filed: now
      // that Bolagsverket has the document, it is.
      if (submission.status === 'unknown' && submission.annual_report_version_id) {
        await moveVersionForward(
          serviceClient,
          { companyId, versionId: submission.annual_report_version_id, submissionId: submission.id, from: 'signed', to: 'filed' },
          'reconciled submission did not mark its annual report version filed',
          log,
        )
      }
      if (mapped === 'registrerad') {
        if (submission.annual_report_version_id) {
          await moveVersionForward(
            serviceClient,
            { companyId, versionId: submission.annual_report_version_id, submissionId: submission.id, from: 'filed', to: 'registered' },
            'registered submission did not update annual report version',
            log,
          )
        }
        await eventBus.emit({
          type: 'arsredovisning.registered',
          payload: {
            submissionId: submission.id,
            fiscalPeriodId: submission.fiscal_period_id,
            userId: submission.user_id,
            companyId: submission.company_id,
          },
        })
      }
      if (mapped === 'forelagd') {
        await eventBus.emit({
          type: 'arsredovisning.forelagd',
          payload: {
            submissionId: submission.id,
            fiscalPeriodId: submission.fiscal_period_id,
            userId: submission.user_id,
            companyId: submission.company_id,
          },
        })
      }
    }
  }
}

/**
 * Webhook entry: validate the `auth` header against stored subscriptions for
 * the orgnr (GUIDE §5.4.5.2), ack test messages (status "test", nr -1), and
 * apply real events.
 */
/**
 * Constant-time secret comparison: hash both sides to equal-length digests
 * first (timingSafeEqual requires equal lengths and a plain === leaks
 * prefix-match timing).
 */
function secretMatches(expected: string, provided: string): boolean {
  const a = createHash('sha256').update(expected).digest()
  const b = createHash('sha256').update(provided).digest()
  return timingSafeEqual(a, b)
}

export async function handleWebhook(
  serviceClient: SupabaseClient,
  message: HandelseMeddelande,
  authHeader: string | null,
  log?: Pick<ExtensionLogger, 'warn' | 'error'>,
): Promise<WebhookHandlingResult> {
  if (!message || typeof message !== 'object' || !message.data) {
    return { status: 400, body: { ok: false, reason: 'malformed' } }
  }
  // `message.id` is attacker-controllable until the auth check below, so it
  // is used ONLY to look up candidate subscriptions; a delivery is accepted
  // exclusively when its `auth` header matches a secret WE registered with
  // Bolagsverket for exactly this orgnr (the eq below). A valid secret for a
  // different orgnr can never authenticate a spoofed orgnr. Status payloads
  // are still treated as untrusted: STATUS_MAP allowlists transitions and the
  // DB status-machine trigger rejects illegal ones in applyHandelse.
  const orgnr = String(message.id ?? '')
  if (!/^\d{10}$/.test(orgnr)) {
    return { status: 400, body: { ok: false, reason: 'malformed orgnr' } }
  }
  const { data: subs, error: subsError } = await serviceClient
    .from('bolagsverket_subscriptions')
    .select('company_id, auth_secret, environment')
    .eq('orgnr', orgnr)
  // Thrown, so that the door says it could not check and never "bad auth" to the right secret.
  if (subsError) throw credentialUnread('The Bolagsverket subscription', subsError)
  const matching = (
    (subs as Array<{ company_id: string; auth_secret: string; environment?: string | null }> | null) ?? []
  ).filter((sub) => authHeader !== null && secretMatches(sub.auth_secret, authHeader))
  if (matching.length === 0) {
    return { status: 401, body: { ok: false, reason: 'unknown subscription or bad auth' } }
  }
  if (message.data.status === 'test' || message.nr === -1) {
    return { status: 200, body: { ok: true } }
  }
  // Throws when the database did not answer, and the route then answers 5xx.
  // Bolagsverket takes 200, 201, 202 and 204 as received (its specification for
  // receivers) and sends the message again after anything else: within minutes,
  // and at least once more after a day (GUIDE §5.4.5.4). One acknowledged but
  // not applied never comes again: it waits until somebody fetches the status
  // by hand (POST /poll-events).
  await applyHandelse(
    serviceClient,
    message,
    [...new Set(matching.map((sub) => sub.company_id))],
    log,
    [...new Set(matching.flatMap((sub) => (sub.environment ? [sub.environment] : [])))],
  )
  return { status: 200, body: { ok: true } }
}
