/**
 * POST /api/customers/[id]/archive archives the customer card with the v1
 * DELETE's rule (lib/customers/archive.ts); DELETE restores it.
 */
import { NextResponse } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'

const mock = createTableMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { DELETE, POST } from '../route'

const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const params = (id = CUSTOMER_ID) => ({ params: Promise.resolve({ id }) })
const archiveRequest = (id = CUSTOMER_ID) => createMockRequest(`/api/customers/${id}/archive`, { method: 'POST' })
const restoreRequest = (id = CUSTOMER_ID) => createMockRequest(`/api/customers/${id}/archive`, { method: 'DELETE' })

type ErrorBody = { error: { code: string; message: string; details?: { open_invoice_count?: number } } }

describe('POST /api/customers/[id]/archive', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    mock.reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('returns 401 when unauthenticated, before reading or writing anything', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })

    const response = await POST(archiveRequest(), params())

    expect(response.status).toBe(401)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 404 for an id that is not a uuid, without a query', async () => {
    const response = await POST(archiveRequest('not-a-uuid'), params('not-a-uuid'))
    const { status, body } = await parseJsonResponse<ErrorBody>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('CUSTOMER_NOT_FOUND')
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 404 when no customer of the company has the id', async () => {
    mock.setTable('invoices', { count: 0 })
    mock.setTable('customers', { data: null })

    const response = await POST(archiveRequest(), params())
    const { status, body } = await parseJsonResponse<ErrorBody>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('CUSTOMER_NOT_FOUND')
  })

  it('refuses while the customer still owes on an invoice, in words that fit archiving', async () => {
    mock.setTable('invoices', { count: 2 })

    const response = await POST(archiveRequest(), params())
    const { status, body } = await parseJsonResponse<ErrorBody>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('CUSTOMER_HAS_INVOICES')
    expect(body.error.message).toBe(
      'Kunden har fakturor som inte är betalda eller krediterade och kan inte arkiveras förrän de är det.',
    )
    expect(body.error.details?.open_invoice_count).toBe(2)
    expect(mock.findCall('customers', 'update')).toBeUndefined()
  })

  it('refuses while an active recurring invoice still bills the customer', async () => {
    mock.setTable('invoices', { count: 0 })
    mock.setTable('recurring_invoice_schedules', { count: 1 })

    const response = await POST(archiveRequest(), params())
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details?: { active_recurring_schedule_count?: number } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('CUSTOMER_HAS_ACTIVE_RECURRING_INVOICES')
    expect(body.error.message).toBe('Kunden har en aktiv återkommande faktura. Pausa den först, sedan kan kunden arkiveras.')
    expect(body.error.details?.active_recurring_schedule_count).toBe(1)
    expect(mock.findCalls('recurring_invoice_schedules', 'eq')).toEqual(
      expect.arrayContaining([['company_id', 'company-1'], ['customer_id', CUSTOMER_ID], ['status', 'active']]),
    )
    expect(mock.findCall('customers', 'update')).toBeUndefined()
  })

  it('refuses while an active autogiro mandate is debited for the customer', async () => {
    mock.setTable('invoices', { count: 0 })
    mock.setTable('autogiro_mandates', { count: 1 })

    const response = await POST(archiveRequest(), params())
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: { active_mandate_count?: number } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('CUSTOMER_HAS_ACTIVE_AUTOGIRO_MANDATE')
    expect(body.error.details?.active_mandate_count).toBe(1)
    expect(mock.findCalls('autogiro_mandates', 'eq')).toEqual(
      expect.arrayContaining([['company_id', 'company-1'], ['customer_id', CUSTOMER_ID], ['status', 'active']]),
    )
    expect(mock.findCall('customers', 'update')).toBeUndefined()
  })

  it('counts only what the customer owes and sets archived_at on the company-scoped row', async () => {
    mock.setTable('invoices', { count: 0 })
    mock.setTable('customers', { data: { id: CUSTOMER_ID } })

    const response = await POST(archiveRequest(), params())
    const { status, body } = await parseJsonResponse<{ data: { id: string; archived_at: string } }>(response)

    expect(status).toBe(200)
    expect(body.data.id).toBe(CUSTOMER_ID)
    expect(body.data.archived_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    // The owed filter (filterOwedInvoices): owed statuses, real invoices, an open remainder.
    expect(mock.findCalls('invoices', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', 'company-1'],
        ['customer_id', CUSTOMER_ID],
        ['document_type', 'invoice'],
      ]),
    )
    expect(mock.findCall('invoices', 'gt')).toEqual(['remaining_amount', 0])
    expect(mock.findCall('customers', 'update')).toEqual([{ archived_at: body.data.archived_at }])
    expect(mock.findCalls('customers', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', 'company-1'],
        ['id', CUSTOMER_ID],
      ]),
    )
  })
})

describe('DELETE /api/customers/[id]/archive', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    mock.reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })

    const response = await DELETE(restoreRequest(), params())

    expect(response.status).toBe(401)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 404 when the customer is not there', async () => {
    mock.setTable('customers', { data: null })

    const response = await DELETE(restoreRequest(), params())
    const { status, body } = await parseJsonResponse<ErrorBody>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('CUSTOMER_NOT_FOUND')
  })

  it('clears archived_at and returns the customer', async () => {
    const archived = { id: CUSTOMER_ID, company_id: 'company-1', name: 'Kund AB', customer_type: 'swedish_business', archived_at: '2026-11-01T10:00:00Z' }
    mock.setTable('customers', [{ data: archived }, { data: { ...archived, archived_at: null } }])

    const response = await DELETE(restoreRequest(), params())
    const { status, body } = await parseJsonResponse<{ data: { id: string; archived_at: string | null } }>(response)

    expect(status).toBe(200)
    expect(body.data.archived_at).toBeNull()
    expect(mock.findCall('customers', 'update')).toEqual([{ archived_at: null }])
  })
})
