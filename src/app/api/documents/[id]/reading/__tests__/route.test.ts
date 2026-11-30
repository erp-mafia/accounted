import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'
import type { DocumentReading } from '@/lib/documents/reading/types'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))
vi.mock('@/lib/documents/reading/load', () => ({ loadDocumentReading: vi.fn() }))

import { GET } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { getActiveCompanyId } from '@/lib/company/context'
import { loadDocumentReading } from '@/lib/documents/reading/load'

const DOC = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const call = (id: string = DOC) =>
  GET(new Request(`http://localhost/api/documents/${id}/reading`), { params: Promise.resolve({ id }) } as never)

function reading(fields: DocumentReading['fields']): DocumentReading {
  return { document_id: DOC, inbox_item_id: null, fields, door: { intake_source: null, sender: null, received_at: null }, notes: [] }
}

const receipt = reading({
  document_type: { value: 'receipt', source: 'vision', evidence: 'trolig' },
  amount_due_for_payment: { value: 1250, source: 'vision', evidence: 'trolig' },
  vat_breakdown: {
    value: [
      { vat_category_rate: 25, vat_category_taxable_amount: 800, vat_category_tax_amount: 200 },
      { vat_category_rate: 12, vat_category_taxable_amount: 446.43, vat_category_tax_amount: 53.57 },
    ],
    source: 'vision',
    evidence: 'trolig',
  },
  invoice_issue_date: { value: '2026-03-02', source: 'vision', evidence: 'trolig' },
  invoice_currency_code: { value: 'sek', source: 'vision', evidence: 'trolig' },
})

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  ;(requireAuth as ReturnType<typeof vi.fn>).mockResolvedValue({ user: { id: 'user-1', email: 't@t.se' }, supabase: mockSupabase })
  ;(getActiveCompanyId as ReturnType<typeof vi.fn>).mockResolvedValue('company-1')
  ;(loadDocumentReading as ReturnType<typeof vi.fn>).mockResolvedValue(receipt)
})

describe('GET /api/documents/[id]/reading', () => {
  it('returns 401 without a session, before any read', async () => {
    ;(requireAuth as ReturnType<typeof vi.fn>).mockResolvedValue({
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await call()
    expect(res.status).toBe(401)
    expect(loadDocumentReading).not.toHaveBeenCalled()
  })

  it('answers the document not-found for an id that is not a document id, before any read', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await call('not-a-uuid'))
    expect(status).toBe(404)
    expect(body.error.code).toBe('DOC_NOT_FOUND')
    expect(findCalls('document_attachments', 'eq')).toEqual([])
    expect(loadDocumentReading).not.toHaveBeenCalled()
  })

  it('returns 404 for a document that is not the active company\'s', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await call())
    expect(status).toBe(404)
    expect(body.error.code).toBe('DOC_NOT_FOUND')
    expect(findCalls('document_attachments', 'eq')).toEqual([['id', DOC], ['company_id', 'company-1']])
    expect(loadDocumentReading).not.toHaveBeenCalled()
  })

  it('returns the figures the checks compare, read for the active company', async () => {
    enqueue({ data: { id: DOC } })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await call())
    expect(status).toBe(200)
    expect(body.data).toEqual({
      total: 1250,
      vat: 253.57,
      date: '2026-03-02',
      currency: 'SEK',
      // A receipt: five days before its date to ten after.
      paymentWindow: { start: '2026-02-25', end: '2026-03-12' },
    })
    expect(loadDocumentReading).toHaveBeenCalledWith(mockSupabase, 'company-1', { documentId: DOC })
  })

  it('answers empty figures for a document nothing has read', async () => {
    enqueue({ data: { id: DOC } })
    ;(loadDocumentReading as ReturnType<typeof vi.fn>).mockResolvedValue(reading({}))
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await call())
    expect(status).toBe(200)
    expect(body.data).toEqual({ total: null, vat: null, date: null, currency: null, paymentWindow: null })
  })

  it('returns 500 when the document read fails', async () => {
    enqueue({ data: null, error: { message: 'boom', code: 'XX000' } })
    const res = await call()
    expect(res.status).toBe(500)
    expect(loadDocumentReading).not.toHaveBeenCalled()
  })
})
