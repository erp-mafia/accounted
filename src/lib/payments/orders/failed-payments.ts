/**
 * Bank payments the bank did not carry out: rejected (it refused the
 * payment, often days after the signing), failed (it refused the
 * instruction, or the payment failed there), or cancelled for a reason about
 * the payment (it refused one payment of a signing and closed it with the
 * others, bankRefusedStatus). All are final; nothing at the bank pays them
 * any more. Nor does it pay one it holds unsigned in a signing that stopped
 * (isKeptInStoppedSigning), until a person cancels it and makes it again.
 *
 * Open Payments has no payment webhooks. A final status arrives by polling:
 * while a person watches the signing (the signing poll, the follow-up after
 * BankID) or later in the status sync, when nobody is looking. Two surfaces
 * tell the company, so a missed payment is not first found when the supplier
 * chases it (accounted#143), or when an employee has no pay on payday:
 *
 * - the Att göra rows, derived here on every read, nothing written:
 *   "Betalningen till {mottagare} gick inte igenom"
 *   (listInvoicesAfterFailedPayment), "Löneutbetalningen till {anställd} gick
 *   inte igenom" (listSalariesAfterFailedPayment) and "Betalningen till
 *   {mottagare} signerades aldrig" (listPaymentsInStoppedSignings);
 * - the mail to the people behind a payment the bank refused
 *   (outcome-notify.ts), once.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { SALARY_PAYOUT_WINDOW_DAYS } from '@/lib/transactions/salary-run-payouts'
import type { InvoicePaymentFailedDue, PaymentsInStoppedSigningDue, SalaryPaymentsFailedDue } from '@/lib/worklist/types'
import { PAYABLE_SUPPLIER_INVOICE_STATUSES } from '../batch-eligibility'
import { PAYMENT_REFUSAL_CODES } from './failed-payment-reason'
import { payKey, salariesThatLeft, type SalaryPayment } from './salary-looks-paid'
import { embeddedStatusOf, endedAtBank, isKeptInStoppedSigning, type EmbeddedStatus, type PaymentOrderStatus } from './status'

export const FAILED_PAYMENT_ORDER_STATUSES = ['rejected', 'failed'] as const satisfies readonly PaymentOrderStatus[]

/**
 * Whether the bank refused an order's payment, and as what it is told:
 * rejected or failed as stored, or 'rejected' for a cancelled order that
 * holds the bank's reason about the payment (PAYMENT_REFUSAL_CODES) and still
 * names the payment the bank closed (provider_payment_id): the bank refused it
 * in a signing and closed it (endFailedSigning, then applyProviderState). A
 * cancel a person made (cancelled_by) is none. Nor is an order cancelled after
 * it went back to approved, which the bank held nothing for (an older reason
 * may stay on it, release_payment_order). Nor is a code that only says how a
 * signing ended, which the other payments of that signing hold: so a basket
 * closed for one payment tells about that one alone. Null when the bank did
 * not refuse it.
 */
export function bankRefusedStatus(order: {
  status: string
  cancelled_by: string | null
  provider_payment_id: string | null
  provider_error_code: string | null
}): (typeof FAILED_PAYMENT_ORDER_STATUSES)[number] | null {
  if (order.status === 'rejected' || order.status === 'failed') return order.status
  const refused =
    order.status === 'cancelled' &&
    !order.cancelled_by &&
    Boolean(order.provider_payment_id) &&
    order.provider_error_code !== null &&
    PAYMENT_REFUSAL_CODES.includes(order.provider_error_code)
  return refused ? 'rejected' : null
}

/** bankRefusedStatus as a PostgREST .or() filter on payment_orders: the read that finds them. */
export const BANK_REFUSED_ORDER_FILTER = `status.in.(${FAILED_PAYMENT_ORDER_STATUSES.join(',')}),and(status.eq.cancelled,cancelled_by.is.null,provider_payment_id.not.is.null,provider_error_code.in.(${PAYMENT_REFUSAL_CODES.join(',')}))`

/** The statuses an order the bank refused ends in (bankRefusedStatus): where to look for the move that ended it. */
export const BANK_REFUSED_END_STATUSES = [...FAILED_PAYMENT_ORDER_STATUSES, 'cancelled'] as const satisfies readonly PaymentOrderStatus[]

/**
 * How many failed orders one read considers, newest first. Ids travel in the
 * GET query string of the reads after it (150 is the worklist's ceiling for
 * an .in() filter); a company with more than this many failed payments of
 * unpaid invoices has a problem the first rows already show.
 */
const SCAN_CAP = 100

interface FailedOrderRow {
  id: string
  supplier_invoice_id: string
  status: string
  cancelled_by: string | null
  provider_payment_id: string | null
  amount: number | string
  currency: string
  payee_name: string
  provider_error_code: string | null
  provider_status_at: string | null
  created_at: string
}

