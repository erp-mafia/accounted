import { sumOre } from '@/lib/money'
import { orderDebitAmount } from '@/lib/payments/orders/debit-match'
import { PAYMENT_REFUSAL_CODES, type BankPaymentsTranslator } from '@/lib/payments/orders/failed-payment-reason'
import { isFullySigned, type PaymentOrderStatus } from '@/lib/payments/orders/status'
import { formatDate } from '@/lib/utils'
import { providerCodeText, signingFailureText, type PaymentOrder } from './payments-client'

/**
 * How a payment order's status reads on screen. The labels are the plan's
 * seven words (Att betala, I betalning, Signerad, Planerad, Betald, Väntar på
 * signering i banken, Misslyckad) mapped onto payment_orders.status; the keys
 * live in the `bank_payments` message namespace (status_<status>).
 *
 * Chips mark exceptions (design convention 5): the normal flow (approved,
 * accepted, executed) is muted text; only a deviating row gets a Badge.
 */

export type StatusBadgeVariant = 'secondary' | 'outline' | 'warning' | 'destructive'

export const PAYMENT_ORDER_STATUS_BADGE: Partial<Record<PaymentOrderStatus, StatusBadgeVariant>> = {
  draft: 'outline',
  awaiting_signature: 'warning',
  awaiting_second_signer: 'warning',
  rejected: 'destructive',
  failed: 'destructive',
  cancelled: 'secondary',
}

/**
 * The status a Betalningar row reads as. A payment that waits at the bank
 * unsigned with nobody in its signing (sign_again, beside which the row
 * offers Signera igen) is not on its way: the bank pays nothing unsigned, so
 * it reads as waiting for its signature and not as I betalning.
 */
export function listedStatus(order: { status: PaymentOrderStatus; sign_again?: boolean }): PaymentOrderStatus {
  return order.sign_again ? 'awaiting_signature' : order.status
}

/** The Betalningar page sections, in reading order. */
export type PaymentOrderSection = 'to_approve' | 'to_sign' | 'in_progress' | 'planned' | 'paid' | 'closed'

export const PAYMENT_ORDER_SECTIONS: readonly PaymentOrderSection[] = ['to_approve', 'to_sign', 'in_progress', 'planned', 'paid', 'closed']

export function sectionOf(order: { status: PaymentOrderStatus; outcome_unknown_at: string | null }): PaymentOrderSection {
  switch (order.status) {
    case 'draft':
      return 'to_approve'
    case 'approved':
      return 'to_sign'
    case 'submitted':
    case 'awaiting_signature':
    case 'awaiting_second_signer':
      return 'in_progress'
    case 'accepted':
      return 'planned'
    case 'executed':
      return 'paid'
    case 'rejected':
    case 'cancelled':
    case 'failed':
      return 'closed'
  }
}

/**
 * Planerade in payment-day order, the earliest first, so the list reads as
 * when money leaves the account. Payments on the same day keep the order the
 * list came in (the newest created first).
 */
export function byPaymentDay<T extends { requested_execution_date: string }>(orders: readonly T[]): T[] {
  return [...orders].sort((a, b) =>
    a.requested_execution_date < b.requested_execution_date ? -1 : a.requested_execution_date > b.requested_execution_date ? 1 : 0,
  )
}

/**
 * What the payments take from the paying accounts, one sum per currency in
 * the order the currencies first appear: each payment counts what its bank debit
 * moves (orderDebitAmount), so a payment abroad counts the kronor its quote
 * debits, the fee included, and the sum is what must be on the account.
 */
export function debitTotals(
  orders: readonly { amount: number; currency: string; fx_total_amount?: number | null }[],
): { currency: string; amount: number }[] {
  const byCurrency = new Map<string, number[]>()
  for (const order of orders) {
    const debit = orderDebitAmount(order)
    const currency = debit.currency.toUpperCase()
    byCurrency.set(currency, [...(byCurrency.get(currency) ?? []), debit.amount])
  }
  return [...byCurrency].map(([currency, amounts]) => ({ currency, amount: sumOre(amounts) }))
}

/**
 * An order a person has to settle: the bank's answer was lost (outcome
 * unknown), or the payment sits submitted with an id and no signing moves it.
 * Cancel is refused for these; the resolve action is the way out.
 */
export function needsResolution(order: { status: PaymentOrderStatus; outcome_unknown_at: string | null }): boolean {
  return order.status === 'submitted' && order.outcome_unknown_at !== null
}

/**
 * How long the bank may go without answering about a payment it holds before
 * the row says so. The status sync asks every 15 minutes, or every
 * SCHEDULED_PAYMENT_READ_EVERY_MS about a payment planned for a later day
 * (lib/payments/orders/status.ts), and every answer moves provider_status_at,
 * so a day is at least four reads, and for most payments close to a hundred,
 * that the bank refused or never answered (SEB and Länsförsäkringar refuse
 * one without the signer's IP address, which signings started before
 * 2026-10-31 lack).
 */
