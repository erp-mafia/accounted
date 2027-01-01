/**
 * A booking-time warning: the invoice or receipt a verifikat is about to book
 * is booked already, and on which verifikat ("Fakturanummer 1042 från Exempel
 * AB är redan bokfört på verifikat A123").
 *
 * One document reaches a company twice (mailed and uploaded, sent again as a
 * reminder) and each copy is a document of its own: an inbox item, or a file
 * that never was one, uploaded in a booking dialog. Or the very same document
 * is put on a second bank row. A supplier invoice's number is asked about when
 * it is registered (lib/supplier-invoices/duplicate-lookup.ts); a purchase
 * booked straight from its underlag was not, and the voucher's own duplicate check
 * (lib/bookkeeping/voucher-duplicate-check.ts) needs the same date, text and
 * amounts.
 *
 * Nothing here decides what a copy is. Two documents are one purchase by
 * lib/documents/same-purchase-reading.ts, and a supplier invoice typed into
 * the register by hand is the document by lib/intake/sorter.ts exactInvoice.
 * What a booking adds:
 *   - only a verifikat that books a purchase is asked (purchaseOf): the
 *     payment of a booked invoice carries the same underlag, rightly, also
 *     when a bank fee is booked with it;
 *   - the verifikat named is posted and books the purchase itself, never a
 *     reversed one and never the payment alone. A registered supplier invoice
 *     with no such verifikat is named as registered, or paid: under
 *     kontantmetoden its payment books it, and one moved in from another
 *     system often has no link to the verifikat that came with it;
 *   - an invoice booked in parts is not asked about while the parts stay
 *     within its total. Compared in kronor only, since the verifikat of a
 *     foreign invoice are in another currency than its total, and never for a
 *     registered supplier invoice, which is paid and not booked again.
 *
 * Handed to the confirm-before-posting guard with the door's other warnings
 * (lib/bookkeeping/voucher-warnings-guard.ts), or shown as a note on a
 * proposal. A warning, never a refusal. A read that fails answers none,
 * logged: it never stops a booking somebody asked for. The rules' autopilot,
 * which books unasked, reads bookedInvoicesOf: there a failed read throws and
 * the line is left.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { purchaseOf, type PurchaseEntry, type PurchaseRow } from '@/lib/bookkeeping/purchase-list'
import type { PlausibilityLine, VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { mapWithConcurrency } from '@/lib/concurrency'
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import {
  ASKED_PURCHASE_BASES,
  PURCHASE_BASIS_RANK,
  purchaseFingerprint,
  samePurchaseBasis,
  type SamePurchaseBasis,
} from '@/lib/documents/same-purchase-reading'
import { exactInvoice, registerLookupInput, type SortableReading } from '@/lib/intake/sorter'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { lookupSupplierInvoiceDuplicates } from '@/lib/supplier-invoices/duplicate-lookup'
import { payableNetCredit } from '@/lib/supplier-invoices/register-booked'
import { bookedJournalEntryIdsOf, resolveBookedJournalEntryIds, type BookedEntryIdsReader } from '@/lib/transactions/inbox-underlag'
import { placesOfBookedItems, type BookedItem } from './booked-item-vouchers'
import { bookedTwinsOf, CANDIDATES_READ, totalText } from './inbox-copy'

/** Parts of one invoice may pass its total by an öresavrundning. */
const ORE_ROUNDING_KR = 1

/** Underlag looked up at a time: a samlingsverifikat of many bank rows has one each. */
const LOOKED_UP_AT_ONCE = 8

export interface BookingAsked {
  /** The inbox item the booking starts from. */
  inboxItemId?: string | null
  /** The bank rows it books: the items matched to them, and the file pinned on them, are its underlag. */
  transactionIds?: readonly string[]
  /** A document the booking pins on the row. */
  documentId?: string | null
  /** The verifikat the person already said is another purchase, in the bank row's own duplicate question: never asked about twice. */
  dismissedEntryId?: string | null
  /**
   * The lines it posts. A door that has to work them out (a category booking)
   * passes a function, called only once a copy is found; null posts nothing.
   */
  lines: readonly PlausibilityLine[] | (() => Promise<readonly PlausibilityLine[] | null>)
}

