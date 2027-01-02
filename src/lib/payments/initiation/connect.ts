/**
 * The Connect adapter for bank payments: the one PaymentInitiationProvider
 * (./provider.ts) this installation registers, and the only route to the
 * payment initiation provider for hosted and self-hosted alike. Accounted
 * Connect holds the provider's credentials and client certificate and serves
 * the payments family of the contract (PAYMENTS_OPERATIONS under
 * PAYMENTS_BASE_PATH); this adapter speaks those operations and nothing else.
 *
 *   - Availability: a connector key (paymentsConnectorMode()) registers the
 *     adapter for every company of the installation. Which company may pay
 *     (paid plan, pilot list) is the orders domain's question, answered in
 *     lib/payments/orders/switched-on.ts, never at the service.
 *   - Idempotency keys are derived here from the order's own identifiers (the
 *     end-to-end id, a basket's signing and payment ids), so the reviewed
 *     orders domain keeps calling the port exactly once per write and a retry
 *     at the service answers with the first result. A signing start and a
 *     cancel are the writes without replay, one key per call: a restarted
 *     signing must create a new authorisation at the bank (an unused one
 *     costs nothing), and a cancel's answer (too late, needs signing) holds
 *     only for the moment it was given, so a later cancel must ask the bank
 *     again (cancelIdempotencyKey).
 *   - Every failure becomes a PaymentProviderError that says what the bank
 *     may hold (toPaymentProviderError): the service's OUTCOME_UNKNOWN, an
 *     unreachable service on a write and an in-flight idempotency row all
 *     hold the order; a refusal carries the provider's own code.
 */

import { createHash, randomUUID } from 'node:crypto'
import { PAYMENTS_OPERATIONS, PAYMENTS_WRITE_OPERATIONS, type PaymentsOperation, type PaymentsParty } from '@accounted/connect-contract'
import { CONNECTOR_UNREACHABLE_CODE, ConnectorCallError, callConnectorOperation } from '@/lib/connect/instance/connector-fetch'
import { paymentsConnectorMode, type ConnectorUpstream } from '@/lib/connect/instance/upstreams'
import { createLogger } from '@/lib/logger'
import { NORDEA_PLUSGIRO_ACCOUNT_REQUIRED, saysPlusgiroAccountRequired } from '@/lib/payments/nordea-giro'
import { isRefusalCode } from '@/lib/payments/orders/failed-payment-reason'
import {
  PAYMENT_NOT_FOUND,
  PaymentProviderError,
  registerPaymentInitiationProviderIfAbsent,
  type PaymentInitiationProvider,
  type PaymentInstruction,
  type PaymentPartyContext,
  type ProviderPaymentState,
  type SigningChallenge,
  type SigningTarget, type SigningStep } from './provider'

/** Connect's own client timeout is 20 s; wait long enough to hear its answer, its timeout included. */
export const PAYMENTS_CONNECT_TIMEOUT_MS = 30_000

/** The code of the PaymentProviderError for a refusal the service relayed without a provider code. */
export const PAYMENT_REFUSED = 'PAYMENT_REFUSED'

const WRITE_OPERATIONS: ReadonlySet<PaymentsOperation> = new Set(PAYMENTS_WRITE_OPERATIONS)

/**
 * Swedbank's refusal of what is over the day's payment limit. A single
 * payment gets the provider's code for it, a signing basket UNEXPECTED_ERROR
 * and these words alone (both seen in production, 2026-12).
 */
const DAILY_LIMIT_IN_WORDS = /\bpayment limit per day is exceeded\b/i