export const BANK_SILENT_AFTER_MS = 24 * 60 * 60_000

const AT_THE_BANK: ReadonlySet<PaymentOrderStatus> = new Set(['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'])

/**
 * When the bank last answered about a payment it still holds, once that is
 * longer ago than BANK_SILENT_AFTER_MS; null while it answers, and for an
 * order whose outcome is unknown (needsResolution has its own line).
 */
export function bankSilentSince(
  order: { status: PaymentOrderStatus; provider_status_at: string | null; outcome_unknown_at: string | null },
  now: number = Date.now(),
): string | null {
  if (!AT_THE_BANK.has(order.status) || order.outcome_unknown_at !== null || !order.provider_status_at) return null
  const at = Date.parse(order.provider_status_at)
  return Number.isFinite(at) && now - at > BANK_SILENT_AFTER_MS ? order.provider_status_at : null
}

/**
 * Statuses the lifecycle lets a person cancel from the list: before the bank
 * has it, or while the payment waits there. A submitted order whose create is
 * still on its way is refused by the server (PAYMENT_ORDER_CREATE_IN_PROGRESS)
 * and one whose outcome is unknown is resolved instead (needsResolution). One
 * the bank does not find can be cancelled as well: found and cancelled there
 * after all, it is stopped, and nothing but the bank can say that.
 */
export function canCancel(order: { status: PaymentOrderStatus; outcome_unknown_at: string | null }): boolean {
  if (order.status === 'draft' || order.status === 'approved') return true
  if (order.status === 'submitted') return order.outcome_unknown_at === null
  return order.status === 'awaiting_signature' || order.status === 'awaiting_second_signer' || order.status === 'accepted'
}

/**
 * The bank's reasons that are about the payment itself (PAYMENT_REFUSAL_CODES).
 * A cancelled order shows one: the bank refused the payment in a signing and
 * closed it. The other codes an order can hold say how a BankID ended, which
 * is no reason once the order is closed.
 */
const PAYMENT_REFUSAL: ReadonlySet<string> = new Set(PAYMENT_REFUSAL_CODES)

/** The bank's reason to show beside an order the bank did not carry out; null when it has none to show. */
export function shownRefusalCode(order: { status: PaymentOrderStatus; provider_error_code: string | null }): string | null {
  const code = order.provider_error_code
  if (!code) return null
  if (order.status === 'failed' || order.status === 'rejected') return code
  return order.status === 'cancelled' && PAYMENT_REFUSAL.has(code) ? code : null
}

/**
 * How a payment's status reads on a row: the label (a key in bank_payments)
 * and its chip, null for muted text. One answer for Betalningar and the salary
 * run: the status alone calls a payment nobody can sign any more I betalning.
 */
export function shownStatus(
  order: Pick<PaymentOrder, 'status' | 'outcome_unknown_at' | 'not_found_at_bank' | 'bank_confirming' | 'signing_stopped' | 'sign_again' | 'sign_second'>,
): { labelKey: string; badge: StatusBadgeVariant | null } {
  if (needsResolution(order)) return { labelKey: 'status_outcome_unknown', badge: 'warning' }
  if (order.not_found_at_bank) return { labelKey: 'status_not_found_at_bank', badge: 'warning' }
  if (order.bank_confirming) return { labelKey: 'status_bank_confirming', badge: 'outline' }
  if (order.signing_stopped) return { labelKey: 'status_signing_stopped', badge: 'warning' }
  const status = listedStatus(order)
  return { labelKey: order.sign_second ? 'status_awaiting_second_signer_here' : `status_${status}`, badge: PAYMENT_ORDER_STATUS_BADGE[status] ?? null }
}

/**
 * Why a payment stands where it does, a sentence each: the bank's reason for
 * one it refused, which also says who closed it and why it was never signed;
 * else what one the bank does not find means, or one that may be signed; who
 * cancelled it and how its latest BankID ended unsigned; and since when the
 * bank has not answered about one it holds.
 */
export function paymentOrderNotes(
  t: BankPaymentsTranslator,
  order: Pick<
    PaymentOrder,
    | 'status'
    | 'outcome_unknown_at'
    | 'provider_status_at'
    | 'provider_error_code'
    | 'cancelled_by'
    | 'last_signing_failure'
    | 'not_found_at_bank'
    | 'seen_at_bank_at'
    | 'maybe_signed'
    | 'bank_confirming'
  >,
): string[] {
  const refusal = shownRefusalCode(order)
  if (refusal) return [providerCodeText(t, refusal) ?? refusal]
  const notes: string[] = []
  if (order.not_found_at_bank) {
    notes.push(
      order.seen_at_bank_at
        ? t('not_found_at_bank_seen', { date: formatDate(order.seen_at_bank_at) })
        : t('not_found_at_bank', { signed: isFullySigned(order) ? 'yes' : 'no' }),
    )
  }
  if (order.maybe_signed) notes.push(t('maybe_signed'))
  if (order.status === 'cancelled' && order.cancelled_by) notes.push(t(`cancelled_by_${order.cancelled_by}`))
  // That nobody finished the BankID is only what was heard here: never said of one that may be signed.
  const mayBeSigned = order.not_found_at_bank || order.maybe_signed
  if (order.last_signing_failure && !(mayBeSigned && order.last_signing_failure.code === 'SIGNING_ABANDONED')) {
    const { code, at } = order.last_signing_failure
    notes.push(
      t(order.status === 'awaiting_second_signer' ? 'last_countersigning_failed' : 'last_signing_failed', { date: formatDate(at), reason: signingFailureText(t, code) }),
    )
  }
  // A bank that answers "not found" is not silent.
  const silentSince = order.not_found_at_bank ? null : bankSilentSince(order)
  if (silentSince) notes.push(t('bank_silent_since', { date: formatDate(silentSince) }))
  return notes
}

