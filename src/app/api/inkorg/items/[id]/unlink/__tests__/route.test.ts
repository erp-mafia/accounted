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

const undoMock = vi.fn()
vi.mock('@/lib/operations/inbox-sort', () => ({ undoSorterLink: (...args: unknown[]) => undoMock(...args) }))

import { POST } from '../route'

const ITEM_ID = '6f1c2a40-0000-4000-8000-0000000000b1'
const INVOICE_ID = '6f1c2a40-0000-4000-8000-0000000000b2'

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'a@b.se' }, supabase: mockSupabase, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
  undoMock.mockResolvedValue({ ok: true, data: { id: ITEM_ID, unlinked: true } })
})

const post = (body: unknown = { supplier_invoice_id: INVOICE_ID }, id = ITEM_ID) =>
  POST(createMockRequest(`/api/inkorg/items/${id}/unlink`, { method: 'POST', body }), createMockRouteParams({ id }))

describe('POST /api/inkorg/items/:id/unlink', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: mockSupabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await post()).status).toBe(401)
    expect(undoMock).not.toHaveBeenCalled()
  })

  it('refuses a viewer', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
    expect((await post()).status).toBe(403)
    expect(undoMock).not.toHaveBeenCalled()
  })

  it('returns 400 without the invoice the link names, or with one that is not a uuid', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ supplier_invoice_id: 'not-a-uuid' })).status).toBe(400)
    expect(undoMock).not.toHaveBeenCalled()
  })

  it('returns 404 for an item not linked so, and for an id that is no uuid', async () => {
    undoMock.mockResolvedValue({ ok: false, code: 'INBOX_ITEM_NOT_FOUND' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post())
    expect(status).toBe(404)
    expect(body.error.code).toBe('INBOX_ITEM_NOT_FOUND')
    expect((await post(undefined, 'new')).status).toBe(404)
  })

  it('unlinks it in the active company, as the signed-in person', async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await post())
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: ITEM_ID, unlinked: true })
    expect(undoMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), ITEM_ID, INVOICE_ID)
  })
})
