/**
 * What the company's bank payments to the skattekonto (payment_orders with
 * purpose 'skattekonto') already cover and the synced saldo cannot show yet.
 * Dependency-free on purpose: Hem's Betala row and the payment dialog read it
 * on the server (lib/worklist/categories.ts), the Skattekonto page's own
 * shortfall line in the browser, and the two must never disagree.
 */
import { sumOre } from '@/lib/money'
import { isKeptInStoppedSigning, SIGNING_FINISHED_BATCH_STATUSES, UNANSWERED_SIGNING_MINUTES } from './status'

/**
 * A skattekonto payment through the bank that a person approved and the bank
 * has not finished: from approved to accepted. The statuses read; whether
 * each order counts is isSkattekontoPaymentUnderway's answer.
 */
export const SKATTEKONTO_PAYMENT_UNDERWAY_STATUSES = ['approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'] as const

/** The statuses to read: the ones on their way, and executed (counted only after the saldo was fetched). */
export const SKATTEKONTO_PAYMENT_COVER_STATUSES = [...SKATTEKONTO_PAYMENT_UNDERWAY_STATUSES, 'executed'] as const

const UNDERWAY: ReadonlySet<string> = new Set(SKATTEKONTO_PAYMENT_UNDERWAY_STATUSES)

/**
 * The signing an order is in (payment_order_batches through batch_id), as the
 * cover reads it. Every read of the cover (Hem's row, the Skattekonto page,
 * the forecast) selects it with the order, beside the columns
 * isKeptInStoppedSigning reads:
 * `provider_payment_id, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at)`.
 */
export interface SkattekontoPaymentSigning {
  status: string
  signing_started_at: string | null
}

export interface SkattekontoPaymentOrderCover {
  amount: number | string
  status: string
  executed_at: string | null
  /**
   * The payment at the bank, a create whose answer was lost, and the signing
   * the order is in: with the signing's status, whether a stopped signing kept
   * the payment at the bank unsigned (isKeptInStoppedSigning). Every read of
   * the cover selects them. Optional as isKeptInStoppedSigning takes them: the
   * signed rule (skattekonto-day.ts) reads without them and asks only about
   * signed statuses, which are never kept; any other read without them would
   * count a kept payment.
   */
  provider_payment_id?: string | null
  outcome_unknown_at?: string | null
  batch_id?: string | null
  /**
   * The order's signing; null for an order in none. PostgREST returns this
   * many-to-one embed as one object, but the generated client types it as an
   * array, so both shapes are accepted and read the same.
   */
  signing: SkattekontoPaymentSigning | SkattekontoPaymentSigning[] | null
}

/**
 * Whether an order is on its way to the bank, so it covers its amount. A
 * payment a stopped signing kept at the bank unsigned (isKeptInStoppedSigning)
 * never is: nothing offers it for signing again, the bank pays nothing
 * unsigned, and it waits there until a person cancels it, so counting it
 * would hide a real shortfall on the skattekonto for as long as it is left.
 * A payment waiting for its BankID (awaiting_signature) is on its way only while
 * that signing can still finish: for UNANSWERED_SIGNING_MINUTES after it
 * started, where the status sync stops waiting for the BankID too. Past it, a
 * payment nobody signed would hide a real shortfall on the skattekonto for as
 * long as the bank cannot be read (crm#1721). The window runs from the
 * signing's start, so a failed status read never extends it, and nothing is
 * cancelled here: the order stays as it is, and Hem and the Skattekonto page
 * ask for the money again. A signing whose BankID finished (the bank is still
 * confirming it) counts at any age, as does every status a read moves the
 * order on to.
 */
export function isSkattekontoPaymentUnderway(
  order: Pick<SkattekontoPaymentOrderCover, 'status' | 'signing' | 'provider_payment_id' | 'outcome_unknown_at' | 'batch_id'>,
  nowMs: number,
): boolean {
  if (!UNDERWAY.has(order.status)) return false
  const signing = Array.isArray(order.signing) ? (order.signing[0] ?? null) : order.signing
  if (isKeptInStoppedSigning(order, signing?.status)) return false
  if (order.status !== 'awaiting_signature') return true
  if (!signing) return false
  if (SIGNING_FINISHED_BATCH_STATUSES.has(signing.status)) return true
  const startedAt = signing.signing_started_at ? Date.parse(signing.signing_started_at) : Number.NaN
  return Number.isFinite(startedAt) && nowMs - startedAt < UNANSWERED_SIGNING_MINUTES * 60_000
}

/**
 * Every order on its way to the bank (approved up to accepted, a signing
 * nobody finished only while it can, never one a stopped signing kept at the
 * bank unsigned: isSkattekontoPaymentUnderway) covers its
 * amount, and so does every one the bank executed after the saldo was
 * fetched. A draft nobody approved pays nothing. Without a snapshot
 * (fetchedAtMs null) only the orders on their way count, since nothing tells
 * whether an executed one already reached the charge the company reads.
 */
export function skattekontoPaymentsCovering(
  orders: readonly SkattekontoPaymentOrderCover[],
  fetchedAtMs: number | null,
  nowMs: number = Date.now(),
): number {
  const covering = orders.filter(
    (order) =>
      isSkattekontoPaymentUnderway(order, nowMs) ||
      (order.status === 'executed' && fetchedAtMs !== null && order.executed_at !== null && Date.parse(order.executed_at) > fetchedAtMs),
  )
  return sumOre(covering.map((order) => Number(order.amount)))
}

/**
 * The order possible_duplicate payments are named in, the first being the
 * attention line: those the bank pays first (one signed and not yet out before
 * one executed, which may be an earlier period's), then those waiting for a
 * person to approve or sign them. Dependency-free: the server orders its read
 * by it (skattekonto-day.ts), and the browser the lines of several payments
 * signed together.
 */
export function skattekontoDuplicateRank(payment: { pays: boolean; status?: string }): number {
  return !payment.pays ? 2 : payment.status === 'executed' ? 1 : 0
}
