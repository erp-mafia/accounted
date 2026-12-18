/**
 * The person's side of a BankID link: start a BankID signing of the decision
 * (approve or reject the proposal), poll it, stop it. The posture of the
 * document signing ceremony (lib/signing/ceremony.ts): the TIC session id on
 * the link row, a short poll lease so two polls never both ask TIC, and the
 * poll that sees the signing complete is the one that decides.
 *
 * The link alone grants nothing. The poll that sees a completed signature:
 *   1. checks that it binds this link, this proposal, this decision and
 *      what it decides as it is now (./subject.ts: the invoice, its supplier
 *      and both accounts; or each payment's payee, account, amount, paying
 *      account and day), so a signature made while anything changed decides
 *      nothing (checked again just before the commit);
 *   2. finds the person's own account by the personnummer hash of their
 *      BankID login (bankid_identities, a proven address), in the app: the
 *      personnummer is never logged or answered, and kept in no field of its
 *      own (BankID's signature in the evidence carries it, service role only);
 *   3. checks that this person may approve the proposal in Accounted today:
 *      a live membership in a role that keeps the books, on a seat that is
 *      not dormant (the doors of POST /api/pending-operations/:id/commit);
 *   4. spends the BankID session (bankid_consumed_sessions) and records the
 *      decision on the link once, with the evidence;
 *   5. approves the proposal through commitPendingOperation as that person
 *      (user_accept, the app's single approval), or rejects it through the
 *      one reject path, and records the approval in the behandlingshistorik
 *      like an approval in Accounted, with BankID as the way it was made.
 * Anyone else is refused with a plain sentence and nothing is decided. When
 * the account cannot be found or checked, the answer is no.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { hashPersonalNumber } from '@/lib/auth/bankid'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { readLiveMembership } from '@/lib/company/company-access'
import { isMembershipActive } from '@/lib/entitlements/multi-user'
import { maskPersonnummer } from '@/lib/invariants/personal-number-shape'
import type { Logger } from '@/lib/logger'
import type { OperationOutcome } from '@/lib/operations/types'
import { resolveBankIdSigning, type BankIdSigningFailure, type CollectedBankIdSignature } from '@/lib/signing/bankid-provider'
import { signatureBindsPayload, signedVisibleText } from '@/lib/signing/visible-data'
import type { PendingOperation } from '@/types'
import { commitPendingOperation } from '../commit'
import { recordAppApproval } from '../record-app-approval'
import { rejectPendingOperations } from '../reject'
import { BANKID_LINK_REJECTION_REASON } from '../rejection-categories'
import { bankIdLinkExpired, type BankIdLinkDecision, type BankIdLinkRow } from './links'
import { decisionPayload, decisionVisibleText, loadDecisionSubject, settledOutcome } from './subject'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/** How long one poll holds the link while it asks TIC. */
const POLL_LEASE_MS = 10_000
/** Two starts this close are one click twice: the second is refused. */
const START_COOLDOWN_MS = 3_000

export interface BankIdLinkScope {
  service: SupabaseClient
  link: BankIdLinkRow
  log: Logger
}

export interface StartedBankIdDecision {
  auto_start_token: string
  qr_start_token: string
  qr_start_secret: string
  expires_at: string
  /** Names this signing for a stop (cancelBankIdLinkDecision), so a stop of an older one never ends it. */
  started_at: string
}

export type BankIdLinkPollAnswer =
  | { state: 'idle' }
  | { state: 'pending'; hint_code: string | null; qr_start_token: string | null; qr_start_secret: string | null }
  | { state: 'failed'; hint_code: string | null; code: string | null }
  | { state: 'decided'; decision: BankIdLinkDecision; outcome: BankIdLinkRow['outcome']; outcome_code: string | null }

function providerFailure(failure: BankIdSigningFailure): Failure {
  if (failure.code === 'RATE_LIMITED') return { ok: false, code: 'SIGNING_RATE_LIMITED' }
  if (failure.code === 'NOT_CONFIGURED') return { ok: false, code: 'SIGNING_UNAVAILABLE' }
  return { ok: false, code: 'SIGNING_PROVIDER_ERROR', details: { provider_code: failure.code } }
}

/** The account behind a BankID: the user whose own BankID login carries this personnummer and whose address was proven. */
export async function accountForBankId(service: SupabaseClient, personalNumber: string): Promise<string | null> {
  const { data, error } = await service
    .from('bankid_identities')
    .select('user_id, email_verified_at')
    .eq('personal_number_hash', hashPersonalNumber(personalNumber))
    .maybeSingle()
  if (error) throw error
  const row = data as { user_id: string; email_verified_at: string | null } | null
  // A signup whose address was never proven signs nobody in: it is nobody here either.
  return row?.user_id && row.email_verified_at ? row.user_id : null
}

