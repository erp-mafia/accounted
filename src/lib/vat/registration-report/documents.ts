import type { SupabaseClient } from '@supabase/supabase-js'
import { supplierInvoiceRegistrationDate } from '@/lib/bookkeeping/booking-mode'
import { NON_ISSUED_INVOICE_STATUSES_FILTER } from '@/lib/bookkeeping/matchable-statuses'
import { MAX_CHAIN_WALK } from '@/lib/core/bookkeeping/correction-chain'
import { SUPPLIER_INVOICE_PURCHASE_TYPES } from '@/lib/core/bookkeeping/journal-entry-references'
import { addMonthsIso } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { isSelfAssessedPurchase, type RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import { withAllItems } from './items'
import { append } from './movement'
import type { MissingDocuments } from './report'
import type { RegistrationDocument } from './types'

/**
 * The invoices made or received under a registration that its figures do not
 * hold. The figures are the ledger's, so an invoice not booked yet, or booked
 * on other accounts or in another period, leaves no trace in them: without
 * this a period with a sent invoice in it could read as one with nothing to
 * declare.
 */

interface DatedDocument {
  id: string
  /** The verifikat its own register names. */
  entry_id: string | null
  shown: RegistrationDocument
}

const ITEM_COLUMNS = 'line_total, vat_amount, reverse_charge_rate'

interface SupplierDocument {
  id: string
  supplier_invoice_number: string | null
  invoice_date: string
  delivery_date: string | null
  registration_purchase: RegistrationPurchase
  registration_journal_entry_id: string | null
  payment_journal_entry_id: string | null
  items: Array<{ line_total: number | string | null; vat_amount: number | string | null; reverse_charge_rate: number | string | null }>
}

/**
 * The registration's invoices that belong to the period and have something to
 * declare: by their date, and goods from another EU country by the day their
 * VAT falls due, which can be before the invoice.
 */
export async function documentsOfPeriod(
  supabase: SupabaseClient,
  companyId: string,
  registrationId: string,
  { start, end }: { start: string; end: string },
): Promise<DatedDocument[]> {
  const bought = () => supabase.from('supplier_invoices')
    .select(`id, supplier_invoice_number, invoice_date, delivery_date, registration_purchase, registration_journal_entry_id, payment_journal_entry_id, items:supplier_invoice_items(${ITEM_COLUMNS})`)
    .eq('company_id', companyId)
    .eq('vat_registration_id', registrationId)
    .neq('status', 'reversed')
  const [invoices, received, delivered] = await Promise.all([
    fetchAllRows<{
      id: string
      invoice_number: string | null
      invoice_date: string
      subtotal: number | string | null
      vat_amount: number | string | null
      journal_entry_id: string | null
    }>(({ from, to }) =>
      supabase.from('invoices')
        .select('id, invoice_number, invoice_date, subtotal, vat_amount, journal_entry_id')
        .eq('company_id', companyId)
        .eq('vat_registration_id', registrationId)
        .eq('document_type', 'invoice')
        .not('status', 'in', NON_ISSUED_INVOICE_STATUSES_FILTER)
        .gte('invoice_date', start).lte('invoice_date', end)
        .order('id', { ascending: true }).range(from, to),
    ),
    fetchAllRows<SupplierDocument>(({ from, to }) =>
      bought().gte('invoice_date', start).lte('invoice_date', end).order('id', { ascending: true }).range(from, to)),
    // Goods whose VAT falls due by the 15th of the month after the delivery, invoiced later.
    fetchAllRows<SupplierDocument>(({ from, to }) =>
      bought().eq('registration_purchase', 'eu_acquisition')
        .gte('delivery_date', addMonthsIso(start, -1)).lte('delivery_date', end)
        .order('id', { ascending: true }).range(from, to)),
  ])
  const purchases = new Map([...received, ...delivered].map((invoice) => [invoice.id, invoice]))
  return [
    ...invoices
      // Rows at two rates that cancel still have VAT.
      .filter((invoice) => Number(invoice.subtotal) !== 0 || Number(invoice.vat_amount) !== 0)
      .map((invoice): DatedDocument => ({
        id: invoice.id,
        entry_id: invoice.journal_entry_id,
        shown: { invoice_id: invoice.id, supplier_invoice_id: null, number: invoice.invoice_number, date: invoice.invoice_date },
      })),
    // A purchase without the country's VAT is in no line of a return.
    ...(await withAllItems(supabase, 'supplier_invoice_items', ITEM_COLUMNS, [...purchases.values()]))
      .filter((invoice) => {
        const due = supplierInvoiceRegistrationDate(invoice, null)
        return due >= start && due <= end
      })
      .filter((invoice) => invoice.items.some((item) => (isSelfAssessedPurchase(invoice.registration_purchase)
        ? Number(item.line_total) !== 0 && Number(item.reverse_charge_rate) !== 0
        : Number(item.vat_amount) !== 0)))
      .map((invoice): DatedDocument => ({
        id: invoice.id,
        entry_id: invoice.registration_journal_entry_id ?? invoice.payment_journal_entry_id,
        shown: { invoice_id: null, supplier_invoice_id: invoice.id, number: invoice.supplier_invoice_number, date: invoice.invoice_date },
      })),
  ]
}

/** What books the sale or the purchase itself, with the invoice as its source. A payment and a storno have the same source and book neither. */
const BOOKING_TYPES = ['invoice_created', 'invoice_cash_payment', 'credit_note', ...SUPPLIER_INVOICE_PURCHASE_TYPES]

interface LinkedEntry {
  id: string
  entry_date: string
  status: string
  source_id: string | null
  correction_of_id: string | null
}

/**
 * The days a posted verifikat stands for each document. One that was corrected
 * is followed to its rättelse.
 */
async function standingDates(
  supabase: SupabaseClient,
  companyId: string,
  documents: readonly DatedDocument[],
): Promise<Map<string, string[]>> {
  /** The documents each verifikat books: several, when one was linked to them all. */
  const bookedBy = new Map<string, Set<string>>()
  for (const { id, entry_id } of documents) if (entry_id) bookedBy.set(entry_id, (bookedBy.get(entry_id) ?? new Set()).add(id))
  const entries = () => supabase.from('journal_entries')
    .select('id, entry_date, status, source_id, correction_of_id').eq('company_id', companyId)
  const read = async (values: Iterable<string>, among: (ids: string[]) => ReturnType<typeof entries>) => {
    const found: LinkedEntry[] = []
    for (const ids of chunk([...values], ID_READ_CHUNK)) {
      found.push(...await fetchAllRows<LinkedEntry>(({ from, to }) => among(ids).order('id', { ascending: true }).range(from, to)))
    }
    return found
  }
  const wanted = new Set(documents.map((document) => document.id))
  const [named, sourced] = await Promise.all([
    read(bookedBy.keys(), (ids) => entries().in('id', ids)),
    // An invoice paid when it was issued names no verifikat: its verifikat names it.
    read(wanted, (ids) => entries().in('source_id', ids).in('source_type', BOOKING_TYPES)),
  ])
  const standing = new Map<string, string[]>()
  const seen = new Set<string>()
  let reached = [...named, ...sourced]
  for (let hop = 0; hop <= MAX_CHAIN_WALK && reached.length > 0; hop++) {
    const replaced: string[] = []
    for (const entry of reached) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      const booked = new Set([...(bookedBy.get(entry.id) ?? []), ...(bookedBy.get(entry.correction_of_id ?? '') ?? [])])
      if (entry.source_id && wanted.has(entry.source_id)) booked.add(entry.source_id)
      bookedBy.set(entry.id, booked)
      if (entry.status === 'posted') for (const id of booked) append(standing, id, entry.entry_date)
      else if (entry.status === 'reversed') replaced.push(entry.id)
    }
    reached = await read(replaced, (ids) => entries().in('correction_of_id', ids))
  }
  return standing
}

/** Of the period's documents, those `counted` does not hold, by where they are booked. */
export async function documentsNotCounted(
  supabase: SupabaseClient,
  companyId: string,
  documents: readonly DatedDocument[],
  counted: ReadonlySet<string>,
  { start, end }: { start: string; end: string },
): Promise<MissingDocuments> {
  const rest = documents.filter((document) => !counted.has(document.id))
  if (rest.length === 0) return { unbooked: [], elsewhere: [], otherPeriod: [] }
  const standing = await standingDates(supabase, companyId, rest)
  const bookedInPeriod = ({ id }: DatedDocument) => standing.get(id)?.some((day) => day >= start && day <= end) ?? false
  const shownOf = (documents: readonly DatedDocument[]) => documents.map(({ shown }) => shown)
  return {
    unbooked: shownOf(rest.filter(({ id }) => !standing.has(id))),
    elsewhere: shownOf(rest.filter(bookedInPeriod)),
    otherPeriod: shownOf(rest.filter((document) => standing.has(document.id) && !bookedInPeriod(document))),
  }
}
