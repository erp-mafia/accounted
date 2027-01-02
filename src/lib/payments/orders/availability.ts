/**
 * Whether a company can pay through the bank right now, from which of its
 * accounts, and whether the provider has verified the company (know your
 * customer): what the payment dialog needs before it offers anything.
 */

import { signerPersonalNumberOnFile, signerSourceOnFile } from '@/lib/auth/bankid-signer'
import { accountOwnerKey, certainOwnerNumber } from '@/lib/bank-feed/private-account-holder'
import { companyOrgNumber } from '@/lib/company/org-number'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import {
  getPaymentInitiationProvider,
  getPaymentInitiationProviderById,
  PaymentProviderError,
  type PaymentInitiationProvider,
  type PaymentPartyContext,
} from '@/lib/payments/initiation/provider'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { createServiceClient } from '@/lib/supabase/server'
import { ownerSignsAccount } from './party'
import { readPaymentAccounts, type PayableAccount } from './payment-accounts'
import { paymentsReadiness, type PaymentsReadiness } from './readiness'
import { openPaymentsDoor, type PaymentsUnavailableReason } from './switched-on'
import { crossBorderPaymentsAdmitted } from './pilot'
import {
  readVerificationRecord,
  recordVerificationCheck,
  recordVerificationLink,
  verificationNeedsRefresh,
  type VerificationRecord,
} from './verification-record'
import { deriveVerificationState, verificationLinkExpiresAt, type DerivedVerification, type VerificationState } from './verification-state'

export type { PayableAccount }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface PaymentsAvailability {
  available: boolean
  /** Why not, when available is false: no provider on this installation, a sandbox company, or no paid plan. */
  reason: PaymentsUnavailableReason | null
  provider: string | null
  accounts: PayableAccount[]
  /** The person has a number on file (their BankID login, or one typed in this company before), so signing needs no typed personnummer. Never the number itself. */
  signer_known: boolean
  /** The number on file is one typed in this company before, which may be somebody else's: the signing asks before it starts. */
  signer_remembered: boolean
  /** Supplier invoices in another currency can be paid abroad from a SEK account (the cross-border pilot, crossBorderPaymentsAdmitted). */
  cross_border: boolean
}

/** The availability and the provider behind it, for the readers that go on to the verification. */
async function openAvailability(ctx: OperationContext): Promise<{ availability: PaymentsAvailability; provider: PaymentInitiationProvider | null }> {
  const unavailable = (reason: PaymentsUnavailableReason) => ({
    availability: { available: false, reason, provider: null, accounts: [], signer_known: false, signer_remembered: false, cross_border: false },
    provider: null,
  })
  const defaultProvider = await getPaymentInitiationProvider(ctx.companyId)
  const native = !defaultProvider ? await getPaymentInitiationProviderById('northmill') : null
  const preferred = native?.isAvailableFor(ctx.companyId) ? 'northmill' as const : undefined
  if (!defaultProvider && !preferred) return unavailable('no_provider')
  // Sandbox before the plan: a demo visitor is refused, never upsold.
  if (await isSandboxCompany(ctx.supabase, ctx.companyId)) return unavailable('sandbox')
  const door = await openPaymentsDoor(ctx, preferred)
  if (!door.ok) return unavailable(door.reason)
  const accounts = await withOwnerSigns(ctx, await readPaymentAccounts(ctx.supabase, ctx.companyId, door.provider.id))
  const signerSource = await signerSourceOnFile(ctx.userId, ctx.companyId)
  return {
    availability: {
      available: true,
      reason: null,
      provider: door.provider.id,
      accounts,
      signer_known: signerSource !== null,
      signer_remembered: signerSource === 'remembered',
      cross_border: crossBorderPaymentsAdmitted(ctx.companyId),
    },
    provider: door.provider,
  }
}

