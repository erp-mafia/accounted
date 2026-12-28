/**
 * One open skattekonto payment per company and execution day
 * (uq_payment_orders_open_skattekonto_per_date, crm#1485). Preparing a
 * payment adds to the day's open order (create_skattekonto_payment_order);
 * this module is the other half: a draft whose day has passed moves to the
 * next banking day when it is approved or signed, and that day may already
 * hold an open order. The move is refused before anything is written, with
 * SKATTEKONTO_PAYMENT_DAY_TAKEN (409), never left to the index as a 500.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationOutcome } from '@/lib/operations/types'
import { addMonthsIso, stockholmWallTimeToUtc, todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { executionDateFor, previousBankDayIso } from '@/lib/payments/bank-days'
import { markMaybeSigned } from './maybe-signed'
import { isNotFoundAtBank, SIGNED_PAYMENT_ORDER_STATUSES, type NotFoundAtBankFields, type PaymentOrderStatus } from './status'
import { isSkattekontoPaymentUnderway, skattekontoDuplicateRank, type SkattekontoPaymentSigning } from './skattekonto-underway'
import type { PaymentOrderRow } from './types'
import type { SkattekontoPaymentWarning } from './prepare-skattekonto'

/**
 * An open skattekonto order: from the draft until the bank accepted it. The
 * database allows one per company and execution day (uq_payment_orders_open_skattekonto_per_date).
 */
export const OPEN_SKATTEKONTO_ORDER_STATUSES = [
  'draft',
  'approved',
  'submitted',
  'awaiting_signature',
  'awaiting_second_signer',
  'accepted',
] as const

/**
 * The day a payment towards a due date goes out unless the person picks
 * another: the banking day before Skatteverket draws, so the money is on the
 * skattekonto by the due date, and never before the earliest day the bank takes.
 */
export function skattekontoPaymentDayFor(dueDate: string, today: string): string {
  return executionDateFor(previousBankDayIso(dueDate), today)
}

/** A day's open skattekonto order, as the one-per-day rule reads it. */
export interface OpenSkattekontoOrder {
  id: string
  status: string
  amount: number | string
  batch_id: string | null
}

/** The open skattekonto order on a day (the index allows one), or null. */
export async function readOpenSkattekontoOrderOnDay(
  client: SupabaseClient,
  companyId: string,
  day: string,
): Promise<OpenSkattekontoOrder | null> {
  const { data, error } = await client
    .from('payment_orders')
    .select('id, status, amount, batch_id')
    .eq('company_id', companyId)
    .eq('purpose', 'skattekonto')
    .eq('requested_execution_date', day)
    .in('status', [...OPEN_SKATTEKONTO_ORDER_STATUSES])
  if (error) throw error
  return ((data ?? []) as OpenSkattekontoOrder[])[0] ?? null
}

/**
 * Whether a day's open order is in payment: claimed for signing, signed, or
 * at the bank. A new payment on that day is then refused
 * (SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT). An order nobody signed yet (a
 * draft, or approved and not claimed for signing) takes a new payment as an
 * addition instead. In payment is not paying: only a signed or executed order
 * pays a declaration (isSkattekontoPaymentSigned).
 */
export function isSkattekontoDayInPayment(order: Pick<OpenSkattekontoOrder, 'status' | 'batch_id'>): boolean {
  return (order.status !== 'draft' && order.status !== 'approved') || !!order.batch_id
}

/** A bank payment to the skattekonto made towards a due date (readSkattekontoPaymentsTowards). */
export interface SkattekontoPaymentTowards extends OpenSkattekontoOrder, NotFoundAtBankFields {
  requested_execution_date: string
  /** The order's signing, as Hem's cover rule reads it (SkattekontoPaymentOrderCover). */
  signing: SkattekontoPaymentSigning | SkattekontoPaymentSigning[] | null
  /** It may be signed whatever the bank last said of it (markMaybeSigned). */
  maybe_signed?: boolean
}