/**
 * The provider code a refused createPayment is known by. Open Payments may answer
 * with the generic FORMAT_ERROR first and the bank's reason after it
 * ("FORMAT_ERROR: Invalid ocrRef; OCR_REF_INVALID: ..."); Connect relays the
 * first code as providerCode and every message as detail, "CODE: text"
 * joined by "; ". For a create the specific code wins, so the person is told
 * what to fix; so does the one reason that comes in words alone, Nordea's
 * demand for a PlusGiro account (nordea-giro.ts). Every other operation keeps
 * FORMAT_ERROR: the signing restart reads it (isStaleAuthorisationRefusal in
 * orders/signing.ts). The day's limit has its one code from every operation
 * (DAILY_LIMIT_IN_WORDS).
 */
export function refusalProviderCode(providerCode: string | null, detail: string | null, operation: PaymentsOperation): string | null {
  if (providerCode === 'UNEXPECTED_ERROR' && detail && DAILY_LIMIT_IN_WORDS.test(detail)) return 'DAILY_PAYMENT_LIMIT_EXCEEDED'
  if (providerCode !== 'FORMAT_ERROR' || !detail || operation !== 'createPayment') return providerCode
  if (saysPlusgiroAccountRequired(detail)) return NORDEA_PLUSGIRO_ACCOUNT_REQUIRED
  for (const part of detail.split(';')) {
    const code = /^\s*([A-Z][A-Z0-9_]{2,}):/.exec(part)?.[1]
    if (code && code !== providerCode) return code
  }
  return providerCode
}

/**
 * Open Payments gives a payment, and a signing basket, one authorisation: it
 * refuses to start a second, under codes it answers other refusals with too
 * (FORMAT_ERROR, RESOURCE_BLOCKED). Only the text names it: "A Payment
 * Authorisation already exist for payment <id>.", "Signing basket
 * authorisation <id> already exists.", "A signing basket authorisation
 * already exist for basket <id>" (all seen in production, 2026-12). Read
 * within one message of the detail Connect relays (joined by "; ").
 */
const AUTHORISATION_EXISTS = /\bauthori[sz]ation\b[^;]*\balready exists?\b/i

/** Whether a refused signing start says the payment or basket already has its authorisation (AUTHORISATION_EXISTS). */
function saysAuthorisationExists(detail: string | null, operation: PaymentsOperation): boolean {
  return operation === 'startSigning' && detail !== null && AUTHORISATION_EXISTS.test(detail)
}

export interface ConnectPaymentsProviderDeps {
  fetch?: typeof fetch
  timeoutMs?: number
}

/**
 * The port's party as the contract carries it: digits only for the
 * organisationsnummer and the personnummer. Every operation sends it, so the
 * affiliated bank reaches every payment, basket, status, cancel and signing
 * call (X-AffiliatedASPSP-ID at the provider) from this one place.
 */
export function toConnectorParty(ctx: PaymentPartyContext): PaymentsParty {
  return {
    orgNumber: ctx.companyOrgNumber.replace(/\D/g, ''),
    accountContext: ctx.accountContext,
    debtorBic: ctx.debtorBic,
    signerPersonalNumber: ctx.signerPersonalNumber ? ctx.signerPersonalNumber.replace(/\D/g, '') : null,
    psuIpAddress: ctx.psuIpAddress,
    psuUserAgent: ctx.psuUserAgent,
    affiliatedAspspId: ctx.affiliatedAspspId ?? null,
    ...(ctx.redirectPreferred ? { redirectPreferred: true } : {}),
    ...(ctx.psuAuthoriserId ? { psuAuthoriserId: ctx.psuAuthoriserId } : {}),
  }
}

/**
 * The idempotency key of a create: the end-to-end id, and the attempt number
 * once a payment made for the order was let go (a replay of the first key
 * would answer that payment, not make a new one).
 */
export function paymentIdempotencyKey(instruction: Pick<PaymentInstruction, 'endToEndId' | 'attempt'>): string {
  const attempt = instruction.attempt ?? 1
  return attempt > 1 ? `pay:${instruction.endToEndId}:${attempt}` : `pay:${instruction.endToEndId}`
}

