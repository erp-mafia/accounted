import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { peppolPhoneInvoiceJson } from '@/lib/documents/reading/__tests__/fixtures'
import { documentRoleOf } from '@/lib/intake/sorter'
import { parseUblJsonDocument } from '@/lib/invoices/peppol-inbound-ubl'
import type { PeppolInboundRow } from '@/lib/invoices/peppol-inbound'

const uploadDocumentMock = vi.fn()
const matchSupplierIdMock = vi.fn()

vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: (...args: unknown[]) => uploadDocumentMock(...args),
}))
vi.mock('@/lib/suppliers/match-supplier', () => ({
  matchSupplierId: (...args: unknown[]) => matchSupplierIdMock(...args),
}))
const appendHistoryMock = vi.fn()
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => appendHistoryMock(...args),
}))

import {
  deliverPeppolDocumentToInbox,
  peppolDocumentToExtraction,
} from '@/lib/invoices/peppol-inbox-delivery'

const QVALIA_MESSAGE = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'qvalia-inbound-invoice.json'), 'utf8'),
) as Record<string, unknown>
const document = parseUblJsonDocument(QVALIA_MESSAGE)!
const XML = '<Invoice><cbc:ID>20267497</cbc:ID></Invoice>'

const { supabase: mockService, enqueue, reset, calls } = createQueuedMockSupabase()
const service = mockService as unknown as SupabaseClient

function row(overrides: Partial<PeppolInboundRow> = {}): PeppolInboundRow {
  return {
    id: 'doc-1',
    provider: 'qvalia',
    provider_document_id: 'a5845a11-4e5a-4700-bca3-e670a6cd8a79',
    document_type: 'Invoice',
    document_id: '20267497',
    issue_date: '2026-08-21',
    due_date: '2026-09-20',
    currency: 'SEK',
    payable_amount: 112,
    sender_scheme: '0007',
    sender_identifier: '5567321707',
    sender_name: 'Qvalia AB',
    recipient_scheme: '0007',
    recipient_identifier: '5595386219',
    company_id: 'company-1',
    status: 'routed',
    inbox_item_id: null,
    supplier_invoice_id: null,
    xml_document_id: null,
    xml_payload: XML,
    xml_sha256: 'a'.repeat(64),
    ubl_json: QVALIA_MESSAGE,
    summary: {},
    received_at: '2026-08-21T13:55:00.000Z',
    processed_at: null,
    last_error: null,
    ...overrides,
  }
}

