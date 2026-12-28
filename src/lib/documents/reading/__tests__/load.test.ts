import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { loadDocumentReading, type ReadingSupplierInvoice } from '../load'
import { peppolReader } from '@/lib/invoices/peppol-reading'
import type { ReadingItemRow } from '../resolve'
import { SELLER_ORG, peppolGoodsInvoiceJson, peppolInvoiceJson, receiptExtraction } from './fixtures'

const COMPANY = 'company-1'
const ITEM_ID = '11111111-1111-4111-8111-111111111111'
const DOC_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

const asClient = (supabase: unknown) => supabase as SupabaseClient

function itemRow(overrides: Partial<ReadingItemRow> = {}): ReadingItemRow {
  return {
    id: ITEM_ID,
    document_id: DOC_ID,
    source: 'upload',
    extracted_data: receiptExtraction(),
    extraction_skipped: false,
    kind_hint: null,
    channel_context: null,
    email_from: null,
    email_received_at: null,
    matched_supplier_id: null,
    ...overrides,
  }
}

describe('loadDocumentReading', () => {
  it('reads the document with every column and the Arkiv record, both scoped to the company', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: DOC_ID, mime_type: 'image/png', extracted_data: receiptExtraction(), extraction_model: 'claude-sonnet-4-6', extracted_at: null }, error: null })
    enqueue({ data: { schema_type: 'receipt', payload: { merchant_name: { normalized: 'Kafé Exempel', page: 1, quote: 'Kafé Exempel' } } }, error: null })
    const reading = await loadDocumentReading(asClient(supabase), COMPANY, { item: itemRow() }, peppolReader)
    expect(findCall('document_attachments', 'select')?.[0]).toBe('*')
    expect(findCalls('document_attachments', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(findCalls('document_extractions', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', COMPANY],
        ['document_id', DOC_ID],
        ['is_current', true],
      ]),
    )
    // No Peppol item, no matched supplier: neither is read.
    expect(findCall('peppol_inbound_documents', 'select')).toBeUndefined()
    expect(findCall('suppliers', 'select')).toBeUndefined()
    expect(reading.fields.seller_name).toMatchObject({ source: 'vision', evidence: 'stark', page: 1 })
  })

  it("finds a Peppol item's UBL by the provider's document id and reads it as Exakt", async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const item = itemRow({
      source: 'peppol',
      extracted_data: null,
      channel_context: { channel: 'peppol', peppol_provider: 'qvalia', peppol_document_id: 'pd-1', peppol_sender_endpoint: `0007:${SELLER_ORG}` },
      matched_supplier_id: 'sup-1',
    })
    enqueue({ data: { id: DOC_ID, mime_type: 'application/pdf', upload_source: 'e_invoice' }, error: null })
    enqueue({ data: { ubl_json: peppolInvoiceJson() }, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { name: 'Exempel Leverantör AB', org_number: SELLER_ORG, vat_number: null, bankgiro: null, plusgiro: null, iban: null }, error: null })
    const reading = await loadDocumentReading(asClient(supabase), COMPANY, { item }, peppolReader)
    expect(findCalls('peppol_inbound_documents', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['provider', 'qvalia'],
      ['provider_document_id', 'pd-1'],
    ])
    expect(findCalls('suppliers', 'eq')).toEqual([
      ['id', 'sup-1'],
      ['company_id', COMPANY],
    ])
    expect(reading.fields.invoice_number).toEqual({ value: 'INV-1001', source: 'xml', evidence: 'exakt' })
    expect(reading.notes).toEqual([])
  })

  it('falls back to the back-link when the item names no provider document', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: DOC_ID }, error: null })
    enqueue({ data: null, error: null })
    await loadDocumentReading(asClient(supabase), COMPANY, { item: itemRow({ source: 'peppol' }) }, peppolReader)
    expect(findCalls('peppol_inbound_documents', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['inbox_item_id', ITEM_ID],
    ])
  })

  it('resolves a document to its newest inbox item', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: itemRow({ source: 'email', email_from: 'kvitto@example.test' }), error: null })
    enqueue({ data: { id: DOC_ID, mime_type: 'image/jpeg', upload_source: 'email' }, error: null })
    const reading = await loadDocumentReading(asClient(supabase), COMPANY, { documentId: DOC_ID }, peppolReader)
    expect(findCalls('invoice_inbox_items', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['document_id', DOC_ID],
    ])
    expect(findCall('invoice_inbox_items', 'order')).toEqual(['created_at', { ascending: false }])
    expect(reading.inbox_item_id).toBe(ITEM_ID)
    expect(reading.door).toMatchObject({ intake_source: 'intake_email', sender: 'kvitto@example.test' })
  })

  describe('of an item an e-invoice joined later', () => {
    const joined = itemRow({ source: 'email', extracted_data: null })

    it("is the e-invoice's, found by the item it joined, for a caller that asks", async () => {
      const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: DOC_ID, mime_type: 'application/pdf', extracted_data: receiptExtraction(), extraction_model: 'claude-sonnet-4-6' } })
      enqueue({ data: { ubl_json: peppolGoodsInvoiceJson() } })
      const reading = await loadDocumentReading(asClient(supabase), COMPANY, { item: joined }, peppolReader, { joinedEInvoice: true })
      expect(findCalls('peppol_inbound_documents', 'eq')).toEqual([
        ['company_id', COMPANY],
        ['inbox_item_id', ITEM_ID],
      ])
      // An item can be joined twice: the newest is read, not an error for two rows.
      expect(findCall('peppol_inbound_documents', 'order')).toEqual(['received_at', { ascending: false }])
      expect(findCall('peppol_inbound_documents', 'limit')).toEqual([1])
      expect(reading.fields.purchase_order_reference).toEqual({ value: 'PO-1042', source: 'xml', evidence: 'exakt' })
      expect(reading.fields.invoice_lines?.value).toHaveLength(3)
      expect(reading.notes).toEqual([])
    })

    it('is found by its XML when nothing links it to the item: that is kept when the item is deleted and put back', async () => {
      const { supabase, enqueue, enqueueMany, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: DOC_ID, mime_type: 'application/pdf' } })
      // By the item, and beside it the document's Arkiv record.
      enqueueMany([{ data: null }, { data: null }])
      enqueue({ data: { ubl_json: peppolGoodsInvoiceJson() } })
      const putBack = { ...joined, channel_context: { peppol_xml_document_id: 'xml-doc' } as ReadingItemRow['channel_context'] }
      const reading = await loadDocumentReading(asClient(supabase), COMPANY, { item: putBack }, peppolReader, { joinedEInvoice: true })
      expect(findCalls('peppol_inbound_documents', 'eq')).toEqual([
        ['company_id', COMPANY],
        ['inbox_item_id', ITEM_ID],
        ['company_id', COMPANY],
        ['xml_document_id', 'xml-doc'],
      ])
      expect(reading.fields.purchase_order_reference?.value).toBe('PO-1042')
    })

    it('is what the item came with for every other caller', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      enqueue({ data: { id: DOC_ID, mime_type: 'application/pdf', extracted_data: receiptExtraction(), extraction_model: 'claude-sonnet-4-6' } })
      const reading = await loadDocumentReading(asClient(supabase), COMPANY, { item: joined }, peppolReader)
      expect(findCall('peppol_inbound_documents', 'select')).toBeUndefined()
      expect(reading.fields.invoice_number).toMatchObject({ value: 'K-42', source: 'vision' })
    })
  })

  describe('of a supplier invoice', () => {
    const INVOICE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const SUPPLIER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const ORIGINAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const HASH = 'ab'.repeat(32)
    const MODEL_READ = { extracted_data: receiptExtraction(), extraction_model: 'claude-sonnet-4-6' }

    const read = (supabase: unknown, invoice: Partial<ReadingSupplierInvoice> = {}) =>
      loadDocumentReading(
        asClient(supabase),
        COMPANY,
        {
          supplierInvoice: {
            id: INVOICE_ID,
            supplier_id: SUPPLIER_ID,
            document_id: DOC_ID,
            supplier_invoice_number: 'INV-1001',
            invoice_date: '2026-10-01',
            is_credit_note: false,
            ...invoice,
          },
        },
        peppolReader,
      )

    /** An inbox item on the invoice's file, with the e-invoice received under it. */
    const sent = (
      id: string,
      number: string | null,
      more: { document_type?: string; issue_date?: string; payable_amount?: number | null; received_at?: string } = {},
      card: { id: string; org_number: string | null } | null = null,
    ) => ({
      id,
      source: 'peppol',
      channel_context: { channel: 'peppol', peppol_provider: 'qvalia', peppol_document_id: `pd-${id}` },
      matched_supplier_id: card?.id ?? null,
      supplier: card && { org_number: card.org_number },
      e_invoices: [{ id: `e-${id}`, document_id: number, document_type: 'Invoice', issue_date: '2026-10-01', payable_amount: 1250, received_at: '2026-10-02T08:00:00+00:00', ...more }],
    })
    const mailed = (id: string) => ({ id, source: 'email', channel_context: null, matched_supplier_id: null, supplier: null, e_invoices: [] })
    /** The same item, deleted and put back: nothing links its e-invoice to it any more. */
    const putBack = (id: string) => ({ ...sent(id, null), e_invoices: [] })
    /** An e-invoice from a sender who had no card in the register when it came. */
    const sentFrom = (id: string, number: string, senderOrgNumber: string) => {
      const item = sent(id, number)
      return { ...item, channel_context: { ...item.channel_context, peppol_sender_endpoint: `0007:${senderOrgNumber}` } }
    }
    const ITS_CARD = { id: SUPPLIER_ID, org_number: SELLER_ORG }
    const SAME_NUMBER_CARD = { id: 'twin-card', org_number: `${SELLER_ORG.slice(0, 6)}-${SELLER_ORG.slice(6)}` }
    const OTHER_CARD = { id: 'other-supplier', org_number: '5500000099' }

    it('is that of the inbox item it was registered from', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: itemRow(), error: null })
      enqueue({ data: { id: DOC_ID, sha256_hash: HASH, mime_type: 'image/jpeg' }, error: null })
      enqueue({ data: [mailed(ITEM_ID)] })
      const reading = await read(supabase, { document_id: null })
      expect(findCalls('invoice_inbox_items', 'eq').slice(0, 2)).toEqual([
        ['company_id', COMPANY],
        ['created_supplier_invoice_id', INVOICE_ID],
      ])
      expect(reading).toMatchObject({ inbox_item_id: ITEM_ID, document_id: DOC_ID })
    })

    /** Registered from an item of its own, with these items on its file: which item is read, and whose e-invoice. */
    async function registeredFrom(own: ReadingItemRow, onFile: ReturnType<typeof sent | typeof mailed>[], another?: ReadingItemRow) {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: own })
      enqueue({ data: { id: DOC_ID, sha256_hash: HASH, mime_type: 'application/pdf', ...MODEL_READ } })
      enqueue({ data: onFile })
      if (another) {
        enqueue({ data: another })
        enqueue({ data: { id: DOC_ID, sha256_hash: HASH, mime_type: 'application/pdf' } })
      }
      enqueue({ data: { ubl_json: peppolGoodsInvoiceJson() } })
      const reading = await read(supabase)
      return { reading, eInvoiceOf: findCalls('peppol_inbound_documents', 'eq').at(-1)?.[1] }
    }
    const peppolItem = (id: string) => itemRow({ id, source: 'peppol', extracted_data: null, channel_context: sent(id, null).channel_context as ReadingItemRow['channel_context'] })

    it("is its own item's, with the e-invoice that got an item beside it: the mailed PDF named the seller another way", async () => {
      const corrected = receiptExtraction({ personFields: ['supplier.name'] } as never)
      corrected.supplier.name = 'Rättad av en person'
      const { reading, eInvoiceOf } = await registeredFrom(itemRow({ source: 'email', extracted_data: corrected }), [sent('sent', 'INV-1001'), mailed(ITEM_ID)])
      expect(eInvoiceOf).toBe('e-sent')
      expect(reading).toMatchObject({
        inbox_item_id: ITEM_ID,
        fields: {
          purchase_order_reference: { value: 'PO-1042', source: 'xml', evidence: 'exakt' },
          seller_name: { value: 'Rättad av en person', source: 'person' },
        },
      })
      expect(reading.fields.invoice_lines?.value).toHaveLength(3)
    })

    it.each([
      ['another invoice', [sent('taken', 'B-2'), sent('own', 'INV-1001')]],
      ['the invoice that had its number another year', [sent('taken', 'INV-1001', { issue_date: '2027-10-01' }), sent('own', 'INV-1001')]],
    ])('is not that of an item that holds %s, when its own e-invoice is on the file', async (_label, onFile) => {
      const { reading, eInvoiceOf } = await registeredFrom(peppolItem('taken'), onFile, peppolItem('own'))
      expect(reading).toMatchObject({ inbox_item_id: 'own', fields: { purchase_order_reference: { value: 'PO-1042' } } })
      expect(eInvoiceOf).toBe('e-own')
    })

    it('is the e-invoice of its date, when two of one number came under the same item', async () => {
      const [later, own] = [sent('both', 'INV-1001', { issue_date: '2027-10-01' }), sent('own', 'INV-1001')]
      const both = { ...later, e_invoices: [...later.e_invoices, ...own.e_invoices] }
      const { eInvoiceOf } = await registeredFrom(peppolItem('taken'), [sent('taken', 'B-2'), both], peppolItem('both'))
      expect(eInvoiceOf).toBe('e-own')
    })

    it.each([
      ['its own item', 'own', ['own', 'own']],
      ['one item, not its own', 'taken', ['both', 'both']],
      ['two items, the newest under the older one', 'taken', ['newer', 'older']],
    ])('is the one received last, when the supplier sent the same invoice twice: %s', async (_label, registered, [first, last]) => {
      const once = sent(first, 'INV-1001', { received_at: '2026-10-02T08:00:00+00:00' })
      const again = { ...sent(last, 'INV-1001', { received_at: '2026-10-02T09:30:00.5+00:00' }).e_invoices[0], id: 'e-again' }
      const twice = first === last ? [{ ...once, e_invoices: [...once.e_invoices, again] }] : [once, { ...sent(last, null), e_invoices: [again] }]
      const { eInvoiceOf } = await registeredFrom(
        peppolItem(registered),
        [sent('taken', 'B-2'), ...twice],
        registered === 'taken' ? peppolItem(last) : undefined,
      )
      expect(eInvoiceOf).toBe('e-again')
    })

    it('is what a model read of the file, when no e-invoice on it has the number the invoice was given', async () => {
      const { reading, eInvoiceOf } = await registeredFrom(peppolItem('taken'), [sent('taken', 'B-2'), sent('own', 'A-1')])
      expect(reading).toMatchObject({ inbox_item_id: null, document_id: DOC_ID, fields: { seller_name: { source: 'vision' } } })
      expect(reading.fields.purchase_order_reference).toBeUndefined()
      expect(eInvoiceOf).toBeUndefined()
    })

    it.each([
      ['whatever number the invoice was given', [sent('own', '0001001')], 'pd-own'],
      ['also when the supplier sent the invoice again', [sent('again', 'INV-1001'), sent('own', 'INV-1001')], 'e-own'],
      ['also when it was deleted and put back, and another year has its number', [sent('later', 'INV-1001', { issue_date: '2027-10-01' }), putBack('own')], 'pd-own'],
    ])('is that of the e-invoice it was registered from, %s', async (_label, onFile, expected) => {
      const { reading, eInvoiceOf } = await registeredFrom(peppolItem('own'), onFile)
      expect(reading.inbox_item_id).toBe('own')
      expect(eInvoiceOf).toBe(expected)
    })

    it('is empty when it has neither an item nor a document', async () => {
      const { supabase, calls } = createQueuedMockSupabase()
      const reading = await read(supabase, { document_id: null })
      expect(reading).toMatchObject({ inbox_item_id: null, document_id: null })
      expect(reading.fields).toEqual({})
      expect(new Set(calls.map((c) => c.table))).toEqual(new Set(['invoice_inbox_items']))
    })

    it.each<[string, ReturnType<typeof sent | typeof mailed>[], Partial<ReadingSupplierInvoice>, string | null, (string | null)?]>([
      ['the e-invoice with its number, not the newest', [sent('other', 'B-2'), sent('own', 'INV-1001')], {}, 'own'],
      ['the e-invoice with its number, however it is written', [sent('own', ' inv-1001 ')], {}, 'own'],
      ['the invoice, not the credit note sent with the same PDF', [sent('credit', 'K-9', { document_type: 'CreditNote' }), sent('own', 'INV-1001')], {}, 'own'],
      ['no credit note, even with its number', [sent('credit', 'INV-1001', { document_type: 'CreditNote' })], {}, null],
      ['no invoice below zero: that is a credit note', [sent('credit', 'INV-1001', { payable_amount: -1250 })], {}, null],
      ['the credit note, when it is one itself', [sent('invoice', 'K-9'), sent('own', 'K-9', { document_type: 'CreditNote' })], { supplier_invoice_number: 'K-9', is_credit_note: true }, 'own'],
      ['the one of its date, when the number was used again', [sent('later', 'INV-1001', { issue_date: '2027-10-01' }), sent('own', 'INV-1001')], {}, 'own'],
      ['the newest with its number, when no date agrees', [sent('newest', 'INV-1001'), sent('older', 'INV-1001')], { invoice_date: '2026-10-02' }, 'newest'],
      ['none, when the number was used again and no date agrees', [sent('later', 'INV-1001', { issue_date: '2027-10-01' }), sent('own', 'INV-1001')], { invoice_date: '2026-10-02' }, null],
      ['the one of its supplier, when another sent the same number', [sent('other', 'INV-1001', {}, OTHER_CARD), sent('own', 'INV-1001', {}, ITS_CARD)], {}, 'own', SELLER_ORG],
      ['the one of its supplier before one of nobody known', [sent('unknown', 'INV-1001'), sent('own', 'INV-1001', { issue_date: '2026-10-02' }, ITS_CARD)], {}, 'own'],
      ['one of the same supplier under another card', [sent('own', 'INV-1001', {}, SAME_NUMBER_CARD)], {}, 'own', SELLER_ORG],
      ['one whose card has no number to tell it by', [sent('own', 'INV-1001', {}, { id: 'bare-card', org_number: null })], {}, 'own'],
      ['one when its own supplier has no number to tell it by', [sent('own', 'INV-1001', {}, OTHER_CARD)], {}, 'own', null],
      ['no e-invoice of another supplier, even with its number and date', [sent('other', 'INV-1001', {}, OTHER_CARD)], {}, null, SELLER_ORG],
      ['none of a sender with another number, though the sender has no card', [sentFrom('other', 'INV-1001', '5500000099')], {}, null, SELLER_ORG],
      ['one sent from the number of its supplier, though the sender has no card', [sentFrom('own', 'INV-1001', SELLER_ORG)], {}, 'own', SELLER_ORG],
      ['a reading of the file itself, when no e-invoice is its own', [sent('other', 'B-2'), mailed('file'), mailed('older')], {}, 'file'],
      ['no e-invoice with another number', [sent('other', 'B-2')], {}, null],
      ['no Peppol item whose e-invoice nothing links to it', [putBack('unknown')], {}, null],
      ['no e-invoice, when it has no number itself', [sent('other', null)], { supplier_invoice_number: null }, null],
    ])('takes %s', async (_label, onFile, invoice, expected, supplierOrgNumber) => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: null })
      enqueue({ data: { id: DOC_ID, sha256_hash: HASH, extracted_data: null } })
      enqueue({ data: onFile })
      if (supplierOrgNumber !== undefined) enqueue({ data: { name: 'Exempel Leverantör AB', org_number: supplierOrgNumber } })
      await read(supabase, invoice)
      expect(findCalls('invoice_inbox_items', 'eq')).toContainEqual(['file.sha256_hash', HASH])
      expect(findCalls('invoice_inbox_items', 'eq').filter(([column]) => column === 'id')).toEqual(expected ? [['id', expected]] : [])
    })

    it('answers an item found on the file with its own document: the invoice can hold a copy of it', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: null })
      enqueue({ data: { id: DOC_ID, sha256_hash: HASH, extracted_data: null } })
      enqueue({ data: [sent(ITEM_ID, 'INV-1001')] })
      enqueue({ data: itemRow({ source: 'peppol', document_id: ORIGINAL_ID, extracted_data: null }) })
      enqueue({ data: { id: ORIGINAL_ID, sha256_hash: HASH, extracted_data: null } })
      enqueue({ data: { ubl_json: peppolGoodsInvoiceJson() } })
      const reading = await read(supabase)
      expect(reading).toMatchObject({ inbox_item_id: ITEM_ID, document_id: ORIGINAL_ID, fields: { purchase_order_reference: { value: 'PO-1042' } } })
      for (const table of ['invoice_inbox_items', 'document_attachments', 'peppol_inbound_documents']) {
        const reads = findCalls(table, 'select').length
        expect(findCalls(table, 'eq').filter(([column, value]) => column === 'company_id' && value === COMPANY)).toHaveLength(reads)
      }
    })

    it('is that of its document when no inbox item has the file', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: null })
      enqueue({ data: { id: DOC_ID, sha256_hash: HASH, mime_type: 'application/pdf', ...MODEL_READ } })
      enqueue({ data: [] })
      expect(await read(supabase)).toMatchObject({ inbox_item_id: null, document_id: DOC_ID, fields: { seller_name: { value: 'Kafé Exempel' } } })
    })

    it('is that of the document its own is a copy of', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: null })
      enqueue({ data: { id: DOC_ID, sha256_hash: HASH, extracted_data: null } })
      enqueue({ data: [] })
      enqueue({ data: { id: ORIGINAL_ID, sha256_hash: HASH, mime_type: 'application/pdf', ...MODEL_READ } })
      expect(await read(supabase)).toMatchObject({ document_id: ORIGINAL_ID, fields: { seller_name: { value: 'Kafé Exempel' } } })
      expect(findCalls('document_attachments', 'eq').slice(-2)).toEqual([
        ['company_id', COMPANY],
        ['sha256_hash', HASH],
      ])
      expect(findCalls('document_attachments', 'not')).toEqual([['extracted_data', 'is', null]])
    })

    it("is never what a person corrected on another invoice's item, which its document holds too", async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: null })
      enqueue({ data: { id: DOC_ID, sha256_hash: HASH, extracted_data: receiptExtraction(), extraction_model: 'skipped:opted_out' } })
      enqueue({ data: [sent('other', 'B-2')] })
      const reading = await read(supabase)
      expect(reading).toMatchObject({ inbox_item_id: null, document_id: null })
      expect(reading.fields).toEqual({})
    })

    it('is what a model read of the file, beside other invoices sent with it', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const corrected = receiptExtraction({ supplier: { ...receiptExtraction().supplier, name: 'En annan faktura' } })
      enqueue({ data: null })
      enqueue({
        data: {
          id: DOC_ID,
          sha256_hash: HASH,
          mime_type: 'application/pdf',
          extracted_data: corrected,
          extraction_model: MODEL_READ.extraction_model,
          extracted_at: null,
          model_reading: { ...MODEL_READ, extracted_at: null },
        },
      })
      enqueue({ data: [sent('other', 'B-2')] })
      expect(await read(supabase)).toMatchObject({ inbox_item_id: null, document_id: DOC_ID, fields: { seller_name: { value: 'Kafé Exempel', source: 'vision' } } })
    })
  })

  it('reads nothing past the item when it carries no document', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    const reading = await loadDocumentReading(asClient(supabase), COMPANY, { item: itemRow({ document_id: null }) }, peppolReader)
    expect(calls).toEqual([])
    expect(reading.document_id).toBeNull()
  })

  it('throws on a failed read instead of answering a partial reading', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(loadDocumentReading(asClient(supabase), COMPANY, { item: itemRow() }, peppolReader)).rejects.toThrow('document reading: document read failed: boom')
  })
})
