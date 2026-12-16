import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: (...args: unknown[]) => requireWriteMock(...args) }))

vi.mock('@/lib/operations/affar-context-load', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/operations/affar-context-load')>()),
  loadAffarContext: vi.fn(),
}))
vi.mock('@/lib/modules/capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/capabilities')>()),
  loadCompanyCapabilities: vi.fn(),
  capabilitySurface: vi.fn(),
}))

import { loadAffarContext } from '@/lib/operations/affar-context-load'
import { capabilitySurface, loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { completeAffarContext, type AffarContext } from '@/lib/operations/affar-context'
import { GET } from '../route'

const ITEM = '6f1c2a40-0000-4000-8000-0000000000a1'
const TX = '6f1c2a40-0000-4000-8000-0000000000b1'

/** What a signed-in member reads: every part but the refusals. */
const MEMBER_READS = {
  inbox: true,
  company: true,
  periods: true,
  expenseClaims: true,
  payroll: true,
  facts: true,
  questions: true,
  supplierInvoices: true,
  customerInvoices: true,
  refusals: false,
}

function bundle(): AffarContext {
  return completeAffarContext({
    anchor: { inbox_item_id: ITEM },
    date: '2026-11-03',
    counterparty: 'Nordisk Kontorsservice AB',
    transaction_id: null,
    inbox_item_ids: [ITEM],
    evidence: { status: 'ok', bank_row: null, documents: [] },
    company: { status: 'unavailable' },
    period: { status: 'ok', fiscal_year: null, verdict: null },
    how_you_book: { status: 'ok', as_last_time: { account: '5410', vat_treatment: null, seen_count: 6 }, earlier: [] },
    saved_facts: { status: 'ok', saved_account: null, facts: [{ fact_id: 'f-1', content: 'Kontorsmaterial till kontoret i Malmö.' }] },
    why: { status: 'ok', questions: [] },
    state: { status: 'unavailable' },
    left_out: [],
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'a@b.se' }, supabase: mockSupabase, error: null })
  vi.mocked(loadAffarContext).mockResolvedValue(bundle())
  vi.mocked(loadCompanyCapabilities).mockResolvedValue(null)
  vi.mocked(capabilitySurface).mockReturnValue({ hidden: [], notForLegalForm: [] })
})

const get = (query: string) => GET(createMockRequest(`/api/inkorg/context${query}`), createMockRouteParams({}))

describe('GET /api/inkorg/context', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: mockSupabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await get(`?inbox_item_id=${ITEM}`)).status).toBe(401)
    expect(loadAffarContext).not.toHaveBeenCalled()
  })

  it('returns 400 without exactly one id, or with one that is not a uuid', async () => {
    expect((await get('')).status).toBe(400)
    expect((await get(`?inbox_item_id=${ITEM}&transaction_id=${TX}`)).status).toBe(400)
    expect((await get('?inbox_item_id=not-a-uuid')).status).toBe(400)
    expect(loadAffarContext).not.toHaveBeenCalled()
  })

  it("answers the bundle of the active company's item, every part but the refusals, a read any member may make", async () => {
    const { status, body } = await parseJsonResponse<{ data: AffarContext }>(await get(`?inbox_item_id=${ITEM}`))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({
      anchor: { inbox_item_id: ITEM },
      how_you_book: { status: 'ok', as_last_time: { account: '5410', seen_count: 6 } },
      saved_facts: { status: 'ok', facts: [{ content: 'Kontorsmaterial till kontoret i Malmö.' }] },
    })
    // The structured bundle, never the text written for a model.
    expect(body.data).not.toHaveProperty('text')
    expect(loadAffarContext).toHaveBeenCalledWith(mockSupabase, 'company-1', { inboxItemId: ITEM }, { readable: MEMBER_READS })
    expect(requireWriteMock).not.toHaveBeenCalled()
  })

  it("reads a purchase under Saknar underlag by its bank row", async () => {
    expect((await get(`?transaction_id=${TX}`)).status).toBe(200)
    expect(loadAffarContext).toHaveBeenCalledWith(mockSupabase, 'company-1', { transactionId: TX }, { readable: MEMBER_READS })
  })

  it("returns 404 for another company's item or bank row (the loader reads only the active company's)", async () => {
    vi.mocked(loadAffarContext).mockResolvedValue(null)
    const item = await parseJsonResponse<{ error: { code: string } }>(await get(`?inbox_item_id=${ITEM}`))
    expect(item.status).toBe(404)
    expect(item.body.error.code).toBe('INBOX_ITEM_NOT_FOUND')
    const row = await parseJsonResponse<{ error: { code: string } }>(await get(`?transaction_id=${TX}`))
    expect(row.status).toBe(404)
    expect(row.body.error.code).toBe('NOT_FOUND')
    expect(loadAffarContext).toHaveBeenCalledWith(mockSupabase, 'company-1', { inboxItemId: ITEM }, expect.anything())
  })

  it("refuses an inbox item with PACKAGE_OFF while the company's package leaves the inbox out, and reads a bank row without the inbox's parts", async () => {
    vi.mocked(loadCompanyCapabilities).mockResolvedValue({} as never)
    vi.mocked(capabilitySurface).mockReturnValue({ hidden: ['inbox'], notForLegalForm: [] })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await get(`?inbox_item_id=${ITEM}`))
    expect(status).toBe(409)
    expect(body.error.code).toBe('PACKAGE_OFF')
    expect(loadAffarContext).not.toHaveBeenCalled()

    expect((await get(`?transaction_id=${TX}`)).status).toBe(200)
    expect(loadAffarContext).toHaveBeenCalledWith(mockSupabase, 'company-1', { transactionId: TX }, { readable: { ...MEMBER_READS, inbox: false } })
  })

  it('answers the failure in the error envelope when the item itself could not be read', async () => {
    vi.mocked(loadAffarContext).mockRejectedValue(new Error('inbox item read failed: boom'))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await get(`?inbox_item_id=${ITEM}`))
    expect(status).toBe(500)
    expect(body.error.code).toBeTruthy()
  })
})
