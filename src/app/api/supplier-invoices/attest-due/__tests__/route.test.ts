import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

const requireAuthMock = vi.fn()
const listMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/worklist/categories', () => ({ listSupplierInvoiceAttestsDue: (...args: unknown[]) => listMock(...args) }))

import { GET } from '../route'

const call = () => GET(createMockRequest('/api/supplier-invoices/attest-due'), { params: Promise.resolve({}) })
const supabase = {}

beforeEach(() => {
  vi.clearAllMocks()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
})

describe('GET /api/supplier-invoices/attest-due', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await call()).status).toBe(401)
    expect(listMock).not.toHaveBeenCalled()
  })

  it('answers the signed-in person’s own rows in the active company', async () => {
    const row = { supplier_invoice_id: 'invoice-1', supplier_name: 'Leverantör', due_date: '2099-01-01' }
    listMock.mockResolvedValue([row])
    const { status, body } = await parseJsonResponse<{ data: unknown[] }>(await call())
    expect(status).toBe(200)
    expect(body.data).toEqual([row])
    expect(listMock).toHaveBeenCalledWith(supabase, 'company-1', 'user-1')
  })
})
