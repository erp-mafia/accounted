import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()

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

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

const serviceClient = { from: vi.fn() }
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => serviceClient,
}))

const changeMock = vi.fn()
const historyMock = vi.fn()
vi.mock('@/lib/invoices/due-date-change', () => ({
  changeInvoiceDueDate: (...args: unknown[]) => changeMock(...args),
  loadInvoiceDueDateChanges: (...args: unknown[]) => historyMock(...args),
}))

import { eventBus } from '@/lib/events'
import { GET, POST } from '../route'

const INVOICE_ID = '7b1f3c2e-9a4d-4e8b-8c1a-2f5d6e7a8b9c'

function post(body: unknown, id = INVOICE_ID) {
  const request = createMockRequest(`/api/invoices/${id}/due-date`, { method: 'POST', body })
  return POST(request, createMockRouteParams({ id }))
}

function get(id = INVOICE_ID) {
  const request = createMockRequest(`/api/invoices/${id}/due-date`)
  return GET(request, createMockRouteParams({ id }))
}

const unauthenticated = () => ({
  user: null,
  supabase: mockSupabase,
  error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
})

describe('POST /api/invoices/[id]/due-date', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue(unauthenticated())
    const { status } = await parseJsonResponse(await post({ due_date: '2027-01-15' }))
    expect(status).toBe(401)
    expect(changeMock).not.toHaveBeenCalled()
  })

  it('returns 400 for an id that is not a uuid', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await post({ due_date: '2027-01-15' }, 'not-a-uuid'),
    )
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(changeMock).not.toHaveBeenCalled()
  })

  it.each([
    ['no date', {}],
    ['a date that does not exist', { due_date: '2027-02-30' }],
    ['a date in another format', { due_date: '15/01/2027' }],
  ])('returns 400 for %s', async (_label, body) => {
    const { status } = await parseJsonResponse(await post(body))
    expect(status).toBe(400)
    expect(changeMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the invoice is not found', async () => {
    changeMock.mockResolvedValue({ ok: false, code: 'INVOICE_NOT_FOUND' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post({ due_date: '2027-01-15' }))
    expect(status).toBe(404)
    expect(body.error.code).toBe('INVOICE_NOT_FOUND')
  })

  it.each([
    ['INVOICE_DUE_DATE_NOT_OWED', 'betald'],
    ['INVOICE_DUE_DATE_WITH_COLLECTIONS', 'inkassobolaget'],
    ['INVOICE_DUE_DATE_AUTOGIRO_SENT', 'Autogiro'],
    ['INVOICE_DUE_DATE_CONFLICT', 'Ladda om'],
  ])('answers %s with 409 and its Swedish sentence', async (code, words) => {
    changeMock.mockResolvedValue({ ok: false, code })
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await post({ due_date: '2027-01-15' }),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe(code)
    expect(body.error.message).toContain(words)
  })

  it('answers the consumer credit refusal with 400 and the latest date allowed', async () => {
    changeMock.mockResolvedValue({
      ok: false,
      code: 'INVOICE_CONSUMER_CREDIT_TERMS_TOO_LONG',
      details: { maxDays: 50, countedFrom: '2026-11-25', latestDueDate: '2027-01-14', dueDate: '2027-01-15' },
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(
      await post({ due_date: '2027-01-15' }),
    )
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_CONSUMER_CREDIT_TERMS_TOO_LONG')
    expect(body.error.details).toMatchObject({ latestDueDate: '2027-01-14' })
  })

  it('moves the due date and answers the old and the new one', async () => {
    changeMock.mockResolvedValue({
      ok: true,
      data: { invoice_id: INVOICE_ID, due_date: '2027-01-15', previous_due_date: '2026-12-02', changed: true },
    })
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(
      await post({ due_date: '2027-01-15' }),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ invoice_id: INVOICE_ID, due_date: '2027-01-15', previous_due_date: '2026-12-02', changed: true })
    expect(changeMock).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      INVOICE_ID,
      '2027-01-15',
    )
  })
})

describe('GET /api/invoices/[id]/due-date', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue(unauthenticated())
    const { status } = await parseJsonResponse(await get())
    expect(status).toBe(401)
    expect(historyMock).not.toHaveBeenCalled()
  })

  it('returns 400 for an id that is not a uuid', async () => {
    const { status } = await parseJsonResponse(await get('not-a-uuid'))
    expect(status).toBe(400)
    expect(historyMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the company has no such invoice', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await get())
    expect(status).toBe(404)
    expect(body.error.code).toBe('INVOICE_NOT_FOUND')
    expect(historyMock).not.toHaveBeenCalled()
  })

  it('answers the history, read with the session and named with the service client', async () => {
    enqueue({ data: { id: INVOICE_ID } })
    const changes = [{ from: '2026-12-02', to: '2027-01-15', at: '2026-12-10T09:00:00Z', by: 'Anna Andersson' }]
    historyMock.mockResolvedValue(changes)

    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get())

    expect(status).toBe(200)
    expect(body.data).toEqual(changes)
    expect(historyMock).toHaveBeenCalledWith(mockSupabase, serviceClient, 'company-1', INVOICE_ID)
  })

  it('answers 500 when the history cannot be read', async () => {
    enqueue({ data: { id: INVOICE_ID } })
    historyMock.mockRejectedValue(new Error('invoice due date history lookup failed: denied'))
    const { status } = await parseJsonResponse(await get())
    expect(status).toBe(500)
  })
})