/**
 * Supplier invoices whose newest bank payment the bank refused
 * (bankRefusedStatus), and that still need paying (lib/worklist payment_failed), most
 * pressing due date first.
 *
 * An invoice counts while its newest payment order (by created_at) is one the
 * bank refused and the invoice is still payable
 * (PAYABLE_SUPPLIER_INVOICE_STATUSES, the betalfil's own rule). It leaves when a
 * person makes a new payment of it (any newer order, a cancelled one too: a
 * person acted), or when the invoice is paid, credited or settled any other
 * way. A salary has its own list (listSalariesAfterFailedPayment). A
 * skattekonto payment that did not go through is back in "Betala in till
 * Skatteverket" already (a rejected order covers no charge,
 * skattekonto-underway.ts); its people get the mail.
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function listInvoicesAfterFailedPayment(supabase: SupabaseClient, companyId: string): Promise<InvoicePaymentFailedDue[]> {
  const { data: failedData, error: failedError } = await supabase
    .from('payment_orders')
    .select('id, supplier_invoice_id, status, cancelled_by, provider_payment_id, amount, currency, payee_name, provider_error_code, provider_status_at, created_at')
    .eq('company_id', companyId)
    .eq('purpose', 'supplier_invoice')
    .or(BANK_REFUSED_ORDER_FILTER)
    .not('supplier_invoice_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(SCAN_CAP)
  if (failedError) throw failedError
  // The newest failed order of each invoice; older ones are history.
  const latestFailed = new Map<string, FailedOrderRow>()
  for (const row of (failedData ?? []) as FailedOrderRow[]) {
    if (!bankRefusedStatus(row)) continue
    if (!latestFailed.has(row.supplier_invoice_id)) latestFailed.set(row.supplier_invoice_id, row)
  }
  if (latestFailed.size === 0) return []
  const invoiceIds = [...latestFailed.keys()]

  const [orders, invoices] = await Promise.all([
    supabase.from('payment_orders').select('id, supplier_invoice_id, created_at').eq('company_id', companyId).in('supplier_invoice_id', invoiceIds),
    supabase
      .from('supplier_invoices')
      .select('id, status, supplier_invoice_number, arrival_number, due_date')
      .eq('company_id', companyId)
      .in('id', invoiceIds),
  ])
  if (orders.error) throw orders.error
  if (invoices.error) throw invoices.error

  const newestCreated = new Map<string, number>()
  for (const row of (orders.data ?? []) as Array<{ supplier_invoice_id: string; created_at: string }>) {
    const at = Date.parse(row.created_at)
    if (at > (newestCreated.get(row.supplier_invoice_id) ?? -Infinity)) newestCreated.set(row.supplier_invoice_id, at)
  }
  const payable: ReadonlySet<string> = new Set(PAYABLE_SUPPLIER_INVOICE_STATUSES)
  const due: InvoicePaymentFailedDue[] = []
  for (const invoice of (invoices.data ?? []) as Array<{
    id: string
    status: string
    supplier_invoice_number: string | null
    arrival_number: number | null
    due_date: string | null
  }>) {
    const failed = latestFailed.get(invoice.id)
    if (!failed || !payable.has(invoice.status)) continue
    // A newer order of the invoice is a new attempt, whatever became of it.
    if ((newestCreated.get(invoice.id) ?? -Infinity) > Date.parse(failed.created_at)) continue
    due.push({
      kind: 'supplier_invoice',
      payment_order_id: failed.id,
      supplier_invoice_id: invoice.id,
      payee_name: failed.payee_name,
      supplier_invoice_number: invoice.supplier_invoice_number,
      arrival_number: invoice.arrival_number,
      due_date: invoice.due_date,
      amount: Number(failed.amount),
      currency: failed.currency,
      status: bankRefusedStatus(failed)!,
      reason_code: failed.provider_error_code,
      ended_at: failed.provider_status_at,
    })
  }
  return due.sort((a, b) => (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999') || a.payment_order_id.localeCompare(b.payment_order_id))
}

/** Payments told in one Att göra row: whom they were to, by name, and what they come to. */
function toldTogether<T extends { payee_name: string; amount: number | string; currency: string }>(orders: readonly T[], keyOf: (order: T) => string) {
  const groups = new Map<string, T[]>()
  for (const order of orders) groups.set(keyOf(order), [...(groups.get(keyOf(order)) ?? []), order])
  return [...groups.values()].map((group) => ({
    group,
    told: {
      payee_names: group.map((order) => order.payee_name).sort((a, b) => a.localeCompare(b, 'sv')),
      amount: sumOre(group.map((order) => Number(order.amount))),
      currency: group[0].currency,
    },
  }))
}