describe('peppolDocumentToExtraction', () => {
  it('maps the Qvalia invoice onto the inbox extraction shape without a model', () => {
    const extracted = peppolDocumentToExtraction(document)
    expect(extracted).toMatchObject({
      documentKind: 'supplier_invoice',
      supplier: {
        name: 'Qvalia AB',
        orgNumber: '5567321707',
        vatNumber: 'SE556732170701',
        address: 'Wallingatan 33 3tr, 11124 Stockholm',
        bankgiro: null,
        plusgiro: null,
        iban: null,
        bic: null,
      },
      invoice: {
        invoiceNumber: '20267497',
        invoiceDate: '2026-08-21',
        dueDate: '2026-09-20',
        paymentReference: null,
        currency: 'SEK',
      },
      totals: { subtotal: 100, vatAmount: 12, total: 112, roundingAmount: null },
      vatBreakdown: [{ rate: 12, base: 100, amount: 12 }],
      confidence: 1,
    })
    expect(extracted.lineItems).toEqual([{
      description: 'New test item',
      quantity: 1,
      unitPrice: 100,
      lineTotal: 100,
      vatRate: 12,
      articleNumber: '123789',
      accountSuggestion: null,
    }])
  })

  it("carries the buyer's order number and the article number of a line, the standard one when the supplier has none", () => {
    const line = document.lines[0]
    const read = (orderReference: string | null, numbers: Partial<typeof line>) => {
      const { invoice, lineItems } = peppolDocumentToExtraction({ ...document, orderReference, lines: [{ ...line, ...numbers }] })
      return [invoice.purchaseOrderNumber, lineItems[0].articleNumber]
    }
    expect(read('PO-1042', { sellersItemId: 'KP-A4', standardItemId: '09506000134352' })).toEqual(['PO-1042', 'KP-A4'])
    expect(read('NA', { sellersItemId: null, standardItemId: '09506000134352' })).toEqual([null, '09506000134352'])
    expect(read('0', { sellersItemId: '-', standardItemId: '09506000134352' })).toEqual([null, '09506000134352'])
    expect(read(null, { sellersItemId: null, standardItemId: null })).toEqual([null, null])
  })

  it('keeps what the supplier wrote about a line beside its name, so that two lines of one name differ', () => {
    const phone = parseUblJsonDocument(peppolPhoneInvoiceJson())!
    expect(peppolDocumentToExtraction(phone).lineItems).toMatchObject([
      { description: 'Månadsavgift', itemDescription: 'Anknytning: 070-000 00 01' },
      { description: 'Månadsavgift', itemDescription: 'Anknytning: 070-000 00 02' },
      { description: 'Växel' },
    ])
  })

  it('says a text once: none beside a name that is the same, or that it had to stand in for', () => {
    const line = { ...document.lines[0], description: 'Kontorsstädning' }
    const { lineItems } = peppolDocumentToExtraction({ ...document, lines: [{ ...line, name: 'Kontorsstädning' }, { ...line, name: null }] })
    expect(lineItems.map((l) => l.description)).toEqual(['Kontorsstädning', 'Kontorsstädning'])
    for (const read of lineItems) expect(read).not.toHaveProperty('itemDescription')
  })

  it("does not take an invoice for a reminder because of a line's description", () => {
    const line = { ...document.lines[0], name: 'Månadsavgift', description: 'Vid sen betalning tillkommer påminnelseavgift' }
    const reading = peppolDocumentToExtraction({ ...document, lines: [line] })
    expect(documentRoleOf(reading, 'supplier_invoice')).toBeNull()
  })

  it('formats Swedish giro numbers with a hyphen and negates credit notes', () => {
    const credit = {
      ...document,
      documentType: 'CreditNote' as const,
      paymentMeans: [{ ...document.paymentMeans[0], bankgiro: '9912346', paymentId: '123456789' }],
    }
    const extracted = peppolDocumentToExtraction(credit)
    expect(extracted.documentKind).toBe('credit_note')
    expect(extracted.supplier.bankgiro).toBe('991-2346')
    expect(extracted.invoice.paymentReference).toBe('123456789')
    expect(extracted.totals.total).toBe(-112)
    expect(extracted.lineItems[0].lineTotal).toBe(-100)
    expect(extracted.vatBreakdown[0]).toEqual({ rate: 12, base: -100, amount: -12 })
  })

  it('books what the invoice bills, and keeps what it deducts as settled before beside it (BT-113)', () => {
    const totals = (overrides: Partial<typeof document.totals>, documentType: 'Invoice' | 'CreditNote' = 'Invoice') =>
      peppolDocumentToExtraction({ ...document, documentType, totals: { ...document.totals, ...overrides } }).totals
    // 112 billed, 40 settled before, 72 to pay; then settled in full, nothing to pay.
    expect(totals({ prepaid: 40, payable: 72 })).toMatchObject({ subtotal: 100, vatAmount: 12, total: 112, prepaidAmount: 40 })
    expect(totals({ prepaid: 112, payable: 0 })).toMatchObject({ total: 112, prepaidAmount: 112 })
    expect(totals({ prepaid: 40, payable: 72 }, 'CreditNote')).toMatchObject({ total: -112, prepaidAmount: 40 })
    // The rounding is part of what is billed.
    expect(totals({ prepaid: 40, payable: 72.4, payableRounding: 0.4 })).toMatchObject({ total: 112.4, roundingAmount: 0.4 })
    // Nothing settled before, or more than the invoice bills: the payable amount as it stands.
    for (const [prepaid, payable] of [[0, 112], [null, 112], [150, -38]] as const) {
      const read = totals({ prepaid, payable })
      expect(read.total).toBe(payable)
      expect(read).not.toHaveProperty('prepaidAmount')
    }
  })

  it('carries the one credited invoice number of a credit note, and none for several', () => {
    const one = peppolDocumentToExtraction({ ...document, documentType: 'CreditNote' as const, billingReferences: ['F-1'] })
    expect(one.invoice.creditedInvoiceNumber).toBe('F-1')
    const many = peppolDocumentToExtraction({ ...document, documentType: 'CreditNote' as const, billingReferences: ['F-1', 'F-2'] })
    expect(many.invoice.creditedInvoiceNumber).toBeNull()
    expect(peppolDocumentToExtraction(document).invoice.creditedInvoiceNumber).toBeUndefined()
  })
})