/**
 * The idempotency key of a basket: the sorted payment ids, hashed, under the
 * signing it is made for. A signing makes its basket once, so a retry of that
 * signing names the same basket; a new signing over the same payments (a
 * restart after a signing that failed while the bank kept its payments) makes
 * a new one. Keyed by the payments alone, that restart got the dead basket of
 * the earlier signing replayed, or a CONNECTOR_IDEMPOTENCY_MISMATCH when the
 * party differed (crm#1282).
 */
export function basketIdempotencyKey(providerPaymentIds: readonly string[], signingId?: string | null): string {
  const digest = createHash('sha256').update([...providerPaymentIds].sort().join(',')).digest('hex')
  return signingId ? `basket:${signingId}:${digest.slice(0, 64)}` : `basket:${digest.slice(0, 64)}`
}

/**
 * The idempotency key of one cancel: the payment id and a fresh suffix, so
 * every cancel asks the bank. A key made of the payment id alone named every
 * cancel of the payment one request (crm#1282): the service replayed the
 * first answer to a later cancel with the same body, and refused one from
 * another caller (another party: the browser, an agent, the status sync) as
 * CONNECTOR_IDEMPOTENCY_MISMATCH, without asking the bank, for the 30 days it
 * keeps the key. Asking the bank to cancel twice cannot pay anything; the
 * adapter calls the service once per cancel, so one call is one attempt.
 */
export function cancelIdempotencyKey(providerPaymentId: string): string {
  return `cancel:${providerPaymentId}:${randomUUID()}`
}

/**
 * Open Payments statuses of a payment the bank holds unsigned: received
 * (RCVD) or pending (PDNG), the two the service maps to 'submitted'. Every
 * other status is signed, final or not known to be unsigned.
 */
const UNSIGNED_PROVIDER_STATUSES: ReadonlySet<string> = new Set(['RCVD', 'PDNG'])

/**
 * Open Payments' message, with PATC, that the bank takes the second signature
 * through the API (a new authorisation under the other signatory's PSU-ID)
 * rather than in its online bank: SEB (written answer, 2026-10-28).
 */
const SECOND_SIGNATURE_VIA_API = 'AUTHORISATION_PENDING_API'

/**
 * Messages that are no refusal: Open Payments warns with them on a payment it
 * goes on with (a flagged payee, a name or an OCR number that could not be
 * matched), or says who signs next, or that a person cancelled. A cancelled
 * payment that carries only these was not refused.
 */
const NOT_A_REFUSAL: ReadonlySet<string> = new Set([
  SECOND_SIGNATURE_VIA_API,
  'CREDITOR_ACCOUNT_FLAGGED',
  'CREDITOR_NAME_MISMATCH',
  'CREDITOR_NAME_CLOSE_MATCH',
  'CREDITOR_NAME_UNVERIFIED',
  'OCR_REF_INVALID',
  'PAYMENT_PSU_CANCELLED',
])

/**
 * The port's state of a payment: the provider's messages, what they say
 * about a second signature, and, for a refused payment, the first of them as
 * the reason (Open Payments answers RJCT with the reason code as its message).
 * A payment refused in a basket reads CANC once it is closed, and keeps that
 * message; a payment that was only cancelled carries none, or a warning
 * (NOT_A_REFUSAL).
 */
function paymentState(state: { providerStatus: string; status: ProviderPaymentState['status']; messages: string[] }): ProviderPaymentState {
  const refusalCode =
    state.status === 'rejected' || state.status === 'failed'
      ? state.messages[0]
      : state.status === 'cancelled'
        ? state.messages.find((message) => !NOT_A_REFUSAL.has(message))
        : undefined
  return {
    providerStatus: state.providerStatus,
    status: state.status,
    messages: state.messages,
    ...(state.messages.includes(SECOND_SIGNATURE_VIA_API) ? { secondSignatureViaApi: true } : {}),
    ...(refusalCode ? { refusalCode } : {}),
  }
}

