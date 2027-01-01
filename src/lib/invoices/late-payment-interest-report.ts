import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { OWED_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { invoiceDisplayNumber } from '@/lib/invoices/display'
import type { LateInterestInvoiceRef } from '@/lib/invoices/late-interest-chargeable'
import { calculateLatePaymentInterest, getAnnualInterestRate, getConsumerRateCeilingAt } from '@/lib/invoices/late-payment-interest'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

/**
 * Dröjsmålsränta per customer invoice (accounted#38): what each invoice
 * that was paid late earned in interest, and what each overdue unpaid
 * invoice has accrued so far. Read only; it books and sends nothing.
 *
 * Paid late counts only payments recorded in Accounted: an invoice_payments
 * row whose verifikat was booked here as a payment (PAYMENT_SOURCE_TYPES).
 * Imported history is left out on purpose (product call 2026-10-26): a paid
 * date that came with an import, a payment row linked to an imported
 * verifikat (or carried over by the import, whatever verifikat a later
 * correction moved it to), or a registered partial payment without one says
 * when the old system recorded the payment, which is not a date anyone should
 * charge interest on. Settlements that move no money (kreditfaktura, kundförlust)
 * and payments a collections provider collected (it charges its own
 * interest) are left out too.
 *
 * Each late payment earns interest on its own amount from the due date to
 * its payment date, so a partly late invoice is charged only for the part
 * that was late. An open invoice accrues on its remaining amount up to the
 * as-of date. Amounts stay in the invoice's currency.
 *
 * A räntefaktura (is_late_interest_invoice) is never listed: it charges
 * interest and earns none itself, so no interest is ever charged on
 * interest. A late-paid invoice names the räntefaktura that already charges
 * its interest (late_interest_invoice_id); a cancelled one charges nothing.
 */

/** journal_entries.source_type of a verifikat that records a customer payment made in Accounted. */
export const PAYMENT_SOURCE_TYPES: ReadonlySet<string> = new Set([
  'invoice_paid',
  'invoice_cash_payment',
  'bank_transaction',
  'manual',
  'correction',
  'counterparty_setoff',
])


export interface LatePaidInvoice {
  invoice_id: string
  invoice_number: string
  customer_id: string | null
  customer_name: string | null
  currency: string
  due_date: string
  /** Sum of the payments that arrived after the due date. */
  paid_late_amount: number
  /** Date of the last late payment. */
  last_payment_date: string
  /** Days late of the latest late payment. */
  days_late: number
  interest: number
  /** Paid in full: the interest is final, so a räntefaktura can charge it. */
  fully_paid: boolean
  /** The räntefaktura that charges this interest; null when none does. */
  interest_invoice: LateInterestInvoiceRef | null
}

export interface OverdueOpenInvoice {
  invoice_id: string
  invoice_number: string
  customer_name: string | null
  currency: string
  due_date: string
  remaining_amount: number
  days_overdue: number
  /** Interest accrued from the due date up to the as-of date. */
  interest: number
}

export interface LatePaymentInterestTotal {
  currency: string
  paid_late_interest: number
  overdue_interest: number
}

export interface LatePaymentInterestReport {
  as_of: string
  /** The yearly rate in effect on as_of (decimal fraction). */
  rate: number
  /** True when the company's own rate replaces the statutory one. */
  rate_is_override: boolean
  /**
   * The ceiling for private persons on as_of (konsumentkreditlagen 4 kap.
   * 4 §), when the company's own rate is above it and their rows are
   * therefore computed at the lower rate; null otherwise.
   */
  consumer_rate_ceiling: number | null
  paid_late: LatePaidInvoice[]
  overdue_open: OverdueOpenInvoice[]
  totals: LatePaymentInterestTotal[]
}

interface InvoiceRow {
  id: string
  invoice_number: string | null
  external_invoice_number: string | null
  due_date: string
  currency: string
  status: string
  document_type: string
  credited_invoice_id: string | null
  total?: number | string | null
  remaining_amount?: number | string | null
  customer_id?: string | null
  late_interest_invoice_id?: string | null
  is_late_interest_invoice?: boolean | null
  customer: { name: string | null; customer_type?: string | null } | null
}

interface LateInterestInvoiceRow {
  id: string
  invoice_number: string | null
  external_invoice_number: string | null
  status: string
}

interface PaymentRow {
  id: string
  invoice_id: string
  payment_date: string
  amount: number | string
  source?: string | null
  journal_entry: { source_type: string | null } | null
  invoice: InvoiceRow | null
}

function isChargeableInvoice(invoice: InvoiceRow | null): invoice is InvoiceRow {
  return (
    !!invoice &&
    invoice.document_type === 'invoice' &&
    !isCreditNoteDocument(invoice) &&
    invoice.is_late_interest_invoice !== true
  )
}

const INVOICE_COLUMNS =
  'id, invoice_number, external_invoice_number, due_date, currency, status, document_type, credited_invoice_id, total, remaining_amount, customer_id, late_interest_invoice_id, is_late_interest_invoice, customer:customers(name, customer_type)'

export async function getLatePaymentInterestReport(
  supabase: SupabaseClient,
  companyId: string,
  asOf: string,
): Promise<LatePaymentInterestReport> {
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('reminder_interest_rate_override')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) throw dbError(settingsError)
  const rawOverride = (settings as { reminder_interest_rate_override: number | string | null } | null)
    ?.reminder_interest_rate_override
  const overrideRate = rawOverride === null || rawOverride === undefined ? null : Number(rawOverride)

  const payments = await fetchAllRows<PaymentRow>(({ from, to }) =>
    supabase
      .from('invoice_payments')
      .select(
        `id, invoice_id, payment_date, amount, source, journal_entry:journal_entries!journal_entry_id(source_type), invoice:invoices!inner(${INVOICE_COLUMNS})`,
      )
      .eq('company_id', companyId)
      .not('journal_entry_id', 'is', null)
      .lte('payment_date', asOf)
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{ data: PaymentRow[] | null; error: { message: string } | null }>,
  )

  const openInvoices = await fetchAllRows<InvoiceRow>(({ from, to }) =>
    supabase
      .from('invoices')
      .select(INVOICE_COLUMNS)
      .eq('company_id', companyId)
      .eq('document_type', 'invoice')
      .in('status', OWED_INVOICE_STATUSES)
      .lt('due_date', asOf)
      .gt('remaining_amount', 0)
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{ data: InvoiceRow[] | null; error: { message: string } | null }>,
  )

  // The company's räntefakturor: which one charges a late-paid invoice. A
  // cancelled one charges nothing, so its invoices can be charged again.
  const lateInterestInvoices = await fetchAllRows<LateInterestInvoiceRow>(({ from, to }) =>
    supabase
      .from('invoices')
      .select('id, invoice_number, external_invoice_number, status')
      .eq('company_id', companyId)
      .eq('is_late_interest_invoice', true)
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{ data: LateInterestInvoiceRow[] | null; error: { message: string } | null }>,
  )
  const chargingInvoices = new Map<string, LateInterestInvoiceRef>(
    lateInterestInvoices
      .filter((row) => row.status !== 'cancelled')
      .map((row) => [row.id, { id: row.id, invoice_number: invoiceDisplayNumber(row), status: row.status }]),
  )

  const paidLate = new Map<string, LatePaidInvoice>()
  for (const payment of payments) {
    const invoice = payment.invoice
    if (!isChargeableInvoice(invoice)) continue
    if (payment.source === 'import' || !PAYMENT_SOURCE_TYPES.has(payment.journal_entry?.source_type ?? '')) continue
    const amount = Number(payment.amount)
    if (!(amount > 0) || payment.payment_date <= invoice.due_date) continue

    const { amount: interest, days } = calculateLatePaymentInterest({
      overdueAmount: amount,
      dueDate: invoice.due_date,
      asOfDate: payment.payment_date,
      overrideRate,
      consumer: invoice.customer?.customer_type === 'individual',
    })
    const row = paidLate.get(invoice.id) ?? {
      invoice_id: invoice.id,
      invoice_number: invoiceDisplayNumber(invoice),
      customer_id: invoice.customer_id ?? null,
      customer_name: invoice.customer?.name ?? null,
      currency: invoice.currency,
      due_date: invoice.due_date,
      paid_late_amount: 0,
      last_payment_date: payment.payment_date,
      days_late: days,
      interest: 0,
      fully_paid: invoice.status === 'paid',
      interest_invoice: invoice.late_interest_invoice_id
        ? (chargingInvoices.get(invoice.late_interest_invoice_id) ?? null)
        : null,
    }
    row.paid_late_amount = roundOre(row.paid_late_amount + amount)
    row.interest = roundOre(row.interest + interest)
    if (payment.payment_date >= row.last_payment_date) {
      row.last_payment_date = payment.payment_date
      row.days_late = days
    }
    paidLate.set(invoice.id, row)
  }

  const overdueOpen: OverdueOpenInvoice[] = []
  for (const invoice of openInvoices) {
    if (!isChargeableInvoice(invoice)) continue
    const remaining = Number(invoice.remaining_amount ?? 0)
    if (!(remaining > 0)) continue
    const { amount: interest, days } = calculateLatePaymentInterest({
      overdueAmount: remaining,
      dueDate: invoice.due_date,
      asOfDate: asOf,
      overrideRate,
      consumer: invoice.customer?.customer_type === 'individual',
    })
    overdueOpen.push({
      invoice_id: invoice.id,
      invoice_number: invoiceDisplayNumber(invoice),
      customer_name: invoice.customer?.name ?? null,
      currency: invoice.currency,
      due_date: invoice.due_date,
      remaining_amount: remaining,
      days_overdue: days,
      interest,
    })
  }

  const paidLateRows = [...paidLate.values()]
    .filter((row) => row.interest > 0)
    .sort((a, b) => b.last_payment_date.localeCompare(a.last_payment_date) || a.invoice_number.localeCompare(b.invoice_number))
  overdueOpen.sort((a, b) => a.due_date.localeCompare(b.due_date) || a.invoice_number.localeCompare(b.invoice_number))

  return {
    as_of: asOf,
    rate: getAnnualInterestRate(asOf, overrideRate),
    rate_is_override: overrideRate !== null,
    consumer_rate_ceiling:
      overrideRate !== null && overrideRate > getConsumerRateCeilingAt(asOf) ? getConsumerRateCeilingAt(asOf) : null,
    paid_late: paidLateRows,
    overdue_open: overdueOpen,
    totals: totalsByCurrency(paidLateRows, overdueOpen),
  }
}

function totalsByCurrency(paidLate: LatePaidInvoice[], overdueOpen: OverdueOpenInvoice[]): LatePaymentInterestTotal[] {
  const totals = new Map<string, LatePaymentInterestTotal>()
  const entry = (currency: string) => {
    const existing = totals.get(currency) ?? { currency, paid_late_interest: 0, overdue_interest: 0 }
    totals.set(currency, existing)
    return existing
  }
  for (const row of paidLate) {
    const total = entry(row.currency)
    total.paid_late_interest = roundOre(total.paid_late_interest + row.interest)
  }
  for (const row of overdueOpen) {
    const total = entry(row.currency)
    total.overdue_interest = roundOre(total.overdue_interest + row.interest)
  }
  return [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency))
}
