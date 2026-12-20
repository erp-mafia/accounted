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
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import {
  pairBookedPayments,
  paymentWindow,
  type BookedPayment,
  type BookedPaymentItem,
  type BookedPaymentRow,
  type PaymentWindow,
} from '@/lib/inkorg/booked-payment'
import { lockedJournalEntryIds } from '@/lib/transactions/inbox-underlag'

/** Ids per `in` filter: well under PostgREST's URL limits. */
const CHUNK = 100

function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < values.length; i += CHUNK) out.push(values.slice(i, i + CHUNK))
  return out
}

export async function readInboxBookedPayments(
  supabase: SupabaseClient,
  companyId: string,
  items: readonly BookedPaymentItem[],
): Promise<Map<string, BookedPayment>> {
  const documents: Array<{ id: string; window: PaymentWindow }> = []
  for (const item of items) {
    const window = paymentWindow(item)
    if (window) documents.push({ id: item.id, window })
  }
  if (documents.length === 0) return new Map()

  const amounts = [...new Set(documents.map((d) => -d.window.total))]
  const from = documents.reduce((min, d) => (d.window.from < min ? d.window.from : min), documents[0].window.from)
  const to = documents.reduce((max, d) => (d.window.to > max ? d.window.to : max), documents[0].window.to)

  const raw: Array<{ id: string; date: string; amount: number | string; currency: string | null; journal_entry_id: string }> = []
  for (const part of chunks(amounts)) {
    const { data, error } = await supabase
      .from('transactions')
      .select('id, date, amount, currency, journal_entry_id')
      .eq('company_id', companyId)
      .not('journal_entry_id', 'is', null)
      .is('document_id', null)
      .eq('is_ignored', false)
      .lt('amount', 0)
      .gte('date', from)
      .lte('date', to)
      .in('amount', part)
      .limit(1000)
    if (error) throw new Error(`inbox booked payments: bank rows read failed: ${error.message}`)
    raw.push(...((data ?? []) as typeof raw))
  }
  if (raw.length === 0) return new Map()

  const entryIds = [...new Set(raw.map((row) => row.journal_entry_id))]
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

  const rows: BookedPaymentRow[] = raw
    .filter((row) => posted.has(row.journal_entry_id) && !withDocument.has(row.journal_entry_id) && !locked.has(row.journal_entry_id))
    .map((row) => ({
      id: row.id,
      date: row.date,
      amount: Number(row.amount),
      currency: row.currency,
      journal_entry_id: row.journal_entry_id,
      voucher: posted.get(row.journal_entry_id) ?? null,
    }))
  return pairBookedPayments(documents, rows)
}
