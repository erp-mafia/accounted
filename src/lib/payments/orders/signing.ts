import { createAttempts } from './create-attempts'
/**
 * Signing approved payment orders with BankID.
 *
 *   start:   the month's cap on bank payments (allowance.ts), the bank's
 *            signing capabilities and the company's verification are
 *            checked before anything changes -> the orders are claimed
 *            (approved -> submitted, one signing batch, one RPC) -> each
 *            payment is created at the bank ONCE: the write-ahead marker
 *            first, then the create, then its id stored at once -> a signing
 *            basket when there are several -> BankID starts and the person
 *            gets the challenge (autostart token or QR data).
 *   poll:    the signer's screen polls; pending returns fresh QR data, an
 *            abandoned, cancelled or expired BankID cancels the unsigned
 *            payments at the bank and sends the orders back to approved (to
 *            sign anew), a finalised one reads each payment's status.
 *   restart: reads where each payment stands at the bank, then signs what
 *            still waits through rebatch_payment_orders_for_signing, which
 *            re-checks every invoice under lock: the same signing when
 *            nothing dropped out, a new one over the same payments otherwise.
 *            A payment whose earlier BankID the bank let expire cannot be
 *            signed again at Open Payments (a second authorisation answers
 *            FORMAT_ERROR): it is cancelled at the bank, its order claimed
 *            again, and a new payment created under a new idempotency key
 *            (recreateAfterExpiredSigning). Where that cannot be done (the bank
 *            keeps the payment, or the earlier BankID never reached us) the
 *            signing ends and is offered no more, and the person is told to
 *            cancel the payment and pay again (PAYMENT_SIGNING_NOT_REPEATABLE).
 *            The bank is asked nothing for it then, also by a page that still
 *            offers it.
 *   second:  a bank that waits for another signatory and takes that signature
 *            through the API (second-signature.ts) gets it as a new
 *            authorisation on the same basket or payment, under the other
 *            signatory's PSU-ID (startSecondSignature); the poll follows it.
 *            Nothing is created or cancelled for it: the first signature
 *            stands whatever the second one does.
 *
 * What may never happen, and how (the payment_orders migration, rules 1, 2, 5):
 *   - A second payment for one order. Payment APIs may have no idempotency
 *     (Open Payments creates a second payment for a repeated request): the
 *     claim comes first, the marker is written before every create, a create
 *     is never repeated, and a create whose outcome is unknown holds its order
 *     (outcome_unknown_at) instead of failing it, until the bank's debit or a
 *     person resolves it.
 *   - An order going back to approved, or final, while the bank holds a payment
 *     for it that may have been signed. When a signing cannot go on, the
 *     payments already created are cancelled at the bank first. An order whose
 *     cancel is not confirmed stays submitted with its payment id until the
 *     bank's status of the payment lets it go (followPayment, release.ts) or a
 *     person cancels it.
 *   - BankID for an invoice that no longer needs paying: the claim and the
 *     restart re-check the invoices under lock, and BankID starts only after
 *     one more look.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import {
  getRecordedPaymentProvider,
  hasPaymentInitiationProviders,
  PaymentProviderError,
  providerWriteOutcome,
  type CreatedPayment,
  type PaymentCancelResult,
  type PaymentInitiationProvider,
  type PaymentInstruction,
  type PaymentPartyContext,
  type ProviderWriteOutcome,
  type SigningChallenge,
  type SigningRedirectReturn,
  type SigningStep,
} from '@/lib/payments/initiation/provider'
import { bankPaymentsAllowanceRefusal } from '@/lib/payments/allowance'
import { ordersTooFarAhead } from '@/lib/payments/bank-days'
import { resolveDomesticBankAccount } from '@/lib/payments/bank-account'
import { nativeInvoiceSourceCurrent } from '@/lib/payments/northmill/debtor'
import { northmillTransferRefusals } from '@/lib/payments/northmill/transfer-errors'
import { revalidateNorthmillOrder } from '@/lib/payments/northmill/revalidate-order'
import { PAYMENTS_CONNECT_TIMEOUT_MS } from '@/lib/payments/initiation/connect'
import { openPaymentsDoor } from './switched-on'
import { crossBorderPaymentsAdmitted } from './pilot'
import { abroadQuoteLapsed, isAbroadOrder, loadAbroadPayees, quoteAbroadOrder } from './cross-border'
import { NORDEA_PLUSGIRO_ACCOUNT_REQUIRED, needsPlusgiroAccount } from '@/lib/payments/nordea-giro'
import { domesticAccountReference } from '@/lib/payments/account-message'
import { domesticAccountPayeeName } from '@/lib/payments/nordea-payee-name'
import type { ForeignPayee } from '@/lib/payments/supplier-payee'
import { payeeAccountTooLong, swedbankClearingMissesFifthDigit } from '@/lib/payments/swedbank'
import { paymentSigningReturnUrl } from './return-url'
import { viaCanonicalOrigin } from '@/lib/connect/return-bounce'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import { normalizeSignerPersonalNumber, rememberSignerPersonalNumber } from '@/lib/auth/bankid-signer'
import { rememberBatchPsu, storedBatchPsu } from '@/lib/auth/resource-psu'
import { bankDayFor } from './lifecycle'
import { dayTakenRefusal, isDayTakenError, skattekontoDayRefusal } from './skattekonto-day'
import type { PaymentOrderEvent } from './types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { sleep } from '@/lib/utils'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { createServiceClient } from '@/lib/supabase/server'
import { applyProviderState } from './apply-state'
import { signingFailureCode } from './order-ending'
import { isBankConfirming, isKeptInStoppedSigning } from './status'
import { verificationFailure } from './availability'
import { recordVerificationCheck } from './verification-record'
import { verificationRequiredFor } from './readiness'
import { buildPartyContext, ownerSignsAccount, type SignerInput } from './party'
import { paymentAccountContext } from './debtor'
import { passedBankIdLimit } from './bankid-limit'
import { refusesSigningForGood } from './failed-payment-reason'
import { cancelForClosedInvoice, endFailedSigning, endsWithItsPayment, followPayment, ordersAlreadyBooked, readStoppedPayments, REASON_WAIT_MS, releasePaymentOrder, stopSigningOrders, unpayableOrders, type RefusedPayment, type StoppedSigning } from './release'
import { secondSignatureHere, secondSignatureOpen, secondSignatureViaApi } from './second-signature'
import { logPaymentOrderEvents, PAYMENT_LET_GO_EVENTS, sanitizedProviderMessage, signingTargetOf, type PaymentOrderBatchRow, type PaymentOrderBatchStatus, type PaymentOrderRow } from './types'

/** BankID in our screen (same_device, qr) or on the bank's own page (redirect). */
export type SigningMethod = 'same_device' | 'qr' | 'redirect'

/**
 * Where a signing on the bank's own page comes back: the app origin the
 * request came to (the route resolves it to a trusted one). The page is
 * always Betalningar, with the batch named (return-url.ts).
 */
export interface SigningReturnOrigin {
  origin: string
  /** The page to come back to when it is not Betalningar: the payment signing link's own (/betala/<token>). */
  path?: string | null
}

/** A signing call that was refused. */
type SigningRefusal = Extract<OperationOutcome<SigningView>, { ok: false }>

const RETURN_ORIGIN_REQUIRED: OperationOutcome<never> = { ok: false, code: 'VALIDATION_ERROR', details: { field: 'return_origin', reason: 'required_for_redirect' } }

export interface SigningView {
  batch_id: string
  /**
   * Where the signing stands for the screen: the batch's status, except that
   * a second signature waiting for its BankID reads awaiting_signature while
   * the batch stays awaiting_second_signer (secondSignatureView).
   */
  status: PaymentOrderBatchRow['status']
  /** Only for the person signing: a QR or autostart token is theirs alone. */
  challenge: SigningChallenge | null
  failure_code: string | null
  /** Which BankID step the bank is at when it signs in several; null when it does not say. */
  step: SigningStep | null
  /**
   * The signing is over and the bank has more to say, so ask again. Signed:
   * the bank is still confirming a payment of it (bank_confirming), which the
   * poll reads again for FOLLOW_BANK_CONFIRMATION_MS. Stopped (failed), unless
   * signing again cannot help: the bank still keeps a payment of it, which the
   * poll reads again for FOLLOW_STOP_MS (followStoppedSigning), for the reason
   * the bank did not give and until the payment can be signed anew. The status
   * sync follows them from there.
   */
  follow_up: boolean
  /**
   * The bank waits for another signatory (awaiting_second_signer) and takes
   * that signature through the API: they sign here with their own BankID
   * (startSecondSignature). False when the bank takes it in its online bank.
   */
  second_signature_here: boolean
  /**
   * The orders let go after a BankID that ended unsigned (cancelled,
   * abandoned, expired), or with a payment the bank refused before it: nothing
   * of their payments is left to sign at the bank and the orders are approved
   * again, to be signed anew in a new signing. Empty otherwise, and while the
   * bank keeps a payment.
   */
  sign_anew: string[]
  /**
   * The payments for which the bank refused the whole signing, each with the
   * bank's reason as a code (readStoppedPayments, or the create it refused
   * before any BankID, sendAndSign): the screen names their payees. Empty when
   * the bank did not say. They are never in sign_anew: with them the next
   * signing fails the same way.
   */
  refused_payments: RefusedPayment[]
  /**
   * On the answer of a signing start or restart, and on the signing a refused
   * start left (details.signing): the bank waits for the BankID of the holder
   * of a private account, and the person at the screen is not known to be the
   * holder (party.ts, holderSigns), so the screen says whose BankID completes
   * the signing. Never a personal number. Absent everywhere else.
   */
  account_holder_signs?: boolean
  /** The payments are more than the bank takes with a BankID in our screen (passedBankIdLimit): how much that is, in kronor, for the screen to say why it is signed on the bank's own page. Null otherwise. */
  bankid_limit: number | null
  /**
   * bank_confirming: signed, and the bank has not confirmed it yet
   * (isBankConfirming). Nothing is left to sign. signing_stopped: unsigned in
   * a signing that stopped, and still kept by the bank
   * (isKeptInStoppedSigning). It is not on its way.
   */
  orders: Array<{ id: string; status: string; provider_status: string | null; outcome_unknown: boolean; bank_confirming: boolean; signing_stopped: boolean }>
}

/**
 * How long after a finalised BankID the signing poll keeps reading a payment
 * the bank still answers RCVD for. Handelsbanken confirmed one payment of a
 * basket of five a few minutes after the rest (crm desk #1267); past this the
 * status sync (every 15 minutes) follows it.
 */
export const FOLLOW_BANK_CONFIRMATION_MS = 5 * 60_000

/**
 * A payment the bank takes no more BankID on: the person is told to cancel it
 * under Betalningar and pay again. Also detail.code of the event that ends
 * its signing (endUnrepeatableSigning).
 */
const SIGNING_NOT_REPEATABLE = 'PAYMENT_SIGNING_NOT_REPEATABLE'

/** detail.stage of the event a BankID start the bank refused leaves on its signing. */
const START_REFUSED_STAGE = 'start'

/**
 * How long a BankID start may still be under way, or its BankID open, when
 * nothing here says it is over: as long as a signing request may run (the
 * signing routes' maxDuration), past the provider's own time-out and any
 * BankID's life.
 */
const START_MAY_BE_OPEN_MS = 5 * 60_000

/** Within this a start is answered here, or its answer is taken for lost: the bank may have refused another start for it that long. */
const START_ANSWER_S = PAYMENTS_CONNECT_TIMEOUT_MS / 1000 + 1

const CLAIM_CODES: Record<string, string> = {
  not_found: 'PAYMENT_ORDER_NOT_FOUND',
  not_approved: 'PAYMENT_ORDERS_WRONG_STATUS',
  mixed_accounts: 'PAYMENT_ORDERS_MIXED_ACCOUNTS',
  mixed_currency: 'PAYMENT_ORDERS_MIXED_CURRENCY',
  ineligible: 'PAYMENT_ORDERS_INELIGIBLE',
  invalid_payload: 'VALIDATION_ERROR',
}

const REBATCH_CODES: Record<string, string> = {
  not_found: 'PAYMENT_ORDER_NOT_FOUND',
  not_active: 'PAYMENT_SIGNING_NOT_ACTIVE',
  create_in_progress: 'PAYMENT_ORDER_CREATE_IN_PROGRESS',
  nothing_to_sign: 'PAYMENT_SIGNING_NOTHING_TO_SIGN',
  ineligible: 'PAYMENT_ORDERS_INELIGIBLE',
}

/** A payment abroad as it is sent: the quote it is made under and the payee's bank and address from the card. */
interface AbroadSend {
  fxQuoteId: string
  payee: ForeignPayee
}

function instructionFor(order: PaymentOrderRow, attempt: number, abroad: AbroadSend | null = null): PaymentInstruction {
  const payee = (() => {
    switch (order.payee_type) {
      case 'own_account':
        return { type: 'own_account' as const, cashAccountId: order.transfer_snapshot?.to?.cash_account_id ?? '', name: order.payee_name }
      case 'bankgiro':
        return { type: 'bankgiro' as const, bankgiro: order.payee_bankgiro ?? '', name: order.payee_name }
      case 'plusgiro':
        return { type: 'plusgiro' as const, plusgiro: order.payee_plusgiro ?? '', name: order.payee_name }
      case 'bank_account': {
        // The account number every rail resolves (resolveDomesticBankAccount): an
        // account typed with its clearing in front reaches the bank with the
        // clearing once, as the payment files have always sent it. A pair that
        // resolves to nothing goes as stored, for the provider to refuse.
        const resolved = resolveDomesticBankAccount(order.payee_clearing, order.payee_account)
        return {
          type: 'bank_account' as const,
          clearing: resolved.ok ? resolved.clearing : (order.payee_clearing ?? ''),
          account: resolved.ok ? resolved.account : (order.payee_account ?? ''),
          name: domesticAccountPayeeName(order.payee_name, order.debtor_snapshot.bic),
        }
      }
      case 'iban':
        return {
          type: 'iban' as const,
          iban: order.payee_iban ?? '',
          bic: order.payee_bic,
          name: abroad ? order.payee_name : domesticAccountPayeeName(order.payee_name, order.debtor_snapshot.bic),
          ...(abroad ? { bankName: abroad.payee.bankName, address: abroad.payee.address } : {}),
        }
    }
  })()
  const toSwedishAccount = order.payee_type === 'bank_account' || (order.payee_type === 'iban' && !abroad)
  return {
    orderId: order.id,
    northmillTransfer: order.transfer_snapshot,
    endToEndId: order.end_to_end_id,
    attempt,
    amount: Number(order.amount),
    currency: order.currency,
    requestedExecutionDate: order.requested_execution_date,
    debtor: { iban: order.debtor_snapshot.iban ?? null, bban: order.debtor_snapshot.bban ?? null, currency: order.debtor_snapshot.currency },
    payee,
    reference: {
      type: order.reference_type,
      value: toSwedishAccount ? domesticAccountReference(order, order.debtor_snapshot.bic) : order.reference,
    },
    ...(abroad ? { fxQuoteId: abroad.fxQuoteId } : {}),
  }
}