/** The booking's underlag, an inbox item or a file that is none (its id is the document's), and where it is booked itself. */
interface UnderlagItem extends BookedItem {
  document_id: string | null
  kind_hint: string | null
  email_subject: string | null
  resend_email_id: string | null
  extracted_data: Record<string, unknown> | null
  matched_supplier_id: string | null
  /** What the bank row it is on carries of it, in this booking. */
  row_amount?: number
}

/** What says it is booked: the document is on that verifikat itself, or a copy of it is. */
type BookedBasis = SamePurchaseBasis | 'document'

/** Where the document is booked: on a verifikat, or registered as a supplier invoice whose purchase is on none we know of. */
interface AlreadyBooked {
  basis: BookedBasis
  purchase: { id: string; voucher: string; amount: number } | null
  supplierInvoiceId: string | null
  invoicePaid: boolean
}

/** The purchase a verifikat books, or null: a transfer, a refund, or the payment of a supplier debt, whatever fee is booked with it. */
function purchaseIn(entry: PurchaseEntry): PurchaseRow | null {
  if (payableNetCredit(entry.lines) < 0) return null
  const purchase = purchaseOf(entry)
  return purchase && purchase.amount > 0 ? purchase : null
}

/** The purchase these lines would book. */
const purchaseOfLines = (lines: readonly PlausibilityLine[]) =>
  purchaseIn({ id: '', voucher_series: null, voucher_number: 0, entry_date: '', description: '', status: 'posted', source_type: 'manual', lines })

/** The rows a read answered; one that failed ends the check. */
function rowsOf<Row>(read: { data: unknown; error: { message: string } | null } | null): Row[] {
  if (read?.error) throw new Error(`underlag read failed: ${read.error.message}`)
  return (read?.data ?? []) as Row[]
}

const ITEM_COLUMNS =
  'id, document_id, kind_hint, email_subject, resend_email_id, extracted_data, matched_supplier_id, matched_transaction_id, created_journal_entry_id, created_supplier_invoice_id, document:document_attachments!invoice_inbox_items_document_id_fkey(journal_entry_id)'

async function underlagItems(supabase: SupabaseClient, companyId: string, asked: BookingAsked): Promise<UnderlagItem[]> {
  type ItemRow = UnderlagItem & { document?: { journal_entry_id: string | null } | null }
  const items = () => supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('company_id', companyId)
  const transactionIds = asked.transactionIds ?? []
  const [named, onRows, bankRows] = await Promise.all([
    asked.inboxItemId ? items().eq('id', asked.inboxItemId) : null,
    readInSlices(transactionIds, (slice) => items().in('matched_transaction_id', slice)),
    readInSlices(transactionIds, (slice) => supabase.from('transactions').select('id, amount, document_id').eq('company_id', companyId).in('id', slice)),
  ])
  const rows = rowsOf<{ id: string; amount: number; document_id: string | null }>(bankRows)
  const found = new Map([...rowsOf<ItemRow>(named), ...rowsOf<ItemRow>(onRows)].map((item) => [item.id, item]))

  // A document on a row, or on its way there: an inbox item is read with its mail, a file that is none by the archive's reading.
  const read = new Set([...found.values()].map((item) => item.document_id))
  const documents = [asked.documentId, ...rows.map((row) => row.document_id)].filter((id): id is string => !!id && !read.has(id))
  const [ofDocuments, files] = await Promise.all([
    readInSlices(documents, (slice) => items().in('document_id', slice)),
    readInSlices(documents, (slice) =>
      supabase.from('document_attachments').select('id, journal_entry_id, extracted_data').eq('company_id', companyId).in('id', slice)),
  ])
  for (const item of rowsOf<ItemRow>(ofDocuments)) {
    found.set(item.id, item)
    read.add(item.document_id)
  }
  for (const { id, journal_entry_id, extracted_data } of rowsOf<{ id: string; journal_entry_id: string | null; extracted_data: ItemRow['extracted_data'] }>(files)) {
    if (read.has(id)) continue
    found.set(id, { id, extracted_data, document: { journal_entry_id }, document_id: id, kind_hint: null, email_subject: null, resend_email_id: null, matched_supplier_id: null })
  }
  return [...found.values()].map(({ document, ...item }) => {
    const row = rows.find((one) => one.id === item.matched_transaction_id) ?? rows.find((one) => one.document_id && one.document_id === item.document_id)
    return {
      ...item,
      document_journal_entry_id: document?.journal_entry_id ?? null,
      // The row booked now is on no verifikat yet: only another one says where it is booked.
      matched_transaction_id: row?.id === item.matched_transaction_id ? null : item.matched_transaction_id,
      row_amount: row && Math.abs(row.amount),
    }
  })
}

