import { describe, it, expect, vi, beforeEach } from 'vitest'
import { parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))

import { GET } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { getActiveCompanyId } from '@/lib/company/context'

const call = () => GET(new Request('http://localhost/api/arkiv/review'), {} as never)

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  process.env.ARKIV_BRAIN_COMPANY_IDS = 'company-1'
  ;(requireAuth as ReturnType<typeof vi.fn>).mockResolvedValue({ user: { id: 'user-1', email: 't@t.se' }, supabase: mockSupabase })
  ;(getActiveCompanyId as ReturnType<typeof vi.fn>).mockResolvedValue('company-1')
})

describe('GET /api/arkiv/review', () => {
  it('is not there where neither the brain nor the Dokument section is on', async () => {
    process.env.ARKIV_BRAIN_COMPANY_IDS = ''
    process.env.ARKIV_COMPANY_IDS = ''
    expect((await parseJsonResponse(await call())).status).toBe(404)
  })

  it('asks the document questions wherever Dokument is open, without field questions, and never about a booked document', async () => {
    process.env.ARKIV_BRAIN_COMPANY_IDS = ''
    process.env.ARKIV_COMPANY_IDS = 'company-1'
    enqueue({ data: [], error: null }) // held
    enqueue({ data: [{ document_id: 'u1', doc_type: 'other', confidence: 0.5, relevance: 'relevant', relevance_reason: null, addressed_to: null, summary: null, suggested_type: 'intyg' }], error: null })
    enqueue({ data: [{ id: 'u1', file_name: 'intyg.pdf', created_at: '2026-09-13T10:00:00Z', page_count: 1, doc_type: 'other' }], error: null })
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    expect((body as { data: { unclassified: unknown[]; fields: unknown[] } }).data).toMatchObject({ unclassified: [{ document_id: 'u1' }], fields: [] })
    expect(findCalls('document_attachments', 'is')).toEqual(expect.arrayContaining([['journal_entry_id', null], ['journal_entry_line_id', null]]))
    delete process.env.ARKIV_COMPANY_IDS
  })

  // The receipt of an expense an employee sent in is decided under Utlägg while its report is open
  // (lib/documents/expense-report-hold.ts): typing it here would file it in Underlag for a second booking.
  it('asks nothing about the receipt an open employee expense report holds', async () => {
    process.env.ARKIV_BRAIN_COMPANY_IDS = ''
    process.env.ARKIV_COMPANY_IDS = 'company-1'
    enqueue({ data: [{ id: 'h1', file_name: 'kvitto-1.jpg', created_at: '2026-09-14T10:00:00Z', page_count: 1, doc_type: 'other' }], error: null })
    enqueue({
      data: [
        { document_id: 'u1', doc_type: 'other', confidence: 0.5, relevance: 'relevant', relevance_reason: null, addressed_to: null, summary: null, suggested_type: 'kvitto' },
        { document_id: 'u2', doc_type: 'other', confidence: 0.5, relevance: 'relevant', relevance_reason: null, addressed_to: null, summary: null, suggested_type: 'intyg' },
      ],
      error: null,
    })
    enqueue({
      data: [
        { id: 'u1', file_name: 'kvitto-2.jpg', created_at: '2026-09-13T10:00:00Z', page_count: 1, doc_type: 'other' },
        { id: 'u2', file_name: 'intyg.pdf', created_at: '2026-09-13T10:00:00Z', page_count: 1, doc_type: 'other' },
      ],
      error: null,
    })
    enqueue({ data: [{ document_id: 'h1' }, { document_id: 'u1' }], error: null }) // the open reports' receipts
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    const data = (body as { data: { held: Array<{ document_id: string }>; unclassified: Array<{ document_id: string }> } }).data
    expect(data.held).toEqual([])
    expect(data.unclassified.map((row) => row.document_id)).toEqual(['u2'])
    expect(findCalls('employee_expense_reports', 'in')).toEqual([['status', ['pending', 'approving']]])
    delete process.env.ARKIV_COMPANY_IDS
  })

  it('reads no expense reports while the queues are empty', async () => {
    process.env.ARKIV_BRAIN_COMPANY_IDS = ''
    process.env.ARKIV_COMPANY_IDS = 'company-1'
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    expect((await parseJsonResponse(await call())).status).toBe(200)
    expect(findCalls('employee_expense_reports', 'select')).toEqual([])
    delete process.env.ARKIV_COMPANY_IDS
  })

  it('returns the held documents with their reason and the admitted ones the model could not type', async () => {
    // held documents
    enqueue({ data: [{ id: 'h1', file_name: 'semester.jpg', created_at: '2026-09-14T10:00:00Z', page_count: 1, doc_type: 'other' }], error: null })
    // uncertain current model classifications (held one + one admitted 'other')
    enqueue({
      data: [
        { document_id: 'h1', doc_type: 'other', confidence: 0.4, relevance: 'ask', relevance_reason: 'Ingen koppling till bolaget.', addressed_to: null, summary: 'Ett foto.', suggested_type: 'foto' },
        { document_id: 'u1', doc_type: 'other', confidence: 0.5, relevance: 'relevant', relevance_reason: 'Rör bolaget.', addressed_to: 'Exempelbolaget AB', summary: 'Något om bolaget.', suggested_type: 'intyg' },
      ],
      error: null,
    })
    // the admitted documents behind the uncertain ids
    enqueue({ data: [{ id: 'u1', file_name: 'intyg.pdf', created_at: '2026-09-13T10:00:00Z', page_count: 2, doc_type: 'other' }], error: null })
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    const data = (body as { data: { held: Array<Record<string, unknown>>; unclassified: Array<Record<string, unknown>> } }).data
    expect(data.held).toHaveLength(1)
    expect(data.held[0]).toMatchObject({ document_id: 'h1', title: 'semester', relevance: 'ask', relevance_reason: 'Ingen koppling till bolaget.' })
    expect(data.unclassified).toHaveLength(1)
    expect(data.unclassified[0]).toMatchObject({ document_id: 'u1', suggested_type: 'intyg' })
  })

  it('returns the fields to confirm with the readings to choose between and the check that failed', async () => {
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    enqueue({
      data: [
        {
          document_id: 'f1',
          schema_type: 'agreement.rental',
          review_fields: ['monthly_rent', 'ends_on'],
          payload: {
            monthly_rent: { value: 12500, normalized: 12500, page: 2, quote: 'Hyran', bbox: null, confidence: 0.5, method: 'single_reading', readings: [{ value: 12500, page: 2, quote: 'Hyran' }, { value: 15000, page: 2, quote: 'moms' }] },
            landlord_name: { value: 'Kvarnen AB', normalized: 'Kvarnen AB', page: 1, quote: null, bbox: null, confidence: 1, method: 'consensus', readings: [] },
          },
          validation: [{ check: 'date_order', field: 'ends_on' }],
        },
      ],
      error: null,
    })
    enqueue({ data: [{ id: 'f1', file_name: 'IMG_7485.jpg', created_at: '2026-09-15T10:00:00Z', page_count: 4, doc_type: 'agreement.rental' }], error: null })
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    const data = (body as { data: { fields: Array<Record<string, unknown>> } }).data
    expect(data.fields).toEqual([
      {
        document_id: 'f1',
        file_name: 'IMG_7485.jpg',
        title: 'Hyresavtal Kvarnen AB',
        created_at: '2026-09-15T10:00:00Z',
        page_count: 4,
        doc_type: 'agreement.rental',
        schema_type: 'agreement.rental',
        review_fields: ['monthly_rent', 'ends_on'],
        questions: [
          { field: 'monthly_rent', check: null, readings: [{ value: 12500, page: 2, quote: 'Hyran' }, { value: 15000, page: 2, quote: 'moms' }] },
          { field: 'ends_on', check: 'date_order', readings: [] },
        ],
      },
    ])
  })
})