/** Where the read of a company's ended salary payments stops, the newest first: years of them, while the list below looks back a week. */
const MOST_ENDED = 2_000

/** What a pay of a corrected run waits for, on its last correction. */
export interface PayToSettle {
  /** The run to open: that correction, or the corrected run itself when it has none. */
  run_id: string
  /** Somebody has said there that the salary is not paid, and the correction has yet to pay it; otherwise it asks. */
  to_pay: boolean
}

/**
 * Which of these pays of corrected runs still wait for a person, by payKey.
 * The runs and their corrections are payroll's, which this module does not
 * import, so the caller hands its answer in (earlierPaysToSettle,
 * lib/salary/payment/earlier-pay.ts).
 */
export type ReadPaysToSettle = (
  supabase: SupabaseClient,
  companyId: string,
  pays: ReadonlyArray<{ salary_run_id: string; employee_id: string }>,
) => Promise<ReadonlyMap<string, PayToSettle>>

interface EndedSalaryRow {
  id: string
  salary_run_id: string
  employee_id: string
  status: PaymentOrderStatus
  amount: number | string
  currency: string
  payee_name: string
  requested_execution_date: string
  provider_payment_id: string | null
  provider_error_code: string | null
  cancelled_by: string | null
  signed_at: string | null
  created_at: string
  updated_at: string
}

