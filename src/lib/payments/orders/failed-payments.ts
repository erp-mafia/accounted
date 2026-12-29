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
 *   {mottagare} signerades aldrig" (listPaymentsInStoppedSignings), and the
 *   salary runs, which say it of their own payments (listSalaryPaymentsNotPaidOut);
 * - the mail to the people behind a payment the bank refused
 *   (outcome-notify.ts), once.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { SALARY_PAYOUT_WINDOW_DAYS } from '@/lib/dates/debit-window'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { CorrectedSalariesDue, InvoicePaymentFailedDue, PaymentsInStoppedSigningDue, SalaryPaymentsFailedDue } from '@/lib/worklist/types'
import { PAYABLE_SUPPLIER_INVOICE_STATUSES } from '../batch-eligibility'
import { PAYMENT_REFUSAL_CODES } from './failed-payment-reason'
import { payKey, salariesThatLeft, type SalaryPayment } from './salary-looks-paid'
import { maybeSignedOrders } from './maybe-signed'
import { embeddedStatusOf, endedAtBank, isKeptInStoppedSigning, isNotFoundAtBank, type EmbeddedStatus, type PaymentOrderStatus } from './status'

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
export function toldTogether<T extends { payee_name: string; amount: number | string; currency: string }>(orders: readonly T[], keyOf: (order: T) => string) {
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

/** A salary of a corrected run that waits for a person, on the last correction of the run. */
export interface CorrectedSalary {
  /** That correction, which asks and pays. */
  salary_run_id: string
  employee_id: string
  payee_name: string
  /** What is left to pay the employee; the most it can be until somebody has said what they have got. */
  amount: number
  currency: string
  /** Somebody has said what they have got. */
  answered: boolean
  /** The correction's payday. */
  due_date: string
}

export interface CorrectedSalaries {
  salaries: CorrectedSalary[]
  /** The runs that have a correction to ask, by id: `salaries` holds all that is left to settle of them. */
  of: Set<string>
  /**
   * The pays (payKey) on the corrections of which `salaries` says what is left, if anything: those that a payment had
   * ended for before, and those of whom somebody has said that they have got all of it. A payment to one that ended on
   * the correction itself is a part of that.
   */
  asked: Set<string>
}

/**
 * Reads what the salaries of corrected runs wait for. The corrections are
 * payroll's, which this module does not import, so the caller hands the reader
 * in (correctedSalariesToSettle, lib/salary/payment/earlier-pay.ts).
 */
export type ReadCorrectedSalaries = (supabase: SupabaseClient, companyId: string, correctedRunIds: readonly string[]) => Promise<CorrectedSalaries>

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
  batch_id: string | null
  cancelled_by: string | null
  created_at: string
  updated_at: string
}

/**
 * Salaries whose bank payment ended without paying them (endedAtBank), and
 * that still need paying.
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
 * The row ends SALARY_PAYOUT_WINDOW_DAYS after payday, after the payment's own
 * day or after the day it ended, whichever is last: no later bank row is read
 * as the pay, so one paid another way then could never leave.
 *
 * A corrected run takes no payments. Its salaries wait on the last correction,
 * which asks how much each employee has got and pays the rest: one row for
 * those it asks about, one for those it has something left to pay, until it has
 * neither, whatever became of its own payment to them. Nor does the correction
 * wait to pay one of whom somebody has said there that they have got all of it.
 */
