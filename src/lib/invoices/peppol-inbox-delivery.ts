/**
 * Hand a routed inbound Peppol document to the supplier-invoice inbox.
 *
 * Follows the mail-hunt precedent (lib/receipt-hunt/ingest.ts): core archives
 * the underlag through uploadDocument() and inserts the inbox row directly,
 * with the extraction already filled in from the structured UBL, so no AI
 * pass runs and the reviewer sees exactly what the sender wrote.
 *
 * What is archived:
 * - the exact received XML, always, as a WORM document (upload_source
 *   'e_invoice', extractionOwner 'none'): that is the räkenskapsinformation;
 * - an embedded PDF rendering, when the sender attached one, as the document
 *   the inbox shows (people read PDFs, not UBL).
 *
 * No inbox item without the archived XML: when the exact document is not in
 * hand yet the delivery is held (the row stays routed, `last_error` says
 * why) and the reprocessing pass files it once the XML has been fetched.
 * There is no JSON-only rendition to fall back on; an item pointing at no
 * document would be a supplier invoice without its underlag.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { multiplyOre, roundOre } from '@/lib/money'
import { matchSupplierId } from '@/lib/suppliers/match-supplier'
import { statedReference } from '@/lib/invariants/reference-number'
import { readsAsSameInvoice } from '@/lib/documents/same-invoice-reading'
import { linkArrivalOutputs, recordArrival, type ArrivalOutputInput } from '@/lib/intake/arrivals'
import {
  PEPPOL_INBOUND_AWAITING_OWNER,
  PEPPOL_INBOUND_AWAITING_XML,
  type PeppolInboundDelivery,
} from '@/lib/invoices/peppol-inbound'
import type { PeppolInboundDocument, PeppolInboundLine } from '@/lib/invoices/peppol-inbound-ubl'
import type {
  ExtractedInvoiceLineItem,
  InboxChannelContext,
  InvoiceExtractionResult,
  VatBreakdownItem,
} from '@/types'

function formatGiro(digits: string | null): string | null {
  if (!digits) return null
  // Bankgiro 7-8 digits: XXX-XXXX / XXXX-XXXX; plusgiro: digits with a final
  // check digit after the hyphen. Both follow the inbox's "with hyphen" rule.
  if (digits.length === 7) return `${digits.slice(0, 3)}-${digits.slice(3)}`
  if (digits.length === 8) return `${digits.slice(0, 4)}-${digits.slice(4)}`
  return `${digits.slice(0, -1)}-${digits.slice(-1)}`
}

function lineToExtracted(line: PeppolInboundLine, sign: 1 | -1): ExtractedInvoiceLineItem {
  const quantity = line.quantity ?? 1
  const lineTotal = line.lineExtensionAmount ?? (line.priceAmount !== null ? multiplyOre(line.priceAmount, quantity) : 0)
  const description = line.name ?? line.description ?? line.sellersItemId ?? ''
  return {
    description,
    ...(line.description && line.description !== description ? { itemDescription: line.description } : {}),
    quantity,
    unitPrice: line.priceAmount !== null ? roundOre(line.priceAmount * sign) : null,
    lineTotal: roundOre(lineTotal * sign),
    vatRate: line.vatPercent !== null ? Math.round(line.vatPercent) : null,
    articleNumber: statedReference(line.sellersItemId) ?? statedReference(line.standardItemId),
    accountSuggestion: null,
  }
}

/**
 * Map the UBL reading onto the inbox's extraction shape. Credit notes are
 * expressed as negative amounts, which is how the inbox/supplier-invoice flow
 * already represents a credit from the supplier.
 */
