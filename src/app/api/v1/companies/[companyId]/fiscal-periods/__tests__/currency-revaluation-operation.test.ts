/**
 * POST /api/v1/companies/:companyId/fiscal-periods/:id/currency-revaluation
 * records its outcome on the operation: a closing rate Riksbanken has not
 * published yet fails it with a code of its own and names the rate, so a
 * client knows to run it again, and any other failure with
 * CURRENCY_REVALUATION_FAILED.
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
vi.mock('@/lib/bookkeeping/currency-revaluation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/currency-revaluation')>()),
  executeCurrencyRevaluation: vi.fn(),
}))
vi.mock('@/lib/api/v1/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/v1/operations')>()),
  startOperation: vi.fn(),
  completeOperation: vi.fn(),
  failOperation: vi.fn(),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { completeOperation, failOperation, startOperation } from '@/lib/api/v1/operations'
import { ClosingRateUnavailableError, executeCurrencyRevaluation } from '@/lib/bookkeeping/currency-revaluation'
import { RevaluationDayNotOverError } from '@/lib/bookkeeping/errors'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { createRowsMockSupabase } from '@/tests/helpers'
import { POST } from '../[id]/currency-revaluation/route'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OPERATION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

async function revalue() {
  return POST(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/fiscal-periods/${PERIOD_ID}/currency-revaluation`, {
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
      fiscal_periods: [{ id: PERIOD_ID, company_id: COMPANY_ID, period_end: '2026-12-31' }],
    }).supabase as never,
  )
  vi.mocked(startOperation).mockResolvedValue({ id: OPERATION_ID } as never)
})

describe('POST /fiscal-periods/:id/currency-revaluation', () => {
  it('fails the operation with FX_CLOSING_RATE_UNAVAILABLE and names the rate it waits for', async () => {
    const missingRates = [{ currency: 'EUR' as const, date: '2026-12-31' }]
    vi.mocked(executeCurrencyRevaluation).mockRejectedValue(new ClosingRateUnavailableError(missingRates))

    expect((await revalue()).status).toBe(202)

    expect(vi.mocked(executeCurrencyRevaluation).mock.calls[0]?.[2]).toBe('2026-12-31')
    expect(vi.mocked(failOperation).mock.calls[0]?.[1]).toEqual({
      id: OPERATION_ID,
      error: {
        code: 'FX_CLOSING_RATE_UNAVAILABLE',
        message: getErrorEntry('FX_CLOSING_RATE_UNAVAILABLE')!.message_en,
        details: { missingRates },
      },
    })
    expect(completeOperation).not.toHaveBeenCalled()
  })

  it('fails it with FX_REVALUATION_DAY_NOT_OVER and names the first day it can be run', async () => {
    vi.mocked(executeCurrencyRevaluation).mockRejectedValue(new RevaluationDayNotOverError('2026-12-31', '2027-01-01'))

    expect((await revalue()).status).toBe(202)

    expect(vi.mocked(failOperation).mock.calls[0]?.[1]).toEqual({
      id: OPERATION_ID,
      error: {
        code: 'FX_REVALUATION_DAY_NOT_OVER',
        message: expect.stringContaining('from 2027-01-01'),
        details: { closing_date: '2026-12-31', first_day: '2027-01-01' },
      },
    })
    expect(completeOperation).not.toHaveBeenCalled()
  })

  it('fails it with CURRENCY_REVALUATION_FAILED for any other failure', async () => {
    vi.mocked(executeCurrencyRevaluation).mockRejectedValue(new Error('Kunde inte läsa kundreskontran'))

    expect((await revalue()).status).toBe(202)

    expect(vi.mocked(failOperation).mock.calls[0]?.[1]).toMatchObject({
      id: OPERATION_ID,
      error: { code: 'CURRENCY_REVALUATION_FAILED' },
    })
  })
})