export type ApprovalStanding = 'may_approve' | 'not_member' | 'read_only' | 'dormant'

/**
 * Whether this person may approve a proposal of the company in Accounted
 * today: a membership of a company that is not archived, a role that keeps
 * the books (a viewer reads, an invoicer invoices), and a seat that is not
 * dormant. The same gates the app's approval route passes.
 *
 * Role and seat only, as the app's payment approval checks today. When
 * per-person permissions are enforced (lib/permissions/shadow.ts runs them in
 * shadow mode; lib/permissions/doors.ts files this link door, /api/godkann,
 * under OUTSIDE.link), this check must also read the person's payment
 * permission (payments.prepare in lib/permissions/catalog.ts), or a member
 * without payment rights approves payments with BankID through the link.
 */
export async function approvalStanding(service: SupabaseClient, companyId: string, userId: string): Promise<ApprovalStanding> {
  const membership = await readLiveMembership(service, userId, companyId)
  if (!membership) return 'not_member'
  if (!isBookkeepingWriterRole(membership.role)) return 'read_only'
  if (!(await isMembershipActive(service, companyId, membership.role))) return 'dormant'
  return 'may_approve'
}

/**
 * Start a BankID signing of `decision` on the link. A signing already running
 * on it is cancelled at TIC first, so only the newest can decide.
 */
export async function startBankIdLinkDecision(
  scope: BankIdLinkScope,
  input: { decision: BankIdLinkDecision; endUserIp: string; userAgent?: string | null; now?: number },
): Promise<OperationOutcome<StartedBankIdDecision>> {
  const now = input.now ?? Date.now()
  const { service, link, log } = scope
  if (link.decided_at || bankIdLinkExpired(link, now)) return { ok: false, code: 'BANKID_LINK_CLOSED' }
  if (link.bankid_session_started_at && now - new Date(link.bankid_session_started_at).getTime() < START_COOLDOWN_MS) {
    return { ok: false, code: 'SIGNING_RATE_LIMITED' }
  }
  const read = await loadDecisionSubject(service, link)
  if (!read.ok || read.subject.closed) return { ok: false, code: 'BANKID_LINK_CLOSED' }
  const provider = await resolveBankIdSigning()
  if (!provider) return { ok: false, code: 'SIGNING_UNAVAILABLE' }

  if (link.bankid_session_id) await provider.cancelBankIdSignature(link.bankid_session_id).catch(() => null) // best effort: an order not cancelled expires on its own

  const started = await provider.startBankIdSignature({
    endUserIp: input.endUserIp,
    ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    userVisibleData: decisionVisibleText(read.subject, input.decision),
    userNonVisibleData: decisionPayload(link, read.subject, input.decision),
  })
  if (!started.ok) {
    log.warn('BankID link start refused by the provider', { linkId: link.id, providerCode: started.code })
    return providerFailure(started)
  }

  const startedAt = new Date(now).toISOString()
  let claim = service
    .from('pending_operation_bankid_links')
    .update({
      bankid_session_id: started.data.sessionId,
      bankid_session_started_at: startedAt,
      bankid_decision: input.decision,
      poll_lease_until: null,
      last_error_code: null,
    })
    .eq('id', link.id)
    .is('decided_at', null)
  // Only the start that saw the link's signing as it still is wins; a concurrent one (another tab) loses and its order is cancelled.
  claim = link.bankid_session_id ? claim.eq('bankid_session_id', link.bankid_session_id) : claim.is('bankid_session_id', null)
  const { data: updated, error } = await claim.select('id')
  if (error) throw error
  if ((updated ?? []).length !== 1) {
    await provider.cancelBankIdSignature(started.data.sessionId).catch(() => null) // best effort: an order not cancelled expires on its own
    return { ok: false, code: 'BANKID_LINK_CLOSED' }
  }
  return {
    ok: true,
    data: {
      auto_start_token: started.data.autoStartToken,
      qr_start_token: started.data.qrStartToken,
      qr_start_secret: started.data.qrStartSecret,
      expires_at: started.data.expiresAt,
      started_at: startedAt,
    },
  }
}

/** End the link's BankID session (a newer start has replaced it otherwise), with why, if it failed. */
async function endSession(service: SupabaseClient, linkId: string, sessionId: string, lastErrorCode: string | null): Promise<void> {
  await service
    .from('pending_operation_bankid_links')
    .update({ bankid_session_id: null, bankid_decision: null, poll_lease_until: null, last_error_code: lastErrorCode })
    .eq('id', linkId)
    .is('decided_at', null)
    .eq('bankid_session_id', sessionId)
}

