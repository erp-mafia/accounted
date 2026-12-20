/**
 * The booked payment of each open invoice or receipt in a list
 * (lib/inkorg/booked-payment.ts): the read behind "Ser redan betald ut" for a
 * document whose bank row is booked already, without underlag.
 *
 * Reads the company's booked bank rows (a verifikat on the row itself, not
 * ignored, no document pinned) that carry one of the documents' totals in
 * the days the documents span, then keeps the rows whose verifikat is
 * posted, holds no document of any kind and lies in an open period, so the
 * answer the Inkorg offers (matching the document to the row,
 * lib/documents/inbox-match.ts, which completes it on that verifikat) is
 * always one that can be carried out. A row booked through a
 * samlingsverifikat or a split has no verifikat of its own and is not read.
 *
 * A document in another currency is compared through kronor as well: its
 * total at Riksbanken's rate on its date (the rate the books use,
 * lib/currency), and the rows within the converted-amount tolerance of that
 * are read too. Without a rate it is compared in its own currency only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { CONVERTED_AMOUNT_TOLERANCE_PERCENT } from '@/lib/documents/core-receipt-matcher'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import { roundOre } from '@/lib/money'
import {
  pairBookedPayments,
  paymentWindow,
  type BookedPayment,
  type BookedPaymentDocument,
  type BookedPaymentItem,
  type BookedPaymentRow,
} from '@/lib/inkorg/booked-payment'
import { lockedJournalEntryIds } from '@/lib/transactions/inbox-underlag'
import type { InvoiceExtractionResult } from '@/types'

/** Ids per `in` filter: well under PostgREST's URL limits. */
const CHUNK = 100
/** Amount ranges per `or` filter, for the same reason. */
const BAND_CHUNK = 40

function chunks<T>(values: readonly T[], size = CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size))
  return out
}

/** Riksbanken's rate for a currency on a day, or null when none can be had. */
export type RateFor = (currency: string, isoDate: string) => Promise<number | null>

/** The rate the books use (lib/currency/riksbanken.ts, cached); null on any failure, never a throw. */
export function riksbankRateFor(supabase: SupabaseClient): RateFor {
  return async (currency, isoDate) => {
    try {
      const rate = await fetchExchangeRate(currency, new Date(`${isoDate}T12:00:00Z`), supabase)
      return rate && rate.rate > 0 ? rate.rate : null
    } catch {
      // No rate: the document is compared in its own currency only, as without this read.
      return null
    }
  }
}

/** A purchase's kronor value: itself in kronor, through the rate on `date` otherwise, null without one. */
export async function purchaseSek(total: number, currency: string, date: string, rateFor: RateFor): Promise<number | null> {
  if (isKronorCurrency(currency)) return total
  const rate = await rateFor(currency, date)
  return rate != null ? sekOfForeign(total, rate) : null
}

/** The range of magnitudes a converted kronor total may be paid by: the bank matchers' tolerance either side. */
export function convertedBand(totalSek: number): [number, number] {
  return [roundOre(totalSek * (1 - CONVERTED_AMOUNT_TOLERANCE_PERCENT)), roundOre(totalSek * (1 + CONVERTED_AMOUNT_TOLERANCE_PERCENT))]
}

/** What to read rows by: the days, the exact totals (in any currency) and the ranges, all as magnitudes. */
export interface PaymentRowSearch {
  from: string
  to: string
  amounts: readonly number[]
  bands: ReadonlyArray<readonly [number, number]>
}

/** PostgREST's `or` filter for amounts going out inside the ranges. */
export function outgoingBandsFilter(bands: ReadonlyArray<readonly [number, number]>): string {
  return bands.map(([low, high]) => `and(amount.gte.${-Math.abs(high)},amount.lte.${-Math.abs(low)})`).join(',')
}

/** The searches to run for `search`: the exact amounts, then the ranges, each in slices a URL holds. */
export function paymentRowFilters(search: PaymentRowSearch): Array<{ amounts: number[] } | { bands: string }> {
  const amounts = [...new Set(search.amounts.map((a) => -Math.abs(a)))]
  return [
    ...chunks(amounts).map((part) => ({ amounts: part })),
    ...chunks(search.bands, BAND_CHUNK).map((part) => ({ bands: outgoingBandsFilter(part) })),
  ]
}

type RawBookedRow = Omit<BookedPaymentRow, 'voucher' | 'amount'> & { amount: number | string }

const BOOKED_ROW_COLUMNS =
  'id, date, amount, currency, amount_sek, exchange_rate, instructed_amount, instructed_currency, merchant_name, description, original_description, journal_entry_id'

/**
 * The company's booked bank rows, money out, inside the days, with one of the
 * amounts or inside one of the ranges, whose verifikat is posted, holds no
 * document of any kind and lies in an open period: the rows a document can be
 * put on as the missing underlag. Throws on a failed read.
 */