/**
 * Whether a bank payment to the skattekonto will pay: executed, or signed, so
 * the bank pays it on its date unless it is cancelled there
 * (SIGNED_PAYMENT_ORDER_STATUSES). One waiting for its BankID counts only
 * while that signing can still finish, or once it finished, as Hem reads it
 * (isSkattekontoPaymentUnderway): a BankID nobody finished, which the status
 * sync cannot read, never pays. One that reached the bank unsigned
 * (submitted) never executes (status.ts), and one claimed for signing is not
 * signed yet: both are in payment for the day (isSkattekontoDayInPayment),
 * and neither pays. One the bank does not find (isNotFoundAtBank) is read as
 * one that pays, whatever was heard of its signing: it has probably left. So
 * is one that may be signed all the same (maybe_signed).
 */
export function isSkattekontoPaymentSigned(
  order: Pick<SkattekontoPaymentTowards, 'signing' | 'requested_execution_date' | 'maybe_signed' | keyof NotFoundAtBankFields>,
  nowMs: number,
): boolean {
  if (order.status === 'executed' || order.maybe_signed || isNotFoundAtBank(order)) return true
  return SIGNED_PAYMENT_ORDER_STATUSES.has(order.status as PaymentOrderStatus) && isSkattekontoPaymentUnderway(order, nowMs)
}

/**
 * The bank payments to the skattekonto made towards a due date: in payment
 * (claimed for signing, signed or at the bank) or executed, on a day from the
 * one it goes out on by default (the banking day before the draw) through the
 * due date itself, where a payment signed on that banking day after the
 * bank's cut-off goes out. The days do not move with today, and the next due
 * date's payment goes out on its own banking day before, a month later. A
 * payment made after the due date, or on a day picked earlier, is not read:
 * the orders do not record which declaration they pay, and such a day may be
 * another period's. A draft, or an approved order nobody claimed for signing,
 * is left out: a new payment joins it. Of the rest, only a signed or executed
 * one pays (isSkattekontoPaymentSigned). Earliest day first.
 */
export async function readSkattekontoPaymentsTowards(
  client: SupabaseClient,
  companyId: string,
  dueDate: string,
): Promise<SkattekontoPaymentTowards[]> {
  const { data, error } = await client
    .from('payment_orders')
    .select(
      'id, status, amount, batch_id, requested_execution_date, provider_payment_id, provider_status_at, provider_not_found_at, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at)',
    )
    .eq('company_id', companyId)
    .eq('purpose', 'skattekonto')
    .gte('requested_execution_date', previousBankDayIso(dueDate))
    .lte('requested_execution_date', dueDate)
    .in('status', [...OPEN_SKATTEKONTO_ORDER_STATUSES, 'executed'])
  if (error) throw error
  return (await markMaybeSigned(client, companyId, (data ?? []) as SkattekontoPaymentTowards[]))
    .filter((order) => order.status === 'executed' || isSkattekontoDayInPayment(order))
    .sort((a, b) => a.requested_execution_date.localeCompare(b.requested_execution_date))
}

/**
 * Whether a bank payment to the skattekonto pays a declaration: it is signed
 * or executed (isSkattekontoPaymentSigned), and its amount is the
 * declaration's, to the öre, as the dialog's possible_duplicate reads a
 * payment of the same amount (prepare-skattekonto.ts). The orders do not
 * record which declaration they pay, and a larger one on the same day may be
 * another declaration's (the momsdeklaration is often due the same 12th as
 * the AGI), so a larger amount is never read as paying this one.
 */
export function skattekontoPaymentPaysDeclaration(
  payment: Pick<SkattekontoPaymentTowards, 'amount' | 'signing' | 'requested_execution_date' | 'maybe_signed' | keyof NotFoundAtBankFields>,
  declared: number,
  nowMs: number,
): boolean {
  const owed = roundOre(declared)
  return isSkattekontoPaymentSigned(payment, nowMs) && owed > 0 && roundOre(Number(payment.amount)) === owed
}

