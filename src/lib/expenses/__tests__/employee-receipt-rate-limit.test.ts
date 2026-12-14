/**
 * Unit tests for lib/expenses/employee-receipt-rate-limit.ts: a receipt an
 * employee sends is counted by their own login, in a minute window and a day
 * window, and never against the company's upload limit.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import {
  checkEmployeeReceiptRateLimit,
  EMPLOYEE_RECEIPT_DAY_MAX,
  EMPLOYEE_RECEIPT_MINUTE_MAX,
} from '@/lib/expenses/employee-receipt-rate-limit'

vi.mock('@/lib/auth/rate-limit-http', () => ({
  checkRateLimit: vi.fn(async () => ({ ok: true })),
}))

const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function refusal(retryAfter?: string) {
  const response = NextResponse.json({ error: 'limited' }, { status: 429 })
  if (retryAfter) response.headers.set('Retry-After', retryAfter)
  return { ok: false, response }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('checkEmployeeReceiptRateLimit', () => {
  it('counts the receipt by the login, in a minute window and a day window', async () => {
    expect(await checkEmployeeReceiptRateLimit(LOGIN_ID)).toEqual({ ok: true })
    expect(vi.mocked(checkRateLimit).mock.calls.map(([options]) => options)).toEqual([
      {
        prefix: 'employee_expenses:receipt:minute',
        identifier: LOGIN_ID,
        maxRequests: EMPLOYEE_RECEIPT_MINUTE_MAX,
        windowMs: 60_000,
      },
      {
        prefix: 'employee_expenses:receipt:day',
        identifier: LOGIN_ID,
        maxRequests: EMPLOYEE_RECEIPT_DAY_MAX,
        windowMs: 86_400_000,
      },
    ])
  })

  it('stops at the minute window, with when to come back, and counts nothing against the day', async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce(refusal('42'))
    expect(await checkEmployeeReceiptRateLimit(LOGIN_ID)).toEqual({ ok: false, scope: 'minute', retryAfterSec: 42 })
    expect(checkRateLimit).toHaveBeenCalledTimes(1)
  })

  it('stops at the day window, and waits a minute when the limiter names no time', async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(refusal())
    expect(await checkEmployeeReceiptRateLimit(LOGIN_ID)).toEqual({ ok: false, scope: 'day', retryAfterSec: 60 })
  })
})
