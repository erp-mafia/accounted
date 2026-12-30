/**
 * Where the inbox items already booked are booked: the posted verifikat each
 * one is on, and the number a person knows it by. Read by what names the
 * booking a copy is of: the question before the same invoice is booked again
 * (./booked-invoice-warning.ts), the Inkorg's list and an agent's inbox list.
 *
 * The verifikat of the purchase is meant, so a supplier invoice answers with
 * its registration before its payment. Which verifikat the other half of a
 * purchase is added to is another question, the payment's
 * (./inbox-pairings.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { purchaseOf, type PurchaseEntry } from '@/lib/bookkeeping/purchase-list'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SameInvoice } from '@/lib/inkorg/same-invoice'
import type { SamePurchase } from '@/lib/inkorg/same-purchase'
import type { Logger } from '@/lib/logger'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { resolveBookedJournalEntryIds, type BookedEntryIdsReader } from '@/lib/transactions/inbox-underlag'

/** What a booked inbox item says about where it is booked (lib/documents/inbox-item-state.ts itemStage), or a booked file that is none. */
export interface BookedItem {
  id: string
  created_journal_entry_id?: string | null
  created_supplier_invoice_id?: string | null
  /** The bank row it is matched to, or that a file is attached to. */
  matched_transaction_id?: string | null
  matched_transaction_journal_entry_id?: string | null
  document_journal_entry_id?: string | null
}

/** Where a booked item is. */
export interface BookedPlace {
  /** The posted verifikat it is on, the purchase's first. */
  entries: PurchaseEntry[]
  /** Its supplier invoice is paid: nothing is left to book from it. */
  invoicePaid: boolean
}

/** The posted ones among these verifikat, by id, with their lines. */
async function postedEntries(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<Map<string, PurchaseEntry>> {
  const { data, error } = await readInSlices<PurchaseEntry>([...new Set(ids)], (slice) =>
    supabase
      .from('journal_entries')
      .select('id, status, source_type, entry_date, description, voucher_series, voucher_number, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
      .eq('company_id', companyId)
      .eq('status', 'posted')
      .in('id', slice))
  if (error) throw new Error(`verifikat of booked items: ${error.message}`)
  return new Map(data.map((row) => [row.id, row]))
}

/**
 * Where each item is booked, by item id. Its verifikat, the purchase's first:
 * its supplier invoice's registration, its own, the invoice's payments (one
 * settled by linking a verifikat is on its payment row only), its bank row's
 * and the one that holds its document. When none of them is posted, the one
 * that books its bank row now: a storno leaves the item and its document on
 * the verifikat it reversed, and only the row knows it was booked again.
 * None when it is on none we know of: a supplier invoice moved in from
 * another system often has no link to the verifikat that came with it. An
 * item whose supplier invoice is credited or reversed is absent.
 */
export async function placesOfBookedItems(
  supabase: SupabaseClient,
  companyId: string,
  items: readonly BookedItem[],
  bookedEntryIds: BookedEntryIdsReader = resolveBookedJournalEntryIds,
): Promise<Map<string, BookedPlace>> {
  const out = new Map<string, BookedPlace>()
  if (items.length === 0) return out

  const invoiceIds = [...new Set(items.flatMap((item) => item.created_supplier_invoice_id ?? []))]
  type InvoiceRow = {
    id: string
    status: string
    registration_journal_entry_id: string | null
    payment_journal_entry_id: string | null
    payments: { journal_entry_id: string | null }[] | null
  }
  const { data: invoiceRows, error } = await readInSlices<InvoiceRow>(invoiceIds, (slice) =>
    supabase
      .from('supplier_invoices')
      .select('id, status, registration_journal_entry_id, payment_journal_entry_id, payments:supplier_invoice_payments(journal_entry_id)')
      .eq('company_id', companyId)
      .in('id', slice)
      .not('status', 'in', '(credited,reversed)'))
  if (error) throw new Error(`supplier invoices of booked items: ${error.message}`)
  const invoices = new Map(invoiceRows.map((row) => [row.id, row]))

  const idsOf = new Map<string, { ids: string[]; invoicePaid: boolean }>()
  for (const item of items) {
    const invoice = item.created_supplier_invoice_id ? invoices.get(item.created_supplier_invoice_id) : null
    if (item.created_supplier_invoice_id && !invoice) continue
    const ids = [
      invoice?.registration_journal_entry_id,
      item.created_journal_entry_id,
      invoice?.payment_journal_entry_id,
      ...(invoice?.payments ?? []).map((payment) => payment.journal_entry_id),
      item.matched_transaction_journal_entry_id,
      item.document_journal_entry_id,
    ].filter((id): id is string => !!id)
    idsOf.set(item.id, { ids: [...new Set(ids)], invoicePaid: invoice?.status === 'paid' })
  }

  const entries = await postedEntries(supabase, companyId, [...idsOf.values()].flatMap(({ ids }) => ids))
  for (const [id, { ids, invoicePaid }] of idsOf) out.set(id, { entries: ids.flatMap((entryId) => entries.get(entryId) ?? []), invoicePaid })

  const rowOf = new Map(items.flatMap((item) => (item.matched_transaction_id && out.get(item.id)?.entries.length === 0 ? [[item.id, item.matched_transaction_id] as const] : [])))
  if (rowOf.size > 0) {
    const bookedNow = await bookedEntryIds(supabase, companyId, [...new Set(rowOf.values())])
    const live = await postedEntries(supabase, companyId, [...bookedNow.values()])
    for (const [id, transactionId] of rowOf) {
      const entry = live.get(bookedNow.get(transactionId) ?? '')
      if (entry) out.get(id)!.entries.push(entry)
    }
  }
  return out
}

/**
 * The number of the verifikat (A123) behind each booking the copies among
 * `items` are of, by the booked item's id. Absent for one on no posted
 * verifikat. The list stands without the numbers when they cannot be read.
 */
export async function vouchersOfCopies(
  supabase: SupabaseClient,
  companyId: string,
  items: readonly BookedItem[],
  copies: { invoices?: ReadonlyMap<string, SameInvoice>; purchases: ReadonlyMap<string, SamePurchase> },
  log: Pick<Logger, 'warn'>,
): Promise<Map<string, string>> {
  const bookedIds = new Set([
    ...[...(copies.invoices?.values() ?? [])].flatMap((copy) => copy.handled_item_id ?? []),
    ...[...copies.purchases.values()].flatMap((copy) => (copy.booked ? copy.item_id : [])),
  ])
  const out = new Map<string, string>()
  try {
    for (const [id, { entries }] of await placesOfBookedItems(supabase, companyId, items.filter((item) => bookedIds.has(item.id)))) {
      const entry = entries.find((one) => purchaseOf(one)) ?? entries[0]
      if (entry) out.set(id, formatVoucher(entry))
    }
  } catch (err) {
    log.warn('verifikat of inbox copies not read (continuing without their numbers)', { error: err instanceof Error ? err.message : String(err) })
  }
  return out
}