/**
 * Signera igen on a row: the order waits unsigned at the bank in a signing
 * nobody is in (sign_again, decided by the server with isSignableAgain). The
 * restart signs its whole signing, so the dialog shows every order of that
 * signing that waits too.
 */
export function signAgainOrders<T extends { id: string; batch_id: string | null; sign_again?: boolean }>(order: T, orders: readonly T[]): T[] {
  if (!order.sign_again || !order.batch_id) return []
  return orders.filter((o) => o.batch_id === order.batch_id && o.sign_again === true)
}

/**
 * Kontrasignera on a row: the other signatory signs the whole signing
 * (sign_second, decided by the server), so the dialog shows every payment of
 * it that waits for them, and any the bank has not answered about yet: the
 * same BankID signs it.
 */
export function countersignOrders<T extends { batch_id: string | null; status: PaymentOrderStatus; bank_confirming?: boolean }>(order: T, orders: readonly T[]): T[] {
  if (!order.batch_id) return []
  return orders.filter((o) => o.batch_id === order.batch_id && (o.status === 'awaiting_second_signer' || o.bank_confirming === true))
}

/**
 * A BankID that ended unsigned (cancelled, abandoned, expired): the server
 * cancelled the signing's payments at the bank and names the orders it let
 * go, approved again (sign_anew, crm#1470). Signing again is a new signing
 * over them; the server leaves the list empty for a failure signing cannot
 * fix, and when the bank kept a payment.
 */
export function signsAnew(view: { status: string; sign_anew?: readonly string[] }): boolean {
  return view.status === 'failed' && (view.sign_anew?.length ?? 0) > 0
}

/**
 * A later answer of the same flow keeps what a signing start said about who
 * signs (account_holder_signs): the polls and a restart of payments already
 * at the bank do not repeat it, and the payments on screen are the same.
 */
export function keepsAccountHolderSigns<V extends { account_holder_signs?: boolean }>(prev: { account_holder_signs?: boolean } | null, view: V): V {
  return view.account_holder_signs === undefined && prev?.account_holder_signs === true ? { ...view, account_holder_signs: true } : view
}

/**
 * Whether the signing screen says that the account's holder has to sign: the
 * server said the bank waits for the BankID of the holder of a private
 * account and the person at the screen is not known to be the holder
 * (account_holder_signs), and the signing waits for that BankID. Never for
 * another signatory's signature.
 */
export function saysAccountHolderSigns(view: { status: string; account_holder_signs?: boolean } | null, secondSignature: boolean): boolean {
  return !secondSignature && view?.status === 'awaiting_signature' && view.account_holder_signs === true
}

/**
 * Whether the signing shows the personnummer field: when no number is known
 * for the person (signerKnown, signerKnownFor), for another signatory, and
 * once the server answered a start that it needs one (numberRequired), so a
 * dialog that guessed wrong never ends where nothing can be typed.
 */
export function asksForPersonalNumber(input: { signerKnown: boolean; secondSignature: boolean; numberRequired: boolean }): boolean {
  return !input.signerKnown || input.secondSignature || input.numberRequired
}

/** A refused start that says a number is needed: the field is shown, to type it (asksForPersonalNumber). */
export function refusalAsksForNumber(code: string | null): boolean {
  return code === 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED'
}

/**
 * The pauses between reads of a payment the bank is still confirming after
 * the BankID (follow_up): short at first, when the bank usually answers, then
 * longer, capped at 30 s. The server stops following a few minutes after the
 * signing (FOLLOW_BANK_CONFIRMATION_MS); the reads also run out here, so a
 * screen left open never polls without end.
 */
const FOLLOW_UP_DELAYS_MS: readonly number[] = [2_000, 3_000, 5_000, 10_000, 15_000]
const FOLLOW_UP_MAX_DELAY_MS = 30_000
export const FOLLOW_UP_MAX_READS = 20

/** The pause before read number `attempt` (from 0), or null when the reads have run out. */
export function followUpDelayMs(attempt: number): number | null {
  if (attempt < 0 || attempt >= FOLLOW_UP_MAX_READS) return null
  return FOLLOW_UP_DELAYS_MS[attempt] ?? FOLLOW_UP_MAX_DELAY_MS
}
