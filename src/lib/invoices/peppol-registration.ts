/**
 * Peppol receiving: register a company's participant identifier at the
 * contracted Access Point so other parties can send e-invoices to it.
 *
 * Provider-neutral: the transport does the SMP work, this module keeps the
 * company-side record (`peppol_registrations`) truthful about it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { isLegalPersonOrgNumber, orgNumberKey } from '@/lib/invariants/org-number'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { peppolRefusalCode } from './peppol-refusal-code'
import { peppolSenderParticipant, type PeppolSenderResult } from './peppol-identifiers'
import {
  PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID,
  PEPPOL_BIS_BILLING_PROFILE_ID,
} from '@/lib/invoices/peppol-bis-billing'
import {
  isPeppolTransportError,
  type PeppolBusinessCard,
  type PeppolDocumentTypeRegistration,
  type PeppolParticipant,
  type PeppolTransport,
} from '@/lib/invoices/peppol-transport'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { CompanySettings } from '@/types'

export const PEPPOL_BIS_BILLING_CREDIT_NOTE_DOCUMENT_TYPE_ID =
  'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2::CreditNote##urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0::2.1'

/** What a receiving company advertises: BIS Billing 3 invoices and credit notes. */
export const PEPPOL_RECEIVING_DOCUMENT_TYPES: PeppolDocumentTypeRegistration[] = [
  { processId: PEPPOL_BIS_BILLING_PROFILE_ID, documentTypeId: PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID },
  { processId: PEPPOL_BIS_BILLING_PROFILE_ID, documentTypeId: PEPPOL_BIS_BILLING_CREDIT_NOTE_DOCUMENT_TYPE_ID },
]

export type PeppolRegistrationStatus = 'pending' | 'registered' | 'failed' | 'deregistered'

export interface PeppolRegistrationRow {
  id: string
  company_id: string
  user_id: string | null
  provider: string
  provider_account_reference: string | null
  participant_scheme: string
  participant_identifier: string
  status: PeppolRegistrationStatus
  business_card: Record<string, unknown>
  document_types: unknown[]
  registered_at: string | null
  deregistered_at: string | null
  /** Raw text of the last failure, for logs and ops; never shown to users. */
  last_error: string | null
  /**
   * Stable code behind `last_error`, always an error-registry code: the
   * transport code when the registry knows it and it carries a verdict of
   * its own, else the verdict (PEPPOL_REGISTRATION_REJECTED or _FAILED). The
   * UI translates it and offers a retry only when the entry is retryable.
   */
  last_error_code: string | null
  created_at: string
  updated_at: string
}

export type PeppolParticipantPreparation =
  | { ok: true; participant: PeppolParticipant; businessCard: PeppolBusinessCard }
  | {
      ok: false
      code:
        | 'PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED'
        | 'PEPPOL_REGISTRATION_PERSONAL_NUMBER'
        | 'PEPPOL_REGISTRATION_COMPANY_NAME_REQUIRED'
    }

type ParticipantSettings = Pick<
  CompanySettings,
  'org_number' | 'company_name' | 'vat_number' | 'city' | 'country'
> & Partial<Pick<CompanySettings, 'entity_type' | 'peppol_gln'>>

/**
 * Derive the receiving participant (scheme 0007 + organisation number) and
 * the Peppol Directory business card from the company settings. Only a legal
 * person registers to receive: the registration publishes the participant id
 * and a card with the org and VAT number in a public directory, and a sole
 * trader's are the owner's personnummer. Such a company sends as its own GLN
 * (peppolSenderParticipant) and does not receive. A form whose org number is
 * the owner's personnummer is refused whatever the stored number looks like;
 * an unknown or missing form falls through to the number-shape check.
 */
