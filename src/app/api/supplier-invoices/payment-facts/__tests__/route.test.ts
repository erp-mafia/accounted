import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createRowsMockSupabase, parseJsonResponse } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { GET } from '../route'

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ENTRY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PATH = '/api/supplier-invoices/payment-facts'

const call = (searchParams: Record<string, string> = {}) => GET(createMockRequest(PATH, { searchParams }), { params: Promise.resolve({}) })

beforeEach(() => {
  vi.clearAllMocks()
  const row = { status: 'registered', approved_at: null, currency: 'SEK', total: 100, remaining_amount: 100, invoice_date: '2098-12-01', due_date: '2099-01-01', is_credit_note: false }
  const { supabase } = createRowsMockSupabase({
    supplier_invoices: [
      { id: A, company_id: 'company-1', registration_journal_entry_id: ENTRY, payment_journal_entry_id: null, ...row },
      { id: B, company_id: 'company-2', registration_journal_entry_id: null, payment_journal_entry_id: null, ...row },
    ],
  })
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
})

describe('GET /api/supplier-invoices/payment-facts', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await call({ ids: A })).status).toBe(401)
  })

  it.each([
    ['no ids', {}],
    ['a malformed id', { ids: 'nope' }],
    ['more than a screen', { ids: Array.from({ length: 101 }, () => A).join(',') }],
    ['a malformed verifikat id', { verifikat_ids: `${ENTRY},x` }],
  ])('refuses %s', async (_name, params: Record<string, string>) => {
    expect((await call(params)).status).toBe(400)
  })

  it('answers the facts by invoice id and leaves out an id that is not the company’s', async () => {
    const { status, body } = await parseJsonResponse<{ data: Record<string, { status: string; proof: unknown }> }>(await call({ ids: `${A},${B}` }))
    expect(status).toBe(200)
    expect(Object.keys(body.data)).toEqual([A])
    expect(body.data[A]).toMatchObject({ status: 'registered', open_payment: null, waits_for_attest: false, proof: { paid: null } })
  })

  it('answers by the verifikat that booked the invoice', async () => {
    const { body } = await parseJsonResponse<{ data: Record<string, { id: string }> }>(await call({ verifikat_ids: ENTRY }))
    expect(body.data[ENTRY].id).toBe(A)
  })
})
