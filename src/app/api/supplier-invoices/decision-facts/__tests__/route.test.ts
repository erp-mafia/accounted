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

const call = (searchParams: Record<string, string> = {}) =>
  GET(createMockRequest('/api/supplier-invoices/decision-facts', { searchParams }), { params: Promise.resolve({}) })

beforeEach(() => {
  vi.clearAllMocks()
  const row = {
    supplier_id: 'supplier-1',
    status: 'registered',
    is_credit_note: false,
    currency: 'SEK',
    remaining_amount: 100,
    invoice_date: '2098-12-01',
    due_date: '2099-01-01',
    document_id: null,
    registration_journal_entry_id: null,
    items: [{ id: 'item-1', account_number: '5410', line_total: 100, accrual_balance_account: null }],
  }
  const { supabase } = createRowsMockSupabase({
    supplier_invoices: [
      { id: A, company_id: 'company-1', ...row },
      { id: B, company_id: 'company-2', ...row },
    ],
  })
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
})

describe('GET /api/supplier-invoices/decision-facts', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await call({ ids: A })).status).toBe(401)
  })

  it.each([
    ['no ids', {}],
    ['a malformed id', { ids: 'nope' }],
    ['more than a screen', { ids: Array.from({ length: 101 }, () => A).join(',') }],
  ])('refuses %s', async (_name, params: Record<string, string>) => {
    expect((await call(params)).status).toBe(400)
  })

  it('answers the facts by invoice id and leaves out an id that is not the company’s', async () => {
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await call({ ids: `${A},${B}` }))
    expect(status).toBe(200)
    expect(Object.keys(body.data)).toEqual([A])
    expect(body.data[A]).toMatchObject({ accounts: [{ account: '5410', amount: 100, item_ids: ['item-1'] }], reason: { kind: 'first' }, booked: null })
  })
})