export function preparePeppolParticipant(settings: ParticipantSettings): PeppolParticipantPreparation {
  if (isEntityType(settings.entity_type) && usesPersonnummerAsOrgNumber(settings.entity_type)) {
    return { ok: false, code: 'PEPPOL_REGISTRATION_PERSONAL_NUMBER' }
  }
  const orgNumber = orgNumberKey(settings.org_number)
  if (orgNumber === null) return { ok: false, code: 'PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED' }
  // Same rule as the BIS Billing generator.
  if (!isLegalPersonOrgNumber(settings.org_number)) return { ok: false, code: 'PEPPOL_REGISTRATION_PERSONAL_NUMBER' }
  const companyName = settings.company_name?.trim()
  if (!companyName) return { ok: false, code: 'PEPPOL_REGISTRATION_COMPANY_NAME_REQUIRED' }

  return {
    ok: true,
    participant: { scheme: '0007', identifier: orgNumber },
    businessCard: {
      companyName,
      countryCode: (settings.country || 'SE').toUpperCase().slice(0, 2),
      geographicalInformation: settings.city?.trim() || null,
      vatNumber: settings.vat_number?.replace(/\s/g, '') || null,
      orgNumber,
    },
  }
}

export type PeppolParticipantEligibility =
  | { ok: true; code: null }
  | {
      ok: false
      code: Extract<PeppolParticipantPreparation, { ok: false }>['code'] | Extract<PeppolSenderResult, { ok: false }>['code']
    }

/**
 * Can this company use Peppol at all, and if not, why. Access opens sending,
 * so this is the sender's rule (peppolSenderParticipant: an organisationsnummer,
 * or a sole trader's own GLN) plus the name every e-invoice carries. The
 * access request refuses a company that is not eligible and the settings page
 * says why before offering it. Receiving has its own, stricter rule
 * (describePeppolReceivingEligibility).
 */
export function describePeppolParticipantEligibility(settings: ParticipantSettings): PeppolParticipantEligibility {
  const sender = peppolSenderParticipant(settings)
  if (!sender.ok) return { ok: false, code: sender.code }
  if (!settings.company_name?.trim()) return { ok: false, code: 'PEPPOL_REGISTRATION_COMPANY_NAME_REQUIRED' }
  return { ok: true, code: null }
}

/**
 * Read-side view of preparePeppolParticipant: can this company register to
 * receive, and if not, why. The settings page offers receiving only then.
 */
export function describePeppolReceivingEligibility(settings: ParticipantSettings): PeppolParticipantEligibility {
  const prepared = preparePeppolParticipant(settings)
  return prepared.ok ? { ok: true, code: null } : { ok: false, code: prepared.code }
}

const LIVE_STATUSES: PeppolRegistrationStatus[] = ['pending', 'registered']

/**
 * A pending row older than this is a crashed or timed-out attempt, not a call
 * in flight: the connector gives up after 50 s and the route after 90 s.
 */
export const PEPPOL_PENDING_STALE_MS = 5 * 60 * 1000

export function isStalePeppolPending(
  row: Pick<PeppolRegistrationRow, 'status' | 'updated_at'>,
  now: number = Date.now(),
): boolean {
  if (row.status !== 'pending') return false
  const updatedAt = Date.parse(row.updated_at)
  return Number.isFinite(updatedAt) && now - updatedAt > PEPPOL_PENDING_STALE_MS
}

/**
 * Hosted verdicts on the identifier itself (packages/connect-contract):
 * retrying the same registration right away cannot change them, whatever the
 * envelope's retryable flag says. PUBLISHED_ELSEWHERE is the one that clears
 * later (the other access point withdraws the id): its registry entry is
 * retryable and registerGrantedPeppolReceivers asks again daily.
 */
const PERMANENT_TRANSPORT_CODES = new Set([
  'CONNECTOR_PEPPOL_PARTICIPANT_NOT_ALLOWED',
  'CONNECTOR_PEPPOL_PARTICIPANT_TAKEN',
  'CONNECTOR_PEPPOL_PARTICIPANT_PUBLISHED_ELSEWHERE',
  'CONNECTOR_QUOTA_EXCEEDED',
  'CONNECTOR_COMPANY_LIMIT',
  'CONNECTOR_COMPANY_NOT_LISTED',
  'CONNECTOR_PERIOD_ENDED',
  'PEPPOL_REGISTRATION_CAP_REACHED',
  'PEPPOL_RECEIVING_UNSUPPORTED',
])

/** Hosted codes that already exist as registration result codes: pass them through 1:1. */
type PassthroughCode = 'PEPPOL_REGISTRATION_CAP_REACHED' | 'PEPPOL_RECEIVING_UNSUPPORTED'
const PASSTHROUGH_TRANSPORT_CODES: ReadonlySet<string> = new Set<PassthroughCode>([
  'PEPPOL_REGISTRATION_CAP_REACHED',
  'PEPPOL_RECEIVING_UNSUPPORTED',
])

