/**
 * Payment order statuses (payment_orders.status, migration 20261010090000).
 *
 * Provider-neutral: what the company needs to know about a payment it asked
 * its bank to make. Each provider adapter maps its own status vocabulary onto
 * these; the raw provider status is kept next to it (provider_status).
 *
 * The database trigger enforce_payment_order_lifecycle() is the authority on
 * which moves are allowed; PAYMENT_ORDER_TRANSITIONS mirrors it so callers can
 * decide before writing, and a unit test pins the two lists together. It asks
 * for more on some moves: an order whose payment is signed is cancelled,
 * rejected or failed only on the bank's answer, or on the word of a person who
 * looked in the bank (resolve_payment_order; migration 20261223130500).
 */

export const PAYMENT_ORDER_STATUSES = [
  'draft',
  'approved',
  'submitted',
  'awaiting_signature',
  'awaiting_second_signer',
  'accepted',
  'executed',
  'rejected',
  'cancelled',
  'failed',
] as const

export type PaymentOrderStatus = (typeof PAYMENT_ORDER_STATUSES)[number]

/** No move leaves these. */
export const FINAL_PAYMENT_ORDER_STATUSES: ReadonlySet<PaymentOrderStatus> = new Set([
  'executed',
  'rejected',
  'cancelled',
  'failed',
])

/**
 * Signed, or being signed: the bank pays it on its date unless it is
 * cancelled there. A second payment of the invoice meanwhile pays the
 * supplier twice (findSignedBankPayment). Not here: 'submitted' is unsigned
 * and never executes (the status sync cancels it at the bank once its
 * invoice is paid another way), and an executed order is settled by the
 * payment that records it.
 */
export const SIGNED_PAYMENT_ORDER_STATUSES: ReadonlySet<PaymentOrderStatus> = new Set([
  'awaiting_signature',
  'awaiting_second_signer',
  'accepted',
])

/**
 * The statuses of an order whose payment the bank holds, or may hold:
 * unsigned ('submitted': created at the bank, or being created) or signed, or
 * being signed (SIGNED_PAYMENT_ORDER_STATUSES). The status sync reads each of
 * them at the bank (sync.ts), and the database leaves them to the bank when
 * their invoice closes (cancel_open_payment_orders_for_closed_invoice, migration
 * 20261010090000 section 7): it records invoice_closed on them and cancels
 * none. A signed one still executes on its date; an unsigned one never does,
 * and the status sync asks the bank to cancel it. checkBankHeldPayments
 * (signed-payment.ts) tells a person or an agent about them.
 */
export const BANK_HELD_PAYMENT_ORDER_STATUSES: readonly PaymentOrderStatus[] = ['submitted', ...SIGNED_PAYMENT_ORDER_STATUSES]

/** Ended without the bank paying it. */
export const ENDED_UNPAID_PAYMENT_ORDER_STATUSES: ReadonlySet<string> = new Set(['rejected', 'cancelled', 'failed'])

/**
 * Whether an order that reached the provider counts as a bank payment the
 * company used (the monthly allowance and the usage statement). One that
 * ended unpaid before anybody signed it does not: the bank refused it or the
 * BankID never completed, so nothing was sent on the company's behalf. A
 * signed one counts whatever became of it afterwards.
 */
export function countsAsUsedBankPayment(order: { status: PaymentOrderStatus | string; signed_at?: string | null }): boolean {
  return !!order.signed_at || !ENDED_UNPAID_PAYMENT_ORDER_STATUSES.has(order.status)
}

