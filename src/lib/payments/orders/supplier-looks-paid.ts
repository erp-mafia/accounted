/**
 * Which supplier invoices look paid already, said before anyone signs their
 * payment or makes a payment file of them.
 *
 * An invoice paid outside Accounted stays open here until its bank row is
 * matched to it, and the bank may print a text that names nobody ("INTERNET
 * BET 1"). Paid once more from here, the supplier has the money twice.
 *
 * Every door such a payment is signed or put in a file at therefore names the
 * rows: the day and the text of each, that they are of exactly the amount, and
 * that they are matched to no invoice. Said, never refused, as of a salary
 * (salary-looks-paid.ts): two purchases may cost the same, and only the person
 * knows.
 *
 * Said of every equal amount, it would soon be read by nobody. A row speaks for
 * an invoice only when nothing else explains it:
 *   - it is open and matched to no invoice. Booked, private or ignored, it has
 *     been decided what it paid. One that is only proposed for another invoice
 *     still counts: nobody has said that it is that one's, and its text is
 *     there to read;
 *   - it is of the payment's currency, and left on or after the invoice date:
 *     the previous month's rent leaves before the next invoice is written;
 *   - it is not the debit of a bank payment made here, nor money moved between
 *     the company's own accounts (ownTransferPartner);
 *   - it does not carry another OCR number than the invoice's;
 *   - no other invoice of the supplier with the same total was paid by it
 *     (rowsFor): what is billed every month costs the same every month.
 * It may have left any of the company's accounts: invoices are paid from a
 * savings account too, and by card.
 *
 * Not the state "Ser betald ut?" (lib/supplier-invoices/payment-state.ts),
 * which shows the row the matcher proposed for an invoice: a row two invoices
 * share is proposed for neither, and an invoice whose payment is being made
 * has another state.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { validateOcrReference } from '@/lib/bankgiro/luhn'
import { OWN_TRANSFER_DAYS_APART, ownTransferPartner } from '@/lib/bookkeeping/own-account-detector'
import { loadCounterLegTopology } from '@/lib/cash-accounts/service'
import { inCreditPeriod } from '@/lib/dates/debit-window'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { getLinkedJournalEntryIds } from '@/lib/transactions/is-booked'
import {
  byNearness,
  nearest,
  openAmong,
  ordersOfAmounts,
  PAYING_STATUSES,
  rowsOfAmounts,
  sameAmount,
  sameCurrency,
  withoutPaymentsDebits,
  type BankRow,
} from './unclaimed-debits'

const log = createLogger('supplier-looks-paid')

/** A bank row that says an invoice is paid already: of exactly the payment's amount, on `date`, with the bank's own `text`, and matched to no invoice. */
export interface SupplierPaidSign {
  code: 'unmatched_bank_row'
  transaction_id: string
  date: string
  text: string
}

/** A payment as the check reads it: an order, or a line of a preview that would make one. One without a supplier invoice pays something else. */
export interface SupplierPayment {
  supplier_invoice_id: string | null
  amount: number | string
  /** Kronor when absent. */
  currency?: string | null
}

/** Rows named for one invoice at most: a line a person reads, not every purchase of 99 kr. */
const MOST_NAMED = 3

interface InvoiceRow {
  id: string
  supplier_id: string
  invoice_date: string
  due_date: string
  payment_reference: string | null
}

/** Another invoice of a supplier that no bank row is matched to: still open, or marked paid without one. */
interface OtherInvoice extends InvoiceRow {
  status: string
  total: number | string
  currency: string
  payments: Array<{ payment_date: string; amount: number | string; transaction_id: string | null; journal_entry_id: string | null }>
}

/** A payment recorded on a verifikat. */
interface RecordedPayment {
  supplier_invoice_id: string
  journal_entry_id: string
}

interface Asked {
  payment: SupplierPayment
  invoice: InvoiceRow
}

/**
 * What speaks for each invoice being paid already, by invoice id; only the
 * invoices something speaks for are in the answer. A payment of something else
 * is passed over, and without a supplier invoice nothing is read. Never throws:
 * a table that cannot be read costs the line, never the payment.
 */
