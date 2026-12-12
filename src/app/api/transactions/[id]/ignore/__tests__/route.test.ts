import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
} from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const TX_1 = 'e77e16f0-544a-5f10-907d-220f9ff244c7'
const TX_999 = '76612a8d-8419-5e1f-a902-30ac9aca602c'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
// suggestion_log is recorded around every booking; its own reads and writes
// are covered in lib/suggestion-log, not by this file's queued client.
// The proposal after a restore is covered against a real database (tests/pg/transfer-suggestion-file-sync.pg.test.ts).
const proposeMatchForRow = vi.fn().mockResolvedValue(null)
vi.mock('@/lib/transactions/propose-match', () => ({ proposeMatchForRow: (...args: unknown[]) => proposeMatchForRow(...args) }))

vi.mock('@/lib/suggestion-log/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: vi.fn(async (_supabase: unknown, companyId: string) => ({ companyId, byTransaction: new Map() })),
  recordDecisions: vi.fn(async () => undefined),
}))

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

import { POST, DELETE } from '../route'

const mockUser = { id: 'user-1', email: 'test@test.se' }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('POST /api/transactions/[id]/ignore', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 403 when the caller is a viewer', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(403)
    expect(body).toEqual({ error: 'Forbidden' })
    // No DB read/write happens when the role gate rejects.
    expect(mockSupabase.from).not.toHaveBeenCalled()
  })

  it('returns 404 when transaction not found', async () => {
    enqueue({ data: null, error: null }) // maybeSingle: no row

    const request = createMockRequest(`/api/transactions/${TX_999}/ignore`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: TX_999 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(404)
    expect(body).toEqual({ error: 'Transaction not found' })
  })

  it('returns 409 when the transaction is already booked', async () => {
    enqueue({ data: { id: TX_1, journal_entry_id: 'je-1', is_booked: true, is_ignored: false }, error: null })

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(409)
    expect(body.error).toContain('redan bokförd')
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('returns 409 for a bulk-booked row whose verifikat lives in transaction_voucher_links (issue #1661)', async () => {
    // journal_entry_id stays NULL for N>1 bulk bookings: the old bare check
    // would have let this row be ignored while a verifikat still carries it.
    enqueue({ data: { id: TX_1, journal_entry_id: null, is_booked: true, is_ignored: false }, error: null })

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(409)
    expect(body.error).toContain('redan bokförd')
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('is idempotent when the transaction is already ignored', async () => {
    enqueue({ data: { id: TX_1, journal_entry_id: null, is_booked: false, is_ignored: true }, error: null })

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(body).toEqual({ success: true, already_ignored: true })
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('marks the transaction ignored (happy path)', async () => {
    enqueue({ data: { id: TX_1, journal_entry_id: null, is_booked: false, is_ignored: false }, error: null }) // fetch
    enqueue({ data: null, error: null }) // update

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(body).toEqual({ success: true })
    expect(findCalls('transactions', 'update')).toEqual([[{ is_ignored: true }]])
  })

  it('returns 500 when the update fails', async () => {
    enqueue({ data: { id: TX_1, journal_entry_id: null, is_booked: false, is_ignored: false }, error: null }) // fetch
    enqueue({ data: null, error: { message: 'db down' } }) // update fails

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Något gick fel. Försök igen, och kontakta support om det fortsätter.' })
  })
})

describe('DELETE /api/transactions/[id]/ignore', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 403 when the caller is a viewer', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(403)
    expect(body).toEqual({ error: 'Forbidden' })
  })

  it('returns 404 when transaction not found', async () => {
    enqueue({ data: null, error: null })

    const request = createMockRequest(`/api/transactions/${TX_999}/ignore`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: TX_999 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(404)
    expect(body).toEqual({ error: 'Transaction not found' })
  })

  it('clears the ignore flag (happy path)', async () => {
    enqueue({ data: { id: TX_1, journal_entry_id: null, is_booked: false, is_ignored: true }, error: null }) // fetch
    enqueue({ data: null, error: null }) // update

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(body).toEqual({ success: true, proposed_journal_entry_id: null })
    expect(findCalls('transactions', 'update')).toEqual([[{ is_ignored: false }]])
    expect(proposeMatchForRow).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String), expect.any(String))
  })

  it('returns 500 when the update fails', async () => {
    enqueue({ data: { id: TX_1, journal_entry_id: null, is_booked: false, is_ignored: true }, error: null }) // fetch
    enqueue({ data: null, error: { message: 'db down' } }) // update fails

    const request = createMockRequest(`/api/transactions/${TX_1}/ignore`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: TX_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Något gick fel. Försök igen, och kontakta support om det fortsätter.' })
  })
})