/**
 * Hosted answers that are transient whatever the envelope's retryable flag
 * says: the hosted side is busy, mid-flight, or misconfigured, not refusing.
 * A bare HTTP_404 belongs here too: every hosted 404 is a CONNECTOR_NOT_OWNED
 * envelope, so a bare one means the connector URL never reached the route.
 */
const TRANSIENT_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'CONNECTOR_PEPPOL_REGISTRATION_IN_PROGRESS',
  'CONNECTOR_RATE_LIMITED',
  'CONNECTOR_UPSTREAM_UNCONFIGURED',
  'CONNECTOR_LEDGER_FAILED',
  'CONNECTOR_UNREACHABLE',
  'HTTP_404',
])

/** The one transport answer meaning the hosted side does not hold the identifier for this key. */
const NOT_HELD_TRANSPORT_CODE = 'CONNECTOR_NOT_OWNED'

/**
 * Whether "try again" can change anything: a failed attempt (failed, or
 * pending past the stale window) or a failed withdrawal on a live row, and a
 * stored code whose registry entry is retryable. An unknown or missing code
 * counts as retryable; a permanent verdict never offers the button.
 */
export function canRetryPeppolRegistration(
  row: Pick<PeppolRegistrationRow, 'status' | 'updated_at' | 'last_error_code'>,
  now: number = Date.now(),
): boolean {
  const failedAttempt = row.status === 'failed' || isStalePeppolPending(row, now)
  const failedWithdrawal = row.status === 'registered' && row.last_error_code !== null
  if (!failedAttempt && !failedWithdrawal) return false
  if (!row.last_error_code) return true
  const entry = getErrorEntry(row.last_error_code)
  return entry ? entry.retryable === true : true
}

interface TransportFailure {
  permanent: boolean
  /** The transport's stable code, null for non-transport errors (a DB write that failed). */
  transportCode: string | null
  /** The hosted detail text, for the API response's details.reason. */
  detail: string | null
  /** Composed raw text for last_error (logs and ops only). */
  raw: string
}

function describeTransportFailure(err: unknown): TransportFailure {
  if (isPeppolTransportError(err)) {
    const transportCode = err.code
    const transient = transportCode !== null && TRANSIENT_TRANSPORT_CODES.has(transportCode)
    return {
      permanent: !transient && (!err.retryable || (transportCode !== null && PERMANENT_TRANSPORT_CODES.has(transportCode))),
      transportCode,
      detail: err.detail,
      raw: [err.message, err.detail].filter(Boolean).join(': ').slice(0, 500),
    }
  }
  return {
    permanent: false,
    transportCode: null,
    detail: null,
    raw: err instanceof Error ? err.message.slice(0, 500) : 'unknown error',
  }
}

function isPassthroughCode(code: string | null): code is PassthroughCode {
  return code !== null && PASSTHROUGH_TRANSPORT_CODES.has(code)
}

/**
 * How many companies may publish a receiving identifier through our provider
 * account: a configured cap. Over the cap the next registration is refused
 * instead of silently exceeding it.
 * Unset or invalid means no cap (self-hosted with an own provider account).
 */
