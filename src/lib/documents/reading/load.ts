import type { SupabaseClient } from '@supabase/supabase-js'
import { modelReadingOf } from '@/lib/documents/model-reading'
import { normaliseInvoiceNumber } from '@/lib/documents/same-invoice-reading'
import { sameOrgNumber } from '@/lib/invariants/org-number'
import type { PeppolInboundDocument } from '@/lib/invoices/peppol-inbound-ubl'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { InvoiceExtractionResult } from '@/types'
import type { ArkivRecord, SupplierCard } from './assemble'
import { isPeppolItem, resolveDocumentReading, senderOrgNumber, type ReadingDocumentRow, type ReadingItemRow } from './resolve'
import type { DocumentReading } from './types'

/**
 * Load what is stored about a document and its inbox item, and resolve it
 * into one DocumentReading (./resolve.ts). Reads only, every query scoped to
 * the company explicitly (service-role callers have no RLS).
 *
 *   1. the inbox item: passed in by a caller that already read it, else the
 *      newest item carrying the document. A supplier invoice's is the one it
 *      was registered from or the one on its file with its e-invoice
 *      (locateForInvoice);
 *   2. the document row, all columns: a deploy that reaches this code before
 *      the model_reading migration must not fail the read (the suggestion
 *      log reads it the same way, lib/suggestion-log/inbox.ts);
 *   3. at once: the Peppol archive row of a Peppol item, or of any item when
 *      the caller asks (joinedEInvoice): its UBL-JSON, the Access Point's
 *      rendering of the exact XML; the document's current Arkiv record; and
 *      the matched supplier's card.
 *
 * Throws on a failed query: callers that return the reading on their own
 * read decide whether a failure fails the read.
 */
export type ReadingTarget =
  | { item: ReadingItemRow }
  | { documentId: string }
  | { supplierInvoice: ReadingSupplierInvoice }

/** The supplier_invoices columns that find the invoice's reading. */
export interface ReadingSupplierInvoice {
  id: string
  supplier_id: string | null
  document_id: string | null
  supplier_invoice_number: string | null
  invoice_date: string
  is_credit_note: boolean
}

/**
 * The Peppol side of the reading: parse the archive row's UBL-JSON and map
 * it as the delivery does. The invoicing block owns both
 * (lib/invoices/peppol-reading.ts) and this block may not import it, so the
 * caller passes it in; without it a Peppol item is read without its xml
 * source.
 */
export interface PeppolReader {
  parse: (ublJson: unknown) => PeppolInboundDocument | null
  toExtraction: (document: PeppolInboundDocument) => InvoiceExtractionResult
}

/** loadDocumentReading with its Peppol reader bound, for a caller that hands the read on. */
export type DocumentReadingLoader = (supabase: SupabaseClient, companyId: string, target: ReadingTarget) => Promise<DocumentReading>

function fail(what: string, error: { message: string }): never {
  throw new Error(`document reading: ${what} failed: ${error.message}`)
}

/** The inbox item itself, or the newest one that carries the document or that became the supplier invoice. */
async function newestItem(
  supabase: SupabaseClient,
  companyId: string,
  of: { itemId: string } | { documentId: string } | { supplierInvoiceId: string },
): Promise<ReadingItemRow | null> {
  const items = supabase
    .from('invoice_inbox_items')
    .select('id, document_id, source, extracted_data, extraction_skipped, kind_hint, channel_context, email_from, email_received_at, matched_supplier_id')
    .eq('company_id', companyId)
  const { data, error } = await (
    'itemId' in of
      ? items.eq('id', of.itemId)
      : 'documentId' in of
        ? items.eq('document_id', of.documentId)
        : items.eq('created_supplier_invoice_id', of.supplierInvoiceId)
  )
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) fail('inbox item read', error)
  return (data as ReadingItemRow | null) ?? null
}

type StoredDocument = ReadingDocumentRow & { sha256_hash: string }