async function salariesAfterFailedPayment(supabase: SupabaseClient, companyId: string, readCorrectedSalaries: ReadCorrectedSalaries, today: string) {
  const ended = await fetchAllRows<EndedSalaryRow>(
    ({ from, to }) =>
      supabase
        .from('payment_orders')
        .select(
          'id, salary_run_id, employee_id, status, amount, currency, payee_name, requested_execution_date, provider_payment_id, provider_error_code, batch_id, cancelled_by, created_at, updated_at',
        )
        .eq('company_id', companyId)
        .eq('purpose', 'salary')
        .in('status', BANK_REFUSED_END_STATUSES)
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to),
    { maxRows: MOST_ENDED },
  )
  if (ended.length === 0) return null

  const { data, error } = await readInSlices<{ id: string; status: string; corrects_run_id: string | null; payment_date: string; payment_file_generated_at: string | null }>(
    [...new Set(ended.map((order) => order.salary_run_id))],
    (slice) => supabase.from('salary_runs').select('id, status, corrects_run_id, payment_date, payment_file_generated_at').eq('company_id', companyId).in('id', slice),
  )
  if (error) throw error
  const runs = new Map(data.map((run) => [run.id, run]))
  // What has been said on a correction is read by the run it corrects, whose own payments need not have ended.
  const correctedRunIds = [...new Set(data.flatMap((run) => (run.status === 'corrected' ? run.id : (run.corrects_run_id ?? []))))]
  const corrected = correctedRunIds.length > 0 ? await readCorrectedSalaries(supabase, companyId, correctedRunIds) : null

  // Read newest first: the first of each pay is its newest, older ones are history.
  const newest = new Map<string, EndedSalaryRow>()
  for (const order of ended) {
    const pay = payKey(order)
    if (endedAtBank(order) && !corrected?.of.has(order.salary_run_id) && !corrected?.asked.has(pay) && !newest.has(pay)) newest.set(pay, order)
  }
  const since = addDaysIso(today, -SALARY_PAYOUT_WINDOW_DAYS)
  const stopped = [...newest.values()].filter((order) => {
    const run = runs.get(order.salary_run_id)
    if (!run) return false
    const days = [run.payment_date, order.requested_execution_date, todayIsoStockholm(new Date(order.updated_at))]
    if (days.every((day) => day < since)) return false
    return !run.payment_file_generated_at || Date.parse(run.payment_file_generated_at) <= Date.parse(order.updated_at)
  })
  if (stopped.length === 0 && !corrected?.salaries.length) return null

  const [paying, left] = await Promise.all([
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
  const inPayment = new Set(paying.map(payKey))
  return { due: stopped.filter((order) => !inPayment.has(payKey(order)) && !left.has(order.id)), runs, corrected }
}

/**
 * The salaries that still need paying after a failed payment
 * (salariesAfterFailedPayment), for Att göra (lib/worklist payment_failed):
 * one row for the payments of a run that ended for the same reason, earliest
 * payday first.
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function listSalariesAfterFailedPayment(
  supabase: SupabaseClient,
  companyId: string,
  readCorrectedSalaries: ReadCorrectedSalaries,
  today: string = todayIsoStockholm(),
): Promise<Array<SalaryPaymentsFailedDue | CorrectedSalariesDue>> {
  const salaries = await salariesAfterFailedPayment(supabase, companyId, readCorrectedSalaries, today)
  if (!salaries) return []
  const { runs, corrected } = salaries
  // How a BankID ended is no reason once the payment is closed: only the bank's own refusal is told.
  const due = salaries.due.map((order) => {
    const refused = bankRefusedStatus(order)
    return { ...order, status: refused ?? ('cancelled' as const), reason_code: refused && order.provider_error_code }
  })
  const failed = toldTogether(due, (order) => [order.salary_run_id, order.status, order.reason_code].join(':')).map(
    ({ group: [{ salary_run_id, status, reason_code }], told }): SalaryPaymentsFailedDue => ({
      kind: 'salary',
      salary_run_id,
      run_corrected: runs.get(salary_run_id)!.status === 'corrected',
      due_date: runs.get(salary_run_id)!.payment_date,
      status,
      reason_code,
      ...told,
    }),
  )
  const onCorrections = toldTogether(corrected?.salaries ?? [], (salary) => `${salary.salary_run_id}:${salary.answered}`).map(
    ({ group: [{ salary_run_id, answered, due_date }], told }): CorrectedSalariesDue => ({ kind: 'corrected_salary', salary_run_id, answered, due_date, ...told }),
  )
  return [...failed, ...onCorrections].sort((a, b) => a.due_date.localeCompare(b.due_date) || a.payee_names[0].localeCompare(b.payee_names[0], 'sv'))
}

interface UnsignedAtBankRow extends SalaryPayment {
  status: PaymentOrderStatus
  currency: string
  payee_name: string
  provider_payment_id: string | null
  provider_status_at: string | null
  provider_not_found_at: string | null
  provider_error_code: string | null
  outcome_unknown_at: string | null
  batch_id: string | null
  signing: EmbeddedStatus
  supplier_invoice: EmbeddedStatus
}

/**
 * Payments the bank holds unsigned in a signing that stopped
 * (isKeptInStoppedSigning), whatever they were to pay. The payment is still
 * open, so it covers its invoice or its salary and nothing else asks for
 * them, and it cannot be signed again. Each leaves when a person cancels it on
 * Betalningar.
 *
 * Not the skattekonto, whose own row asks for the money again
 * (skattekonto-underway.ts), nor one of an invoice that needs no payment any
 * more, nor a salary the bank shows has left another way, from whichever
 * account (salariesThatLeft), nor one the bank does not find: no cancel lets
 * that go, and it asks for a look in the online bank (unheard-payments.ts).
 * Nor one signed together with such a payment, or with one that was signed: it
 * may be signed after all (maybe-signed.ts).
 */
async function paymentsInStoppedSignings(supabase: SupabaseClient, companyId: string): Promise<UnsignedAtBankRow[]> {
  const rows = await fetchAllRows<UnsignedAtBankRow>(({ from, to }) =>
    supabase
      .from('payment_orders')
      .select(
        'id, status, amount, currency, payee_name, salary_run_id, employee_id, cash_account_id, requested_execution_date, created_at, provider_payment_id, provider_status_at, provider_not_found_at, provider_error_code, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status), supplier_invoice:supplier_invoices(status)',
      )
      .eq('company_id', companyId)
      .eq('status', 'submitted')
      .neq('purpose', 'skattekonto')
      .order('id', { ascending: true })
      .range(from, to),
  )
  const payable: ReadonlySet<string | null> = new Set(PAYABLE_SUPPLIER_INVOICE_STATUSES)
  const kept = rows.filter(
    (row) =>
      isKeptInStoppedSigning(row, embeddedStatusOf(row.signing)) &&
      !isNotFoundAtBank(row) &&
      (!row.supplier_invoice || payable.has(embeddedStatusOf(row.supplier_invoice))),
  )
  const [left, maybeSigned] = await Promise.all([
    salariesThatLeft(supabase, companyId, kept.map((order) => ({ ...order, cash_account_id: null }))),
    maybeSignedOrders(supabase, companyId, kept),
  ])
  return kept.filter((order) => !left.has(order.id) && !maybeSigned.has(order.id))
}

/**
 * Those payments (paymentsInStoppedSignings), for Att göra (lib/worklist
 * payment_failed): one row for the ones that stopped for the same reason, the
 * earliest payment day first.
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function listPaymentsInStoppedSignings(supabase: SupabaseClient, companyId: string): Promise<PaymentsInStoppedSigningDue[]> {
  return toldTogether(await paymentsInStoppedSignings(supabase, companyId), (order) => [order.currency, order.provider_error_code].join(':'))
    .map(({ group, told }): PaymentsInStoppedSigningDue => ({
      kind: 'stopped_signing',
      due_date: group.map((order) => order.requested_execution_date).sort()[0],
      status: 'unsigned',
      reason_code: group[0].provider_error_code,
      ...told,
    }))
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.payee_names[0].localeCompare(b.payee_names[0], 'sv'))
}

/**
 * The payments whose salary has not gone out, one per employee and run: the
 * bank refused the payment, it was cancelled there, or it was left unsigned in
 * a signing that stopped. They are those the two lists above ask for in Att
 * göra, for as long as they do, for the salary runs to say the same. A run's
 * own status cannot say it: booking a run marks it paid, whatever became of
 * its payments. What is left to pay of a corrected run waits on its last
 * correction, which has a row of its own there (CorrectedSalary), not here.
 *
 * Throws on a failed read.
 */
export async function listSalaryPaymentsNotPaidOut(
  supabase: SupabaseClient,
  companyId: string,
  readCorrectedSalaries: ReadCorrectedSalaries,
  today: string = todayIsoStockholm(),
): Promise<Array<{ id: string; salary_run_id: string; employee_id: string | null; status: PaymentOrderStatus }>> {
  const [ended, unsigned] = await Promise.all([
    salariesAfterFailedPayment(supabase, companyId, readCorrectedSalaries, today),
    paymentsInStoppedSignings(supabase, companyId),
  ])
  return [...(ended?.due ?? []), ...unsigned].flatMap(({ id, salary_run_id, employee_id, status }) =>
    salary_run_id ? [{ id, salary_run_id, employee_id, status }] : [],
  )
}

/** Those of one run, by payment id (listSalaryPaymentsNotPaidOut). */
export async function salaryPaymentsNotPaidOut(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string,
  readCorrectedSalaries: ReadCorrectedSalaries,
  today?: string,
): Promise<ReadonlySet<string>> {
  const payments = await listSalaryPaymentsNotPaidOut(supabase, companyId, readCorrectedSalaries, today)
  return new Set(payments.filter((order) => order.salary_run_id === salaryRunId).map((order) => order.id))
}