/** A document that may be booked: the underlag itself, or one it is a copy of, and what proves it. */
interface BookedCopy {
  booked: BookedItem
  basis: BookedBasis
}

/**
 * The booked files the underlag is a copy of that are no inbox items. The
 * items are bookedTwinsOf's: it knows the mail each came in, so the invoice
 * and the receipt of one mail stay a pair and no copy.
 */
async function bookedFilesLike(supabase: SupabaseClient, companyId: string, item: UnderlagItem): Promise<{ booked: BookedItem; basis: SamePurchaseBasis }[]> {
  const print = purchaseFingerprint(item)
  const total = totalText(item.extracted_data)
  if (!print || total === null) return []
  const read = await supabase
    .from('document_attachments')
    .select('id, journal_entry_id, extracted_data, inbox_items:invoice_inbox_items!invoice_inbox_items_document_id_fkey(id), bank_rows:transactions!transactions_document_id_fkey(id)')
    .eq('company_id', companyId)
    .eq('is_current_version', true)
    .not('journal_entry_id', 'is', null)
    .is('link_struck_at', null)
    .eq('extracted_data->totals->>total', total)
    .order('created_at', { ascending: false })
    .limit(CANDIDATES_READ)
  type FileRow = { id: string; journal_entry_id: string; extracted_data: unknown; inbox_items: unknown[] | null; bank_rows: { id: string }[] | null }
  return rowsOf<FileRow>(read).reverse().flatMap((file) => {
    const other = file.inbox_items?.length ? null : purchaseFingerprint(file)
    const basis = other ? samePurchaseBasis(print, other) : null
    if (!basis || !ASKED_PURCHASE_BASES.has(basis)) return []
    return [{ booked: { id: file.id, document_journal_entry_id: file.journal_entry_id, matched_transaction_id: file.bank_rows?.[0]?.id ?? null }, basis }]
  })
}

/** Where these are booked, in their order; one that is on no purchase's verifikat and no supplier invoice is nowhere. */
async function placesOf(supabase: SupabaseClient, companyId: string, copies: readonly BookedCopy[], bookedEntryIds: BookedEntryIdsReader): Promise<AlreadyBooked[]> {
  const places = await placesOfBookedItems(supabase, companyId, copies.map((copy) => copy.booked), bookedEntryIds)
  return copies.flatMap(({ booked, basis }): AlreadyBooked[] => {
    const place = places.get(booked.id)
    if (!place) return []
    const { invoicePaid } = place
    const supplierInvoiceId = booked.created_supplier_invoice_id ?? null
    const purchases = place.entries.flatMap((entry) => {
      const purchase = purchaseIn(entry)
      return purchase ? [{ id: entry.id, voucher: formatVoucher(entry), amount: purchase.amount }] : []
    })
    if (purchases.length > 0) return purchases.map((purchase) => ({ basis, purchase, supplierInvoiceId, invoicePaid }))
    return supplierInvoiceId ? [{ basis, purchase: null, supplierInvoiceId, invoicePaid }] : []
  })
}

