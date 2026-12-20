import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()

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

import { POST } from '../bulk-mark-booked/route'

const orderId = (n: number) => `550e8400-e29b-41d4-a716-4466554400${String(n).padStart(2, '0')}`
const ENTRY_UUID = '550e8400-e29b-41d4-a716-446655449999'

function makeOrderRow(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: orderId(n),
    order_number: `#${n}`,
    row_type: 'order',
    status: 'completed',
    refunded_total: 0,
    journal_entry_id: null,
    invoice_id: null,
    manually_booked_at: null,
    manually_voided: false,
    hidden_at: null,
    legacy_transaction_id: null,
    ...overrides,
  }
}

interface BulkAnswer {
  data: {
    results: Array<{
      order_id: string
      order_number: string | null
      success: boolean
      already_marked?: boolean
      error?: { code: string; message: string; message_en: string }
    }>
    marked_count: number
    failed_count: number
  }
}

function postBulk(body: unknown) {
  return POST(
    createMockRequest('/api/webshop-orders/bulk-mark-booked', { method: 'POST', body }),
    { params: Promise.resolve({}) } as never,
  )
}

const post = async (body: unknown) => parseJsonResponse<BulkAnswer>(await postBulk(body))
const postRefused = async (body: unknown) =>
  parseJsonResponse<{ error: { code: string } }>(await postBulk(body))

