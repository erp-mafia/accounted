/**
 * What the company's bank payments to the skattekonto (payment_orders with
 * purpose 'skattekonto', and the bank rows of payments made outside the app)
 * already cover and the synced saldo cannot show yet. Read on the
 * server by lib/worklist/categories.ts, for Hem, the skattekonto page and the
 * payment, and by the forecast adapters. Nothing here is server-only.
 */
import { roundOre, sumOre } from '@/lib/money'
import { isSkatteverketPayment, mayPaySkatteverket } from '@/lib/bookkeeping/skatteverket-payment'
import { debitInExecutionWindow } from '@/lib/dates/debit-window'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { executionDateFor } from '@/lib/payments/bank-days'
import { dbError } from '@/lib/errors/db-error'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import {
  isKeptInStoppedSigning,
  isNotFoundAtBank,
  isSignableAgain,
  SIGNING_FINISHED_BATCH_STATUSES,
  UNANSWERED_SIGNING_MINUTES,
  type NotFoundAtBankFields,
} from './status'

/**
 * A skattekonto payment through the bank that a person approved and the bank
 * has not finished: from approved to accepted. The statuses read; whether
 * each order counts is isSkattekontoPaymentUnderway's answer.
 */
export const SKATTEKONTO_PAYMENT_UNDERWAY_STATUSES = ['approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'] as const

/** The statuses to read: the ones on their way, and executed (counted until Skatteverket books the deposit). */
export const SKATTEKONTO_PAYMENT_COVER_STATUSES = [...SKATTEKONTO_PAYMENT_UNDERWAY_STATUSES, 'executed'] as const

const UNDERWAY: ReadonlySet<string> = new Set(SKATTEKONTO_PAYMENT_UNDERWAY_STATUSES)

/**
 * The signing an order is in (payment_order_batches through batch_id), as the
 * cover reads it. Every read of the cover (Hem's row, the Skattekonto page,
 * the forecast) selects it with the order, beside the columns
 * isKeptInStoppedSigning, isSignableAgain and isNotFoundAtBank read:
 * `requested_execution_date, provider_payment_id, provider_status_at, provider_not_found_at, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at, created_at)`.
 */
export interface SkattekontoPaymentSigning {
  status: string
  signing_started_at: string | null
  /** When the signing was made, for one whose BankID never started. Optional for the signed rule alone (skattekonto-day.ts), which asks only about signed statuses. */
  created_at?: string | null
}

export interface SkattekontoPaymentOrderCover extends NotFoundAtBankFields {
  amount: number | string
  status: string
  /** YYYY-MM-DD the bank is asked to pay on: which charge the payment is in time for (goesOutInTimeFor). */
  requested_execution_date: string
  executed_at: string | null
  /**
   * A create whose answer was lost, and the signing the order is in: with the
   * payment at the bank and the signing's status, whether the payment waits
   * at the bank unsigned in a signing that stopped (isKeptInStoppedSigning) or
   * that nobody is in (isSignableAgain). Every read of the cover selects
   * them. Optional as those take them: the signed rule (skattekonto-day.ts)
   * reads without them and asks only about signed statuses; any other read
   * without them would count a payment nobody signed.
   */
  outcome_unknown_at?: string | null
  batch_id?: string | null
  /**
   * The order's signing; null for an order in none. PostgREST returns this
   * many-to-one embed as one object, but the generated client types it as an
   * array, so both shapes are accepted and read the same.
   */
  signing: SkattekontoPaymentSigning | SkattekontoPaymentSigning[] | null
  /** It may be signed whatever the bank last said of it: marked by what reads the cover (markMaybeSigned). */
  maybe_signed?: boolean
}