/** Every booking of the document, the strongest proof first: its own, its booked copies', else the supplier invoice registered by hand. */
async function bookingsOf(supabase: SupabaseClient, companyId: string, item: UnderlagItem, bookedEntryIds: BookedEntryIdsReader): Promise<AlreadyBooked[]> {
  const [twins, files] = await Promise.all([bookedTwinsOf(supabase, companyId, item, ASKED_PURCHASE_BASES, bookedEntryIds), bookedFilesLike(supabase, companyId, item)])
  const copies = [...twins.map(({ twin, basis }) => ({ booked: twin, basis })), ...files]
  copies.sort((a, b) => PURCHASE_BASIS_RANK[a.basis] - PURCHASE_BASIS_RANK[b.basis])
  const found = await placesOf(supabase, companyId, [{ booked: item, basis: 'document' }, ...copies], bookedEntryIds)
  if (found.length > 0 || !item.matched_supplier_id) return found

  const reading = (item.extracted_data ?? {}) as SortableReading
  const exact = exactInvoice(
    reading,
    await lookupSupplierInvoiceDuplicates(supabase, companyId, { supplierId: item.matched_supplier_id, ...registerLookupInput(reading) }),
  )
  if (!exact) return []
  const { id } = exact.invoice
  return placesOf(supabase, companyId, [{ booked: { id, created_supplier_invoice_id: id }, basis: exact.on === 'invoice_number' ? 'number' : 'ocr' }], bookedEntryIds)
}

/** The document as a person knows it, in both languages: by its number, its OCR, or only its supplier. */
function documentNamed(item: UnderlagItem, basis: BookedBasis): { sv: string; en: string } {
  const reading = (item.extracted_data ?? {}) as SortableReading & { supplier?: { name?: unknown } | null }
  const name = typeof reading.supplier?.name === 'string' ? reading.supplier.name.trim() : ''
  const from = { sv: name ? ` från ${name}` : '', en: name ? ` from ${name}` : '' }
  const number = String(reading.invoice?.invoiceNumber ?? '').trim()
  if (basis === 'number' || (basis === 'document' && number)) {
    // Not the fingerprint's kind, which counts a reading from before documents had a type as a receipt.
    return resolveInboxKind({ kind_hint: item.kind_hint, extracted_data: reading }) === 'receipt'
      ? { sv: `Kvittonummer ${number}${from.sv}`, en: `Receipt number ${number}${from.en}` }
      : { sv: `Fakturanummer ${number}${from.sv}`, en: `Invoice number ${number}${from.en}` }
  }
  if (basis === 'ocr') {
    const ocr = String(reading.invoice?.paymentReference ?? '').trim()
    return { sv: `OCR-nummer ${ocr}${from.sv}, med samma datum och belopp,`, en: `Payment reference (OCR) ${ocr}${from.en}, with the same date and amount,` }
  }
  return { sv: `Samma underlag${from.sv}`, en: `The same document${from.en}` }
}

const COPY_SV = 'Är det en kopia ska den inte bokföras igen.'
const COPY_EN = 'If this is a copy, do not book it again.'

/** Where it is booked, and what follows, in both languages. */
function placeNamed({ purchase, invoicePaid }: AlreadyBooked): { sv: string; en: string } {
  if (purchase) {
    return { sv: `är redan bokfört på verifikat ${purchase.voucher}. ${COPY_SV}`, en: `is already booked on voucher ${purchase.voucher}. ${COPY_EN}` }
  }
  if (invoicePaid) {
    return { sv: `är redan registrerat som en betald leverantörsfaktura. ${COPY_SV}`, en: `is already registered as a paid supplier invoice. ${COPY_EN}` }
  }
  return {
    sv: 'är redan registrerat som leverantörsfaktura. Bokför köpet från den fakturan i stället, så bokförs det inte två gånger.',
    en: 'is already registered as a supplier invoice. Book the purchase from that invoice instead, so it is not booked twice.',
  }
}