describe('POST /api/webshop-orders/bulk-mark-booked', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1', email: 'test@test.se' },
      supabase: mockSupabase,
    })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await post({ order_ids: [orderId(1)] })).status).toBe(401)
  })

  it('returns 403 when the caller is a viewer (requireWrite)', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    expect((await post({ order_ids: [orderId(1)] })).status).toBe(403)
  })

  it('returns 400 without orders, with more than a page of them, and on an id that is not one', async () => {
    expect((await post({ order_ids: [] })).status).toBe(400)
    expect((await post({ order_ids: Array.from({ length: 51 }, (_, n) => orderId(n)) })).status).toBe(400)
    expect((await post({ order_ids: ['not-a-uuid'] })).status).toBe(400)
    expect((await post({ order_ids: [orderId(1)], journal_entry_id: 'not-a-uuid' })).status).toBe(400)
    expect(findCall('webshop_orders', 'select')).toBeUndefined()
  })

  it('returns 404 when none of the orders exist for the company', async () => {
    enqueue({ data: [] })
    const { status, body } = await postRefused({ order_ids: [orderId(1), orderId(2)] })
    expect(status).toBe(404)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_FOUND')
    expect(findCalls('webshop_orders', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('marks every order with who and when, no verifikat, through the conditional claim', async () => {
    enqueue({ data: [makeOrderRow(1), makeOrderRow(2, { row_type: 'refund' })] }) // fetch
    enqueue({ data: [{ id: orderId(1) }] }) // claim 1
    enqueue({ data: [{ id: orderId(2) }] }) // claim 2
    // The same order sent twice is marked once.
    const { status, body } = await post({ order_ids: [orderId(1), orderId(2), orderId(1)] })
    expect(status).toBe(200)
    expect(body.data).toEqual({
      results: [
        { order_id: orderId(1), order_number: '#1', success: true },
        { order_id: orderId(2), order_number: '#2', success: true },
      ],
      marked_count: 2,
      failed_count: 0,
    })

    const updates = findCalls('webshop_orders', 'update')
    expect(updates).toHaveLength(2)
    for (const [payload] of updates as Array<[Record<string, unknown>]>) {
      expect(typeof payload.manually_booked_at).toBe('string')
      expect(payload.manually_booked_by).toBe('user-1')
      expect(payload.manually_booked_journal_entry_id).toBeNull()
    }
    // Each claim leaves out a row booked, invoiced, marked, hidden or linked
    // to a legacy twin meanwhile.
    expect(findCalls('webshop_orders', 'is')).toEqual(
      [1, 2].flatMap(() => [
        ['journal_entry_id', null],
        ['invoice_id', null],
        ['manually_booked_at', null],
        ['hidden_at', null],
        ['legacy_transaction_id', null],
      ]),
    )
    expect(findCalls('webshop_orders', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['id', orderId(1)],
      ['company_id', 'company-1'],
      ['id', orderId(2)],
      ['company_id', 'company-1'],
    ])
    expect(findCall('journal_entries', 'select')).toBeUndefined()
  })

  it('marks the selection at one moment, so no row of it counts as marked first (same-order.ts)', async () => {
    let tick = 0
    const clock = vi
      .spyOn(Date.prototype, 'toISOString')
      .mockImplementation(() => `2026-12-19T12:00:00.${String(tick++).padStart(3, '0')}Z`)
    try {
      enqueue({ data: [makeOrderRow(1), makeOrderRow(2)] })
      enqueue({ data: [{ id: orderId(1) }] })
      enqueue({ data: [{ id: orderId(2) }] })
      const { body } = await post({ order_ids: [orderId(1), orderId(2)] })
      expect(body.data.marked_count).toBe(2)
    } finally {
      clock.mockRestore()
    }
    const updates = findCalls('webshop_orders', 'update') as Array<[{ manually_booked_at: string }]>
    expect(updates[1][0].manually_booked_at).toBe(updates[0][0].manually_booked_at)
  })

  it('reports each order that cannot be marked and marks the rest', async () => {
    enqueue({
      data: [
        makeOrderRow(1, { journal_entry_id: 'je-1' }),
        makeOrderRow(2, { invoice_id: 'inv-1' }),
        makeOrderRow(3, { hidden_at: '2026-12-01T00:00:00Z' }),
        makeOrderRow(4, { manually_booked_at: '2026-12-01T00:00:00Z', manually_voided: true }),
        makeOrderRow(5, { legacy_transaction_id: 'txn-1' }),
        makeOrderRow(6),
        makeOrderRow(7),
      ],
    })
    enqueue({ data: { id: 'txn-1' } }) // order 5: its row is still open in the feed
    enqueue({ data: [] }) // order 6: booked between the read and the claim
    enqueue({ data: [{ id: orderId(7) }] }) // order 7: marked
    const { status, body } = await post({ order_ids: [1, 2, 3, 4, 5, 6, 7, 8].map(orderId) })
    expect(status).toBe(200)
    expect(body.data.results.map((r) => r.error?.code ?? 'marked')).toEqual([
      'WEBSHOP_ORDER_ALREADY_BOOKED',
      'WEBSHOP_ORDER_ALREADY_INVOICED',
      'WEBSHOP_ORDER_HIDDEN',
      'WEBSHOP_ORDER_VOIDED',
      'WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN',
      'WEBSHOP_ORDER_MARK_RACED',
      'marked',
      'WEBSHOP_ORDER_NOT_FOUND', // another company's order, or none
    ])
    expect(body.data.marked_count).toBe(1)
    expect(body.data.failed_count).toBe(7)
    expect(body.data.results[1].error?.message).toBeTruthy()
    expect(findCalls('webshop_orders', 'update')).toHaveLength(2)
  })

  it('links the one posted verifikat that covers them all', async () => {
    enqueue({ data: [makeOrderRow(1), makeOrderRow(2)] })
    enqueue({ data: { id: ENTRY_UUID, status: 'posted' } }) // read once for the batch
    enqueue({ data: [{ id: orderId(1) }] })
    enqueue({ data: [{ id: orderId(2) }] })
    const { body } = await post({ order_ids: [orderId(1), orderId(2)], journal_entry_id: ENTRY_UUID })
    expect(body.data.marked_count).toBe(2)
    for (const [payload] of findCalls('webshop_orders', 'update') as Array<[Record<string, unknown>]>) {
      expect(payload.manually_booked_journal_entry_id).toBe(ENTRY_UUID)
    }
  })

  it('marks nothing when the named verifikat is missing, not posted or unreadable', async () => {
    const body = { order_ids: [orderId(1)], journal_entry_id: ENTRY_UUID }

    enqueue({ data: [makeOrderRow(1)] })
    enqueue({ data: null })
    const missing = await postRefused(body)
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('WEBSHOP_ORDER_MARK_ENTRY_NOT_FOUND')

    enqueue({ data: [makeOrderRow(1)] })
    enqueue({ data: { id: ENTRY_UUID, status: 'draft' } })
    const draft = await postRefused(body)
    expect(draft.status).toBe(409)
    expect(draft.body.error.code).toBe('WEBSHOP_ORDER_MARK_ENTRY_NOT_POSTED')

    enqueue({ data: [makeOrderRow(1)] })
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
    expect((await postRefused(body)).status).toBeGreaterThanOrEqual(500)

    expect(findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('answers success for an order already marked, so the same request can be sent again', async () => {
    enqueue({ data: [makeOrderRow(1, { manually_booked_at: '2026-12-01T00:00:00Z' })] })
    const { body } = await post({ order_ids: [orderId(1)] })
    expect(body.data.results).toEqual([
      { order_id: orderId(1), order_number: '#1', success: true, already_marked: true },
    ])
    expect(findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('reports an order whose mark was undone before its verifikat link was written', async () => {
    const marked = { manually_booked_at: '2026-12-01T00:00:00Z' }
    enqueue({ data: [makeOrderRow(1, marked), makeOrderRow(2, marked)] })
    enqueue({ data: { id: ENTRY_UUID, status: 'posted' } })
    enqueue({ data: [{ id: orderId(1) }] }) // order 1: still marked, linked
    enqueue({ data: [] }) // order 2: unmarked in another tab since the read
    const { body } = await post({ order_ids: [orderId(1), orderId(2)], journal_entry_id: ENTRY_UUID })
    expect(body.data.results.map((r) => r.error?.code ?? 'linked')).toEqual(['linked', 'WEBSHOP_ORDER_MARK_RACED'])
    expect(body.data.marked_count).toBe(1)
  })

  it('a database error fails its own order, and an open-twin check that cannot be read marks nothing', async () => {
    enqueue({ data: [makeOrderRow(1, { legacy_transaction_id: 'txn-1' }), makeOrderRow(2), makeOrderRow(3)] })
    enqueue({ data: null, error: { message: 'timeout', code: '57014' } }) // order 1: feed unread
    enqueue({ data: null, error: { message: 'timeout', code: '57014' } }) // order 2: claim failed
    enqueue({ data: [{ id: orderId(3) }] })
    const { status, body } = await post({ order_ids: [1, 2, 3].map(orderId) })
    expect(status).toBe(200)
    expect(body.data.results.map((r) => r.success)).toEqual([false, false, true])
    expect(body.data.results[0].error?.message).toBeTruthy()
  })

  it('returns 500 when the orders cannot be read', async () => {
    enqueue({ data: null, error: { message: 'timeout', code: '57014' } })
    expect((await post({ order_ids: [orderId(1)] })).status).toBeGreaterThanOrEqual(500)
    expect(findCall('webshop_orders', 'update')).toBeUndefined()
  })
})