export async function supplierInvoicesLookingPaid(
  supabase: SupabaseClient,
  companyId: string,
  payments: readonly SupplierPayment[],
): Promise<ReadonlyMap<string, SupplierPaidSign[]>> {
  try {
    return await readLookingPaid(supabase, companyId, payments)
  } catch (err) {
    log.warn('supplier invoices that look paid not read: none is named', { companyId, reason: (err as { message?: string })?.message })
    return new Map()
  }
}

async function readLookingPaid(supabase: SupabaseClient, companyId: string, payments: readonly SupplierPayment[]): Promise<Map<string, SupplierPaidSign[]>> {
  const answer = new Map<string, SupplierPaidSign[]>()
  const invoiceIds = [...new Set(payments.flatMap((payment) => (payment.supplier_invoice_id ? [payment.supplier_invoice_id] : [])))]
  if (invoiceIds.length === 0) return answer

  const { data, error } = await readInSlices<InvoiceRow>(invoiceIds, (slice) =>
    supabase.from('supplier_invoices').select('id, supplier_id, invoice_date, due_date, payment_reference').eq('company_id', companyId).in('id', slice),
  )
  if (error) throw error
  const invoices = new Map(data.map((invoice) => [invoice.id, invoice]))
  const asked = payments.flatMap((payment): Asked[] => {
    const invoice = invoices.get(payment.supplier_invoice_id ?? '')
    return invoice ? [{ payment, invoice }] : []
  })
  if (asked.length === 0) return answer

  const today = todayIsoStockholm()
  const first = asked.map(({ invoice }) => invoice.invoice_date).sort()[0]!
  const since = await rowsOfAmounts(supabase, companyId, -1, asked.map(({ payment }) => payment), first, today)
  const met = asked.filter((one) => since.some((row) => !row.is_ignored && mayPay(row, one)))
  if (met.length === 0) return answer

  // Only now what tells whose the rows are. The suppliers' other invoices may
  // be older than these, and so may their rows.
  const amounts = met.map(({ payment }) => payment)
  const [others, orders, topology] = await Promise.all([
    readOtherInvoices(supabase, companyId, met),
    ordersOfAmounts(supabase, companyId, amounts),
    loadCounterLegTopology(supabase, companyId),
  ])
  if (!topology) throw new Error('cash accounts not read')
  const from = addDaysIso([first, ...others.map((other) => other.invoice_date)].sort()[0]!, -2 * OWN_TRANSFER_DAYS_APART)
  const [out, cameIn] = await Promise.all([
    rowsOfAmounts(supabase, companyId, -1, amounts, from, today),
    rowsOfAmounts(supabase, companyId, 1, amounts, from, today),
  ])
  const verifikatOfPayment = (other: OtherInvoice) => other.payments.flatMap(({ journal_entry_id }) => (journal_entry_id ? [journal_entry_id] : []))
  const [open, recorded, booked] = await Promise.all([
    openAmong(supabase, companyId, [...out, ...cameIn]),
    readPaymentsOfRows(supabase, companyId, out),
    bookedOnARow(supabase, companyId, others.flatMap(verifikatOfPayment)),
  ])

  const openRows = [...out, ...cameIn].filter((row) => open.has(row.id)).map((row) => ({ ...row, amount: Number(row.amount) }))
  const transfers = new Set(openRows.flatMap((row) => (ownTransferPartner(row, openRows, topology.transferAccounts) ? [row.id] : [])))
  const otherOf = new Map(others.map((other) => [other.id, other]))
  const paymentsOf = new Map(out.map((row) => [row.id, recorded.filter((payment) => isRowOf(row, payment, otherOf.get(payment.supplier_invoice_id)))]))
  const unexplained = withoutPaymentsDebits(out.filter((row) => !row.is_ignored), orders).left.filter(
    (row) => !transfers.has(row.id) && paymentsOf.get(row.id)!.length === 0,
  )
  const rowKnown = new Set([
    ...[...paymentsOf.values()].flat().map((payment) => payment.supplier_invoice_id),
    ...others.flatMap((other) => (verifikatOfPayment(other).some((id) => booked.has(id)) ? [other.id] : [])),
    ...orders.flatMap((order) => (PAYING_STATUSES.has(order.status) && order.supplier_invoice_id ? [order.supplier_invoice_id] : [])),
  ])
  const withoutRow = others.filter((other) => !rowKnown.has(other.id))

  const askedIds = new Set(met.map(({ invoice }) => invoice.id))
  for (const one of met) {
    const signs = rowsFor(one, askedIds, withoutRow, unexplained, open).map((row) => ({
      code: 'unmatched_bank_row' as const,
      transaction_id: row.id,
      date: row.date,
      text: (row.original_description || row.description || '').trim(),
    }))
    if (signs.length > 0) answer.set(one.invoice.id, signs)
  }
  return answer
}