export function getPeppolReceivingCap(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env.PEPPOL_RECEIVING_MAX_REGISTRATIONS?.trim()
  if (!raw) return null
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

export async function countLivePeppolRegistrations(args: {
  supabase: SupabaseClient
  provider: string
}): Promise<number> {
  const { count, error } = await args.supabase
    .from('peppol_registrations')
    .select('id', { count: 'exact', head: true })
    .eq('provider', args.provider)
    .in('status', LIVE_STATUSES)
  if (error) throw new Error(`Failed to count Peppol registrations: ${error.message}`)
  return count ?? 0
}

/** The live registration for a company at a provider, else the most recent history row. */
export async function getPeppolRegistration(args: {
  supabase: SupabaseClient
  companyId: string
  provider: string
}): Promise<PeppolRegistrationRow | null> {
  const { data, error } = await args.supabase
    .from('peppol_registrations')
    .select('*')
    .eq('company_id', args.companyId)
    .eq('provider', args.provider)
    .order('updated_at', { ascending: false })
    .limit(10)
  if (error) throw new Error(`Failed to read Peppol registration: ${error.message}`)
  const rows = (data ?? []) as PeppolRegistrationRow[]
  return rows.find((row) => LIVE_STATUSES.includes(row.status)) ?? rows[0] ?? null
}

/**
 * A failure the transport reported. `code` separates a verdict on the
 * identifier (REJECTED: retrying cannot help) from an operational problem
 * (FAILED: retry later). `detail` is the hosted detail text; `reason` is
 * what the transport actually said (its code) for the response details and
 * the log, which may differ from the registry code persisted on the row.
 */
export interface PeppolTransportVerdict {
  ok: false
  code: 'PEPPOL_REGISTRATION_REJECTED' | 'PEPPOL_REGISTRATION_FAILED'
  detail: string | null
  reason: string | null
}

export type RegisterPeppolResult =
  | { ok: true; registration: PeppolRegistrationRow }
  | {
      ok: false
      code:
        | 'PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED'
        | 'PEPPOL_REGISTRATION_PERSONAL_NUMBER'
        | 'PEPPOL_REGISTRATION_COMPANY_NAME_REQUIRED'
        | 'PEPPOL_RECEIVING_UNSUPPORTED'
        | 'PEPPOL_REGISTRATION_CAP_REACHED'
    }
  | PeppolTransportVerdict

/**
 * Publish the company's identifier through the transport and record the
 * outcome. The row is written as `pending` before the network call and
 * finalized after it, so a crash mid-way leaves a visible pending row rather
 * than a silent gap. A pending row older than PEPPOL_PENDING_STALE_MS is such
 * a leftover: it is retired as failed and a fresh attempt runs.
 */
export async function registerCompanyForPeppolReceiving(args: {
  service: SupabaseClient
  companyId: string
  /** Who asked; null when the inbound cron registers a grant nobody requested in-app. */
  userId: string | null
  transport: PeppolTransport
  settings: ParticipantSettings
}): Promise<RegisterPeppolResult> {
  const { service, companyId, userId, transport } = args
  if (!transport.registerRecipient) return { ok: false, code: 'PEPPOL_RECEIVING_UNSUPPORTED' }
  const prepared = preparePeppolParticipant(args.settings)
  if (!prepared.ok) return { ok: false, code: prepared.code }

  const existing = await getPeppolRegistration({ supabase: service, companyId, provider: transport.provider })
  const live = existing && LIVE_STATUSES.includes(existing.status) ? existing : null
  const stale = live !== null && isStalePeppolPending(live)

  let rowId: string
  if (live && !stale) {
    rowId = live.id
  } else {
    // The cap is checked before anything is written, so a cap-reached answer
    // leaves a stale row exactly as it was. The stale row is still counted
    // as live by the index, but its slot is this company's own: it is not
    // held against the retry.
    const cap = getPeppolReceivingCap()
    if (cap !== null) {
      const liveCount = await countLivePeppolRegistrations({ supabase: service, provider: transport.provider })
      if (liveCount - (stale ? 1 : 0) >= cap) return { ok: false, code: 'PEPPOL_REGISTRATION_CAP_REACHED' }
    }
    if (live) {
      // The live-row unique index would block a new pending row, so the
      // stale one is closed first; it stays as history with the reason on it.
      const { error } = await service
        .from('peppol_registrations')
        .update({
          status: 'failed',
          last_error: 'Registration did not complete within 5 minutes; retired by a new attempt',
          last_error_code: 'PEPPOL_REGISTRATION_FAILED',
        })
        .eq('id', live.id)
      if (error) throw new Error(`Failed to retire stale Peppol registration: ${error.message}`)
    }
    const { data, error } = await service
      .from('peppol_registrations')
      .insert({
        company_id: companyId,
        user_id: userId,
        provider: transport.provider,
        participant_scheme: prepared.participant.scheme,
        participant_identifier: prepared.participant.identifier,
        status: 'pending',
        business_card: prepared.businessCard,
        document_types: PEPPOL_RECEIVING_DOCUMENT_TYPES,
      })
      .select('id')
      .single()
    if ((error as { code?: string } | null)?.code === '23505') {
      // A concurrent attempt (a double click, two tabs) holds the live row:
      // the registration is in progress, not broken, and the other request
      // will finalize it.
      return {
        ok: false,
        code: 'PEPPOL_REGISTRATION_FAILED',
        detail: null,
        reason: 'CONNECTOR_PEPPOL_REGISTRATION_IN_PROGRESS',
      }
    }
    if (error || !data) throw new Error(`Failed to create Peppol registration: ${error?.message ?? 'no row'}`)
    rowId = (data as { id: string }).id
  }

  try {
    const result = await transport.registerRecipient({
      participant: prepared.participant,
      businessCard: prepared.businessCard,
      documentTypes: PEPPOL_RECEIVING_DOCUMENT_TYPES,
      tenantReference: companyId,
    })
    const { data, error } = await service
      .from('peppol_registrations')
      .update({
        status: 'registered',
        registered_at: new Date().toISOString(),
        deregistered_at: null,
        provider_account_reference: result.providerAccountReference,
        participant_scheme: prepared.participant.scheme,
        participant_identifier: prepared.participant.identifier,
        business_card: prepared.businessCard,
        document_types: PEPPOL_RECEIVING_DOCUMENT_TYPES,
        last_error: null,
        last_error_code: null,
      })
      .eq('id', rowId)
      .select('*')
      .single()
    if (error || !data) throw new Error(`Failed to finalize Peppol registration: ${error?.message ?? 'no row'}`)
    return { ok: true, registration: data as PeppolRegistrationRow }
  } catch (err) {
    const failure = describeTransportFailure(err)
    const code = isPassthroughCode(failure.transportCode)
      ? failure.transportCode
      : failure.permanent ? 'PEPPOL_REGISTRATION_REJECTED' : 'PEPPOL_REGISTRATION_FAILED'
    const reason = failure.transportCode ?? code
    await service
      .from('peppol_registrations')
      .update({ status: 'failed', last_error: failure.raw, last_error_code: peppolRefusalCode(failure.transportCode, code) })
      .eq('id', rowId)
    if (isPassthroughCode(code)) return { ok: false, code }
    return { ok: false, code, detail: failure.detail, reason }
  }
}

export type DeregisterPeppolResult =
  | { ok: true; registration: PeppolRegistrationRow }
  | { ok: false; code: 'PEPPOL_RECEIVING_UNSUPPORTED' | 'PEPPOL_REGISTRATION_NOT_FOUND' }
  | PeppolTransportVerdict

async function finalizeDeregistered(
  service: SupabaseClient,
  rowId: string,
  lastError: { last_error: string | null; last_error_code: string | null },
): Promise<PeppolRegistrationRow> {
  const { data, error } = await service
    .from('peppol_registrations')
    .update({
      status: 'deregistered',
      deregistered_at: new Date().toISOString(),
      last_error: lastError.last_error,
      last_error_code: lastError.last_error_code,
    })
    .eq('id', rowId)
    .select('*')
    .single()
  if (error || !data) throw new Error(`Failed to record Peppol deregistration: ${error?.message ?? 'no row'}`)
  return data as PeppolRegistrationRow
}

export async function deregisterCompanyFromPeppolReceiving(args: {
  service: SupabaseClient
  companyId: string
  transport: PeppolTransport
}): Promise<DeregisterPeppolResult> {
  const { service, companyId, transport } = args
  if (!transport.unregisterRecipient) return { ok: false, code: 'PEPPOL_RECEIVING_UNSUPPORTED' }
  const existing = await getPeppolRegistration({ supabase: service, companyId, provider: transport.provider })
  if (!existing || !LIVE_STATUSES.includes(existing.status)) {
    return { ok: false, code: 'PEPPOL_REGISTRATION_NOT_FOUND' }
  }

  try {
    await transport.unregisterRecipient({
      scheme: existing.participant_scheme,
      identifier: existing.participant_identifier,
    })
  } catch (err) {
    const failure = describeTransportFailure(err)
    if (failure.transportCode === NOT_HELD_TRANSPORT_CODE) {
      // The hosted side does not hold the identifier (a stale pending row, or
      // one withdrawn out of band): the local row is all that is left, so it
      // is closed rather than kept live with a hidden error.
      const registration = await finalizeDeregistered(service, existing.id, {
        last_error: failure.raw,
        last_error_code: failure.transportCode,
      })
      return { ok: true, registration }
    }
    const code = failure.transportCode === 'PEPPOL_RECEIVING_UNSUPPORTED'
      ? 'PEPPOL_RECEIVING_UNSUPPORTED'
      : failure.permanent ? 'PEPPOL_REGISTRATION_REJECTED' : 'PEPPOL_REGISTRATION_FAILED'
    const reason = failure.transportCode ?? code
    await service
      .from('peppol_registrations')
      .update({ last_error: failure.raw, last_error_code: peppolRefusalCode(failure.transportCode, code) })
      .eq('id', existing.id)
    if (code === 'PEPPOL_RECEIVING_UNSUPPORTED') return { ok: false, code }
    return { ok: false, code, detail: failure.detail, reason }
  }

  const registration = await finalizeDeregistered(service, existing.id, { last_error: null, last_error_code: null })
  return { ok: true, registration }
}

/** Max ids per PostgREST .in() filter: 150 UUIDs stay well under proxy URL limits. */
const IN_CLAUSE_CHUNK = 150

export interface WithdrawRevokedPeppolSummary {
  withdrawn: string[]
  failed: Array<{ companyId: string; reason: string }>
}

/**
 * Withdraw the identifier of every company whose Peppol access no longer
 * allows receiving: access disabled, or receiving switched off. Revoking
 * access only changes peppol_access, so without this pass the identifier
 * stayed published in the SMP: the company kept receiving and held a
 * contracted tenant slot. A registration without an access row predates the
 * access gate and is left alone. Run by the inbound cron; a failure leaves
 * the registration live for the next run.
 */
export async function withdrawRevokedPeppolRegistrations(args: {
  service: SupabaseClient
  transport: PeppolTransport
}): Promise<WithdrawRevokedPeppolSummary> {
  const { service, transport } = args
  const summary: WithdrawRevokedPeppolSummary = { withdrawn: [], failed: [] }
  if (!transport.unregisterRecipient) return summary

  const live = await fetchAllRows<{ company_id: string }>(({ from, to }) =>
    service
      .from('peppol_registrations')
      .select('company_id')
      .eq('provider', transport.provider)
      .in('status', LIVE_STATUSES)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const companyIds = [...new Set(live.map((row) => row.company_id))]

  const revoked: string[] = []
  for (let i = 0; i < companyIds.length; i += IN_CLAUSE_CHUNK) {
    const { data, error } = await service
      .from('peppol_access')
      .select('company_id, status, receive_enabled')
      .in('company_id', companyIds.slice(i, i + IN_CLAUSE_CHUNK))
    if (error) throw new Error(`Failed to read Peppol access: ${error.message}`)
    for (const row of (data ?? []) as Array<{ company_id: string; status: string; receive_enabled: boolean }>) {
      if (row.status !== 'enabled' || !row.receive_enabled) revoked.push(row.company_id)
    }
  }

  for (const companyId of revoked) {
    try {
      const result = await deregisterCompanyFromPeppolReceiving({ service, companyId, transport })
      if (result.ok) summary.withdrawn.push(companyId)
      else summary.failed.push({ companyId, reason: 'reason' in result && result.reason ? result.reason : result.code })
    } catch (err) {
      summary.failed.push({ companyId, reason: err instanceof Error ? err.message : String(err) })
    }
  }
  return summary
}

/**
 * Registrations per cron run: one call can take 50 s at the connector, and
 * the inbound sync shares the run's 300 s.
 */
export const PEPPOL_GRANTED_REGISTRATIONS_PER_RUN = 3

const PUBLISHED_ELSEWHERE_CODE = 'CONNECTOR_PEPPOL_PARTICIPANT_PUBLISHED_ELSEWHERE'

/** How long after a PUBLISHED_ELSEWHERE attempt the cron asks again. */
export const PEPPOL_PUBLISHED_ELSEWHERE_RETRY_MS = 24 * 60 * 60 * 1000

/**
 * PUBLISHED_ELSEWHERE attempts after which the cron stops asking on its own:
 * the first one plus a week of daily retries. A company whose old operator
 * never withdraws is not retried forever; the settings page keeps the retry.
 */
export const PEPPOL_PUBLISHED_ELSEWHERE_MAX_ATTEMPTS = 8

type RegistrationAttempt = Pick<PeppolRegistrationRow, 'status' | 'updated_at' | 'last_error_code'>

/**
 * Whether the cron should ask again for a company whose identifier was
 * published at another access point: a company moving from another operator
 * waits for that operator to withdraw it, and nobody tells us when it has.
 * Due when the latest attempt (a stale pending row is a crash, not an
 * attempt) failed with PUBLISHED_ELSEWHERE at least a day ago, nothing is
 * live, and fewer than PEPPOL_PUBLISHED_ELSEWHERE_MAX_ATTEMPTS such attempts
 * exist. Every retry writes a new failed row, so the rows are the counter.
 */
export function isPublishedElsewhereRetryDue(rows: RegistrationAttempt[], now: number = Date.now()): boolean {
  const attempts = rows.filter((row) => !isStalePeppolPending(row, now))
  if (attempts.length === 0) return false
  if (attempts.some((row) => LIVE_STATUSES.includes(row.status))) return false
  const latest = attempts.reduce((a, b) => (Date.parse(b.updated_at) > Date.parse(a.updated_at) ? b : a))
  if (latest.status !== 'failed' || latest.last_error_code !== PUBLISHED_ELSEWHERE_CODE) return false
  const elsewhere = attempts.filter(
    (row) => row.status === 'failed' && row.last_error_code === PUBLISHED_ELSEWHERE_CODE,
  ).length
  if (elsewhere >= PEPPOL_PUBLISHED_ELSEWHERE_MAX_ATTEMPTS) return false
  const updatedAt = Date.parse(latest.updated_at)
  return Number.isFinite(updatedAt) && now - updatedAt >= PEPPOL_PUBLISHED_ELSEWHERE_RETRY_MS
}

/**
 * The identifier was withdrawn because access ended (a plan that lapsed,
 * lib/invoices/peppol-plan-rule.ts), and access has been switched on again
 * since: the latest attempt is a withdrawal older than the access. A
 * withdrawal the company made itself while it had access is newer than the
 * access and also records its choice (receive_enabled false), so it is never
 * undone here.
 */
export function isWithdrawnBeforeAccessReturned(
  rows: RegistrationAttempt[],
  accessEnabledAt: string | null,
  now: number = Date.now(),
): boolean {
  const enabledAt = accessEnabledAt ? Date.parse(accessEnabledAt) : Number.NaN
  if (!Number.isFinite(enabledAt)) return false
  const attempts = rows.filter((row) => !isStalePeppolPending(row, now))
  if (attempts.length === 0 || attempts.some((row) => LIVE_STATUSES.includes(row.status))) return false
  const latest = attempts.reduce((a, b) => (Date.parse(b.updated_at) > Date.parse(a.updated_at) ? b : a))
  return latest.status === 'deregistered' && Date.parse(latest.updated_at) < enabledAt
}

export interface RegisterGrantedPeppolSummary {
  registered: string[]
  failed: Array<{ companyId: string; reason: string }>
  /**
   * Granted but not registered this run, and not an incident: not registrable
   * as it stands (sandbox, personnummer, no settings), or a daily retry still
   * published at another access point (the first failure already paged).
   * Checked again on a later run.
   */
  skipped: Array<{ companyId: string; reason: string }>
}

/**
 * Publish the identifier of every company the operators allowed to receive
 * that has never been registered at this provider. The grant alone used to
 * be half the job: until someone in the company pressed register, suppliers
 * sending to its Peppol id got a delivery error. A company with no
 * registration history here is attempted (a stale pending row, a crashed
 * attempt, counts as none). The one failure retried on its own is
 * PUBLISHED_ELSEWHERE, daily and capped (isPublishedElsewhereRetryDue): it
 * clears when the old operator withdraws the id. Any other failure, a refusal
 * or a withdrawal the company made itself is never retried on its own; the
 * settings page shows it and offers the retry. Never-attempted companies
 * first (oldest request first), then due retries (oldest attempt first), a
 * few per run. Run by the inbound cron, the mirror of
 * withdrawRevokedPeppolRegistrations.
 */
export async function registerGrantedPeppolReceivers(args: {
  service: SupabaseClient
  transport: PeppolTransport
  limit?: number
  now?: number
}): Promise<RegisterGrantedPeppolSummary> {
  const { service, transport } = args
  const limit = args.limit ?? PEPPOL_GRANTED_REGISTRATIONS_PER_RUN
  const now = args.now ?? Date.now()
  const summary: RegisterGrantedPeppolSummary = { registered: [], failed: [], skipped: [] }
  if (!transport.registerRecipient) return summary

  const granted = await fetchAllRows<{ company_id: string; requested_by: string | null; enabled_at: string | null }>(({ from, to }) =>
    service
      .from('peppol_access')
      .select('company_id, requested_by, enabled_at')
      .eq('status', 'enabled')
      .eq('receive_enabled', true)
      .order('requested_at', { ascending: true, nullsFirst: false })
      .order('company_id', { ascending: true })
      .range(from, to),
  )

  const rowsByCompany = new Map<string, RegistrationAttempt[]>()
  const ids = granted.map((row) => row.company_id)
  for (let i = 0; i < ids.length; i += IN_CLAUSE_CHUNK) {
    const { data, error } = await service
      .from('peppol_registrations')
      .select('company_id, status, updated_at, last_error_code')
      .eq('provider', transport.provider)
      .in('company_id', ids.slice(i, i + IN_CLAUSE_CHUNK))
    if (error) throw new Error(`Failed to read Peppol registrations: ${error.message}`)
    for (const row of (data ?? []) as Array<RegistrationAttempt & { company_id: string }>) {
      const rows = rowsByCompany.get(row.company_id) ?? []
      rows.push(row)
      rowsByCompany.set(row.company_id, rows)
    }
  }

  const fresh: typeof granted = []
  const retries: Array<{ access: (typeof granted)[number]; lastAttemptAt: number }> = []
  for (const access of granted) {
    const rows = rowsByCompany.get(access.company_id) ?? []
    if (rows.every((row) => isStalePeppolPending(row, now)) || isWithdrawnBeforeAccessReturned(rows, access.enabled_at, now)) {
      fresh.push(access)
    } else if (isPublishedElsewhereRetryDue(rows, now)) {
      const lastAttemptAt = Math.max(...rows.map((row) => Date.parse(row.updated_at)).filter(Number.isFinite))
      retries.push({ access, lastAttemptAt })
    }
  }
  retries.sort((a, b) => a.lastAttemptAt - b.lastAttemptAt)
  const retrying = new Set(retries.map((retry) => retry.access.company_id))
  const candidates = [...fresh, ...retries.map((retry) => retry.access)]
  const settingsByCompany = new Map<string, ParticipantSettings & { is_sandbox: boolean | null }>()
  for (let i = 0; i < candidates.length; i += IN_CLAUSE_CHUNK) {
    const { data, error } = await service
      .from('company_settings')
      .select('company_id, org_number, company_name, vat_number, city, country, entity_type, is_sandbox')
      .in('company_id', candidates.slice(i, i + IN_CLAUSE_CHUNK).map((row) => row.company_id))
    if (error) throw new Error(`Failed to read company settings: ${error.message}`)
    for (const row of (data ?? []) as Array<ParticipantSettings & { company_id: string; is_sandbox: boolean | null }>) {
      settingsByCompany.set(row.company_id, row)
    }
  }

  let attempts = 0
  for (const access of candidates) {
    if (attempts >= limit) break
    const companyId = access.company_id
    const settings = settingsByCompany.get(companyId)
    if (!settings) {
      summary.skipped.push({ companyId, reason: 'INVOICE_SEND_COMPANY_SETTINGS_MISSING' })
      continue
    }
    if (settings.is_sandbox) {
      summary.skipped.push({ companyId, reason: 'PEPPOL_SANDBOX_NOT_ALLOWED' })
      continue
    }
    const prepared = preparePeppolParticipant(settings)
    if (!prepared.ok) {
      summary.skipped.push({ companyId, reason: prepared.code })
      continue
    }
    attempts += 1
    try {
      const result = await registerCompanyForPeppolReceiving({
        service, companyId, userId: access.requested_by, transport, settings,
      })
      if (result.ok) {
        summary.registered.push(companyId)
        continue
      }
      const reason = 'reason' in result && result.reason ? result.reason : result.code
      if (retrying.has(companyId) && reason === PUBLISHED_ELSEWHERE_CODE) {
        summary.skipped.push({ companyId, reason })
        continue
      }
      summary.failed.push({ companyId, reason })
      // The cap is the same answer for everyone after this one.
      if (result.code === 'PEPPOL_REGISTRATION_CAP_REACHED') break
    } catch (err) {
      summary.failed.push({ companyId, reason: err instanceof Error ? err.message : String(err) })
    }
  }
  return summary
}