function errorCodeOf(error: unknown): string {
  return error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR'
}

/**
 * The code a refused create is reported with. A bankgiro under hard OCR
 * control takes OCR references only; the bank answers OCR_REF_INVALID also
 * when the payment carried a message instead (the invoice had no OCR), and
 * then the fix is to add the OCR, not to correct one.
 */
function createRefusalCode(code: string, order: PaymentOrderRow): string {
  return code === 'OCR_REF_INVALID' && order.reference_type !== 'ocr' ? 'OCR_REF_REQUIRED' : code
}

/** A Swedbank clearing with four digits, paid from a bank that needs all five (swedbankClearingMissesFifthDigit). */
export const SWEDBANK_CLEARING_FIVE_DIGITS = 'SWEDBANK_CLEARING_FIVE_DIGITS'

/** An account with more digits than the accounts at its bank have (payeeAccountTooLong). */
export const PAYEE_ACCOUNT_TOO_LONG = 'PAYEE_ACCOUNT_TOO_LONG'

/**
 * Why the paying bank would refuse this order's payee as stored, known
 * before the bank is asked; null when nothing here stands in the way.
 */
function payeeRefusalCode(order: PaymentOrderRow, payerBic: string): string | null {
  if (needsPlusgiroAccount(order.payee_type, order.debtor_snapshot)) return NORDEA_PLUSGIRO_ACCOUNT_REQUIRED
  if (order.payee_type === 'bank_account' && swedbankClearingMissesFifthDigit(order.payee_clearing, order.payee_account, payerBic)) return SWEDBANK_CLEARING_FIVE_DIGITS
  if (order.payee_type === 'bank_account' && payeeAccountTooLong(order.payee_clearing, order.payee_account)) return PAYEE_ACCOUNT_TOO_LONG
  return null
}

function httpStatusOf(error: unknown): number | null {
  return error instanceof PaymentProviderError ? error.httpStatus : null
}

/** The answer for a call that read or asked the bank and failed: nothing was created by it. */
function readFailure(error: unknown): string {
  return error instanceof PaymentProviderError && (error.retryable || error.outcomeUnknown)
    ? 'PAYMENT_PROVIDER_UNAVAILABLE'
    : 'PAYMENT_PROVIDER_REFUSED'
}

/** The answer for a create that failed, by what the bank may hold. */
function createFailure(outcome: ProviderWriteOutcome): string {
  if (outcome === 'unknown') return 'PAYMENT_ORDERS_OUTCOME_UNKNOWN'
  return outcome === 'not_sent' ? 'PAYMENT_PROVIDER_UNAVAILABLE' : 'PAYMENT_PROVIDER_REFUSED'
}

/** A payment waiting at the bank, unsigned, in its signing. */
function isWaiting(order: PaymentOrderRow): boolean {
  return order.status === 'submitted' && Boolean(order.provider_payment_id) && !order.outcome_unknown_at
}

/** A claimed order whose create has not ended: on its way to the bank, or never started by a request that died. */
function isCreateUnfinished(order: PaymentOrderRow): boolean {
  return order.status === 'submitted' && !order.provider_payment_id && !order.outcome_unknown_at
}

/** A payment the bank holds for another signatory, in its signing. */
function awaitsSecondSigner(order: PaymentOrderRow): boolean {
  return order.status === 'awaiting_second_signer' && Boolean(order.provider_payment_id)
}

/** The batch status a finalised BankID leaves, from where the signing's payments stand at the bank. */
function finishedSigningStatus(statuses: readonly string[]): PaymentOrderBatchStatus {
  if (statuses.some((s) => s === 'awaiting_second_signer')) return 'awaiting_second_signer'
  return statuses.length > 0 && statuses.every((s) => s === 'rejected') ? 'rejected' : 'signed'
}

/**
 * The signing and its payments; null only when the company has no such
 * signing. A failed read throws: answered as not found, the screen's poll
 * would take a database hiccup for a signing that is gone.
 */
