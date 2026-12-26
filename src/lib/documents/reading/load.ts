import type { SupabaseClient } from '@supabase/supabase-js'
import { modelReadingOf } from '@/lib/documents/model-reading'
import { normaliseInvoiceNumber } from '@/lib/documents/same-invoice-reading'
import type { PeppolInboundDocument } from '@/lib/invoices/peppol-inbound-ubl'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { InvoiceExtractionResult } from '@/types'
import type { ArkivRecord, SupplierCard } from './assemble'
import { isPeppolItem, resolveDocumentReading, type ReadingDocumentRow, type ReadingItemRow } from './resolve'
import type { DocumentReading } from './types'

/**
 * Load what is stored about a document and its inbox item, and resolve it
 * into one DocumentReading (./resolve.ts). Reads only, every query scoped to
 * the company explicitly (service-role callers have no RLS).
 *
 *   1. the inbox item: passed in by a caller that already read it, else the
 *      newest item carrying the document. A supplier invoice's is the one it
 *      was registered from, else the one on its file that is this invoice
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

/** An inbox item on the invoice's file, with the e-invoices received under it. */
interface ItemOnFile extends Pick<ReadingItemRow, 'id' | 'source' | 'channel_context'> {
  e_invoices: Array<{
    /** The invoice number in the XML. */
    document_id: string | null
    document_type: string
    issue_date: string | null
    payable_amount: number | null
  }>
}

/** Every inbox item whose document has these bytes, newest first. */
function itemsOnFile(supabase: SupabaseClient, companyId: string, sha256: string): Promise<ItemOnFile[]> {
  return fetchAllRows<ItemOnFile>(({ from, to }) =>
    supabase
      .from('invoice_inbox_items')
      .select(
        'id, source, channel_context, file:document_attachments!invoice_inbox_items_document_id_fkey!inner(sha256_hash), e_invoices:peppol_inbound_documents!peppol_inbound_documents_inbox_item_id_fkey(document_id, document_type, issue_date, payable_amount)',
      )
      .eq('company_id', companyId)
      .eq('file.sha256_hash', sha256)
      .order('created_at', { ascending: false })
      .order('id')
      .range(from, to),
  )
}

/**
 * Which item on the invoice's file is the invoice's own. A file is no proof
 * by itself: a supplier can attach the same terms sheet to every invoice, and
 * a credit note can embed the invoice's own PDF (isSameEInvoice in
 * lib/invoices/peppol-inbox-delivery.ts). So an e-invoice is this invoice only
 * when it has its number and is a credit note when it is one, and first the one
 * of its date: a supplier can start its numbers over each year. An item without
 * an e-invoice is a reading of the file itself.
 */
function itemOfInvoice(items: ItemOnFile[], invoice: ReadingSupplierInvoice): ItemOnFile | null {
  const number = normaliseInvoiceNumber(invoice.supplier_invoice_number)
  const isThis = (sent: ItemOnFile['e_invoices'][number]) =>
    number !== null &&
    normaliseInvoiceNumber(sent.document_id) === number &&
    (sent.document_type === 'CreditNote' || (sent.payable_amount ?? 0) < 0) === invoice.is_credit_note
  const same = items.filter((item) => item.e_invoices.some(isThis))
  return (
    same.find((item) => item.e_invoices.some((sent) => isThis(sent) && sent.issue_date === invoice.invoice_date)) ??
    same[0] ??
    items.find((item) => item.e_invoices.length === 0 && !isPeppolItem(item)) ??
    null
  )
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
}

/**
 * The item and the document a supplier invoice was read from. The item it was
 * registered from is its own. Without one the file is looked up by its bytes:
 * an invoice registered again after a credit holds a copy of its document
 * (lib/supplier-invoices/released-underlag.ts), and the reading stayed with
 * the original. Neither is found when all that was read from the file belongs
 * to other invoices: no reading is better than the wrong one.
 */
async function locateForInvoice(supabase: SupabaseClient, companyId: string, invoice: ReadingSupplierInvoice): Promise<Located> {
  const own = await newestItem(supabase, companyId, { supplierInvoiceId: invoice.id })
  const document = await loadDocument(supabase, companyId, own?.document_id ?? invoice.document_id)
  if (own || !document) return { item: own, document }

  const items = await itemsOnFile(supabase, companyId, document.sha256_hash)
  const found = itemOfInvoice(items, invoice)
  if (found) {
    const item = await newestItem(supabase, companyId, { itemId: found.id })
    return { item, document: await loadDocument(supabase, companyId, item?.document_id) }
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

async function loadPeppol(supabase: SupabaseClient, companyId: string, item: ReadingItemRow, reader: PeppolReader): Promise<PeppolInboundDocument | null> {
  const context = item.channel_context ?? null
  const provider = context?.peppol_provider ?? null
  const providerDocumentId = context?.peppol_document_id ?? null
  // The provider's id is what the delivery files the item under; the back-link is set once the delivery returned,
  // and is all there is on an item an e-invoice joined.
  const { data, error } =
    provider && providerDocumentId
      ? await supabase
          .from('peppol_inbound_documents')
          .select('ubl_json')
          .eq('company_id', companyId)
          .eq('provider', provider)
          .eq('provider_document_id', providerDocumentId)
          .maybeSingle()
      : await supabase
          .from('peppol_inbound_documents')
          .select('ubl_json')
          .eq('company_id', companyId)
          .eq('inbox_item_id', item.id)
          .order('received_at', { ascending: false })
          .limit(1)
          .maybeSingle()
  if (error) fail('Peppol archive read', error)
  const ubl = (data as { ubl_json?: unknown } | null)?.ubl_json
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
  const { item, document } = await locate(supabase, companyId, target)
  const [peppol, arkiv, supplier] = await Promise.all([
    item && peppolReader && (isPeppolItem(item) || options.joinedEInvoice) ? loadPeppol(supabase, companyId, item, peppolReader) : null,
    document ? loadArkivRecord(supabase, companyId, document.id) : null,
    item?.matched_supplier_id ? loadSupplier(supabase, companyId, item.matched_supplier_id) : null,
  ])
  return resolveDocumentReading({ item, document, peppol, arkiv, supplier, peppolToExtraction: peppolReader?.toExtraction })
}