/** Spend a BankID session: 'spent' when another poll of the same signing already did, 'failed' on any other failure. */
async function consumeSession(service: SupabaseClient, sessionId: string, log: Logger): Promise<'ok' | 'spent' | 'failed'> {
  const { error } = await service.from('bankid_consumed_sessions').insert({ session_id: sessionId })
  if (!error) return 'ok'
  if (error.code === '23505') return 'spent'
  log.error('BankID session not spent; nothing decided', new Error(error.message), { code: error.code })
  return 'failed'
}

/**
 * What the link keeps of the signature: the name, the personnummer as its
 * hash and its masked display form (never the number itself), when, the text
 * the BankID app showed, the signature XML and its OCSP response.
 */
function evidenceFor(signature: CollectedBankIdSignature, visibleText: string) {
  return {
    given_name: signature.givenName,
    surname: signature.surname,
    personnummer_hash: hashPersonalNumber(signature.personalNumber),
    personnummer_masked: maskPersonnummer(signature.personalNumber),
    completed_at: signature.completedAt,
    user_visible_data: visibleText,
    signature_xml: signature.signatureXml,
    ocsp_response: signature.ocspResponse,
  }
}

type Decided = { outcome: 'committed' | 'rejected' | 'refused'; code: string | null }

/**
 * Approve the proposal as the person: the app's single approval, its approval
 * record with BankID as the way. The proposal is read again first: when what
 * it decides (the invoice, its supplier and accounts, or the payments) is no
 * longer what the signature binds (`signedPayload`), nothing is approved.
 */
async function approveAsPerson(scope: BankIdLinkScope, userId: string, signedPayload: string): Promise<Decided> {
  const { service, link, log } = scope
  const again = await loadDecisionSubject(service, link)
  if (!again.ok || again.subject.closed || decisionPayload(link, again.subject, 'approve') !== signedPayload) {
    log.warn('BankID link proposal changed before the commit', { linkId: link.id })
    return { outcome: 'refused', code: 'BANKID_LINK_CHANGED' }
  }
  const { data, error } = await service
    .from('pending_operations')
    .select('*')
    .eq('id', link.pending_operation_id)
    .eq('company_id', link.company_id)
    .maybeSingle()
  if (error) throw error
  const operation = data as PendingOperation | null
  if (!operation) return { outcome: 'refused', code: 'PENDING_OPERATION_NOT_FOUND' }
  const result = await commitPendingOperation(service, userId, link.company_id, operation, {
    // A refusal the person can fix around the proposal leaves it pending for them, as in the app.
    keepFixableRefusals: true,
    commitMethod: 'user_accept',
    actor: { type: 'user', userId },
  })
  await recordAppApproval({
    companyId: link.company_id,
    userId,
    operation,
    commitMethod: 'user_accept',
    outcome: result.status,
    bankIdLinkId: link.id,
  })
  if (result.status === 'committed') return { outcome: 'committed', code: null }
  // Lost the pending -> committing claim: decided elsewhere a moment ago.
  const code = result.http_status === 409 && result.operation_status === undefined ? 'PENDING_OPERATION_NOT_PENDING' : (result.code ?? 'PENDING_OPERATION_COMMIT_FAILED')
  log.warn('BankID link approval refused by the commit', { linkId: link.id, code, operationStatus: result.operation_status ?? null })
  return { outcome: 'refused', code }
}

/** Reject the proposal as the person, through the one reject path. */
async function rejectAsPerson(scope: BankIdLinkScope, userId: string): Promise<Decided> {
  const { service, link, log } = scope
  const result = await runWithActor({ type: 'user', userId }, () =>
    rejectPendingOperations(service, {
      companyId: link.company_id,
      ids: [link.pending_operation_id],
      category: 'other',
      reason: BANKID_LINK_REJECTION_REASON,
      actor: { userId, type: 'user' },
      channel: 'bankid_link',
    }),
  )
  if (!result.ok) {
    log.error('BankID link rejection not written', new Error(result.error.message), { linkId: link.id, stage: result.stage })
    return { outcome: 'refused', code: 'INTERNAL_ERROR' }
  }
  return result.outcomes[0]?.outcome === 'rejected' ? { outcome: 'rejected', code: null } : { outcome: 'refused', code: 'PENDING_OPERATION_NOT_PENDING' }
}

/**
 * Drive the link's BankID signing one step. The page calls it about once a
 * second while the BankID app is open; the poll that sees the signing
 * complete decides (see the module comment).
 */