async function loadBatch(writer: SupabaseClient, companyId: string, batchId: string): Promise<{ batch: PaymentOrderBatchRow; orders: PaymentOrderRow[] } | null> {
  const { data: batch, error: batchError } = await writer
    .from('payment_order_batches')
    .select('*')
    .eq('id', batchId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (batchError) throw batchError
  if (!batch) return null
  const { data: orders, error } = await writer
    .from('payment_orders')
    .select('*')
    .eq('company_id', companyId)
    .eq('batch_id', batchId)
    .order('created_at', { ascending: true })
  if (error) throw error
  return { batch: batch as PaymentOrderBatchRow, orders: (orders ?? []) as PaymentOrderRow[] }
}

/**
 * The signing read back after it was written, only to show it. The writes
 * are done, so a failed read answers with what the caller already holds
 * (null) instead of failing the call: a 5xx here would hide a started
 * BankID, or the offer to sign again after one that failed.
 */
async function readBack(writer: SupabaseClient, ctx: OperationContext, batchId: string): Promise<{ batch: PaymentOrderBatchRow; orders: PaymentOrderRow[] } | null> {
  try {
    return await loadBatch(writer, ctx.companyId, batchId)
  } catch (error) {
    ctx.log.warn('signing could not be read back after its write', { batchId, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

function view(
  batch: PaymentOrderBatchRow,
  orders: PaymentOrderRow[],
  challenge: SigningChallenge | null,
  failure: string | null,
  step: SigningStep | null = null,
  followUp = false,
): SigningView {
  return {
    batch_id: batch.id,
    status: batch.status,
    challenge,
    failure_code: failure,
    step,
    follow_up: followUp,
    second_signature_here: false,
    sign_anew: [],
    refused_payments: [],
    bankid_limit: passedBankIdLimit(orders),
    orders: orders.map((o) => ({
      id: o.id,
      status: o.status,
      provider_status: o.provider_status,
      outcome_unknown: Boolean(o.outcome_unknown_at),
      bank_confirming: isBankConfirming(o, batch.status),
      signing_stopped: isKeptInStoppedSigning(o, batch.status),
    })),
  }
}

/** Read after a stop: as long as a kept payment waits for the bank's reason, and the screen's longest pause more (followUpDelayMs), so that the read that lets it go is made. */
const FOLLOW_STOP_MS = REASON_WAIT_MS + 30_000

/** How a signing ended unsigned, and where that left its payments (unsignedView). */
interface UnsignedEnd {
  code: string
  /** Approved again, out of the signing: nothing of their payments is left to sign at the bank. */
  released: readonly PaymentOrderRow[]
  /** Cancelled with the signing. */
  cancelled: readonly PaymentOrderRow[]
  refused: RefusedPayment[]
  /** The bank still keeps a payment of it. */
  keeps: boolean
  /** When it ended, or when the bank last refused to cancel one of them: what they are let go from (releaseKeptPayment). */
  at: number
}

/**
 * A signing that ended unsigned, as the screen shows it. The code decides only
 * what the screen offers: after a cancelled, abandoned or expired BankID the
 * orders let go are signed anew in a new signing; after a permanent failure
 * they are not.
 */
function unsignedView(batch: PaymentOrderBatchRow, orders: PaymentOrderRow[], end: UnsignedEnd): SigningView {
  const signAnew = end.keeps || refusesSigningForGood(end.code)
    ? []
    : end.released.map((o) => o.id).filter((id) => !end.refused.some((r) => r.id === id))
  // One cancelled with the signing may have left it (release_payment_order). It
  // is told of all the same, or it would read as one that waits to be signed
  // again; and so are the ones that do, unless the answer names them already.
  const told = end.cancelled.map((o) => ({ ...o, status: 'cancelled' as const }) as PaymentOrderRow)
  if (told.length > 0 && signAnew.length === 0 && end.refused.length === 0) told.push(...end.released.map((o) => ({ ...o, status: 'approved' as const })))
  const listed = [...orders.filter((o) => !told.some((t) => t.id === o.id)), ...told]
  const followUp = end.keeps && !refusesSigningForGood(end.code) && Date.now() - end.at < FOLLOW_STOP_MS
  return { ...view(batch, listed, null, end.code, null, followUp), sign_anew: signAnew, refused_payments: end.refused }
}

/**
 * A second signature in progress, as the screen follows it: a signing that
 * waits for a BankID (the person's challenge, polled), though the batch stays
 * awaiting_second_signer until it finalises (secondSignatureOpen).
 */
function secondSignatureView(
  batch: PaymentOrderBatchRow,
  orders: PaymentOrderRow[],
  challenge: SigningChallenge | null,
  step: SigningStep | null,
): SigningView {
  return { ...view(batch, orders, challenge, null, step), status: 'awaiting_signature' }
}

/** The view, with where the bank takes the second signature when it waits for one (second-signature.ts). */
async function withSecondSignature(ctx: OperationContext, signing: SigningView): Promise<SigningView> {
  if (signing.status !== 'awaiting_second_signer') return signing
  const waiting = signing.orders.filter((o) => o.status === 'awaiting_second_signer').map((o) => o.id)
  try {
    const viaApi = await secondSignatureViaApi(createServiceClient(), ctx.companyId, waiting)
    return { ...signing, second_signature_here: secondSignatureHere(waiting, viaApi) }
  } catch (error) {
    // Without the bank's word the screen names the online bank, as it did before.
    ctx.log.warn('where the bank takes the second signature could not be read', { batchId: signing.batch_id, error: error instanceof Error ? error.message : String(error) })
    return signing
  }
}

/** The signed payments of a finished signing the bank still answers RCVD for, while the poll follows them. */
function confirmingAtBank(batch: PaymentOrderBatchRow, orders: PaymentOrderRow[], now = Date.now()): PaymentOrderRow[] {
  const signedAt = batch.signed_at ? Date.parse(batch.signed_at) : Number.NaN
  if (!Number.isFinite(signedAt) || now - signedAt >= FOLLOW_BANK_CONFIRMATION_MS) return []
  return orders.filter((o) => isBankConfirming(o, batch.status) && Boolean(o.provider_payment_id))
}

/**
 * How this bank will sign, decided up front, before any payment exists: a
 * bank that signs only on its own page signs by redirect whatever was asked, a
 * bank that signs only in our screen takes the decoupled method asked for (or
 * QR when its page was asked for), a bank that does neither is refused, and so
 * is a basket it does not take. ownPage: it has a page of its own to sign on.
 */
type SigningPlan = { ok: true; method: SigningMethod; ownPage: boolean } | { ok: false; outcome: OperationOutcome<never> }

async function planSigning(
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  orderCount: number,
  requested: SigningMethod,
  abroad = false,
): Promise<SigningPlan> {
  let capabilities
  try {
    capabilities = await provider.getBankCapabilities(party)
  } catch (error) {
    return { ok: false, outcome: { ok: false, code: readFailure(error), details: { provider_code: errorCodeOf(error) } } }
  }
  if (!capabilities.decoupled && !capabilities.redirect) return { ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNING_REDIRECT_UNSUPPORTED' } }
  // A payment abroad goes only through a bank that lists the provider's cross-border product.
  if (abroad && !capabilities.crossBorder) return { ok: false, outcome: { ok: false, code: 'PAYMENT_ABROAD_BANK_UNSUPPORTED' } }
  if (orderCount > 1 && !capabilities.basket.supported) {
    return { ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNING_BASKET_UNSUPPORTED', details: { max: 1 } } }
  }
  const max = capabilities.basket.maxPayments
  if (orderCount > 1 && max !== null && orderCount > max) {
    return { ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNING_BASKET_TOO_LARGE', details: { max } } }
  }
  if (!capabilities.redirect) return { ok: true, method: requested === 'redirect' ? 'qr' : requested, ownPage: false }
  return { ok: true, method: capabilities.decoupled ? requested : 'redirect', ownPage: true }
}

/** How payments about to be made are signed: on the bank's own page, when it has one, once they are more than it takes with a BankID in our screen (passedBankIdLimit), else as planned. */
function wayToMake(plan: Extract<SigningPlan, { ok: true }>, orders: readonly PaymentOrderRow[]): SigningMethod {
  return plan.ownPage && passedBankIdLimit(orders) !== null ? 'redirect' : plan.method
}

/**
 * The party of a signing that goes this way: one on the bank's own page asks
 * for that page from the first call. A bank that signs both ways fixes the way
 * when the payment is created, and refuses the other from then on
 * (consentPartyFor in lib/bank-feed/service.ts).
 */
function planParty(party: PaymentPartyContext, method: SigningMethod): PaymentPartyContext {
  return method === 'redirect' ? { ...party, redirectPreferred: true } : party
}

/**
 * Keeps on a signing that its payments are made for the bank's own page
 * (planParty): they are signed there also when no signing of them ever began
 * (wayToSignAgain), and a new signing of those left takes it along
 * (rebatch_payment_orders_for_signing). Before the bank makes anything of it,
 * and a signing it cannot be kept on is stopped: asked for a BankID later, the
 * bank would refuse its payments for good.
 */
async function keepSigningWay(ctx: OperationContext, provider: PaymentInitiationProvider, party: PaymentPartyContext, batch: PaymentOrderBatchRow, method: SigningMethod): Promise<SigningRefusal | null> {
  if (method !== 'redirect') return null
  const { error } = await createServiceClient().from('payment_order_batches').update({ signing_method: method }).eq('id', batch.id).eq('company_id', ctx.companyId)
  if (!error) return null
  ctx.log.error('the way a signing goes could not be kept', error, { batchId: batch.id })
  await stopSigning(ctx, provider, party, batch, 'SIGNING_STOPPED')
  return { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE' }
}

/** How payments that wait at the bank are signed again: on its own page when they were made for it, else with the BankID asked for. */
function wayToSignAgain(batch: PaymentOrderBatchRow, asked: SigningMethod): SigningMethod {
  return batch.signing_method === 'redirect' ? 'redirect' : asked
}

// ---------------------------------------------------------------------------
// One create at the bank: the marker, the call, the answer
// ---------------------------------------------------------------------------

/**
 * The write-ahead marker, before the bank is asked: a create that dies midway
 * is never mistaken for one that was never sent. False when the order moved
 * since the claim; nothing is then sent for it.
 */
async function beginCreate(writer: SupabaseClient, ctx: OperationContext, batchId: string, order: PaymentOrderRow): Promise<boolean> {
  try {
    const { data, error } = await writer
      .from('payment_orders')
      .update({ create_started_at: new Date().toISOString() })
      .eq('id', order.id)
      .eq('company_id', ctx.companyId)
      .eq('batch_id', batchId)
      .eq('status', 'submitted')
      .is('provider_payment_id', null)
      .is('outcome_unknown_at', null)
      .is('create_started_at', null)
      .select('id')
    if (error) ctx.log.warn('payment order create marker could not be written', { orderId: order.id, batchId, error: error.message })
    return !error && (data ?? []).length === 1
  } catch (err) {
    // Nothing is sent for the order (see above), so a failed marker stops the create.
    ctx.log.warn('payment order create marker could not be written', { orderId: order.id, batchId, error: err instanceof Error ? err.message : String(err) })
    return false
  }
}

/**
 * Store the bank's id the moment it exists, ending the create. Tried twice,
 * and an earlier attempt whose answer was lost counts: the order already
 * holds this id.
 */
async function storeProviderPayment(writer: SupabaseClient, ctx: OperationContext, batchId: string, order: PaymentOrderRow, created: CreatedPayment): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { data, error } = await writer
        .from('payment_orders')
        .update({
          provider_payment_id: created.providerPaymentId,
          provider_payment_product: created.product,
          provider_status: created.providerStatus,
          provider_status_at: new Date().toISOString(),
          create_started_at: null,
          // The bank's own id answers an outcome nobody knew (rule 1).
          outcome_unknown_at: null,
        })
        .eq('id', order.id)
        .eq('company_id', ctx.companyId)
        .eq('batch_id', batchId)
        .eq('status', 'submitted')
        .is('provider_payment_id', null)
        .select('id')
      if (!error && (data ?? []).length === 1) return true
    } catch {
      // read back below
    }
    try {
      // read-error-ignored: a failed read-back counts as not stored, like a missing id: the store is tried again, then false
      const { data } = await writer.from('payment_orders').select('provider_payment_id').eq('id', order.id).eq('company_id', ctx.companyId).maybeSingle()
      if ((data as { provider_payment_id: string | null } | null)?.provider_payment_id === created.providerPaymentId) return true
    } catch {
      // tried again
    }
  }
  return false
}

/** The bank refused the instruction itself: nothing exists there, and the same instruction would be refused again. */
async function failOrder(
  writer: SupabaseClient,
  ctx: OperationContext,
  batchId: string,
  order: PaymentOrderRow,
  code: string,
  message: string | null,
): Promise<boolean> {
  const { data } = await writer
    .from('payment_orders')
    .update({
      status: 'failed',
      create_started_at: null,
      provider_error_code: code,
      provider_error_message: message,
      provider_status_at: new Date().toISOString(),
    })
    .eq('id', order.id)
    .eq('company_id', ctx.companyId)
    .eq('batch_id', batchId)
    .eq('status', 'submitted')
    .is('provider_payment_id', null)
    .select('id')
  if ((data ?? []).length === 1) {
    await logPaymentOrderEvents(writer, [
      { company_id: ctx.companyId, payment_order_id: order.id, batch_id: batchId, event_type: 'error', from_status: 'submitted', to_status: 'failed', actor_user_id: ctx.userId, detail: { code } },
    ], ctx.log)
    return true
  }
  ctx.log.error('bank refused a payment but its order could not be failed', undefined, { orderId: order.id, batchId, code })
  return false
}

/** The create may have reached the bank and no id is held: the order stays in payment until resolved. */
async function holdOutcomeUnknown(writer: SupabaseClient, ctx: OperationContext, batchId: string, order: PaymentOrderRow, code: string): Promise<void> {
  const { data } = await writer
    .from('payment_orders')
    .update({ outcome_unknown_at: new Date().toISOString(), create_started_at: null, provider_error_code: code })
    .eq('id', order.id)
    .eq('company_id', ctx.companyId)
    .eq('batch_id', batchId)
    .eq('status', 'submitted')
    .is('provider_payment_id', null)
    .is('outcome_unknown_at', null)
    .select('id')
  if ((data ?? []).length === 1) {
    await logPaymentOrderEvents(writer, [
      { company_id: ctx.companyId, payment_order_id: order.id, batch_id: batchId, event_type: 'outcome_unknown', actor_user_id: ctx.userId, detail: { code, source: 'signing' } },
    ], ctx.log)
  } else {
    // The marker stays; the stale-claim sweep marks the outcome unknown later.
    ctx.log.error('payment create outcome unknown and its order could not be held', undefined, { orderId: order.id, batchId, code })
  }
}

/**
 * A payment the bank created whose id no order holds: cancel it there. True
 * only for a confirmed cancel, recorded on the order it was created for.
 */
async function cancelOrphan(
  writer: SupabaseClient,
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batchId: string,
  order: PaymentOrderRow,
  created: CreatedPayment,
): Promise<boolean> {
  let answer: PaymentCancelResult | null = null
  try {
    answer = await provider.cancelPayment(party, created.providerPaymentId, created.product)
  } catch {
    // reported below
  }
  const confirmed = answer?.outcome === 'cancelled'
  if (confirmed) ctx.log.warn('orphan bank payment cancelled', { orderId: order.id, providerPaymentId: created.providerPaymentId })
  else ctx.log.error('orphan bank payment could not be cancelled', undefined, { orderId: order.id, providerPaymentId: created.providerPaymentId, answer: answer?.outcome ?? 'no_answer' })
  await logPaymentOrderEvents(writer, [
    confirmed
      ? { company_id: ctx.companyId, payment_order_id: order.id, batch_id: batchId, event_type: 'provider_cancelled', provider_status: answer?.providerStatus ?? null, actor_user_id: ctx.userId, detail: { provider_payment_id: created.providerPaymentId, orphan: true } }
      : { company_id: ctx.companyId, payment_order_id: order.id, batch_id: batchId, event_type: 'error', actor_user_id: ctx.userId, detail: { code: 'ORPHAN_CANCEL_NOT_CONFIRMED', provider_payment_id: created.providerPaymentId, answer: answer?.outcome ?? 'no_answer' } },
  ], ctx.log)
  return confirmed
}

/**
 * A signing that cannot go on: its orders, read where they stand now, end
 * where the bank leaves them, and the batch ends as failed (stopSigningOrders
 * in release.ts).
 */
async function stopSigning(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batch: PaymentOrderBatchRow,
  reason: string,
  handled: ReadonlySet<string> = new Set(),
): Promise<StoppedSigning> {
  const writer = createServiceClient()
  let orders: PaymentOrderRow[] = []
  try {
    orders = (await loadBatch(writer, ctx.companyId, batch.id))?.orders ?? []
  } catch (error) {
    ctx.log.error('stopped signing could not read its orders', error, { batchId: batch.id, reason })
  }
  const actor = { companyId: ctx.companyId, userId: ctx.userId, log: ctx.log }
  return stopSigningOrders(writer, actor, provider, party, batch.id, orders, reason, { handled })
}

// ---------------------------------------------------------------------------
// BankID
// ---------------------------------------------------------------------------

/**
 * The bank's own page needs a way back: Betalningar on the app origin (or the
 * signing link's page), the batch named, the batch id as the state the bank
 * echoes. Null for a signing in our screen.
 */
function signingRedirect(method: SigningMethod, ret: SigningReturnOrigin | null, batchId: string): SigningRedirectReturn | null {
  if (method !== 'redirect' || !ret) return null
  // Connect takes returns on the canonical origin only: a brand host's return goes through the hop there.
  return { returnUrl: viaCanonicalOrigin(paymentSigningReturnUrl(ret.origin, batchId, ret.path ?? undefined), getCanonicalAppOrigin()), returnState: batchId }
}

/**
 * Writes on a signing that a BankID is being started (signing_started_at),
 * before the bank is asked for its first one: cut short after that, nothing
 * else says that one may be open on its payments (loadStop, release.ts).
 * Answers how to take the mark back, for a start the bank refused. Throws when
 * it cannot be written: then the bank is not asked.
 */
async function markFirstStart(writer: SupabaseClient, ctx: OperationContext, batch: PaymentOrderBatchRow, at: string): Promise<() => Promise<void>> {
  if (batch.signing_started_at) return async () => {}
  const { error } = await writer.from('payment_order_batches').update({ signing_started_at: at }).eq('id', batch.id).eq('company_id', batch.company_id).is('signing_started_at', null)
  if (error) throw error
  return async () => {
    const { error: backError } = await writer.from('payment_order_batches').update({ signing_started_at: null }).eq('id', batch.id).eq('company_id', batch.company_id).eq('signing_started_at', at)
    // The mark says that a BankID may be open: its payments wait longer than they need to.
    if (backError) ctx.log.error('the mark of a BankID the bank refused to start could not be taken back', backError, { batchId: batch.id })
  }
}

async function beginSca(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batch: PaymentOrderBatchRow,
  method: SigningMethod,
  ret: SigningReturnOrigin | null,
): Promise<OperationOutcome<SigningView>> {
  if (method === 'redirect' && !ret) return RETURN_ORIGIN_REQUIRED
  const redirect = signingRedirect(method, ret, batch.id)
  const writer = createServiceClient()
  // Every order of this signing must still be waiting at the bank in it: a
  // late answer must never start BankID over an order that moved on.
  const loaded = await loadBatch(writer, ctx.companyId, batch.id)
  const orders = loaded?.orders ?? []
  const waiting = orders.filter(isWaiting)
  if (waiting.length !== batch.order_count || waiting.length !== orders.length) return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  const current = loaded?.batch ?? batch
  const target = signingTargetOf(current, waiting)
  if (!target) return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  // One more look right before BankID: an invoice paid another way since the
  // claim leaves its payment waiting, unsigned, for the status sync to cancel.
  const unpayable = await unpayableOrders(writer, waiting)
  if (unpayable.size > 0) return { ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE', details: { orders: [...unpayable] } }

  // Before the bank is asked: a payment made while it answers was made after this BankID (Stop since, release.ts).
  const askedAt = new Date().toISOString()
  const takeMarkBack = await markFirstStart(writer, ctx, current, askedAt)
  let started
  try {
    started = await provider.startSigning(party, target, method, redirect)
  } catch (error) {
    const code = errorCodeOf(error)
    ctx.log.warn('payment signing did not start', { batchId: batch.id, code })
    if (error instanceof PaymentProviderError && error.outcomeUnknown) {
      // A BankID request may already be on the person's phone: nothing is
      // undone, and the status poll reads what the bank decides. When it began
      // is kept: until it can no longer be open, its payments are not let go
      // here (isReleasableUnsigned), also when another start ended the signing
      // meanwhile, and no other start ends it (startMayBeOpen).
      await writer
        .from('payment_order_batches')
        .update({ signing_started_at: new Date().toISOString() })
        .eq('id', batch.id)
        .eq('company_id', ctx.companyId)
        .in('status', ['created', 'failed'])
      return { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { provider_code: code, outcome_unknown: true } }
    }
    if (error instanceof PaymentProviderError) await takeMarkBack()
    const permanent = refusesSigningForGood(code)
    if (permanent) {
      // Signing again cannot help: the payments are cancelled at the bank and
      // the orders go back to approved, to be paid another way, from another
      // account, by another signer, or once the person has raised a limit at
      // the bank.
      await stopSigning(ctx, provider, party, current, code)
    }
    const answer = code === 'SCA_REDIRECT_UNSUPPORTED' ? 'PAYMENT_SIGNING_REDIRECT_UNSUPPORTED' : readFailure(error)
    const refused = !permanent && !(error instanceof PaymentProviderError && error.retryable)
    const authorisationExists = error instanceof PaymentProviderError && error.authorisationExists
    // On the record that this start is over (startMayBeOpen); one refused because another was made says nothing of that one.
    if (refused && !authorisationExists) {
      await logPaymentOrderEvents(writer, [
        { company_id: ctx.companyId, batch_id: batch.id, event_type: 'error', actor_user_id: ctx.userId, detail: { code, stage: START_REFUSED_STAGE } },
      ], ctx.log)
    }
    // signing_start_refused: the bank refused to start, nothing else moved (restart reads it to decide on a recreate).
    // authorisation_exists: because it already has a signing of the payments, and starts no other (restart ends the signing then).
    return {
      ok: false,
      code: answer,
      details: {
        provider_code: code,
        http_status: httpStatusOf(error),
        signing_start_refused: refused,
        ...(authorisationExists ? { authorisation_exists: true } : {}),
      },
    }
  }

  let claimSigning = writer
    .from('payment_order_batches')
    .update({
      status: 'awaiting_signature',
      provider_authorisation_id: started.providerAuthorisationId,
      signing_method: started.method,
      signer_user_id: ctx.userId,
      signing_started_at: askedAt,
    })
    .eq('id', batch.id)
    .eq('company_id', ctx.companyId)
    .eq('status', current.status)
  claimSigning = current.provider_authorisation_id
    ? claimSigning.eq('provider_authorisation_id', current.provider_authorisation_id)
    : claimSigning.is('provider_authorisation_id', null)
  const { data: updated } = await claimSigning.select('*').maybeSingle()
  if (!updated) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' }
  const { data: moved, error: movedError } = await writer
    .from('payment_orders')
    .update({ status: 'awaiting_signature' })
    .eq('company_id', ctx.companyId)
    .eq('batch_id', batch.id)
    .eq('status', 'submitted')
    .select('id')
  if (movedError || (moved ?? []).length !== waiting.length) {
    // An order left 'submitted' while the bank started BankID (an unsigned
    // payment released here, a bank status applied), or nobody knows whether
    // one did: a signature could pay a payment whose order moved on. The
    // challenge is never handed out, and the signing ends before its payments
    // are cancelled, so no poll offers it meanwhile (endFailedSigning).
    const code = 'ORDER_MOVED_DURING_SIGNING_START'
    ctx.log.warn('an order of the signing moved while BankID started', { batchId: batch.id, moved: moved?.length ?? null, expected: waiting.length, error: Boolean(movedError) })
    // The orders as they stand now, or, when they cannot be read, the ones
    // that waited before the bank call: cancelAndRelease reads each order
    // again before it asks the bank, so a stale row stops nothing that moved on.
    let toStop: readonly PaymentOrderRow[] = waiting
    try {
      toStop = (await loadBatch(writer, ctx.companyId, batch.id))?.orders ?? waiting
    } catch (error) {
      ctx.log.error('ended signing could not read its orders', error, { batchId: batch.id })
    }
    await endFailedSigning(
      writer,
      { companyId: ctx.companyId, userId: ctx.userId, log: ctx.log },
      provider,
      party,
      { batchId: batch.id, authorisationId: started.providerAuthorisationId },
      toStop,
      { reason: code, detail: { code, stage: 'start' } },
    )
    if (movedError) throw movedError
    return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  }
  await logPaymentOrderEvents(writer, [
    { company_id: ctx.companyId, batch_id: batch.id, event_type: 'signing_started', actor_user_id: ctx.userId, detail: { method: started.method } },
  ], ctx.log)
  const refreshed = await readBack(writer, ctx, batch.id)
  return { ok: true, data: view(updated as PaymentOrderBatchRow, refreshed?.orders ?? waiting, started.challenge, null, started.step) }
}

/** A basket over the payments of a signing, stored once. */
async function createBasket(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batch: PaymentOrderBatchRow,
  orders: PaymentOrderRow[],
): Promise<{ ok: true; batch: PaymentOrderBatchRow } | { ok: false; outcome: OperationOutcome<never> }> {
  const writer = createServiceClient()
  let basket
  try {
    basket = await provider.createSigningBasket(
      party,
      orders.map((o) => o.provider_payment_id as string),
      batch.id,
    )
  } catch (error) {
    // A basket nobody signs is harmless; the payments in it are cancelled.
    const code = errorCodeOf(error)
    await stopSigning(ctx, provider, party, batch, refusesSigningForGood(code) ? code : `BASKET_${code}`)
    return { ok: false, outcome: { ok: false, code: readFailure(error), details: { provider_code: code } } }
  }
  const { data: withBasket } = await writer
    .from('payment_order_batches')
    .update({ provider_batch_id: basket.providerBasketId })
    .eq('id', batch.id)
    .eq('company_id', ctx.companyId)
    .eq('status', 'created')
    .is('provider_batch_id', null)
    .select('*')
    .maybeSingle()
  if (!withBasket) {
    ctx.log.error('signing basket created at the bank but not stored', undefined, { batchId: batch.id, providerBasketId: basket.providerBasketId })
    await stopSigning(ctx, provider, party, batch, 'BASKET_NOT_STORED')
    return { ok: false, outcome: { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE' } }
  }
  return { ok: true, batch: withBasket as PaymentOrderBatchRow }
}

/**
 * An approved order whose day the bank cannot pay on (prepared before a
 * weekend, or long ago) is re-attested by the signer with the next banking
 * day: back to draft, the date, approved again, each step on the record. The
 * instruction is immutable past draft, so this is the one honest way to move
 * it; the person signing is the one attesting.
 */
async function reattestWithBankDay(ctx: OperationContext, orders: PaymentOrderRow[], today: string): Promise<OperationOutcome<null>> {
  const writer = createServiceClient()
  const moves: Array<{ order: PaymentOrderRow; to: string }> = []
  for (const order of orders) {
    if (order.provider === 'northmill') continue
    const to = bankDayFor(order.requested_execution_date, today)
    if (to && to !== order.requested_execution_date) moves.push({ order, to })
  }
  // A skattekonto order whose new day already has an open skattekonto order
  // stays approved and untouched: refused before the re-attest (crm#1485).
  const dayTaken = await skattekontoDayRefusal(writer, ctx.companyId, moves)
  if (dayTaken) return dayTaken
  for (const { order, to } of moves) {
    const from = order.requested_execution_date
    const now = new Date().toISOString()
    const { data: back, error: backError } = await writer
      .from('payment_orders')
      .update({ status: 'draft', approved_by: null, approved_at: null })
      .eq('company_id', ctx.companyId)
      .eq('id', order.id)
      .eq('status', 'approved')
      .select('id')
    if (backError) throw backError
    if ((back ?? []).length !== 1) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { payment_order_id: order.id } }
    const { error: dateError } = await writer.from('payment_orders').update({ requested_execution_date: to }).eq('company_id', ctx.companyId).eq('id', order.id).eq('status', 'draft')
    if (dateError) {
      if (order.purpose !== 'skattekonto' || !isDayTakenError(dateError)) throw dateError
      // Another order took the day after the check above: this one stays a
      // draft on its old date, to be approved again, and the trail says why.
      await logPaymentOrderEvents(writer, [
        { company_id: ctx.companyId, payment_order_id: order.id, event_type: 'unapproved', from_status: 'approved', to_status: 'draft', actor_user_id: ctx.userId, detail: { reason: 'date_taken', from, to } },
      ], ctx.log)
      return dayTakenRefusal(order.id, to, null)
    }
    const { data: again, error: againError } = await writer
      .from('payment_orders')
      .update({ status: 'approved', approved_by: ctx.userId, approved_at: now })
      .eq('company_id', ctx.companyId)
      .eq('id', order.id)
      .eq('status', 'draft')
      .select('id')
    if (againError) throw againError
    const trail: PaymentOrderEvent[] = [
      { company_id: ctx.companyId, payment_order_id: order.id, event_type: 'unapproved', from_status: 'approved', to_status: 'draft', actor_user_id: ctx.userId, detail: { reason: 'date_moved', from, to } },
    ]
    if ((again ?? []).length === 1) {
      trail.push({ company_id: ctx.companyId, payment_order_id: order.id, event_type: 'approved', from_status: 'draft', to_status: 'approved', actor_user_id: ctx.userId, detail: { date_moved_from: from, date_moved_to: to } })
    }
    await logPaymentOrderEvents(writer, trail, ctx.log)
    if ((again ?? []).length !== 1) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { payment_order_id: order.id, date_moved_to: to } }
    order.requested_execution_date = to
  }
  return { ok: true, data: null }
}

/**
 * A start refused for one or some of its payments, as a BankID the bank
 * stopped for one is told (unsignedView): which, and the others let go with
 * them, to be signed without them. On the refusal's details until
 * withSigningAsItStands puts it on the signing the screen gets.
 */
function refusedForPayments(refused: RefusedPayment[], stopped: StoppedSigning): Pick<SigningView, 'refused_payments' | 'sign_anew'> {
  const letGo = stopped.kept.length > 0 ? [] : [...stopped.released.map(({ order }) => order.id), ...stopped.unsent]
  return { refused_payments: refused, sign_anew: letGo.filter((id) => !refused.some((r) => r.id === id)) }
}

/**
 * Every payment of a claimed signing created at the bank once (the marker,
 * the create, the id stored), a basket over them when there are several, and
 * BankID started. Shared by the first signing and a recreate after an
 * expired one.
 */
async function sendAndSign(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  claimed: { batch: PaymentOrderBatchRow; orders: PaymentOrderRow[] },
  method: SigningMethod,
  ret: SigningReturnOrigin | null,
): Promise<OperationOutcome<SigningView>> {
  const writer = createServiceClient()
  let batch = claimed.batch
  const orders = claimed.orders
  const unkept = await keepSigningWay(ctx, provider, party, batch, method)
  if (unkept) return unkept
  // A payee the paying bank would refuse as stored fails here, with its
  // reason, before anything of the signing is created at the bank; the rest
  // of the signing goes back to approved to be signed again.
  const refusedHere = orders.flatMap((o) => {
    const code = payeeRefusalCode(o, party.debtorBic)
    return code ? [{ order: o, code }] : []
  })
  if (refusedHere.length > 0) {
    // An order that could not be failed is left to stopSigning, which releases it like the rest.
    const failed = new Set<string>()
    for (const { order, code } of refusedHere) {
      if (await failOrder(writer, ctx, batch.id, order, code, null)) failed.add(order.id)
    }
    const stopped = await stopSigning(ctx, provider, party, batch, 'SIGNING_STOPPED', failed)
    const first = refusedHere[0]!
    return {
      ok: false,
      code: 'PAYMENT_PROVIDER_REFUSED',
      details: { provider_code: first.code, payment_order_id: first.order.id, ...refusedForPayments(refusedHere.map(({ order, code }) => ({ id: order.id, code })), stopped) },
    }
  }
  const attempts = await createAttempts(writer, ctx.companyId, orders)
  // Payments abroad: the payee's bank and address from the card, checked
  // against the approved account, before anything reaches the bank.
  const abroadPayees = orders.some(isAbroadOrder) ? await loadAbroadPayees(writer, ctx.companyId, orders) : null
  if (abroadPayees && !abroadPayees.ok) {
    await stopSigning(ctx, provider, party, batch, 'SIGNING_STOPPED')
    return abroadPayees.outcome
  }
  let psuKept = false
  for (const order of orders) {
    if (!(await beginCreate(writer, ctx, batch.id, order))) {
      // The order moved since the claim (the stale-claim sweep let it go):
      // nothing is sent for it, and the payments already created are cancelled.
      ctx.log.warn('payment order moved before its create', { orderId: order.id, batchId: batch.id })
      await stopSigning(ctx, provider, party, batch, 'ORDER_MOVED')
      return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE', details: { payment_order_id: order.id } }
    }
    // A payment abroad is created under a quote asked for now, in the same
    // request as its BankID: the provider voids it after an hour.
    let abroad: AbroadSend | null = null
    const abroadPayee = abroadPayees?.ok ? abroadPayees.payees.get(order.id) : undefined
    if (abroadPayee) {
      const quoted = await quoteAbroadOrder(writer, { companyId: ctx.companyId, batchId: batch.id, log: ctx.log }, provider, party, order, abroadPayee)
      if (!quoted.ok) {
        const providerCode = quoted.error ? errorCodeOf(quoted.error) : null
        await releasePaymentOrder(writer, ctx, {
          companyId: ctx.companyId,
          orderId: order.id,
          batchId: batch.id,
          providerPaymentId: null,
          providerStatus: null,
          reason: 'CREATE_NOT_SENT',
          errorCode: providerCode ?? quoted.code,
        })
        await stopSigning(ctx, provider, party, batch, 'SIGNING_STOPPED', new Set([order.id]))
        return { ok: false, code: quoted.code, details: { provider_code: providerCode, payment_order_id: order.id } }
      }
      abroad = { fxQuoteId: quoted.quote.fxQuoteId, payee: abroadPayee }
    }
    let created: CreatedPayment
    try {
      created = await provider.createPayment(party, instructionFor(order, attempts.get(order.id) ?? 1, abroad))
    } catch (error) {
      const outcome = providerWriteOutcome(error)
      const code = outcome === 'refused' ? createRefusalCode(errorCodeOf(error), order) : errorCodeOf(error)
      ctx.log.warn('payment creation at the bank failed', { orderId: order.id, code, outcome })
      // Refused for the signer, the paying account, the agreement or a limit: nothing in the payment is wrong, so no order of the signing ends for it.
      const refusedForGood = outcome === 'refused' && refusesSigningForGood(code)
      if (outcome === 'unknown') await holdOutcomeUnknown(writer, ctx, batch.id, order, code)
      else if (outcome === 'refused' && !refusedForGood) await failOrder(writer, ctx, batch.id, order, code, sanitizedProviderMessage(error))
      else {
        await releasePaymentOrder(writer, ctx, {
          companyId: ctx.companyId,
          orderId: order.id,
          batchId: batch.id,
          providerPaymentId: null,
          providerStatus: null,
          reason: refusedForGood ? code : 'CREATE_NOT_SENT',
          errorCode: code,
        })
      }
      const stopped = await stopSigning(ctx, provider, party, batch, refusedForGood ? code : 'SIGNING_STOPPED', new Set([order.id]))
      const refused = outcome === 'refused' && !refusedForGood ? refusedForPayments([{ id: order.id, code }], stopped) : {}
      return { ok: false, code: createFailure(outcome), details: { provider_code: code, payment_order_id: order.id, ...refused } }
    }
    if (!(await storeProviderPayment(writer, ctx, batch.id, order, created))) {
      ctx.log.error('bank payment created but its id could not be stored', undefined, {
        orderId: order.id,
        batchId: batch.id,
        providerPaymentId: created.providerPaymentId,
      })
      const orphanCancelled = await cancelOrphan(writer, ctx, provider, party, batch.id, order, created)
      const released = orphanCancelled
        ? await releasePaymentOrder(writer, ctx, {
            companyId: ctx.companyId,
            orderId: order.id,
            batchId: batch.id,
            providerPaymentId: null,
            providerStatus: null,
            reason: 'PROVIDER_ID_NOT_STORED',
            errorCode: 'PROVIDER_ID_NOT_STORED',
          })
        : null
      if (released !== 'approved' && released !== 'cancelled') await holdOutcomeUnknown(writer, ctx, batch.id, order, 'PROVIDER_ID_NOT_STORED')
      await stopSigning(ctx, provider, party, batch, 'SIGNING_STOPPED', new Set([order.id]))
      return released === 'approved' || released === 'cancelled'
        ? { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { payment_order_id: order.id } }
        : { ok: false, code: 'PAYMENT_ORDERS_OUTCOME_UNKNOWN', details: { payment_order_id: order.id } }
    }
    order.provider_payment_id = created.providerPaymentId
    order.provider_payment_product = created.product
    order.provider_status = created.providerStatus
    // The bank holds a payment created with this PSU-ID: its status reads,
    // a restart and a cancel send the same one (once per signing), and the
    // unattended reads the IP address the signing was started from.
    if (!psuKept) {
      await rememberBatchPsu({ batchId: batch.id, companyId: ctx.companyId, personalNumber: party.signerPersonalNumber, ipAddress: party.psuIpAddress })
      psuKept = true
    }
  }

  if (batch.signing_target === 'basket') {
    const withBasket = await createBasket(ctx, provider, party, batch, orders)
    if (!withBasket.ok) return withBasket.outcome
    batch = withBasket.batch
  }

  return beginSca(ctx, provider, party, batch, method, ret)
}

/**
 * Told the signing (payment_order_batches.id) the payments were claimed into,
 * before the bank is asked for a payment or a BankID: for a caller that must
 * find that signing again also when the start then fails, or its answer is
 * lost on the way.
 */
type OnClaimed = (batchId: string) => Promise<unknown>

/**
 * What the caller of a restart brings besides the signer. linkOrderIds: the
 * payments of the payment signing link it comes from (order_ids), signed
 * together or not at all, since the link's page shows them all and their total,
 * also when it says that they are signed. Betalningar names none, and signs
 * what is left.
 */
interface RestartCaller {
  onClaimed?: OnClaimed
  linkOrderIds?: readonly string[]
}

/** Whether these are all the payments the signing link asks for; always, for a caller without one. */
function signsWholeLink({ linkOrderIds = [] }: RestartCaller, toSign: ReadonlyArray<Pick<PaymentOrderRow, 'id'>>): boolean {
  return linkOrderIds.every((id) => toSign.some((order) => order.id === id))
}

/** The payments are claimed: a caller that cannot take note of it stops nothing, or they would wait claimed and unsent. */
async function tellClaimed(ctx: OperationContext, onClaimed: OnClaimed | undefined, batchId: string): Promise<void> {
  if (!onClaimed) return
  try {
    await onClaimed(batchId)
  } catch (error) {
    ctx.log.warn('a claimed signing could not be noted by its caller', { batchId, error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * The signing these payments are in, when its BankID is open, it holds exactly
 * these payments and this user started it for the person this press names. The
 * answer to that start may never have reached their screen: pressed again, the
 * same BankID goes on as the poll follows it, and nothing new is started.
 * Whose BankID it is, the number the payments were created with says, not who
 * started it: a signing started on a payment signing link stands on its sender
 * and waits for the firmatecknare. A number that was not kept is taken for
 * another person's. The link knows its own signing (signing-link-signing.ts).
 */
async function ownOpenSigning(ctx: OperationContext, orders: readonly PaymentOrderRow[], signer: SignerInput): Promise<{ batchId: string; holderSigns: boolean } | null> {
  const batchId = orders[0]?.batch_id
  if (signer.lookupOnFile === false || !batchId || orders.some((o) => o.batch_id !== batchId)) return null
  const open = await loadBatch(createServiceClient(), ctx.companyId, batchId)
  if (open?.batch.status !== 'awaiting_signature' || open.batch.signer_user_id !== ctx.userId || open.orders.length !== orders.length) return null
  const party = await buildPartyContext(ctx, orders[0]!, signer, { requireSigner: true })
  if (!party.ok || party.ctx.signerPersonalNumber !== (await storedBatchPsu(batchId))) return null
  return { batchId, holderSigns: party.holderSigns }
}

export async function startPaymentSigning(
  ctx: OperationContext,
  input: { orderIds: string[]; method: SigningMethod; signer: SignerInput; returnOrigin?: string | null; returnPath?: string | null; today?: string; onClaimed?: OnClaimed },
): Promise<OperationOutcome<SigningView>> {
  const ids = [...new Set(input.orderIds)]
  if (ids.length === 0) return { ok: false, code: 'PAYMENT_ORDERS_EMPTY_SELECTION' }
  if (!(await hasPaymentInitiationProviders())) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'no_provider' } }
  const { data: preview, error: previewError } = await ctx.supabase
    .from('payment_orders')
    .select('*')
    .eq('company_id', ctx.companyId)
    .in('id', ids)
  if (previewError) throw previewError
  const previewOrders = (preview ?? []) as PaymentOrderRow[]
  if (previewOrders.length !== ids.length) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  if (previewOrders.some((o) => o.status !== 'approved')) {
    const open = await ownOpenSigning(ctx, previewOrders, input.signer)
    if (!open) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' }
    return sayingWhoSigns(await pollPaymentSigning(ctx, { batchId: open.batchId, signer: input.signer, pickedUp: true }), open)
  }
  if (new Set(previewOrders.map((o) => o.cash_account_id)).size > 1) return { ok: false, code: 'PAYMENT_ORDERS_MIXED_ACCOUNTS' }
  if (new Set(previewOrders.map((o) => o.currency)).size > 1) return { ok: false, code: 'PAYMENT_ORDERS_MIXED_CURRENCY' }
  const pinned = new Set(previewOrders.map(o => o.provider).filter(p => p !== null))
  if (pinned.size > 1) return { ok: false, code: 'PAYMENT_ORDERS_MIXED_ACCOUNTS' }
  const selectedDoor = await openPaymentsDoor(ctx, [...pinned][0])
  if (!selectedDoor.ok) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: selectedDoor.reason } }
  const provider = selectedDoor.provider
  if (previewOrders.some(o => o.provider && o.provider !== provider.id)) return { ok: false, code: 'PAYMENT_ORDERS_MIXED_ACCOUNTS' }
  for (const order of previewOrders.filter(o => o.provider === 'northmill' && (o.purpose === 'supplier_invoice' || o.purpose === 'skattekonto' || o.purpose === 'manual' || o.purpose === 'salary' || o.purpose === 'expense_payout'))) {
    if (!(await nativeInvoiceSourceCurrent(ctx.supabase, ctx.companyId, order))) return { ok: false, code: 'PAYMENT_TRANSFER_REVIEW_REQUIRED' }
  }
  for (const order of previewOrders.filter(o => o.purpose === 'account_transfer')) {
    const reviewed = await revalidateNorthmillOrder(ctx.supabase, ctx.companyId, order, input.today)
    if (!reviewed.ok) {
      const [messageSv, messageEn] = northmillTransferRefusals[reviewed.reason]
      return { ok: false, code: 'VALIDATION_ERROR', messageSv, messageEn, details: { reason: reviewed.reason, payment_order_id: order.id } }
    }
  }
  // A savings withdrawal is submitted at the bank at once, without a BankID of its own to share.
  if (ids.length > 1 && previewOrders.some((o) => o.transfer_snapshot?.from.native_ocr)) {
    return { ok: false, code: 'PAYMENT_SIGNING_BASKET_UNSUPPORTED', details: { max: 1 } }
  }
  // A payment abroad: only for a company the cross-border pilot names, one
  // per BankID (each is created under its own quote, and a bank's basket
  // rules for the product are not known), and with the supplier card whole.
  const abroad = previewOrders.some(isAbroadOrder)
  if (abroad) {
    if (!crossBorderPaymentsAdmitted(ctx.companyId)) return { ok: false, code: 'PAYMENT_ABROAD_UNAVAILABLE' }
    if (previewOrders.length > 1) return { ok: false, code: 'PAYMENT_ABROAD_ONE_AT_A_TIME' }
    const payees = await loadAbroadPayees(ctx.supabase, ctx.companyId, previewOrders)
    if (!payees.ok) return payees.outcome
  }
  // An invoice whose payment the books already hold gets no payment at the
  // bank: the claim below asks only what the invoice itself says.
  const booked = await ordersAlreadyBooked(ctx.supabase, previewOrders)
  if (booked.size > 0) {
    const skipped = previewOrders
      .filter((o) => booked.has(o.id))
      .map((o) => ({ supplier_invoice_id: o.supplier_invoice_id, reason: 'payment_already_booked' }))
    return { ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE', details: { skipped } }
  }
  // A day further ahead than the bank takes is refused while the order is
  // still only approved: the bank would refuse its create, which fails it for
  // good. Nothing moves the day; the order can be signed once it is near enough.
  const today = input.today ?? todayIsoStockholm()
  const tooFarAhead = ordersTooFarAhead(previewOrders, today)
  if (tooFarAhead) return tooFarAhead
  // The month's cap on bank payments, before anything moves or reaches the
  // bank (lib/payments/allowance.ts). Read outside the claim: two signings
  // started at the same moment can pass it by a few payments, accepted.
  const overCap = await bankPaymentsAllowanceRefusal(createServiceClient(), ctx.companyId, ids)
  if (overCap) return overCap
  // Where the owner alone signs a private agreement (party.ts), who signs is
  // settled before anything is written: a typed number that is not the
  // owner's, or an owner that cannot be read, is refused before an order is
  // moved to a bank day. Everywhere else the party follows the move, as before.
  const settled = ownerSignsAccount(paymentAccountContext(previewOrders[0]!.debtor_snapshot.psu_type))
    ? await buildPartyContext(ctx, previewOrders[0]!, input.signer, { requireSigner: true })
    : null
  if (settled && !settled.ok) return settled.outcome
  const reattested = await reattestWithBankDay(ctx, previewOrders, today)
  if (!reattested.ok) return reattested

  const built = settled ?? (await buildPartyContext(ctx, previewOrders[0]!, input.signer, { requireSigner: true }))
  if (!built.ok) return built.outcome

  // Before anything is claimed: how this bank signs (or that it cannot), and
  // a company the provider has not verified (every payment would be refused,
  // TPP_KYC_INVALID). The verification is the company's, so it is asked for
  // in the corporate context only; whether a private-context payment (an
  // enskild firma on the owner's agreement) needs one is the provider's open
  // question, and until it is answered such a
  // payment is tried, and the bank's own TPP_KYC_INVALID is shown if it comes.
  const plan = await planSigning(provider, built.ctx, ids.length, input.method, abroad)
  if (!plan.ok) return plan.outcome
  const method = wayToMake(plan, previewOrders)
  const ret: SigningReturnOrigin | null = input.returnOrigin ? { origin: input.returnOrigin, path: input.returnPath ?? null } : null
  if (method === 'redirect' && !ret) return RETURN_ORIGIN_REQUIRED
  const party = { ...built, ctx: planParty(built.ctx, method) }
  if (verificationRequiredFor(party.ctx.accountContext)) {
    try {
      const verification = await provider.getCompanyVerification(party.ctx)
      // Every provider answer is stored (verification-record.ts), so the
      // worklist and the pages know a company that verified once and pays.
      // Best-effort: a failed write never stands in the way of a signing.
      await recordVerificationCheck(createServiceClient(), ctx.companyId, {
        status: verification.status,
        validUntil: verification.validUntil,
        checkedAt: new Date(),
      }).catch((err: { message?: string }) => ctx.log.warn('payments verification not stored at signing', { err: err?.message ?? 'unknown' }))
      if (verification.status !== 'valid') return { ok: false, code: 'PAYMENT_COMPANY_VERIFICATION_REQUIRED' }
    } catch (error) {
      // Nothing is sent yet: what failed is the read of the verification, not a payment.
      return verificationFailure(error)
    }
  }

  // The claim runs as the service role: only server code may move orders
  // towards a bank, after this route authenticated the person.
  const writer = createServiceClient()
  const { data: claim, error: claimError } = await writer.rpc('claim_payment_orders_for_signing', {
    p_company_id: ctx.companyId,
    p_order_ids: ids,
    p_provider: provider.id,
    p_user_id: ctx.userId,
  })
  if (claimError) throw claimError
  const claimed = claim as { ok: boolean; code?: string; details?: unknown; batch?: PaymentOrderBatchRow; orders?: PaymentOrderRow[] }
  if (!claimed.ok || !claimed.batch || !claimed.orders) {
    return {
      ok: false,
      code: CLAIM_CODES[claimed.code ?? ''] ?? 'PAYMENT_ORDERS_WRONG_STATUS',
      details: { claim_code: claimed.code, claim_details: claimed.details as Record<string, unknown> | undefined },
    }
  }

  await tellClaimed(ctx, input.onClaimed, claimed.batch.id)
  const started = await sendAndSign(ctx, provider, party.ctx, { batch: claimed.batch, orders: claimed.orders }, method, ret)
  if (!started.ok) return withSigningAsItStands(ctx, claimed.batch.id, started, built.holderSigns)
  // The owner's number is never remembered as the acting person's own (party.ts, typedIsOwner).
  if (!built.typedIsOwner) await rememberTypedSigner(ctx, input.signer)
  return sayingWhoSigns(started, built)
}

/**
 * A signing start's or restart's answer, saying that only the holder's BankID
 * completes the signing when the party said so (party.ts, holderSigns): the
 * one fact the screen needs to tell whoever holds it whose BankID the bank
 * waits for.
 */
function sayingWhoSigns(outcome: OperationOutcome<SigningView>, party: { holderSigns: boolean }): OperationOutcome<SigningView> {
  if (!party.holderSigns || !outcome.ok || outcome.dryRun) return outcome
  return { ...outcome, data: { ...outcome.data, account_holder_signs: true } }
}

/**
 * A start refused after its claim moved the payments. An order that did not
 * go back to approved (held with an unknown outcome, refused by the bank, or
 * waiting unsigned at the bank) stays in this signing, and the same start
 * can only be refused for it again, as changed in the meantime (crm#1357).
 * The refusal then carries the signing as it stands (details.signing), so
 * the screen signs it again or says where it stopped instead of offering the
 * same start. A released order leaves the signing: with none left in it, the
 * refusal stays as it was, and the same start may be tried again. When the
 * bank refused one of the payments, the signing names it, and the others that
 * can be signed without it (refusedForPayments).
 */
async function withSigningAsItStands(ctx: OperationContext, batchId: string, refusal: SigningRefusal, holderSigns = false): Promise<SigningRefusal> {
  let loaded
  try {
    loaded = await loadBatch(createServiceClient(), ctx.companyId, batchId)
  } catch (error) {
    ctx.log.warn('refused signing could not be read back', { batchId, error: error instanceof Error ? error.message : String(error) })
    return refusal
  }
  if (!loaded || loaded.orders.length === 0) return refusal
  const { refused_payments, sign_anew, ...details } = refusal.details ?? {}
  const refused = refused_payments ? ({ refused_payments, sign_anew } as ReturnType<typeof refusedForPayments>) : {}
  const left = { ...view(loaded.batch, loaded.orders, null, typeof details.provider_code === 'string' ? details.provider_code : null), ...refused }
  // The signing it left is signed again from the same screen: it keeps who signs (sayingWhoSigns).
  return { ...refusal, details: { ...details, signing: holderSigns ? { ...left, account_holder_signs: true } : left } }
}

/**
 * A signing started again and refused for good, or for one of its payments,
 * is over, as after a first start: the refusal carries what the bank still
 * holds of it, if anything, so the screen never says that all of it waits to
 * be signed again.
 */
async function refusedAgain(ctx: OperationContext, batchId: string, outcome: OperationOutcome<SigningView>): Promise<OperationOutcome<SigningView>> {
  if (outcome.ok) return outcome
  const { provider_code: code, refused_payments: refused } = outcome.details ?? {}
  return refused || refusesSigningForGood(String(code)) ? withSigningAsItStands(ctx, batchId, outcome) : outcome
}

/**
 * A number the person typed is remembered once the bank accepted a signing
 * start with it, so their next payment in this company asks for nothing. Best effort: a failed
 * write costs one more typing, never the signing. Never on the payment
 * signing link (lookupOnFile false): the number is the firmatecknare's, and
 * the context's user is the sender.
 */
async function rememberTypedSigner(ctx: OperationContext, signer: SignerInput): Promise<void> {
  if (signer.lookupOnFile === false) return
  const typed = normalizeSignerPersonalNumber(signer.personalNumber)
  if (!typed) return
  try {
    await rememberSignerPersonalNumber(ctx.userId, ctx.companyId, typed)
  } catch (error) {
    ctx.log.warn('could not remember the signer', { error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Start BankID again. Each payment still waiting is read at the bank first:
 * one the bank reports cancelled lets its order go (a status read showing
 * the cancel confirms it) or ends it (endsWithItsPayment), one the bank moved
 * on (signed, executed, refused) moves its order on, and one whose invoice no
 * longer needs paying is cancelled at the bank; a status that cannot be read
 * stops the restart.
 * What still waits is signed through rebatch_payment_orders_for_signing,
 * which re-checks every invoice under lock: the same signing when nothing
 * dropped out, otherwise a new one over the same payments, never new ones.
 * For a payment signing link nothing is signed when one dropped out.
 */
export async function restartPaymentSigning(
  ctx: OperationContext,
  input: { batchId: string; method: SigningMethod; signer: SignerInput; returnOrigin?: string | null; returnPath?: string | null } & RestartCaller,
): Promise<OperationOutcome<SigningView>> {
  if (!(await hasPaymentInitiationProviders())) return { ok: false, code: 'PAYMENTS_UNAVAILABLE' }
  const writer = createServiceClient()
  const loaded = await loadBatch(writer, ctx.companyId, input.batchId)
  if (!loaded) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  const provider = await getRecordedPaymentProvider(loaded.batch)
  if (!provider) return { ok: false, code: 'PAYMENTS_UNAVAILABLE' }
  const { batch, orders } = loaded
  if (batch.status !== 'created' && batch.status !== 'failed') return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  // A create of this signing has not ended: nothing is signed until it has.
  if (orders.some(isCreateUnfinished)) return { ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS' }
  // Nor while the start that made its payments may still be making their
  // basket: signed again now, they would move to a signing of their own while
  // that start goes on with them, or cancels them.
  if (batch.status === 'created' && batch.signing_target === 'basket' && !batch.provider_batch_id && (await startMayBeOpen(writer, batch))) {
    return { ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS' }
  }
  const waiting = orders.filter(isWaiting)
  if (waiting.length === 0) return { ok: false, code: 'PAYMENT_SIGNING_NOTHING_TO_SIGN' }
  // A page that still offers a signing the bank takes no more BankID for gets
  // the same answer again; the bank is asked nothing, above all no new basket
  // over the payments.
  if (batch.status === 'failed' && (await signingErrors(writer, batch)).some((e) => e.detail?.code === SIGNING_NOT_REPEATABLE)) {
    return withSigningAsItStands(ctx, batch.id, { ok: false, code: SIGNING_NOT_REPEATABLE })
  }
  // The month's cap, before the bank is asked anything. The payments of this
  // signing are counted once (they reached the bank this month already), so
  // signing what waits at the bank is refused only when the month is already
  // past the cap (an allowance lowered, or two signings that raced). Payments
  // created in an earlier month count as this month's.
  const overCap = await bankPaymentsAllowanceRefusal(writer, ctx.companyId, waiting.map((o) => o.id))
  if (overCap) return overCap

  // The payments exist at the bank: the PSU-ID they were created with leads.
  const built = await buildPartyContext(ctx, waiting[0]!, input.signer, { requireSigner: true, batchId: batch.id })
  if (!built.ok) return built.outcome
  // The plan first: the bank's own page needs the origin to come back to
  // before anything is read or moved, also when that page is only for payments
  // that must be made anew below (wayToMake).
  const abroad = waiting.some(isAbroadOrder)
  let plan = await planSigning(provider, built.ctx, waiting.length, wayToSignAgain(batch, input.method), abroad)
  if (!plan.ok) return refusedAgain(ctx, batch.id, plan.outcome)
  const ret: SigningReturnOrigin | null = input.returnOrigin ? { origin: input.returnOrigin, path: input.returnPath ?? null } : null
  if (wayToMake(plan, waiting) === 'redirect' && !ret) return RETURN_ORIGIN_REQUIRED
  const party = { ...built, ctx: planParty(built.ctx, plan.method) }
  // A payment abroad whose quote is past its hour cannot be signed as it is:
  // it is cancelled at the bank and created again under a new quote, as after
  // an expired signing.
  if (waiting.some((order) => abroadQuoteLapsed(order, Date.now()))) {
    await recordSignedAgain(ctx, writer, batch.id, waiting)
    return sayingWhoSigns(await recreateAfterExpiredSigning(ctx, provider, party.ctx, batch, wayToMake(plan, waiting), ret, { ok: false, code: 'PAYMENT_ABROAD_QUOTE_EXPIRED' }, input), built)
  }

  const unpayable = await unpayableOrders(writer, waiting)
  for (const order of waiting) {
    let state
    try {
      state = await provider.getPaymentState(party.ctx, order.provider_payment_id as string, order.provider_payment_product ?? 'domestic')
    } catch (error) {
      // Not knowing where a payment stands holds the whole signing.
      return refusedAgain(ctx, batch.id, { ok: false, code: readFailure(error), details: { provider_code: errorCodeOf(error), payment_order_id: order.id } })
    }
    if (state.status === 'cancelled' && !(await endsWithItsPayment(writer, order, state))) {
      await releasePaymentOrder(writer, ctx, {
        companyId: ctx.companyId,
        orderId: order.id,
        batchId: batch.id,
        providerPaymentId: order.provider_payment_id,
        providerStatus: state.providerStatus,
        reason: 'BANK_REPORTS_CANCELLED',
      })
    } else if (state.status !== 'submitted' && state.status !== 'awaiting_signature') {
      await followPayment(writer, ctx, order, state)
    } else if (unpayable.has(order.id)) {
      await cancelForClosedInvoice(writer, ctx, provider, party.ctx, order)
    }
  }

  const still = ((await loadBatch(writer, ctx.companyId, batch.id))?.orders ?? []).filter(isWaiting)
  if (still.length === 0) return { ok: false, code: 'PAYMENT_SIGNING_NOTHING_TO_SIGN' }
  if (!signsWholeLink(input, still)) return { ok: false, code: 'PAYMENT_SIGNING_LINK_ORDERS_CHANGED' }
  if (still.length !== waiting.length) {
    // Fewer payments than planned for: the basket rules are checked again for what is left.
    plan = await planSigning(provider, party.ctx, still.length, plan.method, abroad)
    if (!plan.ok) return refusedAgain(ctx, batch.id, plan.outcome)
  }
  const { data: rebatch, error } = await writer.rpc('rebatch_payment_orders_for_signing', {
    p_company_id: ctx.companyId,
    p_batch_id: batch.id,
    p_user_id: ctx.userId,
  })
  if (error) throw error
  const moved = rebatch as { ok: boolean; same?: boolean; code?: string; details?: unknown; batch?: PaymentOrderBatchRow; orders?: PaymentOrderRow[] }
  if (!moved.ok || !moved.batch || !moved.orders) {
    return {
      ok: false,
      code: REBATCH_CODES[moved.code ?? ''] ?? 'PAYMENT_SIGNING_NOT_ACTIVE',
      details: { rebatch_code: moved.code, rebatch_details: moved.details as Record<string, unknown> | undefined },
    }
  }
  let next = moved.batch
  if (moved.same) await recordSignedAgain(ctx, writer, next.id, moved.orders)
  // The payments keep the PSU-ID they were created with, and the signing the
  // IP address of the person restarting it, a new signing or the same one: a
  // signing started before the address was kept has none, and the status
  // sync's reads at SEB and Länsförsäkringar are refused without one.
  if (built.storedPsu) {
    await rememberBatchPsu({ batchId: next.id, companyId: ctx.companyId, personalNumber: party.ctx.signerPersonalNumber, ipAddress: party.ctx.psuIpAddress })
  }
  // One was let go between those reads and the move: nothing is signed then
  // either, and the ones that moved wait to be signed again in Betalningar.
  if (!signsWholeLink(input, moved.orders)) return { ok: false, code: 'PAYMENT_SIGNING_LINK_ORDERS_CHANGED' }
  await tellClaimed(ctx, input.onClaimed, next.id)
  if (!moved.same && next.signing_target === 'basket') {
    const withBasket = await createBasket(ctx, provider, party.ctx, next, moved.orders)
    if (!withBasket.ok) return refusedAgain(ctx, next.id, withBasket.outcome)
    next = withBasket.batch
  }
  const started = await beginSca(ctx, provider, party.ctx, next, plan.method, ret)
  if (started.ok) return sayingWhoSigns(started, built)
  // The payments had an authorisation before (this signing started once) and
  // the bank refuses to start another on them: they are recreated.
  if (batch.provider_authorisation_id && isStaleAuthorisationRefusal(started)) {
    return sayingWhoSigns(await recreateAfterExpiredSigning(ctx, provider, party.ctx, next, wayToMake(plan, moved.orders), ret, started, input), built)
  }
  if (started.details?.authorisation_exists !== true) return refusedAgain(ctx, next.id, started)
  // It refuses for one that is not made anew that way. While the start that
  // made it may still be under way, or its BankID open, it is waited out.
  const underWay: SigningRefusal = { ...started, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS' }
  if (await startMayBeOpen(writer, batch)) return underWay
  // Of an older signing, that start may be another press's from a moment ago:
  // the signing goes on with what it led to.
  const answered = await afterOtherStarts(writer, next)
  if (answered.status !== 'created') return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  if (await startMayBeOpen(writer, { ...answered, created_at: batch.created_at })) return underWay
  return endUnrepeatableSigning(ctx, next, started)
}

/**
 * In the history of each payment: a person signs it again in the signing it is
 * in. Of one put in a new signing the database says so itself
 * (rebatch_payment_orders_for_signing). Written before the bank is asked
 * anything more: a cancel asked for earlier no longer stands, one asked for
 * from here on does (JOINS_SIGNING).
 */
async function recordSignedAgain(ctx: OperationContext, writer: SupabaseClient, batchId: string, orders: readonly PaymentOrderRow[]): Promise<void> {
  await logPaymentOrderEvents(
    writer,
    orders.map((order) => ({ company_id: ctx.companyId, payment_order_id: order.id, batch_id: batchId, event_type: 'rebatched' as const, actor_user_id: ctx.userId, detail: { same_signing: true } })),
    ctx.log,
  )
}

/**
 * The signing once any other start of it has been answered. The bank refuses
 * a second start as soon as it works on the first, whose answer, and with it
 * the BankID here, comes a moment later: it is given time to arrive.
 */
async function afterOtherStarts(writer: SupabaseClient, batch: PaymentOrderBatchRow): Promise<PaymentOrderBatchRow> {
  for (let second = 0; ; second += 1) {
    const { data, error } = await writer.from('payment_order_batches').select('*').eq('id', batch.id).eq('company_id', batch.company_id).maybeSingle()
    // Not knowing ends nothing: the next press looks again.
    if (error) throw error
    const row = (data as PaymentOrderBatchRow | null) ?? batch
    if (row.status !== 'created' || second === START_ANSWER_S) return row
    await sleep(1000)
  }
}

/** The error events of a signing's history, newest first. */
async function signingErrors(writer: SupabaseClient, batch: PaymentOrderBatchRow): Promise<Array<{ occurred_at: string; detail: { code?: unknown; stage?: unknown } | null }>> {
  const { data, error } = await writer
    .from('payment_order_events')
    .select('occurred_at, detail')
    .eq('company_id', batch.company_id)
    .eq('batch_id', batch.id)
    .eq('event_type', 'error')
    .order('occurred_at', { ascending: false })
    .limit(200)
  if (error) throw error
  return (data ?? []) as Array<{ occurred_at: string; detail: { code?: unknown; stage?: unknown } | null }>
}

/**
 * Whether a BankID start of this signing may still be under way, or its
 * BankID open: the signing was claimed, or a start whose answer was lost
 * began (signing_started_at), less than START_MAY_BE_OPEN_MS ago, and the
 * bank has refused no start of it since.
 */
async function startMayBeOpen(writer: SupabaseClient, batch: PaymentOrderBatchRow): Promise<boolean> {
  const began = Math.max(Date.parse(batch.created_at), batch.signing_started_at ? Date.parse(batch.signing_started_at) : 0)
  if (Date.now() - began >= START_MAY_BE_OPEN_MS) return false
  return !(await signingErrors(writer, batch)).some((e) => e.detail?.stage === START_REFUSED_STAGE && Date.parse(e.occurred_at) >= began)
}

/**
 * The bank already has an authorisation of the signing's payments and starts
 * no other, and they are not recreated: no id of it was ever held here (the
 * start that made it failed at the bank, or its answer was lost). Every
 * start of this signing is refused the same way from now on, so it ends as a
 * stopped one: it is not offered to be signed again (isSignableAgain), and
 * Betalningar asks the person to cancel its payments and pay again
 * (isKeptInStoppedSigning). Nothing is asked of the bank: the payments stay
 * there until it ends them (followPayment, release.ts) or a person cancels
 * them. A signing another request moved on meanwhile (its BankID is open) is
 * left alone: this start has nothing left to start.
 */
async function endUnrepeatableSigning(ctx: OperationContext, batch: PaymentOrderBatchRow, refusal: SigningRefusal): Promise<SigningRefusal> {
  const writer = createServiceClient()
  const { data: ended, error } = await writer
    .from('payment_order_batches')
    .update({ status: 'failed' })
    .eq('id', batch.id)
    .eq('company_id', ctx.companyId)
    .eq('status', 'created')
    .select('id')
  // Not ended, it is offered once more and ends then; what the person is told holds either way.
  if (error) ctx.log.error('a signing the bank takes no BankID on could not be ended', error, { batchId: batch.id })
  else if ((ended ?? []).length === 0) return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  await logPaymentOrderEvents(writer, [
    { company_id: ctx.companyId, batch_id: batch.id, event_type: 'error', actor_user_id: ctx.userId, detail: { code: SIGNING_NOT_REPEATABLE, stage: 'restart', provider_code: refusal.details?.provider_code ?? null } },
  ], ctx.log)
  return withSigningAsItStands(ctx, batch.id, { ...refusal, code: SIGNING_NOT_REPEATABLE })
}

/**
 * A signing start the bank refused outright (FORMAT_ERROR, or any 400) on
 * payments that already had an authorisation: Open Payments does not start a
 * second authorisation on a payment whose first one expired or was cancelled.
 * Not a retryable failure, not one signing can never fix (those cancelled the
 * payments already), not an unknown outcome.
 */
function isStaleAuthorisationRefusal(outcome: OperationOutcome<SigningView>): boolean {
  if (outcome.ok) return false
  const details = outcome.details ?? {}
  if (details.signing_start_refused !== true) return false
  const code = typeof details.provider_code === 'string' ? details.provider_code : ''
  return code === 'FORMAT_ERROR' || details.http_status === 400
}

/**
 * Sign again after the bank let a BankID expire: a new authorisation on the
 * same payment is refused, so each payment still waiting is cancelled at the
 * bank and its order released (a confirmed cancel only, as everywhere), the
 * released orders are claimed again under a new signing, and new payments
 * are created for them under new idempotency keys (createAttempts) and
 * signed. An order whose payment the bank has not ended stays in the signing
 * (StoppedSigning, kept): it may be signed there. Nothing is then recreated,
 * and the person sees the refusal, which says to cancel the payment and pay
 * again (SIGNING_NOT_REPEATABLE).
 * The recreate is on the record: one event per order in the new signing,
 * naming the previous signing and payment. The party is the expired signing's;
 * the new payments are made for the way they go (method, wayToMake).
 */
async function recreateAfterExpiredSigning(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  expired: PaymentOrderBatchRow,
  method: SigningMethod,
  ret: SigningReturnOrigin | null,
  refusal: SigningRefusal,
  caller: RestartCaller,
): Promise<OperationOutcome<SigningView>> {
  const providerCode = refusal.details?.provider_code
  ctx.log.warn('bank refused a new authorisation on signed-before payments; recreating them', { batchId: expired.id, code: providerCode })
  const stopped = await stopSigning(ctx, provider, party, expired, 'SIGNING_EXPIRED')
  if (stopped.kept.length > 0 || stopped.released.length === 0) {
    // The bank may still have one of them signed: nothing new is made.
    // The signing is over, so the answer carries it: the screen says so instead of offering it again.
    const code = stopped.kept.length > 0 && isStaleAuthorisationRefusal(refusal) ? SIGNING_NOT_REPEATABLE : refusal.code
    return withSigningAsItStands(ctx, expired.id, { ...refusal, code, details: { ...(refusal.details ?? {}), held_for_person: stopped.kept, recreated: false } })
  }
  // One of them was let go for good (its invoice is paid): the others are back to approved, at no bank.
  if (!signsWholeLink(caller, stopped.released.map((r) => r.order))) return { ok: false, code: 'PAYMENT_SIGNING_LINK_ORDERS_CHANGED' }

  const writer = createServiceClient()
  const { data: claim, error: claimError } = await writer.rpc('claim_payment_orders_for_signing', {
    p_company_id: ctx.companyId,
    p_order_ids: stopped.released.map((r) => r.order.id),
    p_provider: provider.id,
    p_user_id: ctx.userId,
  })
  if (claimError) throw claimError
  const claimed = claim as { ok: boolean; code?: string; details?: unknown; batch?: PaymentOrderBatchRow; orders?: PaymentOrderRow[] }
  if (!claimed.ok || !claimed.batch || !claimed.orders) {
    return {
      ok: false,
      code: CLAIM_CODES[claimed.code ?? ''] ?? 'PAYMENT_ORDERS_WRONG_STATUS',
      details: { claim_code: claimed.code, claim_details: claimed.details as Record<string, unknown> | undefined, recreated: false },
    }
  }
  await tellClaimed(ctx, caller.onClaimed, claimed.batch.id)
  const previous = new Map(stopped.released.map((r) => [r.order.id, r.providerPaymentId]))
  await logPaymentOrderEvents(
    writer,
    claimed.orders.map((order) => ({
      company_id: ctx.companyId,
      payment_order_id: order.id,
      batch_id: claimed.batch!.id,
      event_type: 'recreated_after_expired_signing' as const,
      from_status: 'approved',
      to_status: 'submitted',
      actor_user_id: ctx.userId,
      detail: { previous_batch_id: expired.id, previous_provider_payment_id: previous.get(order.id) ?? null, provider_code: providerCode ?? null },
    })),
    ctx.log,
  )
  return refusedAgain(ctx, claimed.batch.id, await sendAndSign(ctx, provider, planParty(party, method), { batch: claimed.batch, orders: claimed.orders }, method, ret))
}

/**
 * The second signature at a bank that takes it through the API
 * (second-signature.ts): the first BankID left the payments waiting for
 * another signatory, who signs the same basket (or payment) through a new
 * authorisation under their own PSU-ID. Each payment is read at the bank
 * first (signed in the online bank meanwhile, or refused); BankID starts only
 * while one still waits. The batch stays awaiting_second_signer and its
 * current-signing columns name this attempt (secondSignatureOpen), so the
 * poll follows it. Nothing is created or cancelled here, and a refusal leaves
 * the payments where they were: the first signature stands, and this or
 * another signatory signs again.
 */
export async function startSecondSignature(
  ctx: OperationContext,
  input: { batchId: string; method: SigningMethod; signer: SignerInput; returnOrigin?: string | null; returnPath?: string | null },
): Promise<OperationOutcome<SigningView>> {
  if (!(await hasPaymentInitiationProviders())) return { ok: false, code: 'PAYMENTS_UNAVAILABLE' }
  const writer = createServiceClient()
  const loaded = await loadBatch(writer, ctx.companyId, input.batchId)
  if (!loaded) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  const provider = await getRecordedPaymentProvider(loaded.batch)
  if (!provider) return { ok: false, code: 'PAYMENTS_UNAVAILABLE' }
  const { batch } = loaded
  if (batch.status !== 'awaiting_second_signer') return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  const waiting = loaded.orders.filter(awaitsSecondSigner)
  if (waiting.length === 0) return { ok: false, code: 'PAYMENT_SIGNING_NOTHING_TO_SIGN' }
  const waitingIds = waiting.map((o) => o.id)
  if (!secondSignatureHere(waitingIds, await secondSignatureViaApi(writer, ctx.companyId, waitingIds))) {
    return { ok: false, code: 'PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK' }
  }

  // The other signatory signs with their own number, typed or on file; the
  // payments' own calls keep the PSU-ID they were created with.
  const signing = await buildPartyContext(ctx, waiting[0]!, input.signer, { requireSigner: true, otherSignatory: true })
  if (!signing.ok) return signing.outcome
  const owner = await buildPartyContext(ctx, waiting[0]!, input.signer, { batchId: batch.id, otherSignatory: true })
  if (!owner.ok) return owner.outcome
  // That kept number names the first signatory, and the bank waits for another
  // (both are 12 digits: every source goes through normalizeSignerPersonalNumber).
  if (owner.storedPsu && owner.ctx.signerPersonalNumber === signing.ctx.signerPersonalNumber) {
    return { ok: false, code: 'PAYMENT_SECOND_SIGNER_SAME_PERSON' }
  }
  // The way the first signature was given.
  const plan = await planSigning(provider, signing.ctx, batch.order_count, wayToSignAgain(batch, input.method))
  if (!plan.ok) return plan.outcome
  const ret: SigningReturnOrigin | null = input.returnOrigin ? { origin: input.returnOrigin, path: input.returnPath ?? null } : null
  if (plan.method === 'redirect' && !ret) return RETURN_ORIGIN_REQUIRED

  // Where each payment stands now.
  for (const order of waiting) {
    try {
      const state = await provider.getPaymentState(owner.ctx, order.provider_payment_id as string, order.provider_payment_product ?? 'domestic')
      await applyProviderState(writer, order, state, ctx.userId, ctx.log)
    } catch (error) {
      // Not knowing where a payment stands holds the signature.
      return { ok: false, code: readFailure(error), details: { provider_code: errorCodeOf(error), payment_order_id: order.id } }
    }
  }
  const current = (await loadBatch(writer, ctx.companyId, batch.id)) ?? loaded
  if (!current.orders.some(awaitsSecondSigner)) {
    // Signed in the online bank meanwhile, or refused: the signing is over.
    const statuses = current.orders.filter((o) => o.provider_payment_id).map((o) => o.status)
    return { ok: true, data: await endSecondSignature(writer, ctx, current, statuses, null) }
  }
  // One look right before BankID, as at a first signing (beginSca).
  // Signed, the bank pays an invoice that was paid or credited since the first
  // signature once more, and no payment can be left out of the signing here:
  // the person cancels it, or undoes what closed the invoice.
  const unpayable = await unpayableOrders(writer, current.orders.filter(awaitsSecondSigner))
  if (unpayable.size > 0) return { ok: false, code: 'PAYMENT_SECOND_SIGNATURE_INVOICE_CLOSED', details: { orders: [...unpayable] } }
  const target = signingTargetOf(current.batch, current.orders)
  if (!target) return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }

  let started
  try {
    started = await provider.startSigning(planParty(signing.ctx, plan.method), target, plan.method, signingRedirect(plan.method, ret, batch.id))
  } catch (error) {
    const code = errorCodeOf(error)
    ctx.log.warn('second signature did not start', { batchId: batch.id, code })
    if (error instanceof PaymentProviderError && error.outcomeUnknown) {
      // A BankID request may already be on the signatory's phone; the status sync reads what the bank decides.
      return { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { provider_code: code, outcome_unknown: true } }
    }
    const answer = code === 'SCA_REDIRECT_UNSUPPORTED' ? 'PAYMENT_SIGNING_REDIRECT_UNSUPPORTED' : readFailure(error)
    return { ok: false, code: answer, details: { provider_code: code, http_status: httpStatusOf(error) } }
  }

  // This attempt is the signing's current one; a start that raced it wins or loses as a whole.
  let claimSigning = writer
    .from('payment_order_batches')
    .update({
      provider_authorisation_id: started.providerAuthorisationId,
      signing_method: started.method,
      signer_user_id: ctx.userId,
      signing_started_at: new Date().toISOString(),
    })
    .eq('id', batch.id)
    .eq('company_id', ctx.companyId)
    .eq('status', 'awaiting_second_signer')
  claimSigning = current.batch.provider_authorisation_id
    ? claimSigning.eq('provider_authorisation_id', current.batch.provider_authorisation_id)
    : claimSigning.is('provider_authorisation_id', null)
  const { data: updated } = await claimSigning.select('*').maybeSingle()
  if (!updated) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' }
  await logPaymentOrderEvents(writer, [
    { company_id: ctx.companyId, batch_id: batch.id, event_type: 'signing_started', actor_user_id: ctx.userId, detail: { method: started.method, second_signature: true } },
  ], ctx.log)
  return { ok: true, data: secondSignatureView(updated as PaymentOrderBatchRow, current.orders, started.challenge, started.step) }
}

/**
 * What a poll has to show. The bank's own page is linked once, by the start,
 * under a state of its own; a poll never carries that link, so a redirect
 * challenge without one is no challenge: the screen keeps the link it has.
 * Answered as it came, the first poll a second after the start replaced the
 * link with nothing, and the person was left waiting for a bank they could
 * not reach (crm#1282). A press that picks an open signing up has no link to
 * keep: it gets the challenge as it came, so its screen waits for the bank's
 * page instead of asking for the BankID app.
 */
function polledChallenge(challenge: SigningChallenge | null, pickedUp = false): SigningChallenge | null {
  return !pickedUp && challenge?.approach === 'redirect' && !challenge.redirectUrl ? null : challenge
}

/** pickedUp: the answer to a press that found this signing open, not to a screen that already shows it. */
export async function pollPaymentSigning(
  ctx: OperationContext,
  input: { batchId: string; signer: SignerInput; pickedUp?: boolean },
): Promise<OperationOutcome<SigningView>> {
  const outcome = await pollSigningAsItStands(ctx, input)
  return outcome.ok && !outcome.dryRun ? { ...outcome, data: await withSecondSignature(ctx, outcome.data) } : outcome
}

async function pollSigningAsItStands(
  ctx: OperationContext,
  input: { batchId: string; signer: SignerInput; pickedUp?: boolean },
): Promise<OperationOutcome<SigningView>> {
  if (!(await hasPaymentInitiationProviders())) return { ok: false, code: 'PAYMENTS_UNAVAILABLE' }
  const writer = createServiceClient()
  const loaded = await loadBatch(writer, ctx.companyId, input.batchId)
  if (!loaded) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  const provider = await getRecordedPaymentProvider(loaded.batch)
  if (!provider) return { ok: false, code: 'PAYMENTS_UNAVAILABLE' }
  const { batch, orders } = loaded
  // The QR code and the autostart token belong to the person signing; anyone
  // else sees where the signing stands, and does not drive it.
  if (batch.signer_user_id && batch.signer_user_id !== ctx.userId) {
    return { ok: true, data: view(batch, orders, null, null) }
  }
  if (secondSignatureOpen(batch)) return pollSecondSignature(ctx, provider, writer, loaded, input.signer)
  if (batch.status !== 'awaiting_signature' || !batch.provider_authorisation_id) {
    if (batch.status === 'failed') return followStoppedSigning(ctx, provider, writer, { batch, orders }, input.signer)
    const confirming = confirmingAtBank(batch, orders)
    if (confirming.length === 0) return { ok: true, data: view(batch, orders, null, null) }
    return followBankConfirmation(ctx, provider, writer, { batch, orders }, confirming, input.signer)
  }
  const target = signingTargetOf(batch, orders)
  if (!target) return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  const party = await buildPartyContext(ctx, orders[0]!, input.signer, { batchId: batch.id })
  if (!party.ok) return party.outcome

  let progress
  try {
    progress = await provider.pollSigning(party.ctx, target, batch.provider_authorisation_id, batch.signing_method ?? 'qr')
  } catch (error) {
    return { ok: false, code: readFailure(error), details: { provider_code: errorCodeOf(error) } }
  }
  if (progress.state === 'pending') {
    // A press that picks the signing up gets the look a start takes right
    // before BankID (beginSca): an invoice may have been paid another way since.
    const unpayable = input.pickedUp ? await unpayableOrders(writer, orders) : new Set<string>()
    if (unpayable.size > 0) return { ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE', details: { orders: [...unpayable] } }
    // BankID is shown only while every payment of the signing waits for it: a
    // start stores it a moment before its orders follow, and ends the signing
    // when one of them has left (beginSca). One cancelled or let go since may
    // still be in what the bank signs; the BankID runs out, and what is left
    // is signed anew. The bank's page without its link can sign nothing.
    const complete = orders.filter((o) => o.status === 'awaiting_signature').length === batch.order_count
    const challenge = polledChallenge(progress.challenge, input.pickedUp)
    const linkless = challenge?.approach === 'redirect' && !challenge.redirectUrl
    return { ok: true, data: view(batch, orders, complete || linkless ? challenge : null, null, progress.step) }
  }

  if (progress.state === 'failed') {
    // Nobody signed: the payments are cancelled at the bank and the orders let
    // go (endFailedSigning). Left at the bank they would read as in payment
    // and count as sent, and Open Payments takes no second BankID on them
    // anyway (recreateAfterExpiredSigning).
    const code = progress.failureCode ?? 'SCA_FAILED'
    const actor = { companyId: ctx.companyId, userId: ctx.userId, log: ctx.log }
    const signingIds = { batchId: batch.id, authorisationId: batch.provider_authorisation_id }
    const stopped = await endFailedSigning(writer, actor, provider, party.ctx, signingIds, orders, { reason: code, detail: { code, stage: 'signing' }, providerCode: progress.failureCode })
    const after = await readBack(writer, ctx, batch.id)
    return {
      ok: true,
      data: unsignedView(after?.batch ?? batch, after?.orders ?? orders, {
        code: stopped?.code ?? code,
        released: stopped?.released.map(({ order }) => order) ?? [],
        cancelled: orders.filter((o) => stopped?.cancelled.includes(o.id)),
        refused: stopped?.refused ?? [],
        keeps: (stopped?.kept.length ?? 0) > 0,
        at: Date.now(),
      }),
    }
  }

  // Finalised. The signing, not the payment status, says it succeeded; now
  // read where each payment stands (a second signer, accepted, executed).
  const statuses: string[] = []
  for (const order of orders) {
    if (!order.provider_payment_id) continue
    try {
      const state = await provider.getPaymentState(party.ctx, order.provider_payment_id, order.provider_payment_product ?? 'domestic')
      statuses.push(await applyProviderState(writer, order, state, ctx.userId, ctx.log))
    } catch (error) {
      ctx.log.warn('payment status after signing could not be read', { orderId: order.id, code: errorCodeOf(error) })
      statuses.push(order.status)
    }
  }
  await writer
    .from('payment_order_batches')
    .update({ status: finishedSigningStatus(statuses), signed_at: new Date().toISOString() })
    .eq('id', batch.id)
    .eq('company_id', ctx.companyId)
    .eq('status', 'awaiting_signature')
    .eq('provider_authorisation_id', batch.provider_authorisation_id)
  const after = await readBack(writer, ctx, batch.id)
  const finished = after?.batch ?? batch
  const current = after?.orders ?? orders
  // A payment the bank still answers RCVD for is signed all the same: the
  // poll keeps reading it for a while (followBankConfirmation).
  return { ok: true, data: view(finished, current, null, null, null, confirmingAtBank(finished, current).length > 0) }
}

/**
 * The poll of a second signature (secondSignatureOpen). The authorisation is
 * the other signatory's, asked with the number typed for it and no other: the
 * one on file is whoever is logged in, often the first signatory, and asked
 * with it the bank can call the signature failed. Once it finalised, each
 * payment that waited is read with the PSU-ID it was created with and the
 * signing ends where they stand (finishedSigningStatus: still waiting while
 * the bank wants yet another signatory). Pending reads as a signing in
 * progress. A failed one leaves everything where it was, the first signature
 * included: this or another signatory signs again.
 */
async function pollSecondSignature(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  writer: SupabaseClient,
  loaded: { batch: PaymentOrderBatchRow; orders: PaymentOrderRow[] },
  signer: SignerInput,
): Promise<OperationOutcome<SigningView>> {
  const { batch, orders } = loaded
  const authorisationId = batch.provider_authorisation_id as string
  const target = signingTargetOf(batch, orders)
  if (!target) return { ok: false, code: 'PAYMENT_SIGNING_NOT_ACTIVE' }
  if (!signer.personalNumber) return { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' }
  const signing = await buildPartyContext(ctx, orders[0]!, signer, { otherSignatory: true })
  if (!signing.ok) return signing.outcome

  let progress
  try {
    progress = await provider.pollSigning(signing.ctx, target, authorisationId, batch.signing_method ?? 'qr')
  } catch (error) {
    return { ok: false, code: readFailure(error), details: { provider_code: errorCodeOf(error) } }
  }
  if (progress.state === 'pending') return { ok: true, data: secondSignatureView(batch, orders, polledChallenge(progress.challenge), progress.step) }
  if (progress.state === 'failed') {
    const code = progress.failureCode ?? 'SCA_FAILED'
    // The attempt is over and the bank is not asked about it again. Only this attempt, never a newer one.
    const { data: closed } = await writer
      .from('payment_order_batches')
      .update({ signing_started_at: null })
      .eq('id', batch.id)
      .eq('company_id', ctx.companyId)
      .eq('status', 'awaiting_second_signer')
      .eq('provider_authorisation_id', authorisationId)
      .select('id')
    if ((closed ?? []).length === 1) {
      await logPaymentOrderEvents(writer, [
        { company_id: ctx.companyId, batch_id: batch.id, event_type: 'error', actor_user_id: ctx.userId, detail: { code, stage: 'second_signature' } },
      ], ctx.log)
    }
    return { ok: true, data: view(batch, orders, null, code) }
  }

  const owner = await buildPartyContext(ctx, orders[0]!, signer, { batchId: batch.id, otherSignatory: true })
  if (!owner.ok) return owner.outcome
  const statuses: string[] = []
  for (const order of orders) {
    if (!order.provider_payment_id) continue
    if (!awaitsSecondSigner(order)) {
      statuses.push(order.status)
      continue
    }
    try {
      const state = await provider.getPaymentState(owner.ctx, order.provider_payment_id, order.provider_payment_product ?? 'domestic')
      statuses.push(await applyProviderState(writer, order, state, ctx.userId, ctx.log))
    } catch (error) {
      ctx.log.warn('payment status after the second signature could not be read', { orderId: order.id, code: errorCodeOf(error) })
      statuses.push(order.status)
    }
  }
  return { ok: true, data: await endSecondSignature(writer, ctx, loaded, statuses, authorisationId) }
}

/**
 * A signing that waited for another signatory, ended where its payments stand
 * (finishedSigningStatus: still waiting while the bank wants yet another), and
 * read back for the screen. With an authorisation, only while that is still
 * the signing's current one.
 */
async function endSecondSignature(
  writer: SupabaseClient,
  ctx: OperationContext,
  loaded: { batch: PaymentOrderBatchRow; orders: PaymentOrderRow[] },
  statuses: readonly string[],
  authorisationId: string | null,
): Promise<SigningView> {
  let end = writer
    .from('payment_order_batches')
    .update({ status: finishedSigningStatus(statuses), signed_at: new Date().toISOString() })
    .eq('id', loaded.batch.id)
    .eq('company_id', ctx.companyId)
    .eq('status', 'awaiting_second_signer')
  if (authorisationId) end = end.eq('provider_authorisation_id', authorisationId)
  const { error } = await end
  // The read back below shows where the batch really stands; the status sync reads the payments again.
  if (error) ctx.log.error('second signature could not end its signing', error, { batchId: loaded.batch.id })
  const after = (await readBack(writer, ctx, loaded.batch.id)) ?? loaded
  return view(after.batch, after.orders, null, null)
}

/**
 * A signing that ended unsigned, asked about again. The payments the bank
 * still keeps are read once more, and let go when nothing of them can be
 * signed any more (readStoppedPayments); a bank that stopped the signing
 * without a reason often has one on them by then. The answer comes from the
 * signing's history, so a screen that lost the one that ended the signing, or
 * opened later, is told the same.
 */
async function followStoppedSigning(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  writer: SupabaseClient,
  loaded: { batch: PaymentOrderBatchRow; orders: PaymentOrderRow[] },
  signer: SignerInput,
): Promise<OperationOutcome<SigningView>> {
  const { batch } = loaded
  // The one asked about longest ago first, so that every poll of a large signing gets further.
  const kept = loaded.orders
    .filter((o) => isKeptInStoppedSigning(o, batch.status))
    .sort((a, b) => (a.provider_status_at ?? '').localeCompare(b.provider_status_at ?? ''))
  if (kept.length === 0) return { ok: true, data: await stoppedView(writer, ctx.companyId, loaded) }
  // Not able to ask now: the status sync reads them instead.
  const party = await buildPartyContext(ctx, kept[0]!, signer, { batchId: batch.id })
  if (party.ok) await readStoppedPayments(writer, { companyId: ctx.companyId, userId: ctx.userId, log: ctx.log }, provider, party.ctx, batch.id, { kept })
  return { ok: true, data: await stoppedView(writer, ctx.companyId, (await readBack(writer, ctx, batch.id)) ?? loaded) }
}

/** The view of a signing that ended unsigned (unsignedView), from its history. One that stopped before any BankID ended shows where its orders stand, and no more. */
async function stoppedView(writer: SupabaseClient, companyId: string, { batch, orders }: { batch: PaymentOrderBatchRow; orders: PaymentOrderRow[] }): Promise<SigningView> {
  type HistoryRow = { payment_order_id: string | null; event_type: string; detail: Record<string, unknown> | null; occurred_at: string }
  const history = await fetchAllRows<HistoryRow>(({ from, to }) =>
    writer
      .from('payment_order_events')
      .select('payment_order_id, event_type, detail, occurred_at')
      .eq('company_id', companyId)
      .eq('batch_id', batch.id)
      .in('event_type', ['released', 'error'])
      .order('occurred_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
  const events = history.map((e) => ({ ...e, detail: e.detail ?? {} }))
  const ended = events.findLast((e) => e.payment_order_id === null && signingFailureCode(e.detail) !== null)
  if (!ended) return view(batch, orders, null, null)

  const left = events.flatMap((e) => (e.event_type === 'released' && e.payment_order_id ? [e.payment_order_id] : []))
  let gone: PaymentOrderRow[] = []
  if (left.length > 0) {
    // Out of the signing and in no other since.
    const { data: rows, error: goneError } = await writer.from('payment_orders').select('*').eq('company_id', companyId).in('id', left).is('batch_id', null)
    if (goneError) throw goneError
    gone = (rows ?? []) as PaymentOrderRow[]
  }
  const lastCancel = events.findLast((e) => e.detail.code === 'BANK_CANCEL_NOT_CONFIRMED')
  const refused = new Map(events.flatMap((e) => (e.payment_order_id && e.detail.stage === 'payment_refused' && typeof e.detail.code === 'string' ? [[e.payment_order_id, e.detail.code] as const] : [])))
  return unsignedView(batch, orders, {
    code: signingFailureCode(ended.detail)!,
    released: gone.filter((o) => o.status === 'approved'),
    cancelled: [...orders, ...gone].filter((o) => o.status === 'cancelled'),
    refused: [...refused].map(([id, code]) => ({ id, code })),
    keeps: orders.some((o) => isKeptInStoppedSigning(o, batch.status)),
    at: Date.parse((lastCancel ?? ended).occurred_at),
  })
}

/**
 * A finished signing whose bank has not confirmed every payment yet: one of
 * a basket may answer RCVD for minutes after a finalised BankID (crm desk
 * #1267). Each poll within FOLLOW_BANK_CONFIRMATION_MS reads those payments
 * again and applies what the bank answers. RCVD still moves nothing
 * (applyProviderState); past the window the status sync follows them.
 */
async function followBankConfirmation(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  writer: SupabaseClient,
  loaded: { batch: PaymentOrderBatchRow; orders: PaymentOrderRow[] },
  confirming: PaymentOrderRow[],
  signer: SignerInput,
): Promise<OperationOutcome<SigningView>> {
  const { batch, orders } = loaded
  const party = await buildPartyContext(ctx, confirming[0]!, signer, { batchId: batch.id })
  if (!party.ok) {
    // Not able to ask now: the status sync follows the payments instead.
    return { ok: true, data: view(batch, orders, null, null) }
  }
  for (const order of confirming) {
    if (!order.provider_payment_id) continue
    try {
      const state = await provider.getPaymentState(party.ctx, order.provider_payment_id, order.provider_payment_product ?? 'domestic')
      await applyProviderState(writer, order, state, ctx.userId, ctx.log)
    } catch (error) {
      ctx.log.warn('payment status after signing could not be read again', { orderId: order.id, code: errorCodeOf(error) })
    }
  }
  const after = await readBack(writer, ctx, batch.id)
  const finished = after?.batch ?? batch
  const current = after?.orders ?? orders
  return { ok: true, data: view(finished, current, null, null, null, confirmingAtBank(finished, current).length > 0) }
}
