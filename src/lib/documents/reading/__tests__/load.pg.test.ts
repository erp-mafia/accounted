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

interface InboxItem {
  source?: 'peppol' | 'email'
  supplierId?: string
  /** The supplier invoice registered from it. */
  became?: string
  /** The XML it carries (channel_context.peppol_xml_document_id). */
  xmlDocumentId?: string
  /** The organisationsnummer it was sent from (channel_context.peppol_sender_endpoint). */
  sender?: string
}

async function inboxItem(documentId: string, { source = 'peppol', supplierId, became, xmlDocumentId, sender }: InboxItem = {}, of = company): Promise<string> {
  const id = randomUUID()
  const context = { ...(xmlDocumentId && { peppol_xml_document_id: xmlDocumentId }), ...(sender && { peppol_sender_endpoint: `0007:${sender}` }) }
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items
       (id, company_id, user_id, document_id, status, source, matched_supplier_id, created_supplier_invoice_id, channel_context)
     VALUES ($1, $2, $3, $4, 'received', $5, $6, $7, $8)`,
    [id, of.companyId, of.userId, documentId, source, supplierId, became, JSON.stringify(context)],
  )
  return id
}

async function eInvoice(json: Record<string, unknown>, itemId: string | null, xmlDocumentId: string | null = null, of = company): Promise<void> {
  const parsed = parseUblJsonDocument(json)!
  await getPool().query(
    `INSERT INTO public.peppol_inbound_documents
       (provider, provider_document_id, document_type, document_id, issue_date, payable_amount, company_id, status, ubl_json, inbox_item_id, xml_document_id)
     VALUES ('qvalia', $1, $2, $3, $4, $5, $6, 'routed', $7, $8, $9)`,
    [randomUUID(), parsed.documentType, parsed.documentId, parsed.issueDate, 1250, of.companyId, JSON.stringify(json), itemId, xmlDocumentId],
  )
}

/** An inbox item on a document, with the e-invoice filed under it. */
async function received(documentId: string, json: Record<string, unknown>, item: InboxItem = {}, of = company): Promise<string> {
  const itemId = await inboxItem(documentId, item, of)
  await eInvoice(json, itemId, item.xmlDocumentId, of)
  return itemId
}

async function supplier(orgNumber: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.suppliers (id, user_id, company_id, name, org_number) VALUES ($1, $2, $3, $4, $5)`, [
    id,
    company.userId,
    company.companyId,
    `Leverantör ${orgNumber}`,
    orgNumber,
  ])
  return id
}

