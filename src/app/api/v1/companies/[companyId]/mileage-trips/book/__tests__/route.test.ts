/**
 * Booking milersättning through the v1 door of the operation registry
 * (src/lib/operations/mileage-trips.ts via lib/operations/v1.ts):
 *   POST /api/v1/companies/:companyId/mileage-trips/book
 *
 * The booking rules themselves (claim, verifikat lines, counter account per
 * legal form) are bookMileagePeriod's and tested in src/lib/mileage. Here:
 * auth and scope, the request contract, every service refusal answered as a
 * registry code (never a bare 500), a dry run that only previews, and a
 * preview_token that refuses a booking whose trip set moved.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
const previewMock = vi.fn()
const bookMock = vi.fn()
vi.mock('@/lib/mileage/mileage-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/mileage/mileage-service')>('@/lib/mileage/mileage-service')
  return {
    ...actual,
    previewMileagePeriod: (...args: unknown[]) => previewMock(...args),
    bookMileagePeriod: (...args: unknown[]) => bookMock(...args),
  }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { POST as book } from '../route'
import { createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TRIP_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TRIP_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const EMPLOYEE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const JE_ID = '99999999-9999-4999-8999-999999999999'
const PERIOD_ID = '88888888-8888-4888-8888-888888888888'
const MEMBER = { data: { company_id: COMPANY_ID, role: 'member' }, error: null }
const URL_BOOK = `https://x.test/api/v1/companies/${COMPANY_ID}/mileage-trips/book`
const companyParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }

const OCTOBER = { from: '2026-10-01', to: '2026-10-31', entry_date: '2026-10-31' }
const SUMMARY = { vehicle_type: 'own_car', trip_count: 2, total_km: 228.5, total_mil: 22.85, rate_per_mil: 25, amount: 571.25 }

function post(body: unknown, query = '', headers: Record<string, string> = {}): Promise<Response> {
  return book(
    new Request(`${URL_BOOK}${query}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Idempotency-Key': crypto.randomUUID(),
        'Content-Type': 'application/json',
        ...headers,
      },
    }),
    companyParams,
  )
}

function previewOk(tripIds = [TRIP_A, TRIP_B]) {
  return {
    ok: true,
    trips: tripIds.map((id) => ({ id, employee_id: null })),
    entityType: 'aktiebolag',
    counterAccount: '2893',
    periodId: PERIOD_ID,
    summaries: [SUMMARY],
    totalAmount: 571.25,
    totalMil: 22.85,
  }
}

const booked = {
  ok: true,
  journalEntryId: JE_ID,
  voucherNumber: 214,
  voucherSeries: 'A',
  tripCount: 2,
  totalAmount: 571.25,
  counterAccount: '2893',
  tripIds: [TRIP_A, TRIP_B],
  summaries: [SUMMARY],
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'iPhone',
    scopes: ['payroll:read', 'payroll:write', 'bookkeeping:write'],
    mode: 'live',
  })
  mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: MEMBER }).supabase)
})

describe('POST /api/v1/companies/:companyId/mileage-trips/book', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await post(OCTOBER)).status).toBe(401)
    expect(bookMock).not.toHaveBeenCalled()
  })

  it('403 without bookkeeping:write: logging trips (payroll:write) does not reach the books', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY_ID,
      scopes: ['payroll:read', 'payroll:write'],
      mode: 'live',
    })
    expect((await post(OCTOBER)).status).toBe(403)
    expect(bookMock).not.toHaveBeenCalled()
  })

  it('400 VALIDATION_ERROR for a range across a year end, a reversed range, a bad date or an unknown counter account', async () => {
    for (const body of [
      { ...OCTOBER, from: '2025-12-01', to: '2026-01-31' },
      { ...OCTOBER, from: '2026-10-31', to: '2026-10-01' },
      { ...OCTOBER, entry_date: '2026-13-01' },
      { ...OCTOBER, counter_account: '6000' },
    ]) {
      const res = await post(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    }
    expect(bookMock).not.toHaveBeenCalled()
  })

  it('books the period and answers the verifikat, the counter account and the booked trips (201)', async () => {
    bookMock.mockResolvedValue(booked)
    const res = await post({ ...OCTOBER, employee_id: EMPLOYEE_ID, counter_account: '2820' })
    expect(res.status).toBe(201)
    expect((await res.json()).data).toEqual({
      journal_entry_id: JE_ID,
      voucher_series: 'A',
      voucher_number: 214,
      trip_count: 2,
      total_amount: 571.25,
      counter_account: '2893',
      mileage_trip_ids: [TRIP_A, TRIP_B],
      summaries: [SUMMARY],
    })
    expect(bookMock).toHaveBeenCalledTimes(1)
    const [, companyId, userId, params] = bookMock.mock.calls[0]
    expect(companyId).toBe(COMPANY_ID)
    expect(userId).toBe('user-1')
    expect(params).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
      entryDate: '2026-10-31',
      counterAccount: '2820',
      employeeId: EMPLOYEE_ID,
    })
  })

  it('leaves the counter account to the legal form default when omitted', async () => {
    bookMock.mockResolvedValue(booked)
    await post(OCTOBER)
    expect(bookMock.mock.calls[0][3]).toMatchObject({ counterAccount: null })
  })

  it.each([
    [{ ok: false, code: 'NO_TRIPS' }, 400, 'MILEAGE_NO_DRAFT_TRIPS'],
    [{ ok: false, code: 'MIXED_EMPLOYEES' }, 400, 'MILEAGE_MIXED_EMPLOYEES'],
    [{ ok: false, code: 'PERIOD_NOT_OPEN' }, 400, 'PERIOD_LOCKED'],
    [{ ok: false, code: 'CLAIM_LOST' }, 409, 'MILEAGE_TRIPS_CHANGED'],
    [{ ok: false, code: 'TRIPS_CHANGED' }, 409, 'MILEAGE_TRIPS_CHANGED'],
  ])('answers the refusal %o as %i %s', async (result, status, code) => {
    bookMock.mockResolvedValue(result)
    const res = await post(OCTOBER)
    expect(res.status).toBe(status)
    expect((await res.json()).error.code).toBe(code)
  })

  it('answers a counter account the legal form refuses with the allowed accounts', async () => {
    bookMock.mockResolvedValue({ ok: false, code: 'COUNTER_ACCOUNT_NOT_ALLOWED', allowed: ['2018', '1930'] })
    const res = await post({ ...OCTOBER, counter_account: '2893' })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('MILEAGE_COUNTER_ACCOUNT_NOT_ALLOWED')
    expect(body.error.details).toMatchObject({ allowed: ['2018', '1930'] })
  })

  it('names the verifikat when it was created but the trips could not all be stamped (500)', async () => {
    bookMock.mockResolvedValue({ ok: false, code: 'STAMP_FAILED', journalEntryId: JE_ID, voucher: 'A7' })
    const res = await post(OCTOBER)
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error.code).toBe('MILEAGE_STAMP_FAILED')
    expect(body.error.details).toMatchObject({ journal_entry_id: JE_ID, voucher: 'A7' })
  })

  it('a dry run previews the trips, amounts and accounts with a preview_token and books nothing', async () => {
    previewMock.mockResolvedValue(previewOk())
    const res = await post(OCTOBER, '?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toEqual({
      entry_date: '2026-10-31',
      trip_count: 2,
      total_amount: 571.25,
      debit_account: '7331',
      counter_account: '2893',
      mileage_trip_ids: [TRIP_A, TRIP_B],
      summaries: [SUMMARY],
    })
    expect(body.data.preview_token).toMatch(/^pv1\./)
    expect(bookMock).not.toHaveBeenCalled()
  })

  it('a dry run names the räkenskapsår the booking opens', async () => {
    previewMock.mockResolvedValue({ ...previewOk(), periodId: '', opensFiscalYear: { start: '2027-01-01', end: '2027-12-31' } })
    const res = await post({ ...OCTOBER, entry_date: '2027-01-04' }, '?dry_run=true')
    expect((await res.json()).data.preview).toMatchObject({ entry_date: '2027-01-04', opens_fiscal_year: { start: '2027-01-01', end: '2027-12-31' } })
  })

  it('a dry run answers the same refusal codes as the booking', async () => {
    previewMock.mockResolvedValue({ ok: false, code: 'NO_TRIPS' })
    const res = await post(OCTOBER, '?dry_run=true')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('MILEAGE_NO_DRAFT_TRIPS')
  })

  it('books with the dry run\'s preview_token while the trip set is unchanged', async () => {
    previewMock.mockResolvedValue(previewOk())
    const token = (await (await post(OCTOBER, '?dry_run=true')).json()).data.preview_token
    bookMock.mockResolvedValue(booked)
    const res = await post(OCTOBER, '', { 'Preview-Token': token })
    expect(res.status).toBe(201)
    expect(bookMock).toHaveBeenCalledTimes(1)
  })

  it('refuses with 409 PREVIEW_STALE and books nothing when a trip was logged after the dry run', async () => {
    previewMock.mockResolvedValue(previewOk([TRIP_A]))
    const token = (await (await post(OCTOBER, '?dry_run=true')).json()).data.preview_token
    previewMock.mockResolvedValue(previewOk([TRIP_A, TRIP_B]))
    const res = await post(OCTOBER, '', { 'Preview-Token': token })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('PREVIEW_STALE')
    expect(bookMock).not.toHaveBeenCalled()
  })
})