function warningFor(item: UnderlagItem, booked: AlreadyBooked): VoucherWarning {
  const document = documentNamed(item, booked.basis)
  const place = placeNamed(booked)
  const { purchase, supplierInvoiceId } = booked
  return {
    code: 'INVOICE_ALREADY_BOOKED',
    message_sv: `${document.sv} ${place.sv}`,
    message_en: `${document.en} ${place.en}`,
    details: {
      ...(purchase ? { journal_entry_id: purchase.id, voucher: purchase.voucher } : {}),
      ...(supplierInvoiceId ? { supplier_invoice_id: supplierInvoiceId } : {}),
      matched_on: booked.basis,
    },
  }
}

/** True while the bookings of the invoice and this one stay within its total: it is booked in parts. */
function withinTheInvoice(item: UnderlagItem, bookings: readonly AlreadyBooked[], amount: number): boolean {
  const print = purchaseFingerprint(item)
  if (!print || !isKronorCurrency(print.currency) || bookings.some((one) => one.supplierInvoiceId)) return false
  const amounts = new Map(bookings.map((one) => [one.purchase?.id, one.purchase?.amount ?? 0]))
  return roundOre([...amounts.values()].reduce((sum, part) => sum + part, amount)) <= Math.abs(print.total) + ORE_ROUNDING_KR
}

/**
 * The warnings before a booking whose underlag is booked already, one for each
 * such underlag and never two about one verifikat, or none. Never throws.
 */
export async function bookedInvoiceWarnings(
  supabase: SupabaseClient,
  companyId: string,
  asked: BookingAsked,
  log: Pick<Logger, 'warn'>,
): Promise<VoucherWarning[]> {
  try {
    return await warningsOf(supabase, companyId, asked, resolveBookedJournalEntryIds)
  } catch (err) {
    log.warn('booked invoice check failed before a booking (continuing)', { error: err instanceof Error ? err.message : String(err) })
    return []
  }
}

/** The same warnings, for a caller that must not book when they cannot be read (the rules' autopilot): a failed check throws. */
export async function bookedInvoicesOf(supabase: SupabaseClient, companyId: string, asked: BookingAsked): Promise<VoucherWarning[]> {
  return warningsOf(supabase, companyId, asked, bookedJournalEntryIdsOf)
}

async function warningsOf(supabase: SupabaseClient, companyId: string, asked: BookingAsked, bookedEntryIds: BookedEntryIdsReader): Promise<VoucherWarning[]> {
  const { lines } = asked
  // Lines that book no purchase cost no read.
  let booking = typeof lines === 'function' ? null : purchaseOfLines(lines)
  if (!booking && typeof lines !== 'function') return []
  const warnings = new Map<string, VoucherWarning>()
  // Only an invoice or a receipt is one purchase: a bank statement or a price list is the underlag of many bookings.
  const items = (await underlagItems(supabase, companyId, asked)).filter((item) => purchaseFingerprint(item))
  const looked = await mapWithConcurrency(items, LOOKED_UP_AT_ONCE, async (item) => ({ item, bookings: await bookingsOf(supabase, companyId, item, bookedEntryIds) }))
  for (const { item, bookings } of looked) {
    const first = bookings.find((one) => !one.purchase || one.purchase.id !== asked.dismissedEntryId)
    if (!first) continue
    if (!booking && typeof lines === 'function') {
      const built = await lines()
      booking = built && purchaseOfLines(built)
    }
    if (!booking) return []
    // A samlingsverifikat books other rows too: the invoice's part is its own row's.
    const part = (asked.transactionIds ?? []).length > 1 ? (item.row_amount ?? booking.amount) : booking.amount
    if (withinTheInvoice(item, bookings, part)) continue
    const key = first.purchase?.id ?? first.supplierInvoiceId ?? item.id
    if (!warnings.has(key)) warnings.set(key, warningFor(item, first))
  }
  return [...warnings.values()]
}
