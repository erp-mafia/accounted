import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, calls, findCall } = createQueuedMockSupabase()

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn(() => ({ tag: 'service' })) }))

import { GET } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { getActiveCompanyId } from '@/lib/company/context'
import type { EInvoiceView } from '@/lib/invoices/e-invoice-view'

const DOC = '11111111-1111-4111-8111-111111111111'
const call = (id = DOC) => GET(new Request(`http://localhost/api/documents/${id}/e-invoice`), { params: Promise.resolve({ id }) } as never)

const t = (value: string) => [{ _: value }]
/** The xml2js shape the Access Point hands over: prefixed keys, every element an array, text under `_`. */
const UBL = {
  Invoice: [
    {
      'cbc:ID': t('F-1001'),
      'cbc:IssueDate': t('2026-11-02'),
      'cbc:DueDate': t('2026-12-02'),
      'cbc:DocumentCurrencyCode': t('SEK'),
      'cbc:BuyerReference': t('Ref 7'),
      'cac:AccountingSupplierParty': [{ 'cac:Party': [{ 'cac:PartyLegalEntity': [{ 'cbc:RegistrationName': t('Leverantören AB') }] }] }],
      'cac:AccountingCustomerParty': [{ 'cac:Party': [{ 'cac:PartyLegalEntity': [{ 'cbc:RegistrationName': t('Köparen AB') }] }] }],
      'cac:TaxTotal': [{
        'cbc:TaxAmount': t('25.00'),
        'cac:TaxSubtotal': [{
          'cbc:TaxableAmount': t('100.00'),
          'cbc:TaxAmount': t('25.00'),
          'cac:TaxCategory': [{ 'cbc:ID': t('S'), 'cbc:Percent': t('25') }],
        }],
      }],
      'cac:LegalMonetaryTotal': [{
        'cbc:LineExtensionAmount': t('100.00'),
        'cbc:TaxExclusiveAmount': t('100.00'),
        'cbc:TaxInclusiveAmount': t('125.00'),
        'cbc:PayableAmount': t('125.00'),
      }],
      'cac:InvoiceLine': [{
        'cbc:ID': t('1'),
        'cbc:InvoicedQuantity': [{ _: '2', $: { unitCode: 'HUR' } }],
        'cbc:LineExtensionAmount': t('100.00'),
        'cac:Item': [{ 'cbc:Name': t('Konsulttimme'), 'cac:ClassifiedTaxCategory': [{ 'cbc:ID': t('S'), 'cbc:Percent': t('25') }] }],
        'cac:Price': [{ 'cbc:PriceAmount': t('50.00') }],
      }],
      'cac:AdditionalDocumentReference': [{
        'cbc:ID': t('bilaga'),
        'cac:Attachment': [{ 'cbc:EmbeddedDocumentBinaryObject': [{ _: 'JVBERi0x', $: { mimeCode: 'application/pdf', filename: 'faktura.pdf' } }] }],
      }],
    },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  ;(requireAuth as ReturnType<typeof vi.fn>).mockResolvedValue({ user: { id: 'user-1', email: 't@t.se' }, supabase: mockSupabase })
  ;(getActiveCompanyId as ReturnType<typeof vi.fn>).mockResolvedValue('company-1')
})

describe('GET /api/documents/[id]/e-invoice', () => {
  it('is 401 without a session, before any query', async () => {
    ;(requireAuth as ReturnType<typeof vi.fn>).mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await call()).status).toBe(401)
    expect(calls).toEqual([])
  })

  it('is 404 for an id that is not a uuid, before any query', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await call('new'))
    expect(status).toBe(404)
    expect(body.error.code).toBe('DOC_NOT_FOUND')
    expect(calls).toEqual([])
  })

  it('is 404 when the document is no received e-invoice of the company', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await call())
    expect(status).toBe(404)
    expect(body.error.code).toBe('DOC_NOT_FOUND')
  })

  it('is 404 when the stored message holds no UBL document', async () => {
    enqueue({ data: { ubl_json: {} } })
    expect((await call()).status).toBe(404)
  })

  it('returns the parsed invoice for the XML document, company-scoped, without attachment bytes', async () => {
    enqueue({ data: { ubl_json: UBL } })
    const { status, body } = await parseJsonResponse<{ data: EInvoiceView }>(await call())

    expect(status).toBe(200)
    expect(findCall('peppol_inbound_documents', 'select')).toEqual(['ubl_json'])
    const eqs = calls.filter((c) => c.table === 'peppol_inbound_documents' && c.method === 'eq').map((c) => c.args)
    expect(eqs).toEqual(expect.arrayContaining([['company_id', 'company-1'], ['xml_document_id', DOC]]))

    const view = body.data
    expect(view).toMatchObject({
      documentType: 'Invoice',
      documentId: 'F-1001',
      issueDate: '2026-11-02',
      dueDate: '2026-12-02',
      currency: 'SEK',
      buyerReference: 'Ref 7',
      supplier: { name: 'Leverantören AB' },
      customer: { name: 'Köparen AB' },
      totals: { taxExclusive: 100, taxInclusive: 125, payable: 125 },
      taxSubtotals: [{ taxableAmount: 100, taxAmount: 25, categoryId: 'S', percent: 25 }],
    })
    expect(view.lines).toEqual([expect.objectContaining({ name: 'Konsulttimme', quantity: 2, unitCode: 'HUR', unit: 'tim', priceAmount: 50, lineExtensionAmount: 100 })])
    expect(view.attachments).toEqual([{ filename: 'faktura.pdf', description: null }])
    expect(JSON.stringify(view)).not.toContain('JVBERi0x')
    expect(view).not.toHaveProperty('warnings')
  })

  it('answers 500 when the read fails', async () => {
    enqueue({ error: { message: 'boom', code: 'XX000' } })
    expect((await call()).status).toBe(500)
  })
})