/** Whether the bank's status for a payment says it is not signed (UNSIGNED_PROVIDER_STATUSES). */
export function isUnsignedProviderStatus(providerStatus: string | null | undefined): boolean {
  return typeof providerStatus === 'string' && UNSIGNED_PROVIDER_STATUSES.has(providerStatus.toUpperCase())
}

function signingTargetId(target: SigningTarget): string {
  return target.kind === 'payment' ? target.providerPaymentId : target.providerBasketId
}

/**
 * What a failed Connect call leaves at the bank, in the port's terms. The
 * operation decides for the codes that do not say it themselves: an
 * unreachable service after a write may have forwarded it (held), after a
 * read nothing happened (retry later).
 */
export function toPaymentProviderError(error: unknown, operation: PaymentsOperation): PaymentProviderError {
  if (error instanceof PaymentProviderError) return error
  const write = WRITE_OPERATIONS.has(operation)
  if (!(error instanceof ConnectorCallError)) {
    const message = error instanceof Error ? error.message : String(error)
    return new PaymentProviderError(`Connect payments.${operation}: ${message}`, 'CONNECTOR_FAILED', false, null, write)
  }
  const status = error.status
  switch (error.code) {
    case 'CONNECTOR_PAYMENTS_OUTCOME_UNKNOWN':
      return new PaymentProviderError(error.message, error.code, false, status, true)
    case CONNECTOR_UNREACHABLE_CODE:
      return write
        ? new PaymentProviderError(error.message, error.code, false, status, true)
        : new PaymentProviderError(error.message, error.code, true, status, false)
    case 'CONNECTOR_IDEMPOTENCY_IN_FLIGHT':
      // Another attempt holds the lease: whatever it did is at the bank, or will be. Never send again.
      return new PaymentProviderError(error.message, error.code, false, status, true)
    case 'CONNECTOR_PAYMENTS_NOT_FOUND':
      return new PaymentProviderError(error.message, PAYMENT_NOT_FOUND, false, status, false)
    case 'CONNECTOR_PAYMENTS_REFUSED':
    case 'CONNECTOR_PAYMENTS_PROVIDER_FAILED': {
      const code = refusalProviderCode(error.providerCode, error.detail, operation)
      // The service calls it a provider failure by the HTTP status alone (429,
      // or a 5xx that changed nothing). A code that names a refusal is that
      // refusal all the same: the same call again gets the same answer.
      if (error.code === 'CONNECTOR_PAYMENTS_PROVIDER_FAILED' && !isRefusalCode(error.providerCode) && !isRefusalCode(code)) {
        return new PaymentProviderError(error.message, code ?? error.code, true, status, false)
      }
      return new PaymentProviderError(error.message, code ?? PAYMENT_REFUSED, false, status, false, saysAuthorisationExists(error.detail, operation))
    }
    case 'CONNECTOR_RATE_LIMITED':
      return new PaymentProviderError(error.message, error.code, true, status, false)
    case 'CONNECTOR_BANK_THROTTLED':
      // The bank's own 429 (BANK_REQUEST_LIMIT_EXCEEDED): it refused the
      // request before doing anything with it, write or read, and asks for a
      // short wait. Retried on the next status run; the person is told the
      // bank is busy.
      return new PaymentProviderError(error.message, error.code, true, status, false)
    default:
      break
  }
  if (/^HTTP_(5\d\d|429)$/.test(error.code)) return new PaymentProviderError(error.message, error.code, true, status, false)
  // Configuration, scope, key, contract and request errors: a person or an operator must act.
  return new PaymentProviderError(error.message, error.code, false, status, false)
}

/** The bank's SCA status (Open Payments' scaStatus) as the step the person is at. */
export function signingStepFrom(scaStatus: string | null | undefined): SigningStep | null {
  switch (scaStatus) {
    case 'authenticationStarted':
    case 'psuIdentified':
    case 'psuAuthenticated':
      return 'identify'
    case 'authoriseCreditorAccountStarted':
      return 'approve_payee'
    case 'scaMethodSelected':
    case 'started':
      return 'sign'
    default:
      return null
  }
}