async function loadDocument(supabase: SupabaseClient, companyId: string, documentId: string | null | undefined): Promise<StoredDocument | null> {
  if (!documentId) return null
  const { data, error } = await supabase.from('document_attachments').select('*').eq('id', documentId).eq('company_id', companyId).maybeSingle()
  if (error) fail('document read', error)
  return (data as StoredDocument | null) ?? null
}

/** An inbox item on the invoice's file, with the supplier it was matched to and the e-invoices received under it. */
interface ItemOnFile extends Pick<ReadingItemRow, 'id' | 'source' | 'channel_context' | 'matched_supplier_id'> {
  supplier: { org_number: string | null } | null
  e_invoices: Array<{
    id: string
    /** The invoice number in the XML. */
    document_id: string | null
    document_type: string
    issue_date: string | null
    payable_amount: number | null
    received_at: string
  }>
}

/** Every inbox item whose document has these bytes, newest first. */
function itemsOnFile(supabase: SupabaseClient, companyId: string, sha256: string): Promise<ItemOnFile[]> {
  return fetchAllRows<ItemOnFile>(
    ({ from, to }) =>
      supabase
        .from('invoice_inbox_items')
        .select(
          'id, source, channel_context, matched_supplier_id, supplier:suppliers!invoice_inbox_items_matched_supplier_id_fkey(org_number), file:document_attachments!invoice_inbox_items_document_id_fkey!inner(sha256_hash), e_invoices:peppol_inbound_documents!peppol_inbound_documents_inbox_item_id_fkey(id, document_id, document_type, issue_date, payable_amount, received_at)',
        )
        .eq('company_id', companyId)
        .eq('file.sha256_hash', sha256)
        .order('created_at', { ascending: false })
        .order('id')
        .range(from, to) as unknown as PromiseLike<{ data: ItemOnFile[] | null; error: { message: string } | null }>,
  )
}

/** An e-invoice on the invoice's file, with the item it was received under. */
type SentEInvoice = ItemOnFile['e_invoices'][number] & { item: ItemOnFile }

/**
 * The e-invoice on the invoice's file that is this invoice. A file is no
 * proof by itself: a supplier can attach the same terms sheet to every invoice,
 * and a credit note can embed the invoice's own PDF (isSameEInvoice in
 * lib/invoices/peppol-inbox-delivery.ts). So the e-invoice has the invoice's
 * number and is a credit note when it is one. Among several, in turn:
 *   - those of its supplier: the same card, or another card with the same
 *     organisationsnummer. With none, those that can be: one from a supplier
 *     with another organisationsnummer is never taken;
 *   - those of its date: a supplier can start its numbers over each year;
 *   - the one the invoice was registered from.
 * What is left with one date is one invoice, sent again: the newest, which is
 * the first of `sent`. With several dates nothing says which, and none is
 * taken.
 */
async function sameEInvoice(
  supabase: SupabaseClient,
  companyId: string,
  sent: SentEInvoice[],
  invoice: ReadingSupplierInvoice,
  own: ReadingItemRow | null,
): Promise<SentEInvoice | undefined> {
  const number = normaliseInvoiceNumber(invoice.supplier_invoice_number)
  if (number === null) return undefined
  const numbered = sent.filter(
    (one) =>
      normaliseInvoiceNumber(one.document_id) === number &&
      (one.document_type === 'CreditNote' || (one.payable_amount ?? 0) < 0) === invoice.is_credit_note,
  )

  const sameCard = ({ item }: SentEInvoice) => item.supplier !== null && item.matched_supplier_id === invoice.supplier_id
  const orgNumber = ({ item }: SentEInvoice) => item.supplier?.org_number || senderOrgNumber(item)
  const otherCard = numbered.some((one) => !sameCard(one) && orgNumber(one))
  const card = otherCard && invoice.supplier_id ? await loadSupplier(supabase, companyId, invoice.supplier_id) : null
  const ofSupplier = numbered.filter((one) => sameCard(one) || sameOrgNumber(orgNumber(one), card?.org_number))
  const possible = ofSupplier.length > 0 ? ofSupplier : numbered.filter((one) => !orgNumber(one) || !card?.org_number)
  const ofDate = possible.filter((one) => one.issue_date === invoice.invoice_date)
  const left = ofDate.length > 0 ? ofDate : possible
  const oneInvoice = new Set(left.map((one) => one.issue_date)).size === 1
  return left.find(({ item }) => item.id === own?.id) ?? (oneInvoice ? left[0] : undefined)
}