/**
 * Whether an order is on its way to the bank, so it covers its amount. A
 * payment a stopped signing kept at the bank unsigned (isKeptInStoppedSigning)
 * never is: nothing offers it for signing again, the bank pays nothing
 * unsigned, and it waits there until a person cancels it, so counting it
 * would hide a real shortfall on the skattekonto for as long as it is left.
 * A payment waiting for its signature, its BankID open (awaiting_signature) or
 * nobody in its signing (isSignableAgain: the bank refused to start the
 * BankID, or never said how it ended), is on its way only while that signing
 * can still finish: for UNANSWERED_SIGNING_MINUTES after it started, where
 * the status sync stops waiting for the BankID too. Past it, a payment nobody
 * signed would hide a real shortfall on the skattekonto for as long as the
 * bank cannot be read (crm#1721) or nobody presses Signera igen. The window
 * runs from the signing's start, or from when it was made when no BankID of it
 * started, so a failed status read never extends it, and nothing is
 * cancelled here: the order stays as it is, and Hem and the Skattekonto page
 * ask for the money again. A signing whose BankID finished (the bank is still
 * confirming it) counts at any age, as does every status a read moves the
 * order on to. So does a payment the bank does not find (isNotFoundAtBank),
 * whatever its signing: it has probably left all the same, and so have the ones
 * that may be signed (maybe_signed). But only until
 * SKATTEKONTO_CREDIT_WINDOW_DAYS after its payment day, for the bank never says
 * that it executed it: from then on the saldo tells whether it came.
 */
export function isSkattekontoPaymentUnderway(
  order: Pick<SkattekontoPaymentOrderCover, 'signing' | 'outcome_unknown_at' | 'batch_id' | 'requested_execution_date' | 'maybe_signed' | keyof NotFoundAtBankFields>,
  nowMs: number,
): boolean {
  if (!UNDERWAY.has(order.status)) return false
  const lost = isNotFoundAtBank(order)
  if (lost || order.maybe_signed) {
    if (addDaysIso(order.requested_execution_date, SKATTEKONTO_CREDIT_WINDOW_DAYS) > todayIsoStockholm(new Date(nowMs))) return true
    if (lost) return false
  }
  const signing = Array.isArray(order.signing) ? (order.signing[0] ?? null) : order.signing
  if (isKeptInStoppedSigning(order, signing?.status)) return false
  if (order.status !== 'awaiting_signature' && !isSignableAgain(order, signing?.status)) return true
  if (!signing) return false
  if (SIGNING_FINISHED_BATCH_STATUSES.has(signing.status)) return true
  const startedAt = Date.parse(signing.signing_started_at ?? signing.created_at ?? '')
  return Number.isFinite(startedAt) && nowMs - startedAt < UNANSWERED_SIGNING_MINUTES * 60_000
}

/**
 * Whether an order on its way goes out in time for a charge due on
 * `dueDate`: the bank pays it by the due date, or, once the due date is so
 * near that a payment made now goes out after it, as soon as that payment
 * would, so asking for another gains nothing. A payment set to a later day
 * is not on the skattekonto when Skatteverket draws (tax is paid the day it
 * is booked there, 62 kap. 2 § SFL): next month's employer contribution,
 * signed ahead, must not hide this month's.
 */
function goesOutInTimeFor(order: Pick<SkattekontoPaymentOrderCover, 'requested_execution_date'>, dueDate: string, nowMs: number): boolean {
  return order.requested_execution_date <= executionDateFor(dueDate, todayIsoStockholm(new Date(nowMs)))
}

/**
 * A deposit Skatteverket has booked on the skattekonto: a skattekonto_transactions
 * row with status 'booked' and a positive belopp_skatteverket ("Inbetalning
 * bokförd 261106"). Rows of any sign may be passed; only deposits are read.
 */
export interface SkattekontoCredit {
  transaktionsdatum: string
  belopp_skatteverket: number | string
}

/**
 * Calendar days after the bank executed a payment within which Skatteverket
 * books it on the skattekonto (it books a Bankgiro deposit days after the
 * bank day: one executed 2026-11-06 was booked 2026-11-11). Past the window
 * the payment is taken to be in the saldo whether or not its deposit was
 * seen, so a deposit the sync never brought cannot hide a shortfall for long.
 */
export const SKATTEKONTO_CREDIT_WINDOW_DAYS = 10

/**
 * Whether an executed order is young enough that its deposit may still be
 * missing from the saldo: executed less than SKATTEKONTO_CREDIT_WINDOW_DAYS
 * ago (Stockholm days). A reader asks for the booked deposits only when one is.
 */