export async function pollBankIdLinkDecision(scope: BankIdLinkScope, now: number = Date.now()): Promise<OperationOutcome<BankIdLinkPollAnswer>> {
  const { service, link, log } = scope
  if (link.decided_at && link.decision) {
    // A decision another request is still writing answers pending until its outcome is known.
    const { data: opRow, error: opError } = await service.from('pending_operations').select('status').eq('id', link.pending_operation_id).maybeSingle()
    if (opError) throw opError
    const settled = settledOutcome(link, (opRow as { status?: string } | null)?.status ?? null, now)
    if (!settled) return { ok: true, data: { state: 'pending', hint_code: null, qr_start_token: null, qr_start_secret: null } }
    return { ok: true, data: { state: 'decided', decision: link.decision, outcome: settled.outcome, outcome_code: settled.code } }
  }
  const sessionId = link.bankid_session_id
  if (!sessionId) return { ok: true, data: { state: 'idle' } }
  if (bankIdLinkExpired(link, now)) {
    await endSession(service, link.id, sessionId, null)
    return { ok: false, code: 'BANKID_LINK_CLOSED' }
  }

  // Only one poll at a time asks TIC; the others answer pending and come back.
  const leaseUntil = new Date(now + POLL_LEASE_MS).toISOString()
  const { data: leased, error: leaseError } = await service
    .from('pending_operation_bankid_links')
    .update({ poll_lease_until: leaseUntil })
    .eq('id', link.id)
    .is('decided_at', null)
    .eq('bankid_session_id', sessionId)
    .or(`poll_lease_until.is.null,poll_lease_until.lt.${new Date(now).toISOString()}`)
    .select('id')
  if (leaseError) throw leaseError
  if ((leased ?? []).length !== 1) return { ok: true, data: { state: 'pending', hint_code: null, qr_start_token: null, qr_start_secret: null } }
  // Only this poll's own lease: a poll that outlived its lease never clears the next one's.
  const releaseLease = () =>
    service
      .from('pending_operation_bankid_links')
      .update({ poll_lease_until: null })
      .eq('id', link.id)
      .eq('bankid_session_id', sessionId)
      .eq('poll_lease_until', leaseUntil)

  const provider = await resolveBankIdSigning()
  if (!provider) {
    await releaseLease()
    return { ok: false, code: 'SIGNING_UNAVAILABLE' }
  }
  const polled = await provider.pollBankIdSignature(sessionId)
  if (!polled.ok) {
    await releaseLease()
    return providerFailure(polled)
  }
  const poll = polled.data
  if (poll.status === 'pending') {
    await releaseLease()
    return { ok: true, data: { state: 'pending', hint_code: poll.hintCode, qr_start_token: poll.qrStartToken, qr_start_secret: poll.qrStartSecret } }
  }
  if (poll.status !== 'complete') {
    await endSession(service, link.id, sessionId, null)
    return { ok: true, data: { state: 'failed', hint_code: poll.status === 'failed' ? poll.hintCode : null, code: poll.status === 'gone' ? 'SIGNING_EVIDENCE_INCOMPLETE' : null } }
  }

  // The signature is in. Nothing below logs or answers the personnummer.
  const signature = poll.signature
  const decision = link.bankid_decision
  const refuse = async (code: string): Promise<Failure> => {
    await endSession(service, link.id, sessionId, code)
    return { ok: false, code }
  }
  if (!decision) return refuse('SIGNING_EVIDENCE_INCOMPLETE')
  const read = await loadDecisionSubject(service, link)
  if (!read.ok || read.subject.closed) return refuse('BANKID_LINK_CLOSED')
  const signedPayload = decisionPayload(link, read.subject, decision)
  if (!signatureBindsPayload(signature.signatureXml, signedPayload)) {
    log.warn('BankID link signature binds other data than the proposal holds now', { linkId: link.id })
    return refuse('BANKID_LINK_CHANGED')
  }
  const visibleText = signedVisibleText(signature.signatureXml)
  if (!visibleText) return refuse('SIGNING_EVIDENCE_INCOMPLETE')

  const userId = await accountForBankId(service, signature.personalNumber)
  if (!userId) {
    log.warn('BankID link signed by a BankID with no account', { linkId: link.id })
    return refuse('BANKID_LINK_NO_ACCOUNT')
  }
  const standing = await approvalStanding(service, link.company_id, userId)
  if (standing !== 'may_approve') {
    log.warn('BankID link signed by someone who may not approve', { linkId: link.id, standing })
    return refuse('BANKID_LINK_NOT_ALLOWED')
  }
  const spent = await consumeSession(service, sessionId, log)
  // Another poll of this signing spent it first and is deciding: its session is left to it.
  if (spent === 'spent') return { ok: true, data: { state: 'pending', hint_code: null, qr_start_token: null, qr_start_secret: null } }
  if (spent === 'failed') return refuse('SIGNING_SESSION_CONSUMED')

  return runWithActor({ type: 'user', userId }, async (): Promise<OperationOutcome<BankIdLinkPollAnswer>> => {
    const decidedAt = new Date(now).toISOString()
    const { data: claimed, error: claimError } = await service
      .from('pending_operation_bankid_links')
      .update({
        decided_at: decidedAt,
        decision,
        decided_by: userId,
        evidence: evidenceFor(signature, visibleText),
        bankid_session_id: null,
        poll_lease_until: null,
        last_error_code: null,
      })
      .eq('id', link.id)
      .is('decided_at', null)
      .eq('bankid_session_id', sessionId)
      .gt('expires_at', decidedAt)
      .select('id')
    if (claimError) throw claimError
    if ((claimed ?? []).length !== 1) return { ok: false, code: 'BANKID_LINK_CLOSED' }

    let decided: Decided
    try {
      decided = decision === 'approve' ? await approveAsPerson(scope, userId, signedPayload) : await rejectAsPerson(scope, userId)
    } catch (error) {
      // The decision is recorded on the link; say how the proposal ended as far as it can be read.
      log.error('BankID link decision failed on the proposal', error instanceof Error ? error : new Error(String(error)), { linkId: link.id })
      decided = await outcomeAfterFailure(service, link, decision)
    }
    const { error: outcomeError } = await service
      .from('pending_operation_bankid_links')
      .update({ outcome: decided.outcome, outcome_code: decided.code })
      .eq('id', link.id)
      .is('outcome', null)
    if (outcomeError) log.error('BankID link outcome not recorded', new Error(outcomeError.message), { linkId: link.id, outcome: decided.outcome })
    log.info('BankID link decided', { linkId: link.id, decision, outcome: decided.outcome, code: decided.code })
    return { ok: true, data: { state: 'decided', decision, outcome: decided.outcome, outcome_code: decided.code } }
  })
}

