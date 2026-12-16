import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createRowsMockSupabase, parseJsonResponse } from '@/tests/helpers'
import type { DocumentPlaceView } from '../route'

const state = vi.hoisted(() => ({ supabase: null as unknown }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(state.supabase),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '../route'

const DOC = '11111111-1111-4111-8111-111111111111'
const OTHER_DOC = '22222222-2222-4222-8222-222222222222'

let mock: ReturnType<typeof createRowsMockSupabase>

function setup(rows: Record<string, Record<string, unknown>[]> = {}) {
  mock = createRowsMockSupabase({
    document_attachments: [
      { id: DOC, company_id: 'company-1', file_name: 'kvitto.pdf', created_at: '2026-11-12T10:00:00Z', journal_entry_id: null },
      // The same id under another company is never this company's document.
      { id: OTHER_DOC, company_id: 'company-2', file_name: 'theirs.pdf', created_at: '2026-11-12T10:00:00Z', journal_entry_id: null },
    ],
    invoice_inbox_items: [
      {
        id: 'item-1',
        company_id: 'company-1',
        document_id: DOC,
        resend_email_id: null,
        status: 'received',
        matched_transaction_id: null,
        created_supplier_invoice_id: null,
        created_journal_entry_id: 'je-1',
        routed_to_arkiv_at: null,
        created_at: '2026-11-12T10:00:00Z',
      },
    ],
    transactions: [],
    journal_entries: [{ id: 'je-1', company_id: 'company-1', voucher_series: 'A', voucher_number: 201, status: 'posted' }],
    ...rows,
  })
  mock.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
  state.supabase = mock.supabase
}

async function place(id: string) {
  const response = await GET(createMockRequest(`/api/documents/${id}/place`), { params: Promise.resolve({ id }) })
  return parseJsonResponse<{ data: DocumentPlaceView; error?: { code: string } }>(response)
}

describe('GET /api/documents/[id]/place', () => {
  const saved = process.env.ARKIV_COMPANY_IDS
  beforeEach(() => {
    vi.clearAllMocks()
    setup()
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.ARKIV_COMPANY_IDS
    else process.env.ARKIV_COMPANY_IDS = saved
  })

  it('returns 401 when not authenticated, and reads nothing', async () => {
    mock.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    const { status } = await place(DOC)
    expect(status).toBe(401)
    expect(mock.tables()).toEqual([])
  })

  it('returns 404 for an id that is not a uuid, and reads nothing', async () => {
    const { status, body } = await place('not-a-uuid')
    expect(status).toBe(404)
    expect(body.error?.code).toBe('DOC_NOT_FOUND')
    expect(mock.tables()).toEqual([])
  })

  it("returns 404 for another company's document", async () => {
    const { status, body } = await place(OTHER_DOC)
    expect(status).toBe(404)
    expect(body.error?.code).toBe('DOC_NOT_FOUND')
    expect(mock.findCalls('document_attachments', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('says where the document is now and when it came in: on the verifikat its item was booked on', async () => {
    const { status, body } = await place(DOC)
    expect(status).toBe(200)
    expect(body.data).toEqual({
      document_id: DOC,
      file_name: 'kvitto.pdf',
      created_at: '2026-11-12T10:00:00Z',
      place: { kind: 'voucher', voucher: 'A201', href: '/bookkeeping/je-1' },
    })
  })

  it('opens a document no item or verifikat holds in Dokument, where the company sees that section', async () => {
    process.env.ARKIV_COMPANY_IDS = 'company-1'
    setup({ invoice_inbox_items: [] })
    const { body } = await place(DOC)
    expect(body.data.place).toEqual({ kind: 'document', voucher: null, href: `/arkiv/dokument/${DOC}` })
  })
})
