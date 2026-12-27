import type { SupabaseClient } from '@supabase/supabase-js'
import { supplierInvoiceRegistrationDate } from '@/lib/bookkeeping/booking-mode'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import { MAX_CHAIN_WALK } from '@/lib/core/bookkeeping/correction-chain'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { labelledRate, type CurrencyLine } from './classify'
import { append } from './movement'

/**
 * The exchange rate of an amount when neither its verifikat nor its document
 * states one: that of the day its VAT fell due (Directive 2006/112/EC,
 * article 91).
 *
 * That is the document's date, and for a credit note the date of what it
 * credits, since it takes back what was declared then. A storno or a rättelse
 * without a document has the rate stated on the verifikat it goes back to, or
 * that one's date. At its own day's rate a sale credited in full would leave a
 * difference in the return, and the quarters would not add up to the year.
 */

/** What a customer's or a supplier's invoice says of its day. */
export interface DatedInvoice {
  id: string
  invoice_date: string
  credited_invoice_id: string | null
  /** A supplier's: VAT on goods from another EU country can fall due before the invoice. */
  delivery_date?: string | null
  registration_purchase?: RegistrationPurchase | null
}

export interface ChainedEntry {
  id: string
  entry_date: string
  status: string
  reverses_id: string | null
  correction_of_id: string | null
}

const dueDate = (invoice: Omit<DatedInvoice, 'id' | 'credited_invoice_id'>) => supplierInvoiceRegistrationDate(invoice, null)
const parentOf = (entry: ChainedEntry) => entry.correction_of_id ?? entry.reverses_id

/**
 * Whether a rättelse gave the verifikat its right date: it is the one that
 * holds. Past a lock the original stays posted, and the rättelse only has
 * another date because the original's takes no more verifikat.
 */
const isMoved = (entry: ChainedEntry, original: ChainedEntry) =>
  entry.correction_of_id !== null && original.status === 'reversed' && original.entry_date !== entry.entry_date

async function readByIds<Row>(ids: Iterable<string>, read: (ids: string[], from: number, to: number) => PromiseLike<{ data: Row[] | null; error: { message: string } | null }>): Promise<Row[]> {
  const rows: Row[] = []
  for (const part of chunk([...new Set(ids)], ID_READ_CHUNK)) {
    rows.push(...await fetchAllRows<Row>(({ from, to }) => read(part, from, to)))
  }
  return rows
}

/** Per verifikat, its lines labelled with a foreign currency: they say the rate it was booked at. */
export async function fetchCurrencyLines(supabase: SupabaseClient, entryIds: string[]): Promise<Map<string, CurrencyLine[]>> {
  const lines = await fetchLinesByEntryIds<CurrencyLine & { id: string; journal_entry_id: string }>(
    supabase,
    entryIds,
    'id, journal_entry_id, currency, amount_in_currency, exchange_rate, debit_amount, credit_amount',
    (query) => query.not('currency', 'is', null).neq('currency', 'SEK'),
  )
  const byEntry = new Map<string, CurrencyLine[]>()
  for (const line of lines) append(byEntry, line.journal_entry_id, line)
  return byEntry
}

/** The verifikat each storno and rättelse goes back to, the nearest first, as far as the chain can be followed. */
export async function originalsOf(supabase: SupabaseClient, companyId: string, entries: readonly ChainedEntry[]): Promise<Map<string, ChainedEntry[]>> {
  const originals = new Map<string, ChainedEntry[]>()
  let reached = new Map(entries.map((entry) => [entry.id, entry]))
  for (let hop = 0; hop < MAX_CHAIN_WALK; hop++) {
    const parents = await readByIds<ChainedEntry>([...reached.values()].flatMap((entry) => parentOf(entry) ?? []), (ids, from, to) =>
      supabase.from('journal_entries').select('id, entry_date, status, reverses_id, correction_of_id')
        .eq('company_id', companyId).in('id', ids)
        .order('id', { ascending: true }).range(from, to))
    if (parents.length === 0) break
    const byId = new Map(parents.map((parent) => [parent.id, parent]))
    const further = new Map<string, ChainedEntry>()
    for (const [id, entry] of reached) {
      const original = byId.get(parentOf(entry) ?? '')
      if (!original || isMoved(entry, original)) continue
      append(originals, id, original)
      further.set(id, original)
    }
    reached = further
  }
  return originals
}

export interface RateSources {
  /** Per verifikat, the rate stated on the nearest verifikat it goes back to. */
  rates: Map<string, number>
  /** Per verifikat, the day its rate is read for. One that is in neither has its own date. */
  days: Map<string, string>
}

/** Where the rate of each verifikat comes from. `currency`: the one the return is filed in. */
export async function rateSourcesOf(
  supabase: SupabaseClient,
  companyId: string,
  currency: string,
  entries: readonly ChainedEntry[],
  sales: ReadonlyMap<string, readonly DatedInvoice[]>,
  purchases: ReadonlyMap<string, readonly DatedInvoice[]>,
): Promise<RateSources> {
  const creditedBy = (invoices: ReadonlyMap<string, readonly DatedInvoice[]>) =>
    entries.flatMap((entry) => invoices.get(entry.id) ?? []).flatMap((invoice) => invoice.credited_invoice_id ?? [])
  const [creditedSales, creditedPurchases] = await Promise.all([
    readByIds<Omit<DatedInvoice, 'credited_invoice_id'>>(creditedBy(sales), (ids, from, to) =>
      supabase.from('invoices').select('id, invoice_date')
        .eq('company_id', companyId).in('id', ids)
        .order('id', { ascending: true }).range(from, to)),
    readByIds<Omit<DatedInvoice, 'credited_invoice_id'>>(creditedBy(purchases), (ids, from, to) =>
      supabase.from('supplier_invoices').select('id, invoice_date, delivery_date, registration_purchase')
        .eq('company_id', companyId).in('id', ids)
        .order('id', { ascending: true }).range(from, to)),
  ])
  const credited = new Map([...creditedSales, ...creditedPurchases].map((invoice) => [invoice.id, invoice]))

  const days = new Map<string, string>()
  for (const { id } of entries) {
    // Invoices of different days on one verifikat: nothing says which amount is whose.
    const [day, other] = new Set([...(sales.get(id) ?? []), ...(purchases.get(id) ?? [])]
      .map((invoice) => dueDate(credited.get(invoice.credited_invoice_id ?? '') ?? invoice)))
    if (day && !other) days.set(id, day)
  }
  const originals = await originalsOf(supabase, companyId, entries.filter((entry) => !days.has(entry.id)))
  const stated = await fetchCurrencyLines(supabase, [...new Set([...originals.values()].flat().map((original) => original.id))])
  const rates = new Map<string, number>()
  for (const [id, chain] of originals) {
    const [rate] = chain.flatMap((original) => labelledRate(stated.get(original.id), currency) ?? [])
    if (rate !== undefined) rates.set(id, rate)
    else days.set(id, chain.at(-1)!.entry_date)
  }
  return { rates, days }
}