/** A registered invoice, which an inbox item can have become. */
async function registered(supplierId: string, number: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, subtotal, vat_amount, total)
     VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, $5, '2026-10-01', '2026-10-31', 1000, 250, 1250)`,
    [id, company.userId, company.companyId, supplierId, number],
  )
  return id
}

/** peppolGoodsInvoiceJson with another number or date. */
function goods(orderNumber: string, { number, date }: { number?: string; date?: string } = {}) {
  const json = peppolGoodsInvoiceJson(orderNumber)
  if (number) json.Invoice[0]['cbc:ID'] = [{ _: number }]
  if (date) json.Invoice[0]['cbc:IssueDate'] = [{ _: date }]
  return json
}

const read = (target: ReadingTarget) => loadDocumentReading(supabase, company.companyId, target, peppolReader, { joinedEInvoice: true })

/** An invoice with a document; without an id, one no inbox item became. */
const invoice = (documentId: string, number: string, more: { id?: string; supplierId?: string; date?: string; isCreditNote?: boolean } = {}) =>
  read({
    supplierInvoice: {
      id: more.id ?? randomUUID(),
      supplier_id: more.supplierId ?? null,
      document_id: documentId,
      supplier_invoice_number: number,
      invoice_date: more.date ?? '2026-10-01',
      is_credit_note: more.isCreditNote ?? false,
    },
  })

describe('the reading of a supplier invoice registered from its document', () => {
  it('is its own, though another invoice and a credit note were sent with the same file', async () => {
    const shared = await document('terms sheet')
    const first = await received(shared, peppolGoodsInvoiceJson())
    const credit = await received(shared, peppolCreditNoteJson())
    const other = peppolInvoiceJson()
    other.Invoice[0]['cbc:ID'] = [{ _: 'INV-1002' }]
    const hours = await received(shared, other)

    const own = await invoice(shared, 'INV-1001')
    expect(own.inbox_item_id).toBe(first)
    expect(own.fields.purchase_order_reference?.value).toBe('PO-1042')
    expect(own.fields.invoice_lines?.value?.map((line) => line.item_sellers_identifier)).toEqual(['SKR-40', null, null])

    const second = await invoice(shared, 'INV-1002')
    expect(second).toMatchObject({ inbox_item_id: hours, fields: { invoice_lines: { value: [{ item_name: 'Konsulttimme' }] } } })
    expect(second.fields.purchase_order_reference).toBeUndefined()
    expect(await invoice(shared, 'CN-77', { isCreditNote: true })).toMatchObject({ inbox_item_id: credit, fields: { invoice_number: { value: 'CN-77' } } })
    // Registered on the same file by hand: none of the three is it.
    const none = await invoice(shared, 'INV-1003')
    expect(none).toMatchObject({ inbox_item_id: null, document_id: null })
    expect(none.fields).toEqual({})
  })

  it('is found through the original when the invoice holds a copy, and only within the company', async () => {
    const original = await document('the invoice')
    const item = await received(original, peppolGoodsInvoiceJson())
    const elsewhere = await seedCompany()
    await received(await document('the invoice', elsewhere), peppolGoodsInvoiceJson('PO-9999'), {}, elsewhere)

    const reading = await invoice(await document('the invoice'), 'INV-1001')
    expect(reading).toMatchObject({ inbox_item_id: item, document_id: original, fields: { purchase_order_reference: { value: 'PO-1042' } } })
  })

  it("is its supplier's, also under another card of that supplier, when two send the same number with the same file", async () => {
    const shared = await document('terms sheet')
    const [one, other, oneAgain] = [await supplier('5500000001'), await supplier('5500000099'), await supplier('550000-0001')]
    await received(shared, goods('PO-ETT'), { supplierId: one })
    await received(shared, goods('PO-TVA'), { supplierId: other })
    const orderOf = async (supplierId: string) => (await invoice(shared, 'INV-1001', { supplierId })).fields.purchase_order_reference?.value
    expect(await orderOf(one)).toBe('PO-ETT')
    expect(await orderOf(other)).toBe('PO-TVA')
    expect(await orderOf(oneAgain)).toBe('PO-ETT')
    expect(await orderOf(await supplier('5500000050'))).toBeUndefined()
  })

  it('is never that of a sender with another number, also when the sender has no card', async () => {
    const shared = await document('terms sheet')
    await received(shared, goods('PO-TVA'), { sender: '5500000099' })
    const orderOf = async (orgNumber: string) => (await invoice(shared, 'INV-1001', { supplierId: await supplier(orgNumber) })).fields.purchase_order_reference?.value
    expect(await orderOf('5500000001')).toBeUndefined()
    expect(await orderOf('550000-0099')).toBe('PO-TVA')
  })

  it('is that of its date when the supplier used the number again, and none when no date agrees', async () => {
    const shared = await document('terms sheet')
    await received(shared, goods('PO-2025', { date: '2025-10-01' }))
    await received(shared, goods('PO-2026', { date: '2026-10-01' }))
    const orderOf = async (date: string) => (await invoice(shared, 'INV-1001', { date })).fields.purchase_order_reference?.value
    expect(await orderOf('2025-10-01')).toBe('PO-2025')
    expect(await orderOf('2026-10-01')).toBe('PO-2026')
    expect(await orderOf('2025-10-02')).toBeUndefined()
  })
})

describe('the reading of a supplier invoice registered from an inbox item', () => {
  it('is its own when the item it was given holds another invoice sent with the same file', async () => {
    const shared = await document('terms sheet')
    const id = await registered(await supplier('5500000001'), 'A-1')
    const own = await received(shared, goods('PO-A', { number: 'A-1' }))
    await received(shared, goods('PO-B', { number: 'B-2' }), { became: id })
    expect(await invoice(shared, 'A-1', { id })).toMatchObject({ inbox_item_id: own, fields: { purchase_order_reference: { value: 'PO-A' } } })
    // The number typed another way: nothing says which of the two it is.
    expect((await invoice(shared, 'Faktura A-1', { id })).fields).toEqual({})
  })

  it('is its own when the item was deleted and put back, and the number came again on the same file the year after', async () => {
    const [shared, xmlDocumentId] = [await document('terms sheet'), await document('the xml')]
    const id = await registered(await supplier('5500000001'), 'INV-1001')
    const own = await inboxItem(shared, { became: id, xmlDocumentId })
    await eInvoice(goods('PO-2026', { date: '2026-10-01' }), null, xmlDocumentId)
    await received(shared, goods('PO-2027', { date: '2027-10-01' }))
    expect(await invoice(shared, 'INV-1001', { id })).toMatchObject({ inbox_item_id: own, fields: { purchase_order_reference: { value: 'PO-2026' } } })
  })

  it('has the e-invoice that got an item of its own beside the mailed PDF', async () => {
    const mailed = await document('the invoice')
    const id = await registered(await supplier('5500000001'), 'INV-1001')
    const item = await inboxItem(mailed, { source: 'email', became: id })
    await received(mailed, peppolGoodsInvoiceJson())
    expect(await invoice(mailed, 'INV-1001', { id })).toMatchObject({
      inbox_item_id: item,
      fields: { purchase_order_reference: { value: 'PO-1042', source: 'xml', evidence: 'exakt' } },
    })
  })
})

describe('the reading of an inbox item', () => {
  it('is the e-invoice that joined it after the PDF was mailed', async () => {
    const mailed = await document('the invoice')
    const itemId = await received(mailed, peppolGoodsInvoiceJson(), { source: 'email' })
    const expected = { inbox_item_id: itemId, fields: { purchase_order_reference: { value: 'PO-1042', source: 'xml', evidence: 'exakt' } } }
    expect(await read({ item: { id: itemId, document_id: mailed, source: 'email' } })).toMatchObject(expected)
    expect(await invoice(mailed, 'INV-1001')).toMatchObject(expected)
  })

  it.each([
    ['the item was deleted and put back, which empties the link of the archive row', false, true],
    ['the XML was deleted, which the item still names', true, false],
  ])('is still that e-invoice when %s', async (_label, linkedToItem, xmlKept) => {
    const [mailed, xmlDocumentId] = [await document('the invoice'), await document('the xml')]
    const itemId = await inboxItem(mailed, { source: 'email', xmlDocumentId })
    await eInvoice(peppolGoodsInvoiceJson(), linkedToItem ? itemId : null, xmlDocumentId)
    if (!xmlKept) await getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [xmlDocumentId])
    const item = { id: itemId, document_id: mailed, source: 'email', channel_context: { peppol_xml_document_id: xmlDocumentId } }
    expect(await read({ item: item as never })).toMatchObject({ fields: { purchase_order_reference: { value: 'PO-1042' } } })
  })
})
