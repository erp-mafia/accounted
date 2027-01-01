/**
 * GET /api/pending-operations/[id]/invoice: the supplier invoice a waiting
 * proposal registers or attests. Only the active company's pending proposals;
 * never cached. What it answers is loadProposalInvoice's
 * (lib/pending-operations/__tests__/proposal-invoice.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
const loadMock = vi.fn()
vi.mock('@/lib/pending-operations/proposal-invoice', () => ({ loadProposalInvoice: (...args: unknown[]) => loadMock(...args) }))

import { GET } from '../route'

const OP_ID = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b'
const STAGED = { id: OP_ID, operation_type: 'approve_supplier_invoice', status: 'pending', params: { supplier_invoice_id: 'invoice-1' } }
const get = (id = OP_ID) => GET(createMockRequest(`/api/pending-operations/${id}/invoice`), createMockRouteParams({ id }))
const codeOf = async (res: Response) => (await parseJsonResponse<{ error: { code: string } }>(res)).body.error.code

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mockSupabase, error: null })
})

describe('GET /api/pending-operations/[id]/invoice', () => {
  it('returns 401 when not authenticated, and reads nothing', async () => {
    const { NextResponse } = await import('next/server')
    requireAuthMock.mockResolvedValue({ user: null, supabase: mockSupabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await get()).status).toBe(401)
    expect(mockSupabase.from).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that names no proposal, and for another company’s', async () => {
    const malformed = await get('nope')
    expect([malformed.status, await codeOf(malformed)]).toEqual([404, 'PENDING_OPERATION_NOT_FOUND'])
    enqueue({ data: null, error: null })
    expect((await get()).status).toBe(404)
    expect(findCalls('pending_operations', 'eq')).toEqual([['id', OP_ID], ['company_id', 'company-1']])
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('returns 409 for a proposal that no longer waits', async () => {
    enqueue({ data: { ...STAGED, status: 'committed' }, error: null })
    const res = await get()
    expect([res.status, await codeOf(res)]).toEqual([409, 'PENDING_OPERATION_NOT_PENDING'])
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('answers the invoice for the person who asks, never cached; null when the proposal is about none', async () => {
    enqueue({ data: STAGED, error: null })
    loadMock.mockResolvedValue({ kind: 'attests', invoice: { supplier_invoice_id: 'invoice-1' } })
    const res = await get()
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await parseJsonResponse(res)).toEqual({ status: 200, body: { data: { kind: 'attests', invoice: { supplier_invoice_id: 'invoice-1' } } } })
    expect(loadMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), STAGED)

    enqueue({ data: { ...STAGED, operation_type: 'create_customer' }, error: null })
    loadMock.mockResolvedValue(null)
    expect((await parseJsonResponse(await get())).body).toEqual({ data: null })
  })
})