/**
 * Salaries whose bank payment ended without paying them (endedAtBank), and
 * that still need paying (lib/worklist payment_failed): one row for the
 * payments of a run that ended for the same reason, earliest payday first.
 *
 * Nothing else asks for them: a cancelled supplier payment gives its invoice
 * back to "Betala N leverantörsfakturor", and a salary has no such row. So a
 * salary counts while no payment of it is open or executed, told as the newest
 * that ended at the bank. It leaves with a payment file of its run made
 * since (the bank may take the file as one debit, so no row of the salary's
 * own amount need follow), and when the bank shows that it has left another
 * way, from whichever account (salariesThatLeft). Its run being marked paid
 * says nothing: booking a run marks it, whatever became of its payments.
 *
 * A corrected run takes no payments. Its row opens the last correction, which
 * asks whether the salary is paid (lib/salary/payment/earlier-pay.ts), and
 * leaves when it is, or once the correction has a payment or a payment file
 * that pays it.
 *
 * The row ends SALARY_PAYOUT_WINDOW_DAYS after payday, after the payment's own
 * day or after the day it ended, whichever is last: no later bank row is read
 * as the pay, so one paid another way then could never leave.
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function listSalariesAfterFailedPayment(
  supabase: SupabaseClient,
  companyId: string,
  readPaysToSettle: ReadPaysToSettle,
  today: string = todayIsoStockholm(),
): Promise<SalaryPaymentsFailedDue[]> {
  const ended = await fetchAllRows<EndedSalaryRow>(
    ({ from, to }) =>
      supabase
        .from('payment_orders')
        .select(
          'id, salary_run_id, employee_id, status, amount, currency, payee_name, requested_execution_date, provider_payment_id, provider_error_code, cancelled_by, signed_at, created_at, updated_at',
        )
        .eq('company_id', companyId)
        .eq('purpose', 'salary')
        .in('status', BANK_REFUSED_END_STATUSES)
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to),
    { maxRows: MOST_ENDED },
  )
  // Read newest first: the first of each pay is its newest, older ones are history.
  const newest = new Map<string, EndedSalaryRow>()
  for (const order of ended.filter(endedAtBank)) {
    if (!newest.has(payKey(order))) newest.set(payKey(order), order)
  }
  if (newest.size === 0) return []

  const { data, error } = await readInSlices<{ id: string; status: string; payment_date: string; payment_file_generated_at: string | null }>(
    [...new Set([...newest.values()].map((order) => order.salary_run_id))],
    (slice) => supabase.from('salary_runs').select('id, status, payment_date, payment_file_generated_at').eq('company_id', companyId).in('id', slice),
  )
  if (error) throw error
  const runs = new Map(data.map((run) => [run.id, run]))
  const since = addDaysIso(today, -SALARY_PAYOUT_WINDOW_DAYS)
  const stopped = [...newest.values()].filter((order) => {
    const run = runs.get(order.salary_run_id)
    if (!run) return false
    const days = [run.payment_date, order.requested_execution_date, todayIsoStockholm(new Date(order.updated_at))]
    if (days.every((day) => day < since)) return false
    return !run.payment_file_generated_at || Date.parse(run.payment_file_generated_at) <= Date.parse(order.updated_at)
  })
  if (stopped.length === 0) return []

  const isCorrected = (order: EndedSalaryRow) => runs.get(order.salary_run_id)!.status === 'corrected'
  const corrected = stopped.filter(isCorrected)
  const [toSettle, paying, left] = await Promise.all([
    corrected.length > 0 ? readPaysToSettle(supabase, companyId, corrected) : new Map<string, PayToSettle>(),
    fetchAllRows<Pick<EndedSalaryRow, 'salary_run_id' | 'employee_id'>>(({ from, to }) =>
      supabase
        .from('payment_orders')
        .select('id, salary_run_id, employee_id')
        .eq('company_id', companyId)
        .in('salary_run_id', [...new Set(stopped.map((order) => order.salary_run_id))])
        .not('status', 'in', `(${BANK_REFUSED_END_STATUSES.join(',')})`)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    // Whichever account it left from: a pay one bank refused is often made from another.
    salariesThatLeft(supabase, companyId, stopped.map((order) => ({ ...order, cash_account_id: null }))),
  ])
  const covered = new Set(paying.map(payKey))
  const due = stopped
    .filter((order) => !covered.has(payKey(order)) && !left.has(order.id) && (!isCorrected(order) || toSettle.has(payKey(order))))
    .map((order) => {
      const refused = bankRefusedStatus(order)
      const correction = toSettle.get(payKey(order))
      return {
        ...order,
        status: refused ?? ('cancelled' as const),
        // How a BankID ended is no reason once the payment is closed: only the bank's own refusal is told.
        reason_code: refused && order.provider_error_code,
        next: !correction ? ('pay' as const) : correction.to_pay ? ('pay_on_correction' as const) : ('answer_on_correction' as const),
        open_run_id: correction?.run_id ?? order.salary_run_id,
      }
    })
  return toldTogether(due, (order) => [order.salary_run_id, order.status, order.reason_code, order.next].join(':'))
    .map(({ group: [{ salary_run_id, open_run_id, status, reason_code, next }], told }): SalaryPaymentsFailedDue => ({
      kind: 'salary',
      salary_run_id,
      open_run_id,
      next,
      due_date: runs.get(salary_run_id)!.payment_date,
      status,
      reason_code,
      ...told,
    }))
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.payee_names[0].localeCompare(b.payee_names[0], 'sv'))
}

interface UnsignedAtBankRow extends SalaryPayment {
  status: PaymentOrderStatus
  currency: string
  payee_name: string
  provider_payment_id: string | null
  provider_error_code: string | null
  outcome_unknown_at: string | null
  batch_id: string | null
  signing: EmbeddedStatus
  supplier_invoice: EmbeddedStatus
}

/**
 * Payments the bank holds unsigned in a signing that stopped
 * (isKeptInStoppedSigning), whatever they were to pay (lib/worklist
 * payment_failed): one row for those that stopped for the same reason, the
 * earliest payment day first. The payment is still open, so it covers its
 * invoice or its salary and nothing else asks for them, and it cannot be
 * signed again. Each leaves when a person cancels it on Betalningar.
 *
 * Not the skattekonto, whose own row asks for the money again
 * (skattekonto-underway.ts), nor one of an invoice that needs no payment any
 * more, nor a salary the bank shows has left another way, from whichever
 * account (salariesThatLeft).
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function listPaymentsInStoppedSignings(supabase: SupabaseClient, companyId: string): Promise<PaymentsInStoppedSigningDue[]> {
  const rows = await fetchAllRows<UnsignedAtBankRow>(({ from, to }) =>
    supabase
      .from('payment_orders')
      .select(
        'id, status, amount, currency, payee_name, salary_run_id, employee_id, cash_account_id, requested_execution_date, created_at, provider_payment_id, provider_error_code, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status), supplier_invoice:supplier_invoices(status)',
      )
      .eq('company_id', companyId)
      .eq('status', 'submitted')
      .neq('purpose', 'skattekonto')
      .order('id', { ascending: true })
      .range(from, to),
  )
  const payable: ReadonlySet<string | null> = new Set(PAYABLE_SUPPLIER_INVOICE_STATUSES)
  const kept = rows.filter(
    (row) => isKeptInStoppedSigning(row, embeddedStatusOf(row.signing)) && (!row.supplier_invoice || payable.has(embeddedStatusOf(row.supplier_invoice))),
  )
  const left = await salariesThatLeft(supabase, companyId, kept.map((order) => ({ ...order, cash_account_id: null })))
  return toldTogether(kept.filter((order) => !left.has(order.id)), (order) => [order.currency, order.provider_error_code].join(':'))
    .map(({ group, told }): PaymentsInStoppedSigningDue => ({
      kind: 'stopped_signing',
      due_date: group.map((order) => order.requested_execution_date).sort()[0],
      status: 'unsigned',
      reason_code: group[0].provider_error_code,
      ...told,
    }))
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.payee_names[0].localeCompare(b.payee_names[0], 'sv'))
}