function toChallenge(challenge: {
  approach: 'decoupled' | 'redirect'
  autostartToken: string | null
  qrData: string | null
  qrImage?: string | null
  redirectUrl: string | null
} | null): SigningChallenge | null {
  if (!challenge) return null
  return {
    approach: challenge.approach,
    autostartToken: challenge.autostartToken,
    qrData: challenge.qrData,
    qrImage: challenge.qrImage ?? null,
    redirectUrl: challenge.redirectUrl,
  }
}

const log = createLogger('payments/connect')

/**
 * A failed call no retry fixes that is not the bank's answer: a
 * configuration, scope, key, contract or request error, or an exception on
 * our side of the service. A person or an operator must act, so it is logged
 * at error here, whatever the door answers: a door answers a final failure
 * as PAYMENT_PROVIDER_REFUSED, a 4xx, which is right for the bank's own
 * refusal (CONNECTOR_PAYMENTS_REFUSED, or a provider failure whose code names
 * one) and its not-found, and would leave an outage of the integration at
 * warn.
 */
function operatorMustAct(error: unknown, failure: PaymentProviderError): boolean {
  if (failure.retryable || failure.outcomeUnknown) return false
  return !(error instanceof ConnectorCallError
    && (error.code === 'CONNECTOR_PAYMENTS_REFUSED' || error.code === 'CONNECTOR_PAYMENTS_PROVIDER_FAILED' || error.code === 'CONNECTOR_PAYMENTS_NOT_FOUND'))
}