export const SKATTEKONTO_DAY_TAKEN = 'SKATTEKONTO_PAYMENT_DAY_TAKEN'

type Refusal = Extract<OperationOutcome<never>, { ok: false }>

/** The unique index answered: another open skattekonto order got the day first. */
export function isDayTakenError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505'
}

export function dayTakenRefusal(orderId: string, day: string, holder: { id: string; status: string } | null): Refusal {
  return {
    ok: false,
    code: SKATTEKONTO_DAY_TAKEN,
    details: {
      payment_order_id: orderId,
      requested_execution_date: day,
      ...(holder ? { existing_payment_order_id: holder.id, existing_status: holder.status } : {}),
    },
  }
}

/**
 * The first skattekonto order in `moves` whose new day is held by another
 * open skattekonto order (or by an earlier order of the same selection), as
 * a refusal; null when every move is free. Orders of other purposes are not
 * read: the index covers the skattekonto alone.
 */
export async function skattekontoDayRefusal(
  client: SupabaseClient,
  companyId: string,
  moves: Array<{ order: Pick<PaymentOrderRow, 'id' | 'purpose'>; to: string }>,
): Promise<Refusal | null> {
  const skattekonto = moves.filter((m) => m.order.purpose === 'skattekonto')
  if (skattekonto.length === 0) return null
  const days = [...new Set(skattekonto.map((m) => m.to))]
  const { data, error } = await client
    .from('payment_orders')
    .select('id, status, requested_execution_date')
    .eq('company_id', companyId)
    .eq('purpose', 'skattekonto')
    .in('requested_execution_date', days)
    .in('status', [...OPEN_SKATTEKONTO_ORDER_STATUSES])
  if (error) throw error
  const open = (data ?? []) as Array<{ id: string; status: string; requested_execution_date: string }>
  const moving = new Set(skattekonto.map((m) => m.order.id))
  const claimed = new Map<string, string>()
  for (const { order, to } of skattekonto) {
    const holder = open.find((o) => o.requested_execution_date === to && !moving.has(o.id))
    if (holder) return dayTakenRefusal(order.id, to, holder)
    const earlier = claimed.get(to)
    if (earlier) return dayTakenRefusal(order.id, to, { id: earlier, status: 'draft' })
    claimed.set(to, order.id)
  }
  return null
}

/** A bank payment to the skattekonto that may already pay a declaration (possible_duplicate). */
export interface SkattekontoPaymentLike extends NotFoundAtBankFields {
  id: string
  status: PaymentOrderStatus
  amount: number | string
  requested_execution_date: string
  executed_at: string | null
  created_at: string
  /** The order's signing, as the signed rule reads it (skattekonto-underway.ts). */
  signing: SkattekontoPaymentSigning | SkattekontoPaymentSigning[] | null
  /** It may be signed, though the bank says that it is not (maybe-signed.ts). */
  maybe_signed?: boolean
  /** Executed or signed: the bank pays it (skattekontoPaymentPaysDeclaration). */
  pays: boolean
}

/**
 * The bank payments to the skattekonto made since `since` for exactly
 * `amount`: each may already pay the declaration. Executed, or not gone out
 * yet (from the draft to accepted by the bank): the database holds one open
 * order per execution day, not one per company (create_skattekonto_payment_order),
 * so an unsigned order left by a signing that never finished takes a new
 * payment on its own day as an addition, and on another day stands beside it
 * as a second payment. Every one is answered, in no particular order: the
 * warnings are put in order by payingFirst.
 */
export async function readSkattekontoPaymentsLike(
  supabase: SupabaseClient,
  companyId: string,
  amount: number,
  since: string,
): Promise<SkattekontoPaymentLike[]> {
  return (await readSkattekontoPaymentsSince(supabase, companyId, since)).filter((row) => roundOre(Number(row.amount)) === amount)
}