/**
 * The accounts, marked where a payment from them is signed by the company's
 * owner alone (party.ts, ownerSignsAccount): a private agreement on a
 * self-hosted installation that pays through a connector key, for a company
 * whose number is a person's (accountOwnerKey). Each such account carries
 * owner_must_sign, so the signing says whose BankID it takes, and
 * owner_signs only where the person asking has their own number on file with
 * the owner's ten digits (certainOwnerNumber): only then is no number asked
 * for. A stored number never is reason enough, since a century typo in it
 * can still name a living person. A company whose number is no person's gets no
 * mark, and its signing says why it cannot pay from a private agreement.
 * Anywhere else nothing is read and the accounts are returned as they are.
 */
export async function withOwnerSigns(ctx: Pick<OperationContext, 'supabase' | 'companyId' | 'userId' | 'log'>, accounts: PayableAccount[]): Promise<PayableAccount[]> {
  // A Northmill account signs with the bank's own BankID login, never through the connector.
  const ownerSigns = (account: PayableAccount) => account.provider !== 'northmill' && ownerSignsAccount(account.account_context)
  if (!accounts.some(ownerSigns)) return accounts
  let ownerKey: string | null
  let certain: string | null
  try {
    ownerKey = accountOwnerKey(await companyOrgNumber(ctx.supabase, ctx.companyId))
    certain = ownerKey ? await certainOwnerNumber(ownerKey, () => signerPersonalNumberOnFile(ctx.userId, ctx.companyId)) : null
  } catch (error) {
    // The availability still answers: unmarked, the signing asks for a number and decides there.
    ctx.log.warn("payments availability: the company's number could not be read, so the owner's accounts are not marked", { error: error instanceof Error ? error.message : String(error) })
    return accounts
  }
  if (!ownerKey) return accounts
  return accounts.map((account) =>
    ownerSigns(account) ? { ...account, owner_must_sign: true as const, ...(certain ? { owner_signs: true as const } : {}) } : account,
  )
}

export async function getPaymentsAvailability(ctx: OperationContext): Promise<PaymentsAvailability> {
  return (await openAvailability(ctx)).availability
}

export interface PaymentsReadinessView extends PaymentsAvailability {
  /** Where the company's verification stands; null when payments are not open to it or the verification could not be read. */
  verification: CompanyVerificationView | null
  /** What stands between the company and a signed payment (readiness.ts). */
  readiness: PaymentsReadiness
}

/**
 * Availability and the verification in one read, with the readiness derived
 * from both: what every payment surface in the browser asks first. The
 * verification is read like GET /api/payments/verification (the stored answer
 * while fresh, else the provider) and never fails the read: without it the
 * readiness is verification_unknown and the payment's own refusal speaks.
 */
