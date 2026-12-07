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

const readBookingLines = vi.fn()
vi.mock('@/lib/supplier-invoices/booking-lines', () => ({
  readSupplierInvoiceBookingLines: (...args: unknown[]) => readBookingLines(...args),
}))

import { GET } from '../route'

const ID = '6f1c2a40-0000-4000-8000-000000000002'
const get = (id = ID) => GET(createMockRequest(`/api/supplier-invoices/${id}/booking-lines`), createMockRouteParams({ id }))

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'a@b.se' }, supabase: mockSupabase, error: null })
})

describe('GET /api/supplier-invoices/:id/booking-lines', () => {
  it('returns 401 when not authenticated, reading nothing', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: mockSupabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await get()).status).toBe(401)
    expect(readBookingLines).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is no uuid, without asking the database', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await get('not-a-uuid'))
    expect(status).toBe(404)
    expect(body.error.code).toBe('SI_NOT_FOUND')
    expect(readBookingLines).not.toHaveBeenCalled()
  })

  it('returns 404 for an invoice that is not the active company\'s', async () => {
    readBookingLines.mockResolvedValue({ ok: false, code: 'SI_NOT_FOUND' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await get())
    expect(status).toBe(404)
    expect(body.error.code).toBe('SI_NOT_FOUND')
  })

  it('answers the preview for the active company and the signed-in user', async () => {
    const view = {
      state: 'preview',
      entry_date: '2026-03-01',
      balanced: true,
      creates_accrual_schedules: false,
      lines: [
        { account_number: '6540', debit_amount: 1000, credit_amount: 0 },
        { account_number: '2641', debit_amount: 250, credit_amount: 0 },
        { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
      ],
    }
    readBookingLines.mockResolvedValue({ ok: true, view })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get())
    expect(status).toBe(200)
    expect(body.data).toEqual(view)
    expect(readBookingLines).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1', supabase: mockSupabase }),
      ID,
    )
  })

  it('answers a refusal as data, not as an error: the page shows why it books nothing', async () => {
    const view = { state: 'none', code: 'SI_BOOK_CASH_METHOD', message_sv: 'Vid kontantmetoden bokförs fakturan när den betalas.', message_en: 'Under the cash method the invoice is booked when it is paid.' }
    readBookingLines.mockResolvedValue({ ok: true, view })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get())
    expect(status).toBe(200)
    expect(body.data).toEqual(view)
  })
})