/**
 * The company's bank payments to the skattekonto made from the Swedish
 * calendar day `since` on (its midnight in Stockholm, not in UTC) that have
 * not ended unpaid, each with whether it pays (skattekontoPaymentPaysDeclaration
 * of its own amount): the one read readSkattekontoPaymentsLike and
 * skattekontoOrdersDuplicates match amounts in.
 */
async function readSkattekontoPaymentsSince(supabase: SupabaseClient, companyId: string, since: string): Promise<SkattekontoPaymentLike[]> {
  const { data, error } = await supabase
    .from('payment_orders')
    .select(
      'id, status, amount, batch_id, requested_execution_date, executed_at, created_at, provider_payment_id, provider_status_at, provider_not_found_at, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at)',
    )
    .eq('company_id', companyId)
    .eq('purpose', 'skattekonto')
    .in('status', [...OPEN_SKATTEKONTO_ORDER_STATUSES, 'executed'])
    .gte('created_at', stockholmWallTimeToUtc(since, '00:00').toISOString())
  if (error) throw error
  const nowMs = Date.now()
  return (await markMaybeSigned(supabase, companyId, (data ?? []) as Array<Omit<SkattekontoPaymentLike, 'pays'>>)).map((row) => ({
    ...row,
    pays: skattekontoPaymentPaysDeclaration(row, roundOre(Number(row.amount)), nowMs),
  }))
}

/** The order the possible_duplicate warnings are given in (skattekontoDuplicateRank). */
export function payingFirst(row: SkattekontoPaymentLike): number {
  return skattekontoDuplicateRank(row)
}

/** The possible_duplicate warning for a payment of the same amount. */
export function possibleDuplicateOf(paid: SkattekontoPaymentLike): SkattekontoPaymentWarning {
  return {
    code: 'possible_duplicate',
    payment_order_id: paid.id,
    executed_at: paid.executed_at,
    status: paid.status,
    requested_execution_date: paid.requested_execution_date,
    pays_declaration: paid.pays,
    ...(isNotFoundAtBank(paid) ? { not_found_at_bank: true } : {}),
    ...(paid.maybe_signed ? { maybe_signed: true } : {}),
  }
}

/** A skattekonto order about to be signed, as the duplicate check reads it. */
export interface SkattekontoOrderToSign {
  id: string
  amount: number | string
  created_at: string
}

/**
 * The possible_duplicate warnings, by order id, for skattekonto orders about
 * to be signed (Betalningar, Hem's Signera row, a signing link): the check a
 * new payment gets (the same read, in payingFirst order) for each order's own
 * amount, so a payment is named the same way when it is made and when it is
 * signed. An order does not record the declaration it pays, and one made in
 * a month pays that month's declaration or the month before's (an AGI is paid
 * from its own month on, paid_from), so the payments named are those made
 * from the first day of the month before the order's own. Only the order
 * itself is left out: another of the same amount signed in the same BankID is
 * the double payment itself, and is named. One read for all the orders, from
 * the earliest of their days, whatever their number.
 */
export async function skattekontoOrdersDuplicates(
  supabase: SupabaseClient,
  companyId: string,
  orders: readonly SkattekontoOrderToSign[],
): Promise<Map<string, SkattekontoPaymentWarning[]>> {
  const named = new Map<string, SkattekontoPaymentWarning[]>()
  if (orders.length === 0) return named
  const sinceOf = (order: SkattekontoOrderToSign) => addMonthsIso(`${todayIsoStockholm(new Date(order.created_at)).slice(0, 7)}-01`, -1)
  const rows = await readSkattekontoPaymentsSince(supabase, companyId, orders.map(sinceOf).sort()[0]!)
  for (const order of orders) {
    const amount = roundOre(Number(order.amount))
    const since = sinceOf(order)
    named.set(
      order.id,
      rows
        .filter((row) => row.id !== order.id && roundOre(Number(row.amount)) === amount && todayIsoStockholm(new Date(row.created_at)) >= since)
        .sort((a, b) => payingFirst(a) - payingFirst(b))
        .map(possibleDuplicateOf),
    )
  }
  return named
}