export const PAYMENT_ORDER_TRANSITIONS: Readonly<Record<PaymentOrderStatus, readonly PaymentOrderStatus[]>> = {
  draft: ['approved', 'cancelled'],
  approved: ['draft', 'submitted', 'cancelled', 'failed'],
  // Back to approved only when the bank holds nothing (the trigger checks it).
  submitted: ['approved', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed', 'rejected', 'cancelled', 'failed'],
  awaiting_signature: ['submitted', 'awaiting_second_signer', 'accepted', 'executed', 'rejected', 'cancelled', 'failed'],
  awaiting_second_signer: ['accepted', 'executed', 'rejected', 'cancelled', 'failed'],
  accepted: ['executed', 'rejected', 'cancelled', 'failed'],
  executed: [],
  rejected: [],
  cancelled: [],
  failed: [],
}

export function canMovePaymentOrder(from: PaymentOrderStatus, to: PaymentOrderStatus): boolean {
  return from === to || PAYMENT_ORDER_TRANSITIONS[from].includes(to)
}

/**
 * Whether an order still covers its invoice: the invoice must not be put in
 * another order or a payment file. An executed order counts until its debit
 * is matched to the invoice (supplier_invoice_payment_id set): before that the
 * invoice still shows as unpaid, and a second payment would pay it twice.
 * Same rule as the partial unique index uq_payment_orders_open_per_supplier_invoice.
 */
export function isOpenPaymentOrder(order: {
  status: PaymentOrderStatus | string
  supplier_invoice_payment_id?: string | null
}): boolean {
  if (order.status === 'executed') return !order.supplier_invoice_payment_id
  return !FINAL_PAYMENT_ORDER_STATUSES.has(order.status as PaymentOrderStatus)
}

/**
 * Every status an open order can have, for a plain .in('status', ...) read.
 * 'executed' is included because an executed order stays open until its debit
 * is matched; isOpenPaymentOrder then drops the matched ones in code. A
 * literal list rather than a PostgREST or-string keeps the read checkable by
 * the phantom-column guard.
 */
export const OPEN_PAYMENT_ORDER_CANDIDATE_STATUSES: readonly PaymentOrderStatus[] = PAYMENT_ORDER_STATUSES.filter(
  (status) => status === 'executed' || !FINAL_PAYMENT_ORDER_STATUSES.has(status),
)

/**
 * The statuses of an order that waits for a person and that no bank holds:
 * prepared and not approved, or approved and not signed. Nothing is sent, and
 * nothing is paid, until that person acts, and no status sync ever moves one
 * on. They are the orders the Betalningar page lists under Att godkänna and
 * Att signera, and where an order lands again when a BankID ends unsigned
 * (crm#1470).
 */
export const UNSIGNED_PAYMENT_ORDER_STATUSES = ['draft', 'approved'] as const satisfies readonly PaymentOrderStatus[]

/** approval: a person approves it, then it is signed. signature: approved, a person signs it with BankID. */
export type PaymentOrderWaitsFor = 'approval' | 'signature'

/**
 * What an order waits for from a person before the bank gets it; null once
 * it has gone to the bank, and when it is closed. An open order covers its
 * invoice whatever it waits for (isOpenPaymentOrder: no second payment), so
 * "is it open" never answered "is anyone asked to do something": an order an
 * agent prepared read as I betalning on its invoice and had no row in Att
 * göra (crm#1925). One reading for the supplier invoice list's marker
 * (lib/supplier-invoices/stages.ts openPaymentMarker) and the Att göra row
 * (unsigned-payments.ts).
 */
export function paymentOrderWaitsFor(order: { status: PaymentOrderStatus | string }): PaymentOrderWaitsFor | null {
  if (order.status === 'draft') return 'approval'
  if (order.status === 'approved') return 'signature'
  return null
}

/**
 * Signing statuses a finalised BankID leaves on its batch
 * (payment_order_batches.status): the person signed, and nothing in that
 * signing waits for them any more. The lifecycle trigger holds a signing for
 * finished on the same two.
 */
export const SIGNING_FINISHED_BATCH_STATUSES: ReadonlySet<string> = new Set(['signed', 'awaiting_second_signer'])

/**
 * The codes with which the bank itself ends a payment (provider_status):
 * cancelled, rejected. The lifecycle trigger ends a signed payment on the same
 * two.
 */
export const BANK_ENDED_PROVIDER_STATUSES = ['CANC', 'RJCT'] as const

/** Whether the bank has ended the payment, by its status there. */
export function isEndedByBank(providerStatus: string | null): boolean {
  return (BANK_ENDED_PROVIDER_STATUSES as readonly (string | null)[]).includes(providerStatus)
}

/**
 * The payment was cancelled here while the bank has not said that it ended it
 * (one it held unsigned and would not cancel, lifecycle.ts): it may have gone
 * out all the same.
 */
export function isCancelledWithoutTheBank(order: { status: PaymentOrderStatus | string; provider_payment_id: string | null; provider_status: string | null }): boolean {
  return order.status === 'cancelled' && Boolean(order.provider_payment_id) && !isEndedByBank(order.provider_status)
}

/**
 * How long the status sync keeps asking about a BankID the bank still reports
 * open, or cannot read: far past any BankID's own life. Past it the orders go
 * back to 'submitted', as every unfinished signing did before crm#1470, and
 * nothing is cancelled, since the bank never said the BankID failed. A
 * skattekonto payment unsigned this long no longer counts as on its way
 * (skattekonto-underway.ts). Here, not in sync.ts, so the browser can read it.
 */
export const UNANSWERED_SIGNING_MINUTES = 60

/**
 * A signed payment the bank will pay on a later day (accepted, its execution
 * date more than SCHEDULED_PAYMENT_AHEAD_DAYS away) is asked about this
 * often, not on every status run: nothing happens to it at the bank before
 * its day unless someone cancels it there. Every other payment at the bank
 * is asked about on every run (isDueForStatusRead in sync.ts). Read on every
 * run, the planned payments were 105 of the 122 bank reads of a run on
 * 2026-11-12, some of them due in 2027, and the run grew by every payment
 * planned. Well inside the day after which a row says the bank has stopped
 * answering (BANK_SILENT_AFTER_MS, components/payments/payment-order-status.ts):
 * a planned payment never reads as silent between two reads. Here, not in
 * sync.ts, so the browser can read it.
 */
export const SCHEDULED_PAYMENT_READ_EVERY_MS = 6 * 60 * 60_000
export const SCHEDULED_PAYMENT_AHEAD_DAYS = 1

/** An executed order is swept for its debit this long after the bank executed it. */
export const EXECUTED_ORDER_SWEEP_DAYS = 14
/**
 * A payment the bank does not answer about is not asked about at all once the
 * bank has not answered for this many days and its execution date is this many days past:
 * a bank that was only down for a while is asked again when it is back. By
 * then the bank has paid it or never will, and its answer
 * would change nothing the poll can do: a debit in the bank feed still
 * settles one that was paid (ingest and the debit sweeps, which read no bank),
 * and the order keeps its status. Betalningar keeps saying since when the
 * bank has not answered (bankSilentSince), for a person to resolve, which the
 * same days allow when no bank can be asked (resolvePaymentOrder). Two weeks,
 * as long as an executed order is swept for its debit (EXECUTED_ORDER_SWEEP_DAYS).
 */
export const UNANSWERED_READ_STOP_DAYS = EXECUTED_ORDER_SWEEP_DAYS

/**
 * What an order belongs to, read with it for its status: its signing as
 * `signing:payment_order_batches!fk_payment_orders_batch(status)`, or its
 * invoice. PostgREST returns this many-to-one embed as one object; the
 * generated client types it as an array, so both shapes are read the same.
 */
export type EmbeddedStatus = { status: string } | { status: string }[] | null

export function embeddedStatusOf(embed: EmbeddedStatus | undefined): string | null {
  return (Array.isArray(embed) ? embed[0] : embed)?.status ?? null
}

/**
 * The order's payment waits at the bank unsigned in a signing nobody is in
 * ('created'): its BankID never started (the bank refused the start), or it
 * ended before its payments were cancelled at the bank (as every BankID that
 * ended unsigned did until crm#1470; now endFailedSigning cancels them and
 * fails the signing), or the bank never said how its BankID ended (the
 * status sync, UNANSWERED_SIGNING_MINUTES). Signing it again is
 * restartPaymentSigning on that signing, which reads each payment at the
 * bank first; a stopped signing
 * ('failed') is not offered again (isKeptInStoppedSigning), and a restart
 * the bank takes no more BankID for stops it.
 */
export function isSignableAgain(
  order: { status: PaymentOrderStatus | string; provider_payment_id?: string | null; outcome_unknown_at?: string | null; batch_id?: string | null },
  batchStatus: string | null | undefined,
): boolean {
  return (
    order.status === 'submitted' &&
    Boolean(order.provider_payment_id) &&
    !order.outcome_unknown_at &&
    Boolean(order.batch_id) &&
    batchStatus === 'created'
  )
}

/**
 * The order's payment waits unsigned at the bank in a signing that stopped
 * ('failed'): the signing could not go on (a create the bank never answered,
 * a payee refused) or its BankID ended unsigned, and the bank did not confirm
 * the cancel the stop asked for, so the order kept its payment id
 * (stopSigningOrders and endFailedSigning, release.ts); or the bank takes no
 * more BankID on it, and nothing was asked of it (endUnrepeatableSigning,
 * signing.ts). Nothing moves it on
 * by itself: a stopped signing is not offered again (isSignableAgain), the
 * bank pays nothing unsigned, and the status sync cancels it only once its
 * invoice closes, or lets it go once the bank ended it (releaseKeptPayment,
 * release.ts). So it is not on its way and never reads as such: a person
 * cancels it (Avbryt), and a payment the bank will not cancel is let go here
 * (isReleasableUnsigned, lifecycle.ts).
 */
export function isKeptInStoppedSigning(
  order: { status: PaymentOrderStatus | string; provider_payment_id?: string | null; outcome_unknown_at?: string | null; batch_id?: string | null },
  batchStatus: string | null | undefined,
): boolean {
  return (
    order.status === 'submitted' &&
    Boolean(order.provider_payment_id) &&
    !order.outcome_unknown_at &&
    Boolean(order.batch_id) &&
    batchStatus === 'failed'
  )
}

/**
 * The order ended at the bank with what it was to pay still to pay: refused
 * there, or cancelled there, by the bank or by a person. A cancel settles
 * nothing: a person cancels a payment to make it again or to pay another way,
 * and each reader sees for itself what has been paid since. One that is in no
 * signing was cancelled before the bank had it.
 */
export function endedAtBank(order: { status: PaymentOrderStatus | string; batch_id: string | null }): boolean {
  return order.status === 'rejected' || order.status === 'failed' || (order.status === 'cancelled' && order.batch_id !== null)
}

/**
 * The bank is confirming the payment: its BankID finalised (the batch is
 * signed) while the bank still answers that it has only received it (RCVD),
 * so the order stays awaiting_signature (applyProviderState never moves an
 * order on a 'submitted' answer). Nothing is left to sign. A bank may confirm
 * one payment of a basket minutes after the rest (crm desk #1267,
 * Handelsbanken); the signing poll follows it for a while, then the status
 * sync. Shown as such, not as waiting for a signature.
 */
export function isBankConfirming(
  order: { status: PaymentOrderStatus | string; outcome_unknown_at?: string | null },
  batchStatus: string | null | undefined,
): boolean {
  return (
    order.status === 'awaiting_signature' &&
    !order.outcome_unknown_at &&
    typeof batchStatus === 'string' &&
    SIGNING_FINISHED_BATCH_STATUSES.has(batchStatus)
  )
}

/**
 * Whether a payment has every signature it needs, as far as is known here
 * (bank_confirming: isBankConfirming). Of one the bank does not find it
 * decides what is said: signed, it probably leaves all the same; else only if
 * it was signed after all.
 */
export function isFullySigned(order: { status: PaymentOrderStatus | string; bank_confirming?: boolean }): boolean {
  return order.status === 'accepted' || order.bank_confirming === true
}

/**
 * What isNotFoundAtBank reads. Every key is required, so a read that leaves
 * one out does not typecheck: it can never pass a payment the bank lost as one
 * the bank holds.
 */
export interface NotFoundAtBankFields {
  status: PaymentOrderStatus | string
  provider_payment_id: string | null
  provider_status_at: string | null
  provider_not_found_at: string | null
}

/**
 * The bank was given the payment and, since it last said where it stands,
 * says that it does not find it (404). The money has probably left all the
 * same, or leaves on the payment day: a bank has carried out signed payments
 * it answered this about, every one of the cases known, and cannot say
 * beforehand which way one goes. So the payment is not on its way, not
 * stopped and not refused: a person looks in the online bank and says what it
 * shows (resolvePaymentOrder). Until then
 *   - every place that shows the payment says so, at once;
 *   - what it pays stays covered by it, and no other payment of the same
 *     amount to the same payee is made, by any door (the database refuses it:
 *     migration 20261229072000).
 *
 * Whatever the bank: nothing about the answer is one bank's own. The bank's
 * next answer about where the payment stands (provider_status_at) ends it by
 * being newer. That it has received the payment is no such answer and is not
 * written on one it did not find (readPaymentAtBank). The database has the same
 * rule in payments_not_found_at_bank(), and a unit test holds the two together.
 */
export function isNotFoundAtBank(order: NotFoundAtBankFields): boolean {
  if (!order.provider_payment_id || !order.provider_not_found_at) return false
  if (!(BANK_HELD_PAYMENT_ORDER_STATUSES as readonly string[]).includes(order.status)) return false
  return !order.provider_status_at || Date.parse(order.provider_not_found_at) > Date.parse(order.provider_status_at)
}

/**
 * When a person found a payment the bank does not find in the online bank;
 * null while nobody has looked, and once the bank has lost it anew since. Seen,
 * it still covers what it pays, and holds up no other payment.
 */
export function seenAtBankAt(order: NotFoundAtBankFields & { seen_at_bank_at: string | null }): string | null {
  if (!isNotFoundAtBank(order) || !order.seen_at_bank_at) return null
  return Date.parse(order.seen_at_bank_at) >= Date.parse(order.provider_not_found_at as string) ? order.seen_at_bank_at : null
}