export function peppolDocumentToExtraction(document: PeppolInboundDocument): InvoiceExtractionResult {
  const sign: 1 | -1 = document.documentType === 'CreditNote' ? -1 : 1
  const bankgiro = document.paymentMeans.map((m) => m.bankgiro).find((v): v is string => !!v) ?? null
  const plusgiro = document.paymentMeans.map((m) => m.plusgiro).find((v): v is string => !!v) ?? null
  const iban = document.paymentMeans.map((m) => m.iban).find((v): v is string => !!v) ?? null
  // The branch id next to an IBAN is the BIC; next to a giro it is SE:BANKGIRO or a BBAN marker.
  const bic = document.paymentMeans.map((m) => (m.iban && m.branchId && /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(m.branchId.toUpperCase()) ? m.branchId.toUpperCase() : null)).find((v): v is string => !!v) ?? null
  const paymentReference = document.paymentMeans.map((m) => m.paymentId).find((v): v is string => !!v) ?? null
  const supplier = document.supplier
  const addressParts = [
    supplier.street,
    supplier.additionalStreet,
    [supplier.postalZone, supplier.city].filter(Boolean).join(' ') || null,
    supplier.countryCode && supplier.countryCode.toUpperCase() !== 'SE' ? supplier.countryCode : null,
  ].filter((part): part is string => !!part)

  const vatBreakdown: VatBreakdownItem[] = document.taxSubtotals
    .filter((s) => s.percent !== null && s.taxableAmount !== null && s.taxAmount !== null)
    .map((s) => ({
      rate: Math.round(s.percent as number),
      base: roundOre((s.taxableAmount as number) * sign),
      amount: roundOre((s.taxAmount as number) * sign),
    }))

  const subtotal = document.totals.taxExclusive ?? document.totals.lineExtension
  const vatAmount = document.totals.taxAmount
  // What the invoice bills is what is booked; what it deducts as settled before
  // is kept beside it, and the amount due is the total less that (BT-115 =
  // BT-112 - BT-113, prepaidDeduction). Under a payable amount below zero there
  // is no such reading, and the payable amount stands alone.
  const { payable } = document.totals
  const prepaid = payable !== null && payable >= 0 ? Math.max(document.totals.prepaid ?? 0, 0) : 0
  const total = payable !== null ? payable + prepaid : document.totals.taxInclusive

  return {
    // A UBL CreditNote says what it is: the inbox routes it to crediting the
    // invoice in cac:BillingReference, never to a new payable (issue #2980).
    documentKind: document.documentType === 'CreditNote' ? 'credit_note' : 'supplier_invoice',
    legibility: 'good',
    supplier: {
      name: supplier.name,
      orgNumber: supplier.orgNumber,
      vatNumber: supplier.vatNumber,
      address: addressParts.length ? addressParts.join(', ') : null,
      bankgiro: formatGiro(bankgiro),
      plusgiro: formatGiro(plusgiro),
      iban,
      bic,
    },
    invoice: {
      invoiceNumber: document.documentId || null,
      invoiceDate: document.issueDate,
      dueDate: document.dueDate,
      paymentReference,
      currency: document.currency ?? 'SEK',
      // One referenced invoice is the one credited; several (one credit
      // note for many invoices) leave the choice to a person.
      ...(document.documentType === 'CreditNote'
        ? { creditedInvoiceNumber: document.billingReferences.length === 1 ? document.billingReferences[0] : null }
        : {}),
      purchaseOrderNumber: statedReference(document.orderReference),
    },
    lineItems: document.lines.map((line) => lineToExtracted(line, sign)),
    totals: {
      subtotal: subtotal !== null ? roundOre(subtotal * sign) : null,
      vatAmount: vatAmount !== null ? roundOre(vatAmount * sign) : null,
      total: total !== null ? roundOre(total * sign) : null,
      roundingAmount: document.totals.payableRounding !== null && document.totals.payableRounding !== 0
        ? roundOre(document.totals.payableRounding * sign)
        : null,
      ...(prepaid > 0 ? { prepaidAmount: roundOre(prepaid) } : {}),
    },
    vatBreakdown,
    // Structured e-invoice: the numbers are the sender's own, not a model's reading.
    confidence: 1,
  }
}