export function mayAwaitSkattekontoCredit(order: Pick<SkattekontoPaymentOrderCover, 'status' | 'executed_at'>, nowMs: number): boolean {
  if (order.status !== 'executed' || order.executed_at === null) return false
  const executedMs = Date.parse(order.executed_at)
  if (!Number.isFinite(executedMs)) return false
  return addDaysIso(todayIsoStockholm(new Date(executedMs)), SKATTEKONTO_CREDIT_WINDOW_DAYS) > todayIsoStockholm(new Date(nowMs))
}

/**
 * The executed orders Skatteverket has not booked yet. Each booked deposit
 * answers one order: same amount to the öre, booked on or after the
 * Stockholm day the bank executed it; orders and deposits are matched oldest
 * first, so two equal payments each find their own.
 */
function executedNotYetCredited(
  orders: readonly SkattekontoPaymentOrderCover[],
  credits: readonly SkattekontoCredit[],
  nowMs: number,
): SkattekontoPaymentOrderCover[] {
  const unused = credits
    .map((c) => ({ day: c.transaktionsdatum, amount: roundOre(Number(c.belopp_skatteverket)), used: false }))
    .filter((c) => c.amount > 0)
    .sort((a, b) => a.day.localeCompare(b.day))
  const executed = orders
    .filter((o) => mayAwaitSkattekontoCredit(o, nowMs))
    .sort((a, b) => Date.parse(a.executed_at!) - Date.parse(b.executed_at!))
  const waiting: SkattekontoPaymentOrderCover[] = []
  for (const order of executed) {
    const executedDay = todayIsoStockholm(new Date(Date.parse(order.executed_at!)))
    const amount = roundOre(Number(order.amount))
    const credit = unused.find((c) => !c.used && c.amount === amount && c.day >= executedDay)
    if (credit) credit.used = true
    else waiting.push(order)
  }
  return waiting
}

/**
 * What the orders cover of a charge due on `dueDate`. Every order on its way
 * to the bank (approved up to accepted, a signing nobody finished only while
 * it can, never one a stopped signing kept at the bank unsigned:
 * isSkattekontoPaymentUnderway) that goes out in time for the charge
 * (goesOutInTimeFor) covers its amount; with `dueDate` null every order on
 * its way does, whatever its day. So does an executed one the saldo does not
 * show yet: one executed after the saldo was fetched, and, when the booked
 * rows of the skattekonto are given (`credits`), one Skatteverket has not
 * booked a deposit for (executedNotYetCredited): the bank executes on the
 * payment day and Skatteverket books the deposit days later, so a saldo
 * fetched in between still lacks it. A draft nobody approved pays nothing.
 * Without a snapshot (fetchedAtMs null) only the orders on their way count,
 * since nothing tells whether an executed one already reached the charge the
 * company reads.
 */
export function skattekontoPaymentsCovering(
  orders: readonly SkattekontoPaymentOrderCover[],
  dueDate: string | null,
  fetchedAtMs: number | null,
  nowMs: number = Date.now(),
  credits?: readonly SkattekontoCredit[] | null,
): number {
  const underway = orders.filter(
    (order) => isSkattekontoPaymentUnderway(order, nowMs) && (dueDate === null || goesOutInTimeFor(order, dueDate, nowMs)),
  )
  if (fetchedAtMs === null) return sumOre(underway.map((order) => Number(order.amount)))
  const afterFetch = orders.filter(
    (order) => order.status === 'executed' && order.executed_at !== null && Date.parse(order.executed_at) > fetchedAtMs,
  )
  const notCredited = credits ? executedNotYetCredited(orders, credits, nowMs).filter((order) => !afterFetch.includes(order)) : []
  return sumOre([...underway, ...afterFetch, ...notCredited].map((order) => Number(order.amount)))
}

/** Far more rows naming Skatteverket than any company has in SKATTEKONTO_CREDIT_WINDOW_DAYS. */
const MAX_BANK_ROWS = 500

/** A bank row that may pay Skatteverket, as skattekontoBankRowCovers reads it. */
export interface SkattekontoBankRow {
  date: string
  value_date: string | null
  amount: number | string
  merchant_name: string | null
  original_description: string | null
  description: string
  counterparty_account: string | null
}