export function createConnectPaymentsProvider(upstream: ConnectorUpstream, deps: ConnectPaymentsProviderDeps = {}): PaymentInitiationProvider {
  const timeoutMs = deps.timeoutMs ?? PAYMENTS_CONNECT_TIMEOUT_MS

  async function call<O extends PaymentsOperation>(operation: O, companyId: string, body: unknown) {
    try {
      return await callConnectorOperation({
        upstream,
        operation: `payments.${operation}`,
        def: PAYMENTS_OPERATIONS[operation],
        body,
        companyId,
        timeoutMs,
        fetch: deps.fetch,
      })
    } catch (error) {
      const failure = toPaymentProviderError(error, operation)
      if (operatorMustAct(error, failure)) {
        log.error('payments connector call failed; a person or an operator must act',
          { alert: true, companyId, operation, code: failure.code, status: failure.httpStatus })
      }
      throw failure
    }
  }

  return {
    id: 'open_payments',

    // One adapter for the whole installation: the paid plan and the pilot list
    // are checked by the orders domain (switched-on.ts), and an order that
    // already exists must stay pollable and cancellable whatever the plan.
    isAvailableFor() {
      return true
    },

    async createPayment(ctx, instruction) {
      if (instruction.payee.type === 'own_account' || instruction.northmillTransfer) {
        throw new PaymentProviderError('Native transfers require the Northmill provider', 'PAYMENT_RAIL_UNSUPPORTED', false)
      }
      // The attempt number keys the create; the wire instruction is the contract's alone.
      const { attempt: _attempt, ...wire } = instruction
      const created = await call('createPayment', ctx.companyId, {
        idempotencyKey: paymentIdempotencyKey(instruction),
        party: toConnectorParty(ctx),
        instruction: wire,
      })
      return { providerPaymentId: created.providerPaymentId, product: created.product, ...paymentState(created) }
    },

    async getPaymentState(ctx, providerPaymentId, product) {
      return paymentState(await call('paymentStatus', ctx.companyId, { party: toConnectorParty(ctx), providerPaymentId, product }))
    },

    async createSigningBasket(ctx, providerPaymentIds, signingId) {
      const basket = await call('createBasket', ctx.companyId, {
        idempotencyKey: basketIdempotencyKey(providerPaymentIds, signingId),
        party: toConnectorParty(ctx),
        providerPaymentIds,
      })
      return { providerBasketId: basket.providerBasketId }
    },

    async startSigning(ctx, target, method, redirect = null) {
      const started = await call('startSigning', ctx.companyId, {
        idempotencyKey: `sign:${signingTargetId(target)}:${method}:${randomUUID()}`,
        party: toConnectorParty(ctx),
        target,
        method,
        // Required by the contract with method 'redirect', absent otherwise.
        ...(method === 'redirect' && redirect ? { returnUrl: redirect.returnUrl, returnState: redirect.returnState } : {}),
      })
      return {
        providerAuthorisationId: started.providerAuthorisationId,
        method: started.method,
        state: started.state,
        challenge: toChallenge(started.challenge),
        failureCode: started.failureCode,
        step: signingStepFrom(started.scaStatus),
      }
    },

    async pollSigning(ctx, target, providerAuthorisationId, method) {
      let progress
      try {
        progress = await call('pollSigning', ctx.companyId, {
          party: toConnectorParty(ctx),
          target,
          providerAuthorisationId,
          method,
        })
      } catch (error) {
        // The service answers a poll the bank refused as a failed signing, but passes one refused under 429 on as a failed call.
        if (error instanceof PaymentProviderError && isRefusalCode(error.code)) return { state: 'failed', challenge: null, failureCode: error.code, step: null }
        throw error
      }
      return { state: progress.state, challenge: toChallenge(progress.challenge), failureCode: progress.failureCode, step: signingStepFrom(progress.scaStatus) }
    },

    async cancelPayment(ctx, providerPaymentId, product) {
      const result = await call('cancelPayment', ctx.companyId, {
        idempotencyKey: cancelIdempotencyKey(providerPaymentId),
        party: toConnectorParty(ctx),
        providerPaymentId,
        product,
      })
      return { outcome: result.outcome, providerStatus: result.providerStatus, unsigned: isUnsignedProviderStatus(result.providerStatus) }
    },

    async getBankCapabilities(ctx) {
      const bank = await call('bank', ctx.companyId, { bic: ctx.debtorBic })
      return {
        decoupled: bank.decoupled,
        redirect: bank.redirect,
        basket: { supported: bank.basket.supported, maxPayments: bank.basket.maxPayments },
        // Absent from a connector on a contract before 2026-11-30: no payments abroad there.
        crossBorder: bank.crossBorder === true,
      }
    },

    async createFxQuote(ctx, request) {
      const quote = await call('fxQuote', ctx.companyId, { party: toConnectorParty(ctx), ...request })
      return {
        fxQuoteId: quote.fxQuoteId,
        fxRate: quote.fxRate,
        fee: quote.fee,
        totalAmount: quote.totalAmount,
        sourceCurrency: quote.sourceCurrency,
        targetCurrency: quote.targetCurrency,
      }
    },

    async getCompanyVerification(ctx) {
      const verification = await call('verification', ctx.companyId, { orgNumber: toConnectorParty(ctx).orgNumber })
      return { status: verification.status, validUntil: verification.validUntil }
    },

    async startCompanyVerification(ctx) {
      const started = await call('startVerification', ctx.companyId, { orgNumber: toConnectorParty(ctx).orgNumber, countryCode: 'SE' })
      return { url: started.url }
    },
  }
}

/**
 * Register the Connect adapter when this installation has a connector key.
 * Idempotent: an adapter registered earlier (a test's fake, say) is kept.
 * Returns whether this call registered one.
 */
export function registerConnectPaymentsProvider(deps: ConnectPaymentsProviderDeps & { upstream?: ConnectorUpstream | null } = {}): boolean {
  return registerPaymentInitiationProviderIfAbsent('open_payments', () => {
    const upstream = deps.upstream === undefined ? paymentsConnectorMode() : deps.upstream
    return upstream ? createConnectPaymentsProvider(upstream, deps) : null
  })
}
