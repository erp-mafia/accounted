/**
 * POST /api/v1/companies/:companyId/fiscal-periods/:id/year-end records its
 * outcome on the operation: a year with no result to carry into equity fails
 * it with the code the API reference names, any other failure with
 * YEAR_END_FAILED.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/core/bookkeeping/year-end-service', () => ({ executeYearEndClosing: vi.fn() }))
vi.mock('@/lib/api/v1/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/v1/operations')>()),
  startOperation: vi.fn(),
  completeOperation: vi.fn(),
  failOperation: vi.fn(),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { failOperation, startOperation } from '@/lib/api/v1/operations'
import { ClosingRateUnavailableError } from '@/lib/bookkeeping/currency-revaluation'
import { nothingToClose } from '@/lib/core/bookkeeping/nothing-to-close'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { createRowsMockSupabase } from '@/tests/helpers'
import { POST } from '../[id]/year-end/route'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OPERATION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

async function closeYear() {
  return POST(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/fiscal-periods/${PERIOD_ID}/year-end`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': crypto.randomUUID() },
    }),
    { params: Promise.resolve({ companyId: COMPANY_ID, id: PERIOD_ID }) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'key-1',
    scopes: ['bookkeeping:write'],
    mode: 'live',
  } as never)
  vi.mocked(createServiceClientNoCookies).mockReturnValue(
    createRowsMockSupabase({
      company_members: [{ user_id: 'user-1', company_id: COMPANY_ID, role: 'owner' }],
      companies: [{ id: COMPANY_ID, entity_type: 'aktiebolag', archived_at: null }],
      fiscal_periods: [{ id: PERIOD_ID, company_id: COMPANY_ID }],
    }).supabase as never,
  )
  vi.mocked(startOperation).mockResolvedValue({ id: OPERATION_ID } as never)
})

describe('POST /fiscal-periods/:id/year-end: a year with nothing to close', () => {
  it.each([
    ['YEAR_END_NO_ACTIVITY', []],
    ['YEAR_END_RESULT_ZERO', [{ account_number: '3001', account_name: 'Försäljning', amount: 500 }]],
  ])('fails the operation with %s', async (code, resultAccountSummary) => {
    vi.mocked(executeYearEndClosing).mockRejectedValue(nothingToClose({ closingLines: [], resultAccountSummary }))

    expect((await closeYear()).status).toBe(202)
    expect(vi.mocked(failOperation).mock.calls[0]?.[1]).toEqual({
      id: OPERATION_ID,
      error: { code, message: getErrorEntry(code)!.message_en },
    })
  })

  it('fails the operation with YEAR_END_FAILED for any other failure', async () => {
    vi.mocked(executeYearEndClosing).mockRejectedValue(new Error('Bokslutsverifikationen balanserar inte'))

    expect((await closeYear()).status).toBe(202)
    expect(vi.mocked(failOperation).mock.calls[0]?.[1]).toMatchObject({ id: OPERATION_ID, error: { code: 'YEAR_END_FAILED' } })
  })

  it('names the closing rate it waits for', async () => {
    const missingRates = [{ currency: 'EUR' as const, date: '2026-12-31' }]
    vi.mocked(executeYearEndClosing).mockRejectedValue(new ClosingRateUnavailableError(missingRates))

    expect((await closeYear()).status).toBe(202)
    expect(vi.mocked(failOperation).mock.calls[0]?.[1]).toMatchObject({
      error: { code: 'YEAR_END_FAILED', details: { missingRates } },
    })
  })
})
