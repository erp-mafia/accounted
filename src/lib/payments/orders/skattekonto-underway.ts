/**
 * What the company's bank payments to the skattekonto (payment_orders with
 * purpose 'skattekonto') already cover and the synced saldo cannot show yet.
 * Dependency-free on purpose: Hem's Betala row and the payment dialog read it
 * on the server (lib/worklist/categories.ts), the Skattekonto page's own
 * shortfall line in the browser, and the two must never disagree.
 */
import { roundOre, sumOre } from '@/lib/money'
import { addDaysIso, daysBetweenIso, todayIsoStockholm } from '@/lib/dates/iso'
import { executionDateFor } from '@/lib/payments/bank-days'
import { isSkatteverketPayment } from '@/lib/bookkeeping/skatteverket-payment'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { isKeptInStoppedSigning, isSignableAgain, SIGNING_FINISHED_BATCH_STATUSES, UNANSWERED_SIGNING_MINUTES } from './status'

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
 * isKeptInStoppedSigning and isSignableAgain read:
 * `requested_execution_date, provider_payment_id, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at, created_at)`.
 */
export interface SkattekontoPaymentSigning {
  status: string
  signing_started_at: string | null
  /** When the signing was made, for one whose BankID never started. Optional for the signed rule alone (skattekonto-day.ts), which asks only about signed statuses. */
  created_at?: string | null
}

export interface SkattekontoPaymentOrderCover {
  amount: number | string
  status: string
  /** YYYY-MM-DD the bank is asked to pay on: which charge the payment is in time for (goesOutInTimeFor). */
  requested_execution_date: string
  executed_at: string | null
  /**
   * The payment at the bank, a create whose answer was lost, and the signing
   * the order is in: with the signing's status, whether the payment waits at
   * the bank unsigned in a signing that stopped (isKeptInStoppedSigning) or
   * that nobody is in (isSignableAgain). Every read of the cover selects
   * them. Optional as those take them: the signed rule (skattekonto-day.ts)
   * reads without them and asks only about signed statuses; any other read
   * without them would count a payment nobody signed.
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
 * order on to.
 */
export function isSkattekontoPaymentUnderway(
  order: Pick<SkattekontoPaymentOrderCover, 'status' | 'signing' | 'provider_payment_id' | 'outcome_unknown_at' | 'batch_id'>,
  nowMs: number,
): boolean {
  if (!UNDERWAY.has(order.status)) return false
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
 * Stockholm day the bank executed it; the orders are matched oldest first.
 */
function executedNotYetCredited(
  orders: readonly SkattekontoPaymentOrderCover[],
  credits: readonly SkattekontoCredit[],
  nowMs: number,
): SkattekontoPaymentOrderCover[] {
  const unused = credits
    .map((c) => ({ day: c.transaktionsdatum, amount: roundOre(Number(c.belopp_skatteverket)), used: false }))
    .filter((c) => c.amount > 0)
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
  // Which deposits the saldo holds, by Skatteverket's own date: the saldo
  // fetched on a day holds every deposit booked on or before that day, and none
  // booked after it. When our sync stored the row says nothing about that: a
  // read between a sync's row writes and its new snapshot pairs an old saldo
  // with newer rows, and a row a sync skipped can be stored a sync later.
  const fetchDay = todayIsoStockholm(new Date(fetchedAtMs))
  const inSaldo = credits?.filter((credit) => credit.transaktionsdatum <= fetchDay) ?? null
  const notCredited = inSaldo ? executedNotYetCredited(orders, inSaldo, nowMs).filter((order) => !afterFetch.includes(order)) : []
  return sumOre([...underway, ...afterFetch, ...notCredited].map((order) => Number(order.amount)))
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

/** An unbooked bank row the company may have paid Skatteverket with (readSkattekontoBankPayments). */
export interface SkattekontoBankPaymentRow {
  date: string
  amount: number | string
  merchant_name: string | null
  original_description: string | null
  description: string | null
  counterparty_account: string | null
}

/** Days between an executed order's bank day and its own bank row's date that still make them one payment. */
const ORDER_ROW_DAYS = 3

/**
 * The unbooked bank rows of the last SKATTEKONTO_CREDIT_WINDOW_DAYS days that take money out
 * (public.open_bank_rows, lib/transactions/unbooked.ts). skattekontoBankPaymentCovers keeps the
 * ones that pay Skatteverket. Throws on a failed read.
 */
export async function readSkattekontoBankPayments(
  supabase: SupabaseDataClient,
  companyId: string,
  today: string,
): Promise<SkattekontoBankPaymentRow[]> {
  const { data, error } = await supabase
    .from('open_bank_rows')
    .select('date, amount, merchant_name, original_description, description, counterparty_account')
    .eq('company_id', companyId)
    .lt('amount', 0)
    .gte('date', addDaysIso(today, -SKATTEKONTO_CREDIT_WINDOW_DAYS))
    .lte('date', today)
    .order('date', { ascending: true })
    .limit(500)
  if (error) throw new Error(`skattekonto bank payments: ${error.message}`)
  return (data ?? []) as SkattekontoBankPaymentRow[]
}

/**
 * A payment to Skatteverket made outside the app (the bank's own app, a payment file) shows
 * only as a bank row nobody has booked yet. It is on its way to the skattekonto as surely as an
 * executed order: each such row (isSkatteverketPayment) becomes an executed cover dated on its
 * bank day, which skattekontoPaymentsCovering counts until Skatteverket's saldo holds its
 * deposit. A row that is an executed order's own bank row (same amount, within ORDER_ROW_DAYS of
 * its bank day) is that order already and adds nothing.
 */
export function skattekontoBankPaymentCovers(
  rows: readonly SkattekontoBankPaymentRow[],
  orders: readonly SkattekontoPaymentOrderCover[],
): SkattekontoPaymentOrderCover[] {
  const executed = orders
    .filter((o) => o.status === 'executed' && o.executed_at)
    .map((o) => ({ day: todayIsoStockholm(new Date(Date.parse(o.executed_at!))), amount: roundOre(Number(o.amount)), used: false }))
  const covers: SkattekontoPaymentOrderCover[] = []
  for (const row of [...rows].sort((a, b) => a.date.localeCompare(b.date))) {
    const amount = Number(row.amount)
    if (!(amount < 0)) continue
    if (!isSkatteverketPayment({ ...row, amount, description: row.description ?? '' })) continue
    const paid = roundOre(-amount)
    const own = executed.find((o) => !o.used && o.amount === paid && Math.abs(daysBetweenIso(o.day, row.date)) <= ORDER_ROW_DAYS)
    if (own) {
      own.used = true
      continue
    }
    covers.push({
      amount: paid,
      status: 'executed',
      requested_execution_date: row.date,
      executed_at: `${row.date}T12:00:00Z`,
      provider_payment_id: null,
      outcome_unknown_at: null,
      batch_id: null,
      signing: null,
    })
  }
  return covers
}
