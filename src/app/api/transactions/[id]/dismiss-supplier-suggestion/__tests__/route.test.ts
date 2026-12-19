import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createRowsMockSupabase, parseJsonResponse } from '@/tests/helpers'

const TX = 'e77e16f0-544a-5f10-907d-220f9ff244c7'
const TX_OTHER_COMPANY = '76612a8d-8419-5e1f-a902-30ac9aca602c'
const SUGGESTED = '3f0f7a52-6a0e-4c5e-9d5b-0a6f1c1d2e3f'
const NEWER = '5b1d9c44-2f7a-4f0b-8a3e-9c8d7e6f5a4b'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: (...args: unknown[]) => requireWriteMock(...args) }))

import { POST } from '../route'

type Write = { table: string; method: string; row: unknown }

let findCalls: ReturnType<typeof createRowsMockSupabase>['findCalls']

/**
 * The session's client over these rows. `changedMeanwhile`: the row moves to
 * another invoice between the read and the guarded update. `recordRefused`:
 * the log row does not land.
 */
function signIn(
  suggestion: string | null = SUGGESTED,
  { changedMeanwhile = false, recordRefused = false }: { changedMeanwhile?: boolean; recordRefused?: boolean } = {},
): Write[] {
  const writes: Write[] = []
  const { supabase, findCalls: calls } = createRowsMockSupabase(
    {
      transactions: [
        { id: TX, company_id: 'company-1', potential_supplier_invoice_id: suggestion },
        { id: TX_OTHER_COMPANY, company_id: 'company-2', potential_supplier_invoice_id: SUGGESTED },
      ],
      payment_match_log: [],
      bank_transaction_parts: [{ id: 'part-1', company_id: 'company-1', transaction_id: TX, suggested_supplier_invoice_id: suggestion }],
    },
    writes,
    {
      answerWrite: (write) => {
        if (write.table === 'transactions') return { data: changedMeanwhile ? [] : [{ id: TX }], error: null }
        return recordRefused ? { data: null, error: { code: '42501', message: 'refused' } } : undefined
      },
    },
  )
  findCalls = calls
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase })
  return writes
}

const dismiss = async (id: string, body: unknown = { supplier_invoice_id: SUGGESTED }) =>
  parseJsonResponse<{ data?: { cleared: boolean }; error?: { code: string } }>(
    await POST(
      createMockRequest(`/api/transactions/${id}/dismiss-supplier-suggestion`, { method: 'POST', body: body as Record<string, unknown> }),
      createMockRouteParams({ id }),
    ),
  )

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('POST /api/transactions/[id]/dismiss-supplier-suggestion', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: null,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await dismiss(TX)).status).toBe(401)
  })

  it('returns 403 for a viewer, and writes nothing', async () => {
    const writes = signIn()
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
    expect((await dismiss(TX)).status).toBe(403)
    expect(writes).toEqual([])
  })

  it('returns 400 without the invoice the person saw', async () => {
    const writes = signIn()
    expect((await dismiss(TX, {})).status).toBe(400)
    expect((await dismiss(TX, { supplier_invoice_id: 'not-a-uuid' })).status).toBe(400)
    expect(writes).toEqual([])
  })

  it('returns 404 for a row of another company, and writes nothing', async () => {
    const writes = signIn()
    const { status, body } = await dismiss(TX_OTHER_COMPANY)
    expect(status).toBe(404)
    expect(body.error?.code).toBe('TX_CATEGORIZE_TX_NOT_FOUND')
    expect(writes).toEqual([])
  })

  it('records the pair with its company, then clears the suggestion, and books or links nothing', async () => {
    const writes = signIn()
    const { status, body } = await dismiss(TX)
    expect(status).toBe(200)
    expect(body).toEqual({ data: { cleared: true } })
    expect(writes).toEqual([
      {
        table: 'payment_match_log',
        method: 'insert',
        row: expect.objectContaining({
          company_id: 'company-1',
          user_id: 'user-1',
          transaction_id: TX,
          supplier_invoice_id: SUGGESTED,
          action: 'suggestion_cleared',
          previous_state: { potential_supplier_invoice_id: SUGGESTED },
        }),
      },
      {
        table: 'bank_transaction_parts',
        method: 'update',
        row: { suggested_supplier_invoice_id: null, suggestion_reason: null },
      },
      { table: 'transactions', method: 'update', row: { potential_supplier_invoice_id: null } },
    ])
    // Only the part that suggests this invoice, on this row of this company.
    expect(findCalls('bank_transaction_parts', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['transaction_id', TX],
      ['suggested_supplier_invoice_id', SUGGESTED],
    ])
  })

  it('writes nothing when the row points at another invoice by now, or at none', async () => {
    for (const now of [NEWER, null]) {
      const writes = signIn(now)
      const { status, body } = await dismiss(TX)
      expect(status).toBe(200)
      expect(body).toEqual({ data: { cleared: false } })
      expect(writes).toEqual([])
    }
  })

  it('clears only the suggestion the person saw, when the row changes between the read and the write', async () => {
    signIn(SUGGESTED, { changedMeanwhile: true })
    const { status, body } = await dismiss(TX)
    expect(status).toBe(200)
    expect(body).toEqual({ data: { cleared: false } })
    // The update's own filter: the read before it asks for the row by id alone.
    expect(findCalls('transactions', 'eq')).toContainEqual(['potential_supplier_invoice_id', SUGGESTED])
  })

  it('fails with the suggestion still on the row when the pair could not be recorded', async () => {
    const writes = signIn(SUGGESTED, { recordRefused: true })
    expect((await dismiss(TX)).status).toBe(500)
    expect(writes.filter((w) => w.table === 'transactions')).toEqual([])
  })
})
