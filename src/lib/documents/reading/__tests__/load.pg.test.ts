/**
 * The reading of a supplier invoice and of an inbox item, as the queries of
 * ../load.ts find it in the real tables: two e-invoices on one file, a copy of
 * a document, and an e-invoice that joined the item of a mailed PDF. Which one
 * is taken in each other case is held in load.test.ts.
 */
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseUblJsonDocument } from '@/lib/invoices/peppol-inbound-ubl'
import { peppolReader } from '@/lib/invoices/peppol-reading'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { seedCompany } from '@/tests/pg/fixtures'
import { createPgRest } from '@/tests/pg/postgrest-over-pg'
import { getPool } from '@/tests/pg/setup'
import { loadDocumentReading, type ReadingTarget } from '../load'
import { peppolCreditNoteJson, peppolGoodsInvoiceJson, peppolInvoiceJson } from './fixtures'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

const rest = createPgRest({ role: 'service_role' })
const supabase = createServiceRoleClient('http://pg-real.invalid', 'pg-real-key', {
  global: { fetch: rest.fetch },
  realtime: { transport: UnusedRealtimeTransport as never },
})

let company: { userId: string; companyId: string }
beforeEach(async () => {
  company = await seedCompany()
})
afterEach(() => {
  expect(rest.unsupported.splice(0)).toEqual([])
})

const hashOf = (file: string) => createHash('sha256').update(file).digest('hex')

async function document(file: string, of = company): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type, upload_source)
     VALUES ($1, $2, $3, $4, 'faktura.pdf', $5, 'application/pdf', 'e_invoice')`,
    [id, of.companyId, of.userId, `${of.companyId}/${id}.pdf`, hashOf(file)],
  )
  return id
}

/** An inbox item on a document, with the e-invoice filed under it. */
async function received(documentId: string, json: Record<string, unknown>, source: 'peppol' | 'email' = 'peppol', of = company): Promise<string> {
  const itemId = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items (id, company_id, user_id, document_id, status, source) VALUES ($1, $2, $3, $4, 'received', $5)`,
    [itemId, of.companyId, of.userId, documentId, source],
  )
  const parsed = parseUblJsonDocument(json)!
  await getPool().query(
    `INSERT INTO public.peppol_inbound_documents
       (provider, provider_document_id, document_type, document_id, issue_date, payable_amount, company_id, status, ubl_json, inbox_item_id)
     VALUES ('qvalia', $1, $2, $3, $4, $5, $6, 'routed', $7, $8)`,
    [randomUUID(), parsed.documentType, parsed.documentId, parsed.issueDate, 1250, of.companyId, JSON.stringify(json), itemId],
  )
  return itemId
}

const read = (target: ReadingTarget) => loadDocumentReading(supabase, company.companyId, target, peppolReader, { joinedEInvoice: true })

/** An invoice registered with a document and without an inbox item. */
const invoice = (documentId: string, number: string, isCreditNote = false) =>
  read({
    supplierInvoice: { id: randomUUID(), document_id: documentId, supplier_invoice_number: number, invoice_date: '2026-10-01', is_credit_note: isCreditNote },
  })

describe('the reading of a supplier invoice registered from its document', () => {
  it('is its own, though another invoice and a credit note were sent with the same file', async () => {
    const shared = await document('terms sheet')
    const goods = await received(shared, peppolGoodsInvoiceJson())
    const credit = await received(shared, peppolCreditNoteJson())
    const other = peppolInvoiceJson()
    other.Invoice[0]['cbc:ID'] = [{ _: 'INV-1002' }]
    const hours = await received(shared, other)

    const own = await invoice(shared, 'INV-1001')
    expect(own.inbox_item_id).toBe(goods)
    expect(own.fields.purchase_order_reference?.value).toBe('PO-1042')
    expect(own.fields.invoice_lines?.value?.map((line) => line.item_sellers_identifier)).toEqual(['SKR-40', null, null])

    const second = await invoice(shared, 'INV-1002')
    expect(second).toMatchObject({ inbox_item_id: hours, fields: { invoice_lines: { value: [{ item_name: 'Konsulttimme' }] } } })
    expect(second.fields.purchase_order_reference).toBeUndefined()
    expect(await invoice(shared, 'CN-77', true)).toMatchObject({ inbox_item_id: credit, fields: { invoice_number: { value: 'CN-77' } } })
    // Registered on the same file by hand: none of the three is it.
    const none = await invoice(shared, 'INV-1003')
    expect(none).toMatchObject({ inbox_item_id: null, document_id: null })
    expect(none.fields).toEqual({})
  })

  it('is found through the original when the invoice holds a copy, and only within the company', async () => {
    const original = await document('the invoice')
    const item = await received(original, peppolGoodsInvoiceJson())
    const elsewhere = await seedCompany()
    await received(await document('the invoice', elsewhere), peppolGoodsInvoiceJson('PO-9999'), 'peppol', elsewhere)

    const reading = await invoice(await document('the invoice'), 'INV-1001')
    expect(reading).toMatchObject({ inbox_item_id: item, document_id: original, fields: { purchase_order_reference: { value: 'PO-1042' } } })
  })
})

describe('the reading of an inbox item', () => {
  it('is the e-invoice that joined it after the PDF was mailed', async () => {
    const mailed = await document('the invoice')
    const itemId = await received(mailed, peppolGoodsInvoiceJson(), 'email')
    const expected = { inbox_item_id: itemId, fields: { purchase_order_reference: { value: 'PO-1042', source: 'xml', evidence: 'exakt' } } }
    expect(await read({ item: { id: itemId, document_id: mailed, source: 'email' } })).toMatchObject(expected)
    expect(await invoice(mailed, 'INV-1001')).toMatchObject(expected)
  })
})