/** The newest document with these bytes that was read. */
async function newestReadDocument(supabase: SupabaseClient, companyId: string, sha256: string): Promise<StoredDocument | null> {
  const { data, error } = await supabase
    .from('document_attachments')
    .select('*')
    .eq('company_id', companyId)
    .eq('sha256_hash', sha256)
    .not('extracted_data', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) fail('document read', error)
  return (data as StoredDocument | null) ?? null
}

/** The inbox item and the document a target names, each null when it has none. */
interface Located {
  item: ReadingItemRow | null
  document: StoredDocument | null
  /** The e-invoice that is the invoice, when the file was looked through for it: read by its own id, not looked up from the item. */
  eInvoice?: SentEInvoice
}

/**
 * The item and the document a supplier invoice was read from.
 *
 * The item it was registered from is its own. When e-invoices of other items
 * share the file, PATCH of document_id can have given it one of those instead
 * (lib/supplier-invoices/attach-underlag.ts takes the newest open item on the
 * document): an item that holds an e-invoice is then its own only when that is
 * this invoice (sameEInvoice). One that holds none stays its own:
 *   - the mailed PDF's is read with the e-invoice that is this invoice, which
 *     got an item beside it when the reading of the PDF named the seller
 *     another way, or was not made yet;
 *   - a Peppol item was deleted and put back, which empties the link of its
 *     archive row, and is read as it is.
 *
 * Without an item of its own the file is looked up by its bytes: an invoice
 * registered again after a credit holds a copy of its document
 * (lib/supplier-invoices/released-underlag.ts), and the reading stayed with
 * the original. An item without an e-invoice is a reading of the file itself.
 * Neither is found when all that was read from the file belongs to other
 * invoices: no reading is better than the wrong one.
 */
async function locateForInvoice(supabase: SupabaseClient, companyId: string, invoice: ReadingSupplierInvoice): Promise<Located> {
  const own = await newestItem(supabase, companyId, { supplierInvoiceId: invoice.id })
  const document = await loadDocument(supabase, companyId, own?.document_id ?? invoice.document_id)
  if (!document) return { item: own, document }

  const items = await itemsOnFile(supabase, companyId, document.sha256_hash)
  const sent: SentEInvoice[] = items
    .flatMap((item) => item.e_invoices.map((eInvoice) => ({ ...eInvoice, item })))
    .sort((a, b) => Date.parse(b.received_at) - Date.parse(a.received_at))
  const ownHoldsOne = sent.some(({ item }) => item.id === own?.id)
  const shared = sent.some(({ item }) => item.id !== own?.id)
  if (own && (!shared || (isPeppolItem(own) && !ownHoldsOne))) return { item: own, document }

  const eInvoice = await sameEInvoice(supabase, companyId, sent, invoice, own)
  if (own && (!ownHoldsOne || eInvoice?.item.id === own.id)) return { item: own, document, eInvoice }

  const found = eInvoice?.item ?? items.find((item) => item.e_invoices.length === 0 && !isPeppolItem(item))
  if (found) {
    const item = await newestItem(supabase, companyId, { itemId: found.id })
    return { item, document: await loadDocument(supabase, companyId, item?.document_id), eInvoice }
  }

  const read = document.extracted_data ? document : await newestReadDocument(supabase, companyId, document.sha256_hash)
  if (items.length === 0) return { item: null, document: read ?? document }
  // A correction of an item is copied onto its document (lib/documents/reading-correction.ts),
  // so beside other invoices' items only what a model read is the file's own.
  const kept = modelReadingOf(read)
  return { item: null, document: read && kept ? { ...read, extracted_data: kept.extracted_data } : null }
}

