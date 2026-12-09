/**
 * Tests for PUT /api/bookkeeping/journal-entries/[id]/eu-sale-buyer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueueMany, reset } = createQueuedMockSupabase()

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

vi.mock('@/lib/core/bookkeeping/correction-chain', async (orig) => ({
  ...(await orig<typeof import('@/lib/core/bookkeeping/correction-chain')>()),
  correctionChainRoot: vi.fn(async (_s: unknown, _c: string, entry: { id: string }) => ({ id: entry.id, source_type: 'manual', source_id: null })),
}))
vi.mock('@/lib/core/bookkeeping/journal-entry-references', async (orig) => ({
  ...(await orig<typeof import('@/lib/core/bookkeeping/journal-entry-references')>()),
  getInvoicesExplainingJournalEntries: vi.fn(async () => new Map()),
}))
vi.mock('@/lib/reports/periodisk-sammanstallning', async (orig) => ({
  ...(await orig<typeof import('@/lib/reports/periodisk-sammanstallning')>()),
  resolvePsAccountBuckets: vi.fn(async () => new Map([['3308', 'services']])),
  declarationCountsEntry: vi.fn(async () => true),
}))

import { PUT } from '../route'

const ENTRY_ID = '11111111-1111-4111-8111-111111111111'
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222'
const idParams = { params: Promise.resolve({ id: ENTRY_ID }) }

function put(body: unknown) {
  return PUT(
    createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_ID}/eu-sale-buyer`, { method: 'PUT', body }),
    idParams,
  )
}

const entry = {
  id: ENTRY_ID,
  status: 'posted',
  voucher_series: 'A',
  voucher_number: 179,
  entry_date: '2026-05-12',
  description: 'Inbetalning',
  source_type: 'manual',
  source_id: null,
  reverses_id: null,
  correction_of_id: null,
  journal_entry_lines: [{ account_number: '1930' }, { account_number: '3308' }],
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('PUT /api/bookkeeping/journal-entries/[id]/eu-sale-buyer', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await put({ customer_id: CUSTOMER_ID })).status).toBe(401)
  })

  it('rejects a customer id that is not a uuid with 400', async () => {
    const { status } = await parseJsonResponse(await put({ customer_id: 'Make Sense' }))
    expect(status).toBe(400)
  })

  it('returns 404 for a verifikat it cannot see', async () => {
    enqueueMany([{ data: null }])
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await put({ customer_id: CUSTOMER_ID }))
    expect(status).toBe(404)
    expect(body.error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
  })

  it('answers the refusal for a customer outside the EU', async () => {
    enqueueMany([
      { data: entry },
      { data: null },
      { data: { id: CUSTOMER_ID, name: 'Norsk AS', country: 'NO', vat_number: 'NO123456789' } },
    ])
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await put({ customer_id: CUSTOMER_ID }))
    expect(status).toBe(422)
    expect(body.error.code).toBe('EU_SALE_BUYER_CUSTOMER_NOT_EU')
  })

  it('names the buyer on the happy path', async () => {
    enqueueMany([
      { data: entry },
      { data: null },
      { data: { id: CUSTOMER_ID, name: 'DK Buyer', country: 'DK', vat_number: 'DK12345678' } },
      { data: null },
    ])
    const { status, body } = await parseJsonResponse<{ data: { customer_id: string; sale_journal_entry_id: string } }>(
      await put({ customer_id: CUSTOMER_ID }),
    )
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ customer_id: CUSTOMER_ID, sale_journal_entry_id: ENTRY_ID })
  })

  it('removes the buyer with null', async () => {
    enqueueMany([{ data: entry }, { data: { customer_id: CUSTOMER_ID } }, { data: null }])
    const { status, body } = await parseJsonResponse<{ data: { customer_id: string | null } }>(await put({ customer_id: null }))
    expect(status).toBe(200)
    expect(body.data.customer_id).toBeNull()
  })
})