export async function readBookedRowsWithoutUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  search: PaymentRowSearch,
): Promise<BookedPaymentRow[]> {
  const raw: RawBookedRow[] = []
  for (const filter of paymentRowFilters(search)) {
    const query = supabase
      .from('transactions')
      .select(BOOKED_ROW_COLUMNS)
      .eq('company_id', companyId)
      .not('journal_entry_id', 'is', null)
      .is('document_id', null)
      .eq('is_ignored', false)
      .lt('amount', 0)
      .gte('date', search.from)
      .lte('date', search.to)
    const { data, error } = await ('amounts' in filter ? query.in('amount', filter.amounts) : query.or(filter.bands)).limit(1000)
    if (error) throw new Error(`inbox booked payments: bank rows read failed: ${error.message}`)
    raw.push(...((data ?? []) as RawBookedRow[]))
  }
  const seen = new Set<string>()
  const unique = raw.filter((row) => {
    if (seen.has(row.id)) return false
    seen.add(row.id)
    return true
  })
  if (unique.length === 0) return []

  const entryIds = [...new Set(unique.map((row) => row.journal_entry_id))]
  const posted = new Map<string, string | null>()
  const withDocument = new Set<string>()
  for (const part of chunks(entryIds)) {
    const [entries, attached] = await Promise.all([
      supabase.from('journal_entries').select('id, status, voucher_series, voucher_number').eq('company_id', companyId).in('id', part),
      supabase.from('document_attachments').select('journal_entry_id').eq('company_id', companyId).in('journal_entry_id', part),
    ])
    if (entries.error) throw new Error(`inbox booked payments: verifikat read failed: ${entries.error.message}`)
    if (attached.error) throw new Error(`inbox booked payments: underlag read failed: ${attached.error.message}`)
    for (const entry of (entries.data ?? []) as Array<{ id: string; status: string; voucher_series: string | null; voucher_number: number | null }>) {
      if (entry.status !== 'posted') continue
      const label = formatVoucher(entry)
      posted.set(entry.id, label !== '-' ? label : null)
    }
    for (const row of (attached.data ?? []) as Array<{ journal_entry_id: string | null }>) {
      if (row.journal_entry_id) withDocument.add(row.journal_entry_id)
    }
  }
  const open = entryIds.filter((id) => posted.has(id) && !withDocument.has(id))
  const locked = open.length > 0 ? await lockedJournalEntryIds(supabase, companyId, open) : new Set<string>()

  return unique
    .filter((row) => posted.has(row.journal_entry_id) && !withDocument.has(row.journal_entry_id) && !locked.has(row.journal_entry_id))
    .map((row) => ({
      ...row,
      amount: Number(row.amount),
      currency: row.currency ?? null,
      amount_sek: row.amount_sek == null ? null : Number(row.amount_sek),
      exchange_rate: row.exchange_rate == null ? null : Number(row.exchange_rate),
      instructed_amount: row.instructed_amount == null ? null : Number(row.instructed_amount),
      voucher: posted.get(row.journal_entry_id) ?? null,
    }))
}

/** The seller's name as read, for a row that must name it. */
export function sellerNames(extracted: unknown): string[] {
  const name = ((extracted ?? null) as InvoiceExtractionResult | null)?.supplier?.name
  return typeof name === 'string' && name.trim() !== '' ? [name.trim()] : []
}

/** The document's own date as read (yyyy-MM-dd), the day its rate is taken on; null without one. */
export function documentDateOf(extracted: unknown): string | null {
  const date = ((extracted ?? null) as InvoiceExtractionResult | null)?.invoice?.invoiceDate
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date.trim()) ? date.trim().slice(0, 10) : null
}

/**
 * `card`: the company card the purchase was paid with, when the caller knows
 * it is one of the company's own (lib/documents/bank-match/known-cards.ts):
 * a converted amount on a row naming it pairs as the seller's name would.
 */
export async function readInboxBookedPayments(
  supabase: SupabaseClient,
  companyId: string,
  items: ReadonlyArray<BookedPaymentItem & { card?: string | null }>,
  deps: { rateFor?: RateFor } = {},
): Promise<Map<string, BookedPayment>> {
  const rateFor = deps.rateFor ?? riksbankRateFor(supabase)
  const documents: BookedPaymentDocument[] = []
  for (const item of items) {
    const window = paymentWindow(item)
    if (!window) continue
    const date = documentDateOf(item.extracted_data)
    const totalSek = date ? await purchaseSek(window.total, window.currency, date, rateFor) : null
    documents.push({ id: item.id, window, totalSek, names: sellerNames(item.extracted_data), card: item.card ?? null })
  }
  if (documents.length === 0) return new Map()

  const from = documents.reduce((min, d) => (d.window.from < min ? d.window.from : min), documents[0].window.from)
  const to = documents.reduce((max, d) => (d.window.to > max ? d.window.to : max), documents[0].window.to)
  const rows = await readBookedRowsWithoutUnderlag(supabase, companyId, {
    from,
    to,
    amounts: documents.map((d) => d.window.total),
    bands: documents.flatMap((d) => (!isKronorCurrency(d.window.currency) && d.totalSek != null ? [convertedBand(d.totalSek)] : [])),
  })
  if (rows.length === 0) return new Map()
  return pairBookedPayments(documents, rows)
}
