import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } =
  createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

import { PUT } from '../[id]/hidden/route'

const ORDER_ID = '550e8400-e29b-41d4-a716-446655440010'
const HIDDEN_AT = '2026-11-29T10:00:00.000Z'

function makeOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    journal_entry_id: null,
    invoice_id: null,
    manually_booked_at: null,
    hidden_at: null,
    ...overrides,
  }
}

function putHidden(body: unknown, id = ORDER_ID) {
  const request = createMockRequest(`/api/webshop-orders/${id}/hidden`, {
    method: 'PUT',
    body,
  })
  return PUT(request, createMockRouteParams({ id }))
}

describe('PUT /api/webshop-orders/[id]/hidden', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const { status } = await parseJsonResponse(await putHidden({ hidden: true }))
    expect(status).toBe(401)
  })

  it('returns 403 when the caller is a viewer (requireWrite)', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const { status } = await parseJsonResponse(await putHidden({ hidden: true }))
    expect(status).toBe(403)
  })

  it('returns 400 when hidden is missing or not a boolean', async () => {
    expect((await parseJsonResponse(await putHidden({}))).status).toBe(400)
    expect((await parseJsonResponse(await putHidden({ hidden: 'yes' }))).status).toBe(400)
    expect(findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('returns 404 for an id that is not a uuid, without reading', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await putHidden({ hidden: true }, 'not-a-uuid'),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_FOUND')
    expect(findCall('webshop_orders', 'select')).toBeUndefined()
  })

  it('returns 404 when the order does not exist for the company', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await putHidden({ hidden: true }),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_FOUND')
    expect(findCalls('webshop_orders', 'eq')).toEqual(
      expect.arrayContaining([
        ['id', ORDER_ID],
        ['company_id', 'company-1'],
      ]),
    )
  })

  it.each([
    ['booked', { journal_entry_id: 'je-1' }],
    ['invoiced', { invoice_id: 'inv-1' }],
    ['marked as booked', { manually_booked_at: HIDDEN_AT }],
  ])('refuses to hide an order that is %s, with a Swedish message', async (_label, overrides) => {
    enqueue({ data: makeOrderRow(overrides) })
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await putHidden({ hidden: true }),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_HIDEABLE')
    expect(body.error.message).toBe('Ordern är bokförd, fakturerad eller markerad och kan inte döljas.')
    expect(findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('hides an open order with who and when, through a conditional claim', async () => {
    enqueue({ data: makeOrderRow() }) // read
    enqueue({ data: [{ id: ORDER_ID, hidden_at: HIDDEN_AT }] }) // claim
    const { status, body } = await parseJsonResponse<{
      data: { id: string; hidden: boolean; hidden_at: string }
    }>(await putHidden({ hidden: true }))
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: ORDER_ID, hidden: true, hidden_at: HIDDEN_AT })

    const payload = findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(Object.keys(payload).sort()).toEqual(['hidden_at', 'hidden_by'])
    expect(typeof payload.hidden_at).toBe('string')
    expect(payload.hidden_by).toBe('user-1')
    // Nothing is booked, marked or deleted.
    expect(findCall('webshop_orders', 'delete')).toBeUndefined()
    // The claim keeps out a row booked, invoiced, marked or hidden since the read.
    expect(findCalls('webshop_orders', 'is')).toEqual(
      expect.arrayContaining([
        ['journal_entry_id', null],
        ['invoice_id', null],
        ['manually_booked_at', null],
        ['hidden_at', null],
      ]),
    )
  })

  it('answers 409 when the order was booked or marked between the read and the claim', async () => {
    enqueue({ data: makeOrderRow() })
    enqueue({ data: [] }) // claim matched nothing
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await putHidden({ hidden: true }),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_HIDE_RACED')
  })

  it('is idempotent for an order already hidden', async () => {
    enqueue({ data: makeOrderRow({ hidden_at: HIDDEN_AT }) })
    const { status, body } = await parseJsonResponse<{ data: { hidden: boolean; hidden_at: string } }>(
      await putHidden({ hidden: true }),
    )
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ hidden: true, hidden_at: HIDDEN_AT })
    expect(findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('shows a hidden order again by clearing who and when', async () => {
    enqueue({ data: makeOrderRow({ hidden_at: HIDDEN_AT }) })
    enqueue({ data: null }) // update
    const { status, body } = await parseJsonResponse<{ data: { hidden: boolean; hidden_at: null } }>(
      await putHidden({ hidden: false }),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: ORDER_ID, hidden: false, hidden_at: null })
    expect(findCall('webshop_orders', 'update')![0]).toEqual({ hidden_at: null, hidden_by: null })
  })

  it('showing an order that is not hidden changes nothing', async () => {
    enqueue({ data: makeOrderRow() })
    const { status, body } = await parseJsonResponse<{ data: { hidden: boolean } }>(
      await putHidden({ hidden: false }),
    )
    expect(status).toBe(200)
    expect(body.data.hidden).toBe(false)
    expect(findCall('webshop_orders', 'update')).toBeUndefined()
  })
})