describe('deliverPeppolDocumentToInbox', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    uploadDocumentMock.mockImplementation(async (_s: unknown, _u: unknown, _c: unknown, file: { name: string }) => ({
      id: file.name.endsWith('.pdf') ? 'doc-pdf' : 'doc-xml',
    }))
    matchSupplierIdMock.mockResolvedValue('supplier-9')
  })

  it('archives the exact XML, creates the inbox item with structured data and the Peppol channel context', async () => {
    enqueue({ data: null, error: null })                               // no existing inbox item
    enqueue({ data: { user_id: 'user-reg' }, error: null })            // registration owner
    enqueue({ data: { id: 'inbox-1' }, error: null })                  // inbox insert

    const result = await deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document, xml: XML })

    expect(result).toEqual({ inboxItemId: 'inbox-1', xmlDocumentId: 'doc-xml' })
    expect(uploadDocumentMock).toHaveBeenCalledTimes(1)
    const [, userId, companyId, file, metadata] = uploadDocumentMock.mock.calls[0]
    expect(userId).toBe('user-reg')
    expect(companyId).toBe('company-1')
    expect(file).toMatchObject({ name: 'peppol-faktura-20267497.xml', type: 'application/xml' })
    expect(Buffer.from(file.buffer as ArrayBuffer).toString('utf8')).toBe(XML)
    expect(metadata).toEqual({ upload_source: 'e_invoice', dedupeByContent: true, extractionOwner: 'none' })
    expect(matchSupplierIdMock).toHaveBeenCalledWith(service, 'company-1', {
      orgNumber: '5567321707', vatNumber: 'SE556732170701', name: 'Qvalia AB',
    })

    const inserted = calls.find((c) => c.method === 'insert')?.args[0] as Record<string, unknown>
    expect(inserted).toMatchObject({
      company_id: 'company-1',
      user_id: 'user-reg',
      document_id: 'doc-xml',
      source: 'peppol',
      status: 'received',
      extraction_skipped: false,
      matched_supplier_id: 'supplier-9',
      email_from: 'Qvalia AB',
      channel_context: {
        channel: 'peppol',
        peppol_provider: 'qvalia',
        peppol_document_id: 'a5845a11-4e5a-4700-bca3-e670a6cd8a79',
        peppol_document_type: 'Invoice',
        peppol_sender_endpoint: '0007:5567321707',
        peppol_xml_document_id: 'doc-xml',
      },
    })
    expect((inserted.extracted_data as { confidence: number }).confidence).toBe(1)
  })

  it('prefers an embedded PDF as the inbox document and falls back to the first owner', async () => {
    const withPdf = {
      ...document,
      attachments: [{ id: 'a1', description: null, filename: 'faktura.pdf', mimeType: 'application/pdf', base64: Buffer.from('%PDF-1.4').toString('base64'), externalUri: null }],
    }
    enqueue({ data: null, error: null })                               // no existing item
    enqueue({ data: null, error: null })                               // no registration user
    enqueue({ data: { user_id: 'user-owner' }, error: null })          // company owner
    enqueue({ data: { id: 'inbox-2' }, error: null })

    const result = await deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document: withPdf, xml: XML })
    expect(result).toEqual({ inboxItemId: 'inbox-2', xmlDocumentId: 'doc-xml' })
    expect(uploadDocumentMock).toHaveBeenCalledTimes(2)
    expect(uploadDocumentMock.mock.calls[1][3]).toMatchObject({ name: 'faktura.pdf', type: 'application/pdf' })
    const inserted = calls.find((c) => c.method === 'insert')?.args[0] as Record<string, unknown>
    expect(inserted).toMatchObject({ document_id: 'doc-pdf', user_id: 'user-owner' })
  })

  describe('an e-invoice whose PDF the company already had', () => {
    const withPdf = {
      ...document,
      attachments: [{ id: 'a1', description: null, filename: 'faktura.pdf', mimeType: 'application/pdf', base64: Buffer.from('%PDF-1.4').toString('base64'), externalUri: null }],
    }
    const creditNote = { ...withPdf, documentType: 'CreditNote' as const, documentId: 'K-20267497', billingReferences: ['20267497'] }
    /** The mail's reading of this very invoice (the Qvalia fixture: supplier, number and date). */
    const mailedReading = {
      documentKind: 'supplier_invoice',
      supplier: { name: 'Qvalia AB' },
      invoice: { invoiceNumber: '20267497', invoiceDate: '2026-08-21' },
      totals: { total: 112 },
    }
    beforeEach(() => {
      // The rendering is a file the company had: content dedupe returns that document.
      uploadDocumentMock.mockImplementation(async (_s: unknown, _u: unknown, _c: unknown, file: { name: string }) =>
        file.name.endsWith('.pdf') ? { id: 'doc-shared', deduplicated: true } : { id: 'doc-xml' },
      )
    })
    const deliver = (doc = withPdf) => deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document: doc, xml: XML })
    /** The file the filed item shows. */
    const shown = () => (calls.find((c) => c.table === 'invoice_inbox_items' && c.method === 'insert')?.args[0] as { document_id: string } | undefined)?.document_id
    const ownerAndNoPeppolItem = () => {
      enqueue({ data: null, error: null })                    // no Peppol item for the provider document
      enqueue({ data: { user_id: 'user-reg' }, error: null }) // registration owner
    }

    it('mail then Peppol of the same invoice: one item, which carries the received XML from then on', async () => {
      ownerAndNoPeppolItem()
      enqueue({ data: [{ id: 'item-mail', document_id: 'doc-shared', source: 'email', channel_context: null, extracted_data: mailedReading }], error: null })
      enqueue({ data: [{ id: 'item-mail' }], error: null })    // the XML linked onto it

      expect(await deliver()).toEqual({ inboxItemId: 'item-mail', xmlDocumentId: 'doc-xml' })
      expect(calls.find((c) => c.method === 'insert' && c.table === 'invoice_inbox_items')).toBeUndefined()
      expect(calls.find((c) => c.table === 'invoice_inbox_items' && c.method === 'update')?.args[0]).toEqual({ channel_context: { peppol_xml_document_id: 'doc-xml' } })
      // Written only over the value it read.
      expect(calls.filter((c) => c.table === 'invoice_inbox_items' && c.method === 'is')).toContainEqual({ table: 'invoice_inbox_items', method: 'is', args: ['channel_context', null] })
      expect(appendHistoryMock).toHaveBeenCalledWith(expect.objectContaining({
        eventType: 'DocumentDuplicateSkipped',
        aggregateId: 'doc-shared',
        payload: { channel: 'peppol', document_id: 'doc-shared', inbox_item_id: 'item-mail', reason: 'duplicate_content' },
        actor: { type: 'system', id: 'peppol-inbound' },
      }))
    })

    const reads = (number: string, date: string, total: number, rest: Record<string, unknown> = {}) => ({ ...mailedReading, invoice: { invoiceNumber: number, invoiceDate: date }, totals: { total }, ...rest })
    /** The item of an e-invoice that came with the PDF: its own XML. */
    const eItem = (extracted_data: unknown) => ({ id: 'item-first', document_id: 'doc-shared', source: 'peppol', channel_context: { channel: 'peppol', peppol_xml_document_id: 'doc-xml-first' }, extracted_data })
    /** Last month's, from the same supplier. */
    const firstItem = eItem(reads('20267101', '2026-07-21', 112))

    it('the same static PDF on two e-invoices: the second files its own item, which shows its XML and not the file that is booked with the first', async () => {
      ownerAndNoPeppolItem()
      enqueue({ data: [firstItem], error: null })
      enqueue({ data: { id: 'inbox-second' }, error: null })

      expect(await deliver()).toEqual({ inboxItemId: 'inbox-second', xmlDocumentId: 'doc-xml' })
      expect(calls.find((c) => c.method === 'insert')?.args[0]).toMatchObject({ source: 'peppol', channel_context: { peppol_xml_document_id: 'doc-xml' } })
      expect(shown()).toBe('doc-xml')
      expect(calls.find((c) => c.method === 'update')).toBeUndefined()
      expect(appendHistoryMock).not.toHaveBeenCalled()
    })

    it.each([
      ['its item shows the XML, for the PDF is on another invoice', async () => ({ id: 'doc-shared', deduplicated: true }), [firstItem], 'doc-xml'],
      ['its PDF could not be stored this time', async () => { throw new Error('storage away') }, [], 'doc-pdf'],
    ])('the same e-invoice delivered again is found by its XML: %s', async (_label, storePdf, onFile, itsFile) => {
      uploadDocumentMock.mockImplementation(async (_s: unknown, _u: unknown, _c: unknown, file: { name: string }) =>
        file.name.endsWith('.pdf') ? storePdf() : { id: 'doc-xml', deduplicated: true },
      )
      ownerAndNoPeppolItem()
      enqueue({ data: onFile, error: null })
      enqueue({ data: [{ ...firstItem, id: 'item-own', document_id: itsFile, channel_context: { channel: 'peppol', peppol_xml_document_id: 'doc-xml' } }], error: null })

      expect(await deliver()).toEqual({ inboxItemId: 'item-own', xmlDocumentId: 'doc-xml' })
      expect(shown()).toBeUndefined()
      expect(calls.filter((c) => c.method === 'eq').map((c) => c.args)).toContainEqual(['channel_context->>peppol_xml_document_id', 'doc-xml'])
      // The repeat is its own file's, never the other invoice's.
      expect(appendHistoryMock).toHaveBeenCalledWith(expect.objectContaining({ aggregateId: itsFile, payload: expect.objectContaining({ document_id: itsFile, inbox_item_id: 'item-own' }) }))
    })

    it.each<[string, unknown, string, typeof withPdf?]>([
      ['another number only: another invoice, shows its XML', reads('20267498', '2026-08-21', 112), 'doc-xml'],
      ['the same number, date and total: sent again with another XML, shows the PDF and leaves the inbox with the first', mailedReading, 'doc-shared'],
      ['the same credit note: sent again as well', reads('K-20267497', '2026-08-21', -112, { documentKind: 'credit_note' }), 'doc-shared', creditNote],
    ])('files its own item beside an e-invoice with %s', async (_label, extracted_data, file, doc) => {
      ownerAndNoPeppolItem()
      enqueue({ data: [eItem(extracted_data)], error: null })
      enqueue({ data: { id: 'inbox-again' }, error: null })
      expect(await deliver(doc)).toEqual({ inboxItemId: 'inbox-again', xmlDocumentId: 'doc-xml' })
      expect(shown()).toBe(file)
    })

    it("a credit note embedding the invoice's PDF files its own item, after an e-invoice or a mail of that invoice, and shows its XML", async () => {
      ownerAndNoPeppolItem()
      enqueue({ data: [eItem(mailedReading)], error: null })
      enqueue({ data: { id: 'inbox-credit' }, error: null })
      expect(await deliver(creditNote)).toEqual({ inboxItemId: 'inbox-credit', xmlDocumentId: 'doc-xml' })
      expect(shown()).toBe('doc-xml')

      reset()
      ownerAndNoPeppolItem()
      enqueue({ data: [{ id: 'item-mail', document_id: 'doc-shared', source: 'email', channel_context: null, extracted_data: mailedReading }], error: null })
      enqueue({ data: { id: 'inbox-credit-2' }, error: null })
      expect(await deliver(creditNote)).toEqual({ inboxItemId: 'inbox-credit-2', xmlDocumentId: 'doc-xml' })
      expect(shown()).toBe('doc-xml')
      expect(appendHistoryMock).not.toHaveBeenCalled()
    })

    const minus = (amount: number | null) => (amount === null ? null : -amount)
    const { payable, taxExclusive, taxInclusive, taxAmount, lineExtension } = withPdf.totals
    const belowZero = { ...withPdf, totals: { ...withPdf.totals, payable: minus(payable), taxExclusive: minus(taxExclusive), taxInclusive: minus(taxInclusive), taxAmount: minus(taxAmount), lineExtension: minus(lineExtension) } }
    it.each<[string, unknown, string, typeof withPdf?]>([
      ['not read yet: shared, for it can be this invoice', null, 'doc-shared'],
      ['no invoice: shared', { documentKind: 'other' }, 'doc-shared'],
      ['read with another number only, which can be read wrong: shared', reads('2026-7497', '2026-08-21', 112), 'doc-shared'],
      ['read with another seller and total: shared', reads('20267497', '2026-08-21', 11.2, { supplier: { name: 'Qvalia Group' } }), 'doc-shared'],
      ['another invoice, by number and date: not shared', reads('20267498', '2026-09-21', 112), 'doc-xml'],
      ['another invoice, by number and total: not shared', reads('20267498', '2026-08-21', 512), 'doc-xml'],
      ['another invoice with a number used again, by date and total: not shared', reads('20267497', '2025-08-21', 512), 'doc-xml'],
      ['a credit note read as an invoice below zero with another number only: shared', reads('K-2026-7497', '2026-08-21', -112), 'doc-shared', creditNote],
      ['read with another number, and the date sent with a time zone: shared', reads('2026-7497', '2026-08-21', 112), 'doc-shared', { ...withPdf, issueDate: '2026-08-21Z' }],
      ['read with the total wrong and below zero: shared, for that is one thing', reads('20267497', '2026-08-21', -11.2), 'doc-shared'],
      ['with no kind, read with the total wrong and below zero: shared', reads('20267497', '2026-08-21', -11.2, { documentKind: undefined }), 'doc-shared'],
      ['a credit note known by its total below zero, by that and its number: not shared', reads('K-20267497', '2026-08-21', -112), 'doc-xml'],
      ['an invoice below zero, with another number only: shared', reads('2026-7497', '2026-08-21', -112), 'doc-shared', belowZero],
    ])('files its own item beside a mailed file %s', async (_label, extracted_data, file, doc) => {
      ownerAndNoPeppolItem()
      enqueue({ data: [{ id: 'item-mail', document_id: 'doc-shared', source: 'email', channel_context: null, extracted_data }], error: null })
      enqueue({ data: { id: 'inbox-3' }, error: null })
      expect(await deliver(doc)).toEqual({ inboxItemId: 'inbox-3', xmlDocumentId: 'doc-xml' })
      expect(shown()).toBe(file)
      expect(appendHistoryMock).not.toHaveBeenCalled()
    })

    it.each<[string, unknown, string, typeof withPdf?]>([
      ['this invoice sent again, with one value read wrong off the mail: shared', reads('20267497', '2026-08-21', 11.2), 'doc-shared'],
      ['the credit note of the mailed invoice: not shared', mailedReading, 'doc-xml', creditNote],
    ])('a mailed item that an e-invoice joined holds the reading of the mail still: %s', async (_label, extracted_data, file, doc) => {
      ownerAndNoPeppolItem()
      enqueue({ data: [{ id: 'item-mail', document_id: 'doc-shared', source: 'email', channel_context: { peppol_xml_document_id: 'doc-xml-first' }, extracted_data }], error: null })
      enqueue({ data: { id: 'inbox-4' }, error: null })
      expect(await deliver(doc)).toEqual({ inboxItemId: 'inbox-4', xmlDocumentId: 'doc-xml' })
      expect(shown()).toBe(file)
    })

    it('keeps a key written meanwhile: the XML is linked over the value read again', async () => {
      ownerAndNoPeppolItem()
      enqueue({ data: [{ id: 'item-mail', document_id: 'doc-shared', source: 'email', channel_context: null, extracted_data: mailedReading }], error: null })
      enqueue({ data: [], error: null })                                                                     // the item changed meanwhile
      enqueue({ data: { channel_context: { pending_question: { type: 'context', status: 'open' } } }, error: null })
      enqueue({ data: [{ id: 'item-mail' }], error: null })

      expect(await deliver()).toEqual({ inboxItemId: 'item-mail', xmlDocumentId: 'doc-xml' })
      const updates = calls.filter((c) => c.table === 'invoice_inbox_items' && c.method === 'update').map((c) => c.args[0])
      expect(updates[1]).toEqual({ channel_context: { pending_question: { type: 'context', status: 'open' }, peppol_xml_document_id: 'doc-xml' } })
      expect(calls.filter((c) => c.method === 'eq' && c.args[0] === 'channel_context')).toHaveLength(1)
    })

    it('throws on a failed lookup rather than file beside an item it could not see', async () => {
      ownerAndNoPeppolItem()
      enqueue({ data: null, error: { message: 'timeout' } })

      await expect(deliver()).rejects.toThrow(/Duplicate-item lookup failed/)
      expect(calls.find((c) => c.method === 'insert')).toBeUndefined()
    })
  })

  it('never files an inbox item without the archived XML: holds the row with the reason instead', async () => {
    enqueue({ data: null, error: null })                               // no existing inbox item
    const result = await deliverPeppolDocumentToInbox(service, {
      row: row({ xml_payload: null, xml_sha256: null }), companyId: 'company-1', document, xml: null,
    })
    expect(result).toEqual({ inboxItemId: null, xmlDocumentId: null, holdReason: 'awaiting xml' })
    expect(uploadDocumentMock).not.toHaveBeenCalled()
    expect(matchSupplierIdMock).not.toHaveBeenCalled()
    expect(calls.some((c) => c.method === 'insert')).toBe(false)
  })

  it('holds instead of throwing when the company has no member to own the item', async () => {
    enqueue({ data: null, error: null })                               // no existing inbox item
    enqueue({ data: null, error: null })                               // no registration user
    enqueue({ data: null, error: null })                               // no owner either
    const result = await deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document, xml: XML })
    expect(result).toEqual({ inboxItemId: null, xmlDocumentId: null, holdReason: 'awaiting owner member' })
    expect(uploadDocumentMock).not.toHaveBeenCalled()
    expect(calls.some((c) => c.method === 'insert')).toBe(false)
  })

  describe('throws on a read that fails, so the delivery is tried again', () => {
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }

    it('when the earlier inbox item cannot be read: nothing archived or filed a second time', async () => {
      enqueue({ data: null, error: timeout })                          // existing inbox item
      enqueue({ data: { user_id: 'user-reg' }, error: null })
      enqueue({ data: { id: 'inbox-1' }, error: null })
      await expect(deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document, xml: XML })).rejects.toThrow(/statement timeout/)
      expect(uploadDocumentMock).not.toHaveBeenCalled()
      expect(calls.some((c) => c.method === 'insert')).toBe(false)
    })

    it('when who registered cannot be read: the item goes to no other owner', async () => {
      enqueue({ data: null, error: null })                             // no existing inbox item
      enqueue({ data: null, error: timeout })                          // registration owner
      enqueue({ data: { user_id: 'user-owner' }, error: null })        // company owner
      enqueue({ data: { id: 'inbox-1' }, error: null })
      await expect(deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document, xml: XML })).rejects.toThrow(/statement timeout/)
      expect(calls.some((c) => c.method === 'insert')).toBe(false)
    })

    it("when the company's owner cannot be read: no hold that says there is none", async () => {
      enqueue({ data: null, error: null })                             // no existing inbox item
      enqueue({ data: null, error: null })                             // no registration user
      enqueue({ data: null, error: timeout })                          // company owner
      await expect(deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document, xml: XML })).rejects.toThrow(/statement timeout/)
    })
  })

  it('files a document whose XML was archived on an earlier attempt without re-archiving it', async () => {
    enqueue({ data: null, error: null })                               // no existing inbox item
    enqueue({ data: { user_id: 'user-reg' }, error: null })            // registration owner
    enqueue({ data: { id: 'inbox-3' }, error: null })                  // inbox insert
    const result = await deliverPeppolDocumentToInbox(service, {
      row: row({ xml_document_id: 'doc-xml-earlier' }), companyId: 'company-1', document, xml: null,
    })
    expect(result).toEqual({ inboxItemId: 'inbox-3', xmlDocumentId: 'doc-xml-earlier' })
    expect(uploadDocumentMock).not.toHaveBeenCalled()
    const inserted = calls.find((c) => c.method === 'insert')?.args[0] as Record<string, unknown>
    expect(inserted).toMatchObject({ document_id: 'doc-xml-earlier' })
  })

  it('is idempotent: an existing inbox item for the provider document is returned, nothing re-archived', async () => {
    enqueue({ data: { id: 'inbox-1', document_id: 'doc-xml', channel_context: { channel: 'peppol', peppol_xml_document_id: 'doc-xml' } }, error: null })
    const result = await deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document, xml: XML })
    expect(result).toEqual({ inboxItemId: 'inbox-1', xmlDocumentId: 'doc-xml' })
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('resolves a concurrent insert race through the per-channel unique index', async () => {
    enqueue({ data: null, error: null })
    enqueue({ data: { user_id: 'user-reg' }, error: null })
    enqueue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
    enqueue({ data: { id: 'inbox-raced' }, error: null })
    const result = await deliverPeppolDocumentToInbox(service, { row: row(), companyId: 'company-1', document, xml: XML })
    expect(result.inboxItemId).toBe('inbox-raced')
  })
})