function safeFilename(base: string, extension: string): string {
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'peppol'
  return `${cleaned}.${extension}`
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

/**
 * The arrival of one inbound e-invoice. The original is the exact received
 * XML, which the delivery has already archived as a document: the arrival
 * points at that document's bytes instead of storing them twice. Best
 * effort: never throws, never holds the delivery.
 */
export async function recordPeppolArrival(
  service: SupabaseClient,
  args: {
    delivery: PeppolInboundDelivery
    xmlDocumentId: string | null
    pdfDocumentId: string | null
    inboxItemId: string
  },
): Promise<void> {
  const { row, companyId, document } = args.delivery
  type ArchivedXml = { storage_path: string | null; sha256_hash: string | null; mime_type: string | null; file_size_bytes: number | null }
  let xml: ArchivedXml | null = null
  if (args.xmlDocumentId) {
    // read-error-ignored: best effort, as above; unread, the arrival still names the XML document in source_meta and as an output, only the second pointer to its bytes is left out
    const { data } = await service
      .from('document_attachments')
      .select('storage_path, sha256_hash, mime_type, file_size_bytes')
      .eq('id', args.xmlDocumentId)
      .eq('company_id', companyId)
      .maybeSingle()
    xml = (data as ArchivedXml | null) ?? null
  }
  const recorded = await recordArrival(service, {
    companyId,
    source: 'peppol',
    sourceRef: row.provider_document_id,
    receivedAt: row.received_at,
    sender: {
      name: document.supplier.name,
      endpoint: document.supplier.endpoint
        ? `${document.supplier.endpoint.scheme}:${document.supplier.endpoint.identifier}`
        : null,
      org_number: document.supplier.orgNumber,
      vat_number: document.supplier.vatNumber,
    },
    fetchedBy: { type: 'system', label: 'peppol-inbound' },
    sourceMeta: {
      provider: row.provider,
      peppol_inbound_document_id: row.id,
      document_type: document.documentType,
      invoice_number: document.documentId || null,
      xml_document_id: args.xmlDocumentId,
      xml_sha256: row.xml_sha256,
    },
    originalRef: xml?.storage_path
      ? { path: xml.storage_path, sha256: xml.sha256_hash, mime: xml.mime_type, size: xml.file_size_bytes }
      : undefined,
  })
  if (!recorded) return
  const shown: 'rendering' | 'xml' = args.pdfDocumentId ? 'rendering' : 'xml'
  const outputs: ArrivalOutputInput[] = [
    ...(args.xmlDocumentId ? [{ kind: 'document' as const, id: args.xmlDocumentId, role: 'xml' as const }] : []),
    ...(args.pdfDocumentId ? [{ kind: 'document' as const, id: args.pdfDocumentId, role: 'rendering' as const }] : []),
    { kind: 'inbox_item', id: args.inboxItemId, role: shown },
  ]
  await linkArrivalOutputs(service, recorded.arrival, outputs)
}

/** An item the shown file is on, as the join reads it. */
interface EarlierItem {
  id: string
  source: string | null
  channel_context: InboxChannelContext | null
  extracted_data: unknown
}

/**
 * Whether this e-invoice is the invoice an earlier item of the same file
 * holds. A file is no proof on its own: a supplier can attach the same terms
 * sheet to every invoice, and a credit note can embed the invoice's own PDF.
 *   - An item that carries a received XML is that XML's invoice: the same only
 *     when it is this delivery's XML (the same e-invoice delivered again).
 *   - A Peppol item without one is another delivery's: never joined.
 *   - Any other item (mailed, uploaded) is the same only when its reading is
 *     this invoice by the inbox's rule (readsAsSameInvoice: supplier and
 *     number, no dates that disagree). An item not read yet, or read as
 *     something else, is not joined: two items for one invoice show, a
 *     missing one does not.
 */
export function isSameEInvoice(earlier: EarlierItem, xmlDocumentId: string | null, reading: InvoiceExtractionResult): boolean {
  const earlierXml = earlier.channel_context?.peppol_xml_document_id
  if (earlierXml) return earlierXml === xmlDocumentId
  if (earlier.source === 'peppol' || earlier.channel_context?.channel === 'peppol') return false
  return readsAsSameInvoice(earlier.extracted_data, reading)
}

/**
 * The item a file the company already had is on, joined by this delivery:
 * the item's id, or null when no item holding the file is this invoice
 * (isSameEInvoice), and the delivery files its own. Joining leaves the item
 * as it is, except that it carries the received XML from then on (when it
 * carries none): the XML is the invoice as it arrived, and an item's XML is
 * kept once the item is booked (lib/documents/deletion.ts). The repeat is
 * recorded the way every door records one (DocumentDuplicateSkipped), and
 * the arrival names the item. A failed read or link throws: the delivery is
 * tried again, and filing beside an item the read missed is the double this
 * prevents.
 */
async function joinEarlierItem(
  service: SupabaseClient,
  args: {
    delivery: PeppolInboundDelivery
    documentId: string
    xmlDocumentId: string | null
    pdfDocumentId: string | null
    reading: InvoiceExtractionResult
  },
): Promise<string | null> {
  const { companyId } = args.delivery
  const { data, error } = await service
    .from('invoice_inbox_items')
    .select('id, source, channel_context, extracted_data')
    .eq('company_id', companyId)
    .eq('document_id', args.documentId)
    .order('created_at', { ascending: true })
    .limit(JOIN_CANDIDATES)
  if (error) throw new Error(`Duplicate-item lookup failed: ${error.message}`)
  const earlier = ((data as EarlierItem[] | null) ?? []).find((item) => isSameEInvoice(item, args.xmlDocumentId, args.reading))
  if (!earlier) return null

  if (args.xmlDocumentId && !earlier.channel_context?.peppol_xml_document_id) {
    await linkReceivedXml(service, companyId, earlier, args.xmlDocumentId)
  }

  try {
    await appendProcessingHistory({
      companyId,
      correlationId: randomUUID(),
      aggregateType: 'Document',
      aggregateId: args.documentId,
      eventType: 'DocumentDuplicateSkipped',
      payload: {
        channel: 'peppol',
        document_id: args.documentId,
        inbox_item_id: earlier.id,
        reason: 'duplicate_content',
      },
      actor: { type: 'system', id: 'peppol-inbound' },
      occurredAt: new Date(),
    })
  } catch {
    // The history is the record of the repeat, not the join: the item stands either way.
  }
  try {
    await recordPeppolArrival(service, { delivery: args.delivery, xmlDocumentId: args.xmlDocumentId, pdfDocumentId: args.pdfDocumentId, inboxItemId: earlier.id })
  } catch {
    // recordArrival logs its own failures; the delivery stands either way.
  }
  return earlier.id
}

/** How many items of one file the join weighs: one document has one item (crm#1413), older pairs aside. */
const JOIN_CANDIDATES = 5

/**
 * Put the received XML's id on the item's channel_context, changing nothing
 * else in it. Compare-and-set on the value read, so a key written meanwhile
 * (a pending question, a correction) is never overwritten: a changed value is
 * read again and the write tried once more. Throws when it still does not
 * hold, so the delivery is tried again.
 */
async function linkReceivedXml(service: SupabaseClient, companyId: string, item: EarlierItem, xmlDocumentId: string): Promise<void> {
  let context = item.channel_context
  for (let attempt = 0; attempt < 2; attempt++) {
    if (context?.peppol_xml_document_id) return
    const update = service
      .from('invoice_inbox_items')
      .update({ channel_context: { ...(context ?? {}), peppol_xml_document_id: xmlDocumentId } })
      .eq('id', item.id)
      .eq('company_id', companyId)
    const guarded = context === null ? update.is('channel_context', null) : update.eq('channel_context', JSON.stringify(context))
    const { data, error } = await guarded.select('id')
    if (error) throw new Error(`Linking the received XML to the earlier item failed: ${error.message}`)
    if (((data as Array<{ id: string }> | null) ?? []).length > 0) return
    const reread = await service.from('invoice_inbox_items').select('channel_context').eq('id', item.id).eq('company_id', companyId).maybeSingle()
    if (reread.error) throw new Error(`Linking the received XML to the earlier item failed: ${reread.error.message}`)
    context = ((reread.data as { channel_context: InboxChannelContext | null } | null) ?? { channel_context: null }).channel_context
  }
  throw new Error('Linking the received XML to the earlier item failed: the item changed while it was written')
}

/** Who the inbox row belongs to: the member who registered, else the company's first owner. */
export async function resolvePeppolInboxOwner(args: {
  service: SupabaseClient
  companyId: string
  provider: string
}): Promise<string | null> {
  const { data: registration, error: registrationError } = await args.service
    .from('peppol_registrations')
    .select('user_id')
    .eq('company_id', args.companyId)
    .eq('provider', args.provider)
    .eq('status', 'registered')
    .limit(1)
    .maybeSingle()
  // Thrown, so the delivery is tried again: unread, the item would go to another owner.
  if (registrationError) throw new Error(`Reading who registered for Peppol failed: ${registrationError.message}`)
  const registrant = (registration as { user_id: string | null } | null)?.user_id
  if (registrant) return registrant

  const { data: owner, error: ownerError } = await args.service
    .from('company_members')
    .select('user_id')
    .eq('company_id', args.companyId)
    .eq('role', 'owner')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (ownerError) throw new Error(`Reading the company's owner failed: ${ownerError.message}`)
  return (owner as { user_id: string } | null)?.user_id ?? null
}

/**
 * The deliverer used by the inbound sync. Idempotent on the provider document
 * id via the inbox's per-channel unique index: a replay returns the existing
 * inbox item instead of a second one.
 */
export async function deliverPeppolDocumentToInbox(
  service: SupabaseClient,
  delivery: PeppolInboundDelivery,
): Promise<{ inboxItemId: string | null; xmlDocumentId: string | null; holdReason?: string }> {
  const { row, companyId, document, xml } = delivery

  const { data: existingItem, error: existingError } = await service
    .from('invoice_inbox_items')
    .select('id, document_id, channel_context')
    .eq('company_id', companyId)
    .eq('source', 'peppol')
    .eq('channel_context->>peppol_document_id', row.provider_document_id)
    .maybeSingle()
  // Unread, a replay would archive and file the document a second time.
  if (existingError) throw new Error(`Reading the earlier inbox item failed: ${existingError.message}`)
  if (existingItem) {
    const context = (existingItem as { channel_context?: InboxChannelContext | null }).channel_context
    return {
      inboxItemId: (existingItem as { id: string }).id,
      xmlDocumentId: context?.peppol_xml_document_id ?? row.xml_document_id ?? null,
    }
  }

  // Nothing to archive yet: hold rather than file an item with no document.
  if (!row.xml_document_id && !xml) {
    return { inboxItemId: null, xmlDocumentId: null, holdReason: PEPPOL_INBOUND_AWAITING_XML }
  }

  // No member to own the item is a configuration state of the company, not
  // a fault of the document: hold and try again later, do not page.
  const userId = await resolvePeppolInboxOwner({ service, companyId, provider: row.provider })
  if (!userId) return { inboxItemId: null, xmlDocumentId: null, holdReason: PEPPOL_INBOUND_AWAITING_OWNER }

  const baseName = `peppol-${document.documentType === 'CreditNote' ? 'kreditnota' : 'faktura'}-${document.documentId || row.provider_document_id}`

  // 1. The exact received XML, always archived.
  let xmlDocumentId: string | null = row.xml_document_id
  // Set when the company already had these exact bytes (content dedupe).
  let xmlDeduplicated = false
  if (!xmlDocumentId && xml) {
    const archived = await uploadDocument(
      service,
      userId,
      companyId,
      { name: safeFilename(baseName, 'xml'), buffer: toArrayBuffer(Buffer.from(xml, 'utf8')), type: 'application/xml' },
      { upload_source: 'e_invoice', dedupeByContent: true, extractionOwner: 'none' },
    )
    xmlDocumentId = archived.id
    xmlDeduplicated = archived.deduplicated === true
  }

  // 2. An embedded PDF rendering, when the sender attached one.
  let pdfDocumentId: string | null = null
  let pdfDeduplicated = false
  const pdf = document.attachments.find((a) => a.base64 && (a.mimeType ?? '').toLowerCase() === 'application/pdf')
  if (pdf?.base64) {
    try {
      const bytes = Buffer.from(pdf.base64, 'base64')
      if (bytes.length > 0) {
        const rendered = await uploadDocument(
          service,
          userId,
          companyId,
          { name: pdf.filename || safeFilename(baseName, 'pdf'), buffer: toArrayBuffer(bytes), type: 'application/pdf' },
          { upload_source: 'e_invoice', dedupeByContent: true, extractionOwner: 'none' },
        )
        pdfDocumentId = rendered.id
        pdfDeduplicated = rendered.deduplicated === true
      }
    } catch {
      // A broken attachment must not keep the invoice out of the inbox; the
      // XML archive and the structured data stand on their own.
      pdfDocumentId = null
    }
  }

  // 3. The file the item would show is one the company already had: the
  // supplier mailed the same PDF before the e-invoice came. When the item
  // that file is on is this invoice (isSameEInvoice), the delivery joins it,
  // as a mail joins a Peppol item, instead of filing a second one beside it.
  const extracted = peppolDocumentToExtraction(document)
  const shownDocumentId = pdfDocumentId ?? xmlDocumentId
  if (shownDocumentId && (pdfDocumentId ? pdfDeduplicated : xmlDeduplicated)) {
    const joined = await joinEarlierItem(service, { delivery, documentId: shownDocumentId, xmlDocumentId, pdfDocumentId, reading: extracted })
    if (joined) return { inboxItemId: joined, xmlDocumentId }
  }

  const matchedSupplierId = await matchSupplierId(service, companyId, {
    orgNumber: extracted.supplier.orgNumber,
    vatNumber: extracted.supplier.vatNumber,
    name: extracted.supplier.name,
  })

  const channelContext: InboxChannelContext = {
    channel: 'peppol',
    peppol_provider: row.provider,
    peppol_document_id: row.provider_document_id,
    peppol_document_type: document.documentType,
    peppol_sender_endpoint: document.supplier.endpoint
      ? `${document.supplier.endpoint.scheme}:${document.supplier.endpoint.identifier}`
      : null,
    peppol_xml_document_id: xmlDocumentId,
  }

  const { data: item, error } = await service
    .from('invoice_inbox_items')
    .insert({
      company_id: companyId,
      user_id: userId,
      document_id: pdfDocumentId ?? xmlDocumentId,
      source: 'peppol',
      status: 'received',
      extracted_data: extracted,
      extraction_skipped: false,
      matched_supplier_id: matchedSupplierId,
      email_from: document.supplier.name,
      email_received_at: row.received_at,
      channel_context: channelContext,
    })
    .select('id')
    .single()

  if (error) {
    // The per-channel unique index did its job under a concurrent run.
    if (error.code === '23505') {
      const { data: raced, error: racedError } = await service
        .from('invoice_inbox_items')
        .select('id')
        .eq('company_id', companyId)
        .eq('source', 'peppol')
        .eq('channel_context->>peppol_document_id', row.provider_document_id)
        .maybeSingle()
      if (racedError) throw new Error(`Reading the inbox item a concurrent run created failed: ${racedError.message}`)
      if (raced) return { inboxItemId: (raced as { id: string }).id, xmlDocumentId }
    }
    throw new Error(`Failed to create inbox item for inbound Peppol document: ${error.message}`)
  }
  const inboxItemId = (item as { id: string }).id
  try {
    await recordPeppolArrival(service, { delivery, xmlDocumentId, pdfDocumentId, inboxItemId })
  } catch {
    // recordArrival logs its own failures; the delivery stands either way.
  }
  return { inboxItemId, xmlDocumentId }
}
