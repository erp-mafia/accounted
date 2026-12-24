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

const find = vi.fn()
const link = vi.fn()
vi.mock('@/lib/supplier-invoices/link-booked', () => ({
  supplierInvoiceBookedVouchers: (...args: unknown[]) => find(...args),
  linkSupplierInvoiceToBookedVoucher: (...args: unknown[]) => link(...args),
}))

import { GET, POST } from '../route'

const INVOICE_ID = '550e8400-e29b-41d4-a716-446655440000'
const VOUCHER_ID = '550e8400-e29b-41d4-a716-446655440001'

const get = (id = INVOICE_ID) =>
  GET(createMockRequest(`/api/supplier-invoices/${id}/registration-voucher`), createMockRouteParams({ id }))
const post = (body: unknown = { journal_entry_id: VOUCHER_ID }, id = INVOICE_ID) =>
  POST(createMockRequest(`/api/supplier-invoices/${id}/registration-voucher`, { method: 'POST', body }), createMockRouteParams({ id }))

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('/api/supplier-invoices/[id]/registration-voucher', () => {
  it('answers 401 without a session', async () => {
    requireAuthMock.mockImplementation(async () => ({
      user: null,
      supabase: null,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    }))
    expect((await get()).status).toBe(401)
    expect((await post()).status).toBe(401)
    expect(find).not.toHaveBeenCalled()
    expect(link).not.toHaveBeenCalled()
  })

  it('lists the verifikat the invoice can be linked to', async () => {
    const candidates = [{ journal_entry_id: VOUCHER_ID, label: 'A5', entry_date: '2026-03-02', description: null, warnings: [] }]
    find.mockResolvedValue({ ok: true, candidates, more: 3 })
    const { status, body } = await parseJsonResponse(await get())
    expect(status).toBe(200)
    expect(body).toEqual({ data: { candidates, more: 3 } })
    expect(find).toHaveBeenCalledWith(mockSupabase, 'company-1', INVOICE_ID)
  })

  it('answers 404 for an invoice that is not in the company, and for an id that is none', async () => {
    find.mockResolvedValue({ ok: false, code: 'SI_NOT_FOUND' })
    link.mockResolvedValue({ ok: false, code: 'SI_NOT_FOUND' })
    for (const response of [await get(), await post(), await get('inte-ett-id'), await post(undefined, 'inte-ett-id')]) {
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
      expect(status).toBe(404)
      expect(body.error.code).toBe('SI_NOT_FOUND')
    }
    expect(find).toHaveBeenCalledTimes(1)
    expect(link).toHaveBeenCalledTimes(1)
  })

  it('answers 400 for a link without a verifikat id', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ journal_entry_id: 'A5' })).status).toBe(400)
    expect(link).not.toHaveBeenCalled()
  })

  it('refuses a viewer', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'forbidden' }, { status: 403 }) })
    expect((await post()).status).toBe(403)
    expect(link).not.toHaveBeenCalled()
  })

  it('links the invoice and names the verifikat', async () => {
    link.mockResolvedValue({ ok: true, journalEntryId: VOUCHER_ID, voucher: 'A5' })
    const { status, body } = await parseJsonResponse(await post())
    expect(status).toBe(200)
    expect(body).toEqual({ data: { journal_entry_id: VOUCHER_ID, voucher: 'A5' } })
    expect(link).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      INVOICE_ID,
      VOUCHER_ID,
    )
  })

  it("answers a refusal with its code's own status and text", async () => {
    link.mockResolvedValue({ ok: false, code: 'SI_REGISTER_VOUCHER_TAKEN' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_REGISTER_VOUCHER_TAKEN')
  })
})
