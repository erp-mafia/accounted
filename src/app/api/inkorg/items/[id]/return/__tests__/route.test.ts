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

const returnMock = vi.fn()
vi.mock('@/lib/operations/inbox-sort', () => ({ returnToInbox: (...args: unknown[]) => returnMock(...args) }))

import { POST } from '../route'

const ITEM_ID = '6f1c2a40-0000-4000-8000-0000000000b1'
const INVOICE_ID = '6f1c2a40-0000-4000-8000-0000000000b2'
const RETURNED = { id: ITEM_ID, returned: true, proposal: { staged: false, reason: 'incomplete' } }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'a@b.se' }, supabase: mockSupabase, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
  returnMock.mockResolvedValue({ ok: true, data: RETURNED })
})

const post = (body: unknown = { from: 'link', supplier_invoice_id: INVOICE_ID }, id = ITEM_ID) =>
  POST(createMockRequest(`/api/inkorg/items/${id}/return`, { method: 'POST', body }), createMockRouteParams({ id }))

describe('POST /api/inkorg/items/:id/return', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: mockSupabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await post()).status).toBe(401)
    expect(returnMock).not.toHaveBeenCalled()
  })

  it('refuses a viewer', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
    expect((await post()).status).toBe(403)
    expect(returnMock).not.toHaveBeenCalled()
  })

  it('returns 400 for a body that is neither a link with its invoice nor a task', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ from: 'link' })).status).toBe(400)
    expect((await post({ from: 'link', supplier_invoice_id: 'not-a-uuid' })).status).toBe(400)
    expect((await post({ from: 'booked' })).status).toBe(400)
    expect(returnMock).not.toHaveBeenCalled()
  })

  it('returns 404 for an item that does not stand so, and for an id that is no uuid', async () => {
    returnMock.mockResolvedValue({ ok: false, code: 'INBOX_ITEM_NOT_FOUND' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post())
    expect(status).toBe(404)
    expect(body.error.code).toBe('INBOX_ITEM_NOT_FOUND')
    expect((await post(undefined, 'new')).status).toBe(404)
  })

  it('puts a linked reminder back, in the active company, as the signed-in person, and says whether a proposal is staged', async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await post())
    expect(status).toBe(200)
    expect(body.data).toEqual(RETURNED)
    expect(returnMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), ITEM_ID, {
      from: 'link',
      supplierInvoiceId: INVOICE_ID,
    })
  })

  it('puts a task back in Inkommande', async () => {
    expect((await post({ from: 'task' })).status).toBe(200)
    expect(returnMock).toHaveBeenCalledWith(expect.anything(), ITEM_ID, { from: 'task' })
  })
})
