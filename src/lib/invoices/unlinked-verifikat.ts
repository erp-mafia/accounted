import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { dbError } from '@/lib/errors/db-error'
import { PAYMENT_VOUCHER_SOURCE_TYPES } from '@/lib/invoices/payment-row-invariant'
import { ORE_TOLERANCE, sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/reconciliation/limits'
import { chunk } from '@/lib/utils'

export interface UnlinkedVerifikatRefusal {
  code: 'VOUCHER_POSTED_NOT_LINKED'
  details: { journal_entry_id: string; voucher: string; invoice_id: string }
}

/** What the doors that pay a supplier invoice post, with the invoice as source. */
const SUPPLIER_PAYMENT_SOURCE_TYPES = ['supplier_invoice_paid', 'supplier_invoice_cash_payment'] as const

const STOPPABLE_SOURCE_TYPES: readonly string[] = [...PAYMENT_VOUCHER_SOURCE_TYPES, ...SUPPLIER_PAYMENT_SOURCE_TYPES, 'correction']

/**
 * What a door is about to post:
 *   - 'payment': a payment of an invoice whose sale is or will be on 1510, or
 *     the refund of a credit note;
 *   - 'sale': the sale alone (Bokför, the issue step). Only a cash verifikat
 *     books the sale too: a standing invoice_created verifikat is linked, not
 *     refused (standingSaleOf), and a payment on 1510 needs its sale;
 *   - 'payment_with_sale': one verifikat for both;
 *   - 'supplier_payment': a payment of supplier invoices, or the money itself
 *     (a bank payment order, a payment file).
 */
export type UnlinkedBooking = 'payment' | 'sale' | 'payment_with_sale' | 'supplier_payment'

const BOOKED_BY: Record<UnlinkedBooking, readonly string[]> = {
  payment: PAYMENT_VOUCHER_SOURCE_TYPES,
  sale: ['invoice_cash_payment'],
  payment_with_sale: [...PAYMENT_VOUCHER_SOURCE_TYPES, 'invoice_created'],
  supplier_payment: SUPPLIER_PAYMENT_SOURCE_TYPES,
}

interface VerifikatRef {
  id: string
  voucher_series: string | null
  voucher_number: number | null
}

interface PaymentRow {
  journal_entry_id: string | null
  invoice_id: string
  amount: number | string | null
  created_at: string
  journal_entry: (VerifikatRef & { status: string; source_type: string }) | null
}

interface PaidInvoice {
  id: string
  paid_amount: number | string | null
}

interface InvoiceRow extends PaidInvoice {
  journal_entry_id: string | null
  credited_invoice_id: string | null
  total: number | null
}

interface PostedEntry extends VerifikatRef {
  source_id: string
  source_type: string
}

/** The invoices' payment rows, and what the invoices themselves say of a verifikat. */
interface InvoiceLinks {
  rows: PaymentRow[]
  invoices: PaidInvoice[]
  names: (entry: PostedEntry) => boolean
}

async function readCustomerLinks(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<InvoiceLinks> {
  const rows = await fetchAllRows<PaymentRow>(({ from, to }) =>
    supabase
      .from('invoice_payments')
      .select('journal_entry_id, invoice_id, amount, created_at, journal_entry:journal_entries!journal_entry_id(id, status, source_type, voucher_series, voucher_number)')
      .eq('company_id', companyId)
      .in('invoice_id', ids)
      .order('id')
      .range(from, to) as unknown as PromiseLike<{ data: PaymentRow[] | null; error: { message: string } | null }>,
  )
  const { data, error } = await supabase
    .from('invoices')
    .select('id, journal_entry_id, credited_invoice_id, total, paid_amount')
    .eq('company_id', companyId)
    .in('id', ids)
  if (error) throw dbError(error, 'verifikat the invoice names')
  const invoices = (data ?? []) as InvoiceRow[]
  const owners = new Map(invoices.map((invoice) => [invoice.journal_entry_id, invoice]))
  return {
    rows,
    invoices,
    // The invoice itself names its sale verifikat, and a credit note the
    // verifikat that booked the credit, which can be posted as an invoice_paid.
    names: (entry) => {
      const owner = owners.get(entry.id)
      return !!owner && (entry.source_type === 'invoice_created' || isCreditNoteDocument(owner))
    },
  }
}

async function readSupplierLinks(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<InvoiceLinks> {
  const rows = await fetchAllRows<PaymentRow>(({ from, to }) =>
    supabase
      .from('supplier_invoice_payments')
      .select('journal_entry_id, invoice_id:supplier_invoice_id, amount, created_at, journal_entry:journal_entries!journal_entry_id(id, status, source_type, voucher_series, voucher_number)')
      .eq('company_id', companyId)
      .in('supplier_invoice_id', ids)
      .order('id')
      .range(from, to) as unknown as PromiseLike<{ data: PaymentRow[] | null; error: { message: string } | null }>,
  )
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('id, payment_journal_entry_id, paid_amount')
    .eq('company_id', companyId)
    .in('id', ids)
  if (error) throw dbError(error, 'verifikat the supplier invoice names')
  const invoices = (data ?? []) as Array<PaidInvoice & { payment_journal_entry_id: string | null }>
  // Written together with paid_amount: that payment is counted, with or without a row.
  const counted = new Set(invoices.map((invoice) => invoice.payment_journal_entry_id))
  return { rows, invoices, names: (entry) => counted.has(entry.id) }
}

/**
 * The verifikat of a payment row its invoice never counted. A payment or a
 * refund writes its row before paid_amount, so rows above paid_amount mean
 * the newest one stopped between the two. Only rows on a posted verifikat
 * tell: one left on a reversed or deleted verifikat is no money. A verifikat
 * linked by hand is counted before its row, so a payment verifikat, or the
 * rättelse that took its place, is named before it.
 */
function uncountedPaymentEntry(invoice: PaidInvoice, rows: readonly PaymentRow[]): VerifikatRef | null {
  const standing = rows.filter((row) => row.invoice_id === invoice.id && row.journal_entry?.status === 'posted')
  const recorded = Math.abs(sumOre(standing.map((row) => Number(row.amount) || 0)))
  if (recorded <= Math.abs(Number(invoice.paid_amount) || 0) + ORE_TOLERANCE) return null
  const named = standing
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((row) => row.journal_entry!)
  return named.find((entry) => STOPPABLE_SOURCE_TYPES.includes(entry.source_type)) ?? named[0] ?? null
}

/**
 * The verifikat already posted for each invoice that the invoice does not
 * know of, by invoice id: the door about to book the same thing must not.
 *
 * The engine posts in one database call. When its answer is lost, or the
 * cancel of a payment that could not be saved fails, the verifikat stands
 * while the invoice reads unpaid and unbooked. Booked again, the money, and
 * under kontantmetoden or for a kontantfaktura also the sale and its utgående
 * moms (the purchase and its ingående moms of a supplier invoice), are in the
 * books twice. A posted verifikat is never changed (BFL 5 kap 5 §), so the
 * door refuses and a person links it or reverses it (storno).
 *
 * A payment that stopped one step later is found too, when the payment rows
 * show it: its row names the verifikat, but the invoice's paid_amount never
 * counted the row. An invoice paid in part without payment rows (a migrated
 * one) cannot show it.
 *
 * Throws when the books cannot be read: that is not "none".
 */
export async function unlinkedVerifikat(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
  booking: UnlinkedBooking,
): Promise<Map<string, UnlinkedVerifikatRefusal['details']>> {
  const standing = new Map<string, UnlinkedVerifikatRefusal['details']>()
  const add = (invoiceId: string, entry: VerifikatRef) => {
    if (standing.has(invoiceId)) return
    standing.set(invoiceId, { journal_entry_id: entry.id, voucher: formatVoucher(entry), invoice_id: invoiceId })
  }
  for (const part of chunk([...invoiceIds], ID_READ_CHUNK)) {
    const entries = await fetchAllRows<PostedEntry>(({ from, to }) =>
      supabase
        .from('journal_entries')
        .select('id, source_id, source_type, voucher_series, voucher_number')
        .eq('company_id', companyId)
        .in('source_id', part)
        .in('source_type', [...BOOKED_BY[booking]])
        .eq('status', 'posted')
        .order('id')
        .range(from, to),
    )
    if (entries.length === 0) continue

    const links = booking === 'supplier_payment'
      ? await readSupplierLinks(supabase, companyId, part)
      : await readCustomerLinks(supabase, companyId, part)
    // An earlier part payment: its payment row names it.
    const linked = new Set(links.rows.map((row) => row.journal_entry_id))
    for (const entry of entries) {
      if (!linked.has(entry.id) && !links.names(entry)) add(entry.source_id, entry)
    }
    for (const invoice of links.invoices) {
      const uncounted = uncountedPaymentEntry(invoice, links.rows)
      if (uncounted) add(invoice.id, uncounted)
    }
  }
  return standing
}

/** The first of them as the door's refusal; null when the books hold none. */
export async function unlinkedVerifikatRefusal(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
  booking: UnlinkedBooking,
): Promise<UnlinkedVerifikatRefusal | null> {
  const [details] = (await unlinkedVerifikat(supabase, companyId, invoiceIds, booking)).values()
  return details ? { code: 'VOUCHER_POSTED_NOT_LINKED', details } : null
}