async function locate(supabase: SupabaseClient, companyId: string, target: ReadingTarget): Promise<Located> {
  if ('supplierInvoice' in target) return locateForInvoice(supabase, companyId, target.supplierInvoice)
  if ('item' in target) return { item: target.item, document: await loadDocument(supabase, companyId, target.item.document_id) }
  const item = await newestItem(supabase, companyId, { documentId: target.documentId })
  return { item, document: await loadDocument(supabase, companyId, target.documentId) }
}

async function loadPeppol(
  supabase: SupabaseClient,
  companyId: string,
  item: Pick<ReadingItemRow, 'id' | 'channel_context'>,
  eInvoice: SentEInvoice | undefined,
  reader: PeppolReader,
): Promise<PeppolInboundDocument | null> {
  const { peppol_provider, peppol_document_id, peppol_xml_document_id } = item.channel_context ?? {}
  const archived = () => supabase.from('peppol_inbound_documents').select('ubl_json').eq('company_id', companyId)
  const newest = async (rows: ReturnType<typeof archived>): Promise<unknown> => {
    const { data, error } = await rows.order('received_at', { ascending: false }).limit(1).maybeSingle()
    if (error) fail('Peppol archive read', error)
    return (data as { ubl_json?: unknown } | null)?.ubl_json
  }
  // The delivery files its item under the provider's id. An e-invoice that joined an item is linked to it both ways,
  // and either link can be gone: the row's when the item was deleted and put back, the item's when the XML was deleted.
  const ubl = eInvoice
    ? await newest(archived().eq('id', eInvoice.id))
    : peppol_provider && peppol_document_id
      ? await newest(archived().eq('provider', peppol_provider).eq('provider_document_id', peppol_document_id))
      : ((await newest(archived().eq('inbox_item_id', item.id))) ??
        (peppol_xml_document_id ? await newest(archived().eq('xml_document_id', peppol_xml_document_id)) : null))
  return ubl ? reader.parse(ubl) : null
}

async function loadArkivRecord(supabase: SupabaseClient, companyId: string, documentId: string): Promise<ArkivRecord | null> {
  const { data, error } = await supabase
    .from('document_extractions')
    .select('schema_type, payload')
    .eq('company_id', companyId)
    .eq('document_id', documentId)
    .eq('is_current', true)
    .maybeSingle()
  if (error) fail('Arkiv record read', error)
  const row = data as { schema_type?: unknown; payload?: unknown } | null
  if (!row || typeof row.schema_type !== 'string' || typeof row.payload !== 'object' || row.payload === null) return null
  return { schema_type: row.schema_type, payload: row.payload as ArkivRecord['payload'] }
}

async function loadSupplier(supabase: SupabaseClient, companyId: string, supplierId: string): Promise<SupplierCard | null> {
  const { data, error } = await supabase
    .from('suppliers')
    .select('name, org_number, vat_number, bankgiro, plusgiro, iban')
    .eq('id', supplierId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) fail('supplier read', error)
  return (data as SupplierCard | null) ?? null
}

export interface DocumentReadingOptions {
  /**
   * Read the e-invoice of an item that arrived another way as well: the
   * supplier mailed the PDF first and the e-invoice joined that item
   * (lib/invoices/peppol-inbox-delivery.ts). Off unless asked for: the app's
   * panel and the match on arrival go by the reading the item came with.
   */
  joinedEInvoice?: boolean
}

export async function loadDocumentReading(
  supabase: SupabaseClient,
  companyId: string,
  target: ReadingTarget,
  peppolReader?: PeppolReader,
  options: DocumentReadingOptions = {},
): Promise<DocumentReading> {
  const { item, document, eInvoice } = await locate(supabase, companyId, target)
  const [peppol, arkiv, supplier] = await Promise.all([
    item && peppolReader && (eInvoice || isPeppolItem(item) || options.joinedEInvoice) ? loadPeppol(supabase, companyId, item, eInvoice, peppolReader) : null,
    document ? loadArkivRecord(supabase, companyId, document.id) : null,
    item?.matched_supplier_id ? loadSupplier(supabase, companyId, item.matched_supplier_id) : null,
  ])
  return resolveDocumentReading({ item, document, peppol, arkiv, supplier, peppolToExtraction: peppolReader?.toExtraction })
}