/**
 * The company's bank rows that may pay Skatteverket (mayPaySkatteverket;
 * skattekontoBankRowCovers keeps the ones that do), as far back as a deposit
 * may still be missing from the saldo (SKATTEKONTO_CREDIT_WINDOW_DAYS), booked
 * or not: booking a payment here does not bring it to Skatteverket any sooner.
 * Never an ignored row: that is how the copy of a payment is set aside.
 * One read, capped at MAX_BANK_ROWS, earliest first. Throws on a failed read.
 * `ownOcr` is the company's own (companySkattekontoOcr), or null without one.
 */
export async function readSkattekontoBankRows(
  supabase: SupabaseDataClient,
  companyId: string,
  today: string,
  ownOcr: string | null,
): Promise<SkattekontoBankRow[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select('date, value_date, amount, merchant_name, original_description, description, counterparty_account')
    .eq('company_id', companyId)
    .eq('currency', 'SEK')
    .eq('is_ignored', false)
    .lt('amount', 0)
    .gte('date', addDaysIso(today, -SKATTEKONTO_CREDIT_WINDOW_DAYS))
    .lte('date', today)
    .or(mayPaySkatteverket(ownOcr))
    .order('date', { ascending: false })
    .order('id', { ascending: true })
    .limit(MAX_BANK_ROWS)
  if (error) throw dbError(error)
  return ((data ?? []) as SkattekontoBankRow[]).reverse()
}

/**
 * The payments to Skatteverket made outside the app (the bank's own app, a
 * payment file), which show only as bank rows. Each is on its way to the
 * skattekonto as surely as an order the bank executed, booked here or not, so
 * it covers as one until Skatteverket books its deposit. The bank row of one
 * of the app's own orders (same amount, debitInExecutionWindow) is that order
 * already and adds nothing. An order that pays nothing (a
 * signing nobody finished) has no row: the one found is the payment made
 * instead of it.
 *
 * A row may pay another skattekonto (the owner's private tax), so the caller
 * lets these answer what stands below zero and never a coming charge, which
 * they would hide until it is drawn. `rows` come earliest first, and `ownOcr`
 * as they were read with it.
 */
export function skattekontoBankRowCovers(
  rows: readonly SkattekontoBankRow[],
  orders: readonly SkattekontoPaymentOrderCover[],
  nowMs: number,
  ownOcr: string | null,
): SkattekontoPaymentOrderCover[] {
  // Earliest first on both sides, so two equal payments each find their own row.
  const own = orders
    .filter((order) => order.status === 'executed' || isSkattekontoPaymentUnderway(order, nowMs))
    .sort((a, b) => a.requested_execution_date.localeCompare(b.requested_execution_date))
  const paidOf = (row: SkattekontoBankRow) => roundOre(-Number(row.amount))
  const notAnOrders = (fits: (row: SkattekontoBankRow, order: SkattekontoPaymentOrderCover) => boolean) => (row: SkattekontoBankRow) => {
    const order = own.findIndex((o) => roundOre(Number(o.amount)) === paidOf(row) && fits(row, o))
    if (order >= 0) own.splice(order, 1)
    return order < 0
  }
  return rows
    .filter((row) => isSkatteverketPayment({ ...row, amount: Number(row.amount) }, ownOcr))
    // The bank nearly always pays on the day asked for: those rows find their order first.
    .filter(notAnOrders((row, order) => row.date === order.requested_execution_date))
    .filter(notAnOrders(debitInExecutionWindow))
    .map((row) => ({
      amount: paidOf(row),
      status: 'executed',
      requested_execution_date: row.date,
      // From the start of its day: a saldo fetched that day may hold the deposit, and the booked rows say whether it does.
      executed_at: `${row.date}T00:00:00Z`,
      provider_payment_id: null,
      provider_status_at: null,
      provider_not_found_at: null,
      signing: null,
    }))
}

/**
 * The order possible_duplicate payments are named in, the first being the
 * attention line: those the bank pays first (one signed and not yet out before
 * one executed, which may be an earlier period's), then those waiting for a
 * person to approve or sign them. Pure: the server orders its read
 * by it (skattekonto-day.ts), and the browser the lines of several payments
 * signed together.
 */
export function skattekontoDuplicateRank(payment: { pays: boolean; status?: string }): number {
  return !payment.pays ? 2 : payment.status === 'executed' ? 1 : 0
}