/** How the proposal ended when deciding it threw: read from its status, never assumed. */
async function outcomeAfterFailure(service: SupabaseClient, link: BankIdLinkRow, decision: BankIdLinkDecision): Promise<Decided> {
  const { data, error } = await service.from('pending_operations').select('status').eq('id', link.pending_operation_id).maybeSingle()
  if (error) return { outcome: 'refused', code: 'INTERNAL_ERROR' }
  const status = (data as { status?: string } | null)?.status
  if (decision === 'approve' && status === 'committed') return { outcome: 'committed', code: null }
  if (decision === 'reject' && status === 'rejected') return { outcome: 'rejected', code: null }
  return { outcome: 'refused', code: 'INTERNAL_ERROR' }
}

/**
 * Stop the link's BankID signing in progress; the page can start a new one.
 * `startedAt` names the signing to stop (its start's started_at): one started
 * since is left running, so a stop that arrives late never ends a newer one.
 */
export async function cancelBankIdLinkDecision(scope: BankIdLinkScope, input: { startedAt: string }): Promise<OperationOutcome<{ cancelled: true }>> {
  const { service, link } = scope
  if (link.decided_at) return { ok: false, code: 'BANKID_LINK_CLOSED' }
  const sessionId = link.bankid_session_id
  if (!sessionId) return { ok: true, data: { cancelled: true } }
  const running = link.bankid_session_started_at ? Date.parse(link.bankid_session_started_at) : Number.NaN
  if (running !== Date.parse(input.startedAt)) return { ok: true, data: { cancelled: true } }
  // The guarded end is the stop: once it holds, no poll can claim the signing. When a poll claimed it first, the answer says so.
  const { data: ended, error } = await service
    .from('pending_operation_bankid_links')
    .update({ bankid_session_id: null, bankid_decision: null, poll_lease_until: null, last_error_code: null })
    .eq('id', link.id)
    .is('decided_at', null)
    .eq('bankid_session_id', sessionId)
    .select('id')
  if (error) throw error
  if ((ended ?? []).length !== 1) return { ok: false, code: 'BANKID_LINK_CLOSED' }
  const provider = await resolveBankIdSigning()
  if (provider) await provider.cancelBankIdSignature(sessionId).catch(() => null) // best effort: an order not cancelled expires on its own
  return { ok: true, data: { cancelled: true } }
}