/** The suppliers' invoices of the same totals that no bank row is matched to. Credited or undone, none was paid; paid in parts, none of its rows is of its total. */
async function readOtherInvoices(supabase: SupabaseClient, companyId: string, met: readonly Asked[]): Promise<OtherInvoice[]> {
  const totals = [...new Set(met.map(({ payment }) => roundOre(Number(payment.amount))))]
  const { data, error } = await readInSlices<OtherInvoice>([...new Set(met.map(({ invoice }) => invoice.supplier_id))], async (slice) => ({
    data: await fetchAllRows<OtherInvoice>(({ from, to }) =>
      supabase
        .from('supplier_invoices')
        .select('id, supplier_id, status, invoice_date, due_date, payment_reference, total, currency, payments:supplier_invoice_payments(payment_date, amount, transaction_id, journal_entry_id)')
        .eq('company_id', companyId)
        .eq('is_credit_note', false)
        .neq('status', 'credited')
        .neq('status', 'reversed')
        .neq('status', 'partially_paid')
        .in('supplier_id', slice)
        .in('total', totals)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    error: null,
  }))
  if (error) throw error
  return data.filter((other) => other.payments.every((payment) => payment.transaction_id === null && sameAmount(payment, { amount: other.total })))
}

/** The recorded supplier payments whose verifikat one of the rows is booked on or proposed for: marked paid by hand, the row is found by its verifikat. */
async function readPaymentsOfRows(supabase: SupabaseClient, companyId: string, rows: readonly BankRow[]): Promise<RecordedPayment[]> {
  const verifikat = rows.flatMap((row) => [...getLinkedJournalEntryIds(row), ...(row.potential_journal_entry_id ? [row.potential_journal_entry_id] : [])])
  const { data, error } = await readInSlices<RecordedPayment>([...new Set(verifikat)], (slice) =>
    supabase.from('supplier_invoice_payments').select('supplier_invoice_id, journal_entry_id').eq('company_id', companyId).in('journal_entry_id', slice),
  )
  if (error) throw error
  return data
}

/**
 * Whether a bank row is a recorded payment's: booked on its verifikat, or
 * proposed for it. For one of the supplier's other invoices a proposal counts
 * only in its credit period: marked paid weeks late, on the day the dialog
 * suggests, it is proposed the row of a later one. Past it rowOf finds its row.
 */
const isRowOf = (row: BankRow, { journal_entry_id: verifikat }: RecordedPayment, other: OtherInvoice | undefined): boolean =>
  getLinkedJournalEntryIds(row).includes(verifikat) || (row.potential_journal_entry_id === verifikat && (!other || inCreditPeriod(row.date, other)))

/** Those of the verifikat a bank row is booked on, of whatever amount: invoices paid in one file may be debited as one sum. */
async function bookedOnARow(supabase: SupabaseClient, companyId: string, verifikat: readonly string[]): Promise<ReadonlySet<string>> {
  const reads = await Promise.all([
    readInSlices<{ journal_entry_id: string }>(verifikat, (slice) =>
      supabase.from('transactions').select('journal_entry_id').eq('company_id', companyId).in('journal_entry_id', slice),
    ),
    readInSlices<{ journal_entry_id: string }>(verifikat, (slice) =>
      supabase.from('transaction_voucher_links').select('journal_entry_id').eq('company_id', companyId).in('journal_entry_id', slice),
    ),
  ])
  for (const { error } of reads) if (error) throw error
  return new Set(reads.flatMap(({ data }) => data.map((row) => row.journal_entry_id)))
}

/** Whether a bank row may be this payment, made once already: its amount in its currency, since the invoice was written, and to no other OCR number. */
function mayPay(row: BankRow, { payment, invoice }: Asked): boolean {
  return sameAmount(row, payment) && sameCurrency(row, payment) && row.date >= invoice.invoice_date && !toAnotherOcr(row, invoice)
}

const ocrOf = (reference: string | null): string | null => {
  const digits = (reference ?? '').replace(/\s/g, '')
  return validateOcrReference(digits) ? digits : null
}

/** Paid to another of the supplier's OCR numbers: two whole numbers of one length that differ. Any other number on the row is the bank's own. */
function toAnotherOcr(row: BankRow, invoice: InvoiceRow): boolean {
  const [onRow, onInvoice] = [ocrOf(row.reference), ocrOf(invoice.payment_reference)]
  return onRow !== null && onInvoice !== null && onRow.length === onInvoice.length && onRow !== onInvoice
}

/**
 * The open rows that speak for an invoice, by date. The supplier's other
 * invoices of the same total take one row each: first those marked paid,
 * whichever month they are of, and the open ones due before this one; then this
 * one takes the first row left since it was written; then the ones due later.
 * What still nobody has taken is named beside its own: which of them paid it is
 * the person's to say. The booked rows are there to be taken, so that an
 * invoice whose row was booked without being matched to it takes that one and
 * not the next month's.
 *
 * Of two invoices of the same dates the one asked about comes first; asked
 * about together, they take their rows in turn.
 */
function rowsFor(
  one: Asked,
  askedIds: ReadonlySet<string>,
  withoutRow: readonly OtherInvoice[],
  unexplained: readonly BankRow[],
  open: ReadonlySet<string>,
): BankRow[] {
  const { payment, invoice } = one
  const others = withoutRow
    .filter((other) => other.id !== invoice.id && other.supplier_id === invoice.supplier_id && sameAmount({ amount: other.total }, payment) && sameCurrency(other, payment))
    .sort(byDueDate)
  const unpaid = others.filter((other) => !isMarkedPaid(other))
  const isBefore = (other: OtherInvoice) => (byDueDate(other, invoice) || (askedIds.has(other.id) ? other.id.localeCompare(invoice.id) : 1)) < 0
  const speaks = (row: BankRow) => open.has(row.id) && mayPay(row, one)

  const left = takeOneEach([...others.filter(isMarkedPaid), ...unpaid.filter(isBefore)], unexplained)
  const own = nearest(left.filter(speaks), invoice.invoice_date)
  if (!own) return []
  const nobodys = takeOneEach(unpaid.filter((other) => !isBefore(other)), left.filter((row) => row !== own)).filter(speaks)
  return [own, ...byNearness(nobodys, invoice.due_date)].slice(0, MOST_NAMED).sort((a, b) => a.date.localeCompare(b.date))
}

const byDueDate = (a: InvoiceRow, b: InvoiceRow) => a.due_date.localeCompare(b.due_date) || a.invoice_date.localeCompare(b.invoice_date)
const isMarkedPaid = (other: OtherInvoice) => other.status === 'paid'

/** The rows left when each of the invoices, in turn, has taken the one that paid it. */
const takeOneEach = (invoices: readonly OtherInvoice[], rows: readonly BankRow[]): readonly BankRow[] =>
  invoices.reduce((left, other) => {
    const own = rowOf(other, left)
    return left.filter((row) => row !== own)
  }, rows)

/**
 * The row that paid another invoice, as near as the rows say: of those in its
 * credit period the one nearest the day it was marked paid, or for one still
 * open the first since it was written. Marked paid on a day after the period,
 * that day says nothing (the dialog suggests the day it is opened), so it takes
 * the first as well. One marked paid takes a row after its period only when
 * there is none in it. Never a row to another OCR number than its own.
 */
function rowOf(other: OtherInvoice, rows: readonly BankRow[]): BankRow | undefined {
  const its = rows.filter((row) => sameAmount(row, { amount: other.total }) && sameCurrency(row, other) && !toAnotherOcr(row, other))
  const within = (due_date: string) => its.filter((row) => inCreditPeriod(row.date, { invoice_date: other.invoice_date, due_date }))
  const paidOn = isMarkedPaid(other) ? (other.payments[0]?.payment_date ?? other.due_date) : null
  const own =
    paidOn !== null && inCreditPeriod(paidOn, other)
      ? nearest(within(other.due_date), paidOn)
      : nearest(within(other.due_date).filter((row) => row.date >= other.invoice_date), other.invoice_date)
  return own ?? (paidOn === null ? undefined : nearest(within(paidOn), paidOn))
}