export async function getPaymentsReadiness(ctx: OperationContext): Promise<PaymentsReadinessView> {
  const { availability, provider } = await openAvailability(ctx)
  let verification: CompanyVerificationView | null = null
  if (provider && provider.id !== 'northmill') {
    try {
      const outcome = await readCompanyVerification(ctx, provider)
      if (outcome.ok && !outcome.dryRun) verification = outcome.data
    } catch (error) {
      ctx.log.warn('payments verification not read with availability', { error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ...availability, verification, readiness: paymentsReadiness({ available: availability.available, accounts: availability.accounts, verification }) }
}

/** The company as the provider's KYC endpoints address it: by its organisationsnummer, in the corporate context. */
export async function companyParty(ctx: Pick<OperationContext, 'supabase' | 'companyId'>): Promise<PaymentPartyContext | null> {
  const orgNumber = await companyOrgNumber(ctx.supabase, ctx.companyId)
  if (!orgNumber) return null
  return {
    companyId: ctx.companyId,
    companyOrgNumber: orgNumber,
    accountContext: 'corporate',
    debtorBic: '',
    affiliatedAspspId: null,
    signerPersonalNumber: null,
    psuIpAddress: null,
    psuUserAgent: null,
  }
}

/**
 * The company's verification as every surface shows it: the provider's
 * status and date, the derived state (verification-state.ts) and the current
 * form link's expiry. Never the form URL.
 */
export interface CompanyVerificationView {
  status: DerivedVerification['status']
  valid_until: string | null
  state: VerificationState
  /** ISO instant the current form link runs out (24 h after it was created); null without a link. */
  link_expires_at: string | null
  /** When the provider was last asked; null when it never answered. */
  checked_at: string | null
}

function toView(record: VerificationRecord | null, now: Date): CompanyVerificationView {
  const derived = deriveVerificationState(record, now)
  return {
    status: derived.status,
    valid_until: derived.valid_until,
    state: derived.state,
    link_expires_at: derived.link_expires_at,
    checked_at: record?.checked_at ?? null,
  }
}

/**
 * A provider failure on the verification, wherever it is asked for: the
 * reads and the start here, and the start of a signing (signing.ts). No
 * payment has been sent, so a refusal carries its own sentence: the
 * registry's for this code says that the bank did not accept the payment.
 */
export function verificationFailure(error: unknown): Extract<OperationOutcome<never>, { ok: false }> {
  const retryable = error instanceof PaymentProviderError && (error.retryable || error.outcomeUnknown)
  // The provider's own code, as on the signing doors: the log line names it.
  const providerCode = error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR'
  if (retryable) return { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { provider_code: providerCode } }
  return {
    ok: false,
    code: 'PAYMENT_PROVIDER_REFUSED',
    details: { provider_code: providerCode },
    messageSv: 'Betalningsleverantören godtog inte förfrågan om företagets verifiering. Kontrollera organisationsnumret under Inställningar → Företagsuppgifter. Stämmer det, kontakta supporten.',
    messageEn: 'The payment provider did not accept the request for the company\'s verification. Check the organisation number under Settings → Company details. If it is correct, contact support.',
  }
}

/**
 * Ask the provider and store the answer. Shared by the reads below and the
 * cron sweep (verification-sweep.ts). Throws what the provider threw.
 */
export async function refreshCompanyVerification(
  writer: Parameters<typeof recordVerificationCheck>[0],
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  now: Date = new Date(),
): Promise<void> {
  const verification = await provider.getCompanyVerification(party)
  await recordVerificationCheck(writer, party.companyId, { status: verification.status, validUntil: verification.validUntil, checkedAt: now })
}

export interface VerificationReadOptions {
  /** Ask the provider even when the stored answer is fresh (the dialog's poll while a form is open). */
  refresh?: boolean
  now?: Date
}

/**
 * Where the company's verification stands. The stored record answers when it
 * is fresh (verificationNeedsRefresh: six hours, unless a form is out or the
 * caller asks); otherwise the provider is asked and the record updated. A
 * provider that does not answer leaves the last known record to speak; only
 * with nothing on file is its failure the answer.
 */
export async function getCompanyPaymentVerification(
  ctx: OperationContext,
  options: VerificationReadOptions = {},
): Promise<OperationOutcome<CompanyVerificationView>> {
  const door = await openPaymentsDoor(ctx)
  if (!door.ok) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: door.reason } }
  return readCompanyVerification(ctx, door.provider, options)
}

/** The read behind getCompanyPaymentVerification, for a caller that has opened the door already. */
async function readCompanyVerification(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  options: VerificationReadOptions = {},
): Promise<OperationOutcome<CompanyVerificationView>> {
  const party = await companyParty(ctx)
  if (!party) return { ok: false, code: 'PAYMENT_ORG_NUMBER_MISSING', details: { field: 'org_number', reason: 'missing' } }
  const now = options.now ?? new Date()
  // The stored record is a cache of the provider's answer: a store that
  // cannot be read or written never stands between the caller and the answer.
  let writer: ReturnType<typeof createServiceClient> | null = null
  let record: VerificationRecord | null = null
  try {
    writer = createServiceClient()
    record = await readVerificationRecord(writer, ctx.companyId)
  } catch (error) {
    ctx.log.warn('payments verification record not read; asking the provider', { error: error instanceof Error ? error.message : String(error) })
  }
  if (!verificationNeedsRefresh(record, now, options.refresh === true)) return { ok: true, data: toView(record, now) }
  let answer: Awaited<ReturnType<PaymentInitiationProvider['getCompanyVerification']>>
  try {
    answer = await provider.getCompanyVerification(party)
  } catch (error) {
    if (!record) return verificationFailure(error)
    ctx.log.warn('payments verification not refreshed; answering the stored record', {
      code: error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR',
    })
    return { ok: true, data: toView(record, now) }
  }
  const check = { status: answer.status, validUntil: answer.validUntil, checkedAt: now }
  if (writer) {
    try {
      await recordVerificationCheck(writer, ctx.companyId, check)
    } catch (error) {
      ctx.log.warn('payments verification record not stored', { error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ok: true, data: toView(withCheck(record, ctx.companyId, check), now) }
}

/** The record as it reads once the provider's answer is in: the link fields stay, the answer replaces the status. */
function withCheck(record: VerificationRecord | null, companyId: string, check: { status: VerificationRecord['status']; validUntil: string | null; checkedAt: Date }): VerificationRecord {
  const checkedAt = check.checkedAt.toISOString()
  return {
    company_id: companyId,
    link_created_at: null,
    link_expires_at: null,
    handed_off_at: null,
    started_by: null,
    updated_at: checkedAt,
    ...record,
    status: check.status,
    valid_until: check.validUntil,
    checked_at: checkedAt,
  }
}

export interface VerificationStartOptions {
  /** The link goes to a firmatecknare (mailed or copied for them), not to the person at the screen: the state reads awaiting_signatory. */
  handoff?: boolean
  now?: Date
}

export interface StartedCompanyVerification {
  /** The hosted form. Shown or handed to a person once; never stored by the caller, never logged. */
  url: string
  /** ISO instant the form link runs out (24 hours). */
  expires_at: string
  state: VerificationState
}

/**
 * Create a verification form at the provider and remember the link: the
 * state is then form_open (or awaiting_signatory with handoff) until the
 * provider answers valid or the 24 hours pass.
 */
export async function startCompanyPaymentVerification(
  ctx: OperationContext,
  options: VerificationStartOptions = {},
): Promise<OperationOutcome<StartedCompanyVerification>> {
  const door = await openPaymentsDoor(ctx)
  if (!door.ok) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: door.reason } }
  const provider = door.provider
  const party = await companyParty(ctx)
  if (!party) return { ok: false, code: 'PAYMENT_ORG_NUMBER_MISSING', details: { field: 'org_number', reason: 'missing' } }
  const now = options.now ?? new Date()
  let url: string
  try {
    url = (await provider.startCompanyVerification(party)).url
  } catch (error) {
    return verificationFailure(error)
  }
  // The form exists at the provider now: the person gets its link even when
  // the record cannot be read or written, and the state is derived from the
  // link just created, never from a read-back of an older one.
  const handedOff = options.handoff === true
  const expiresAt = verificationLinkExpiresAt(now)
  let prior: VerificationRecord | null = null
  try {
    const writer = createServiceClient()
    prior = await readVerificationRecord(writer, ctx.companyId)
    await recordVerificationLink(writer, ctx.companyId, {
      url,
      createdAt: now,
      // started_by references auth.users: a machine door's placeholder actor is not a person.
      startedBy: UUID_RE.test(ctx.userId) ? ctx.userId : null,
      handedOff,
    })
  } catch (error) {
    ctx.log.warn('payments verification link not stored', { error: error instanceof Error ? error.message : String(error) })
  }
  const createdAt = now.toISOString()
  const state = deriveVerificationState(
    {
      status: prior?.status ?? 'unknown',
      valid_until: prior?.valid_until ?? null,
      link_created_at: createdAt,
      link_expires_at: expiresAt,
      handed_off_at: handedOff ? createdAt : null,
    },
    now,
  ).state
  return { ok: true, data: { url, expires_at: expiresAt, state } }
}
