/**
 * Tests for the v1 worked-days endpoints (payroll operator gaps).
 *
 * GET/PUT/DELETE /employees/{id}/worked-days. Same harness as the absence
 * route: the real withApiV1 wrapper, validateApiKey mocked with scopes, a
 * per-table flexible Supabase mock injected through createServiceClientNoCookies.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `worked-days route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
    )
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})

vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET as listWorkedDays, PUT as putWorkedDays, DELETE as deleteWorkedDays } from '../route'
import { createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'user-1'
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/employees/${EMPLOYEE_ID}/worked-days`

const SAMPLE_DAY = {
  id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  work_date: '2026-03-02',
  hours: 8,
  start_time: '22:00:00',
  end_time: '06:00:00',
  notes: null,
  salary_run_employee_id: null,
  created_at: '2026-03-02T08:00:00Z',
  updated_at: '2026-03-02T08:00:00Z',
}

const OWNER_MEMBERSHIP = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }

/** April 2026 pay month, booked, reading March ("previous_month"): locks 2026-03-01..31. */
const BOOKED_RUN_APRIL_READS_MARCH = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  status: 'booked',
  period_year: 2026,
  period_month: 4,
  deviation_period_start: '2026-03-01',
  deviation_period_end: '2026-03-31',
}

function makeRequest(url: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      ...(init?.headers ?? {}),
    },
  })
}

function routeParams(companyId: string, id: string) {
  return { params: Promise.resolve({ companyId, id }) }
}

function grantScopes(scopes: string[], mode: 'live' | 'test' = 'live') {
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes,
    mode,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  grantScopes(['payroll:read', 'payroll:write'])
})

describe('GET /api/v1/companies/:companyId/employees/:id/worked-days', () => {
  it('lists worked days with qualified ids and the shift window', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: OWNER_MEMBERSHIP,
        employees: { data: { id: EMPLOYEE_ID }, error: null },
        salary_worked_days: { data: [SAMPLE_DAY], error: null },
      }).supabase,
    )

    const res = await listWorkedDays(
      makeRequest(`${BASE}?from=2026-03-01&to=2026-03-31`),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toEqual({
      salary_worked_day_id: SAMPLE_DAY.id,
      work_date: '2026-03-02',
      hours: 8,
      start_time: '22:00:00',
      end_time: '06:00:00',
      shifts: [{ start_time: '22:00:00', end_time: '06:00:00' }],
      notes: null,
      carried_to_run_id: null,
      created_at: SAMPLE_DAY.created_at,
      updated_at: SAMPLE_DAY.updated_at,
    })
    expect(body.data[0].id).toBeUndefined()
    expect(body.data[0].salary_run_employee_id).toBeUndefined()
  })

  it('rejects a missing from/to with 400', async () => {
    mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: OWNER_MEMBERSHIP }).supabase)
    const res = await listWorkedDays(makeRequest(BASE), routeParams(COMPANY_ID, EMPLOYEE_ID))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects a reversed range (from > to) with VALIDATION_ERROR', async () => {
    mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: OWNER_MEMBERSHIP }).supabase)
    const res = await listWorkedDays(
      makeRequest(`${BASE}?from=2026-03-31&to=2026-03-01`),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects a range beyond 92 days with VALIDATION_ERROR and max_days in details', async () => {
    const supabaseMock = createTableMockSupabase({ company_members: OWNER_MEMBERSHIP })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)
    const res = await listWorkedDays(
      makeRequest(`${BASE}?from=2026-01-01&to=2026-12-31`),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.max_days).toBe(92)
    expect(supabaseMock.tables()).not.toContain('salary_worked_days')
  })

  it('accepts a range of exactly 92 days', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: OWNER_MEMBERSHIP,
        employees: { data: { id: EMPLOYEE_ID }, error: null },
        salary_worked_days: { data: [], error: null },
      }).supabase,
    )
    const res = await listWorkedDays(
      makeRequest(`${BASE}?from=2026-01-01&to=2026-04-02`),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(200)
  })

  it('returns 404 EMPLOYEE_NOT_FOUND for an unknown employee', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: OWNER_MEMBERSHIP,
        employees: { data: null, error: null },
      }).supabase,
    )
    const res = await listWorkedDays(
      makeRequest(`${BASE}?from=2026-03-01&to=2026-03-31`),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('EMPLOYEE_NOT_FOUND')
  })

  it('rejects keys without payroll:read scope', async () => {
    grantScopes(['invoices:read'])
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)
    const res = await listWorkedDays(
      makeRequest(`${BASE}?from=2026-03-01&to=2026-03-31`),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(403)
  })
})

describe('PUT /api/v1/companies/:companyId/employees/:id/worked-days', () => {
  const validBody = {
    days: [
      { work_date: '2026-03-02', hours: 8, start_time: '22:00', end_time: '06:00' },
      { work_date: '2026-03-03', hours: 4, notes: 'Halvdag' },
    ],
  }

  it('upserts the days in one statement on the natural key (happy path)', async () => {
    const stored = [
      SAMPLE_DAY,
      {
        ...SAMPLE_DAY,
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        work_date: '2026-03-03',
        hours: 4,
        start_time: null,
        end_time: null,
        notes: 'Halvdag',
      },
    ]
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: { id: EMPLOYEE_ID }, error: null },
      salary_worked_days: { data: stored, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)

    const res = await putWorkedDays(
      makeRequest(BASE, { method: 'PUT', body: JSON.stringify(validBody) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.count).toBe(2)
    expect(body.data.days[0].salary_worked_day_id).toBe(SAMPLE_DAY.id)
    expect(body.data.days[0].id).toBeUndefined()
    expect(body.data.days[1]).toMatchObject({ work_date: '2026-03-03', hours: 4, notes: 'Halvdag' })

    // Exactly one write against salary_worked_days, as an upsert on the
    // unique index (employee_id, work_date), with every field of each day.
    const writes = supabaseMock.calls.filter(
      (c) => c.table === 'salary_worked_days' && c.method === 'upsert',
    )
    expect(writes).toHaveLength(1)
    // The register lock reads the days' carry first, then the one write.
    expect(supabaseMock.tables().filter((t) => t === 'salary_worked_days')).toHaveLength(2)
    const [rows, options] = writes[0].args as [Array<Record<string, unknown>>, { onConflict: string }]
    expect(options.onConflict).toBe('employee_id,work_date')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({
      company_id: COMPANY_ID,
      employee_id: EMPLOYEE_ID,
      work_date: '2026-03-02',
      hours: 8,
      start_time: '22:00',
      end_time: '06:00',
      shifts: null,
      notes: null,
      salary_run_employee_id: null,
      carried_to_run_id: null,
    })
    expect(rows[1]).toMatchObject({ work_date: '2026-03-03', hours: 4, start_time: null, end_time: null, notes: 'Halvdag' })
  })

  const put = (days: unknown[], query = '') => {
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: { id: EMPLOYEE_ID }, error: null },
      salary_worked_days: { data: [], error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)
    return putWorkedDays(
      makeRequest(`${BASE}${query}`, { method: 'PUT', body: JSON.stringify({ days }) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    ).then((res) => ({ res, stored: supabaseMock.findCall('salary_worked_days', 'upsert')?.[0] as Array<Record<string, unknown>> | undefined }))
  }

  it('takes a day with a break or two shifts, and counts the hours from them when none are sent', async () => {
    const shifts = [
      { start_time: '12:00', end_time: '16:00' },
      { start_time: '17:00', end_time: '21:00' },
    ]
    const { res, stored } = await put([
      { work_date: '2026-03-07', shifts },
      // The hours sent are the ones paid.
      { work_date: '2026-03-14', hours: 7.5, shifts },
      // One shift is stored as start_time and end_time, however it was sent.
      { work_date: '2026-03-21', shifts: [{ start_time: '22:00', end_time: '06:00' }] },
    ])
    expect(res.status).toBe(200)
    expect(stored?.map((row) => [row.hours, row.start_time, row.end_time, (row.shifts as unknown[] | null)?.length ?? null])).toEqual([
      [8, '12:00:00', '21:00:00', 2],
      [7.5, '12:00:00', '21:00:00', 2],
      [8, '22:00:00', '06:00:00', null],
    ])
  })

  it('takes a day back as it answered it: both forms when they agree, and an empty list for no times', async () => {
    const shifts = [{ start_time: '12:00:00', end_time: '16:00:00' }, { start_time: '17:00:00', end_time: '21:00:00' }]
    const { res, stored } = await put([
      { work_date: '2026-03-07', hours: 8, start_time: '12:00:00', end_time: '21:00:00', shifts },
      { work_date: '2026-03-08', hours: 4, shifts: [] },
      { work_date: '2026-03-09', hours: 24, start_time: '00:00:00', end_time: '24:00:00', shifts: [{ start_time: '00:00:00', end_time: '24:00:00' }] },
    ])
    expect(res.status).toBe(200)
    expect(stored?.[0]).toMatchObject({ start_time: '12:00:00', end_time: '21:00:00', shifts })
    expect(stored?.[1]).toMatchObject({ hours: 4, start_time: null, end_time: null, shifts: null })
    expect(stored?.[2]).toMatchObject({ hours: 24, start_time: '00:00:00', end_time: '24:00:00', shifts: null })
  })

  it('refuses a time that does not exist with 400, on a dry run and for real', async () => {
    for (const query of ['?dry_run=true', '']) {
      for (const day of [
        { work_date: '2026-03-02', hours: 8, start_time: '25:00', end_time: '06:00' },
        { work_date: '2026-03-02', hours: 8, start_time: '12:60', end_time: '20:00' },
        { work_date: '2026-03-02', shifts: [{ start_time: '08:00', end_time: '99:99' }] },
        { work_date: '2026-03-02', shifts: [{ start_time: 'morning', end_time: '12:00' }] },
        // The one time beside the shifts that has no such hour, and the shifts themselves are fine.
        { work_date: '2026-03-02', start_time: '25:00', end_time: '16:00', shifts: [{ start_time: '08:00', end_time: '16:00' }] },
      ]) {
        const { res, stored } = await put([day], query)
        expect(res.status).toBe(400)
        const body = await res.json()
        expect(body.error.code).toBe('VALIDATION_ERROR')
        expect(JSON.stringify(body.error.details.issues)).toContain('from 00:00 to 24:00')
        expect(stored).toBeUndefined()
      }
    }
    // 24:00 is the end of the day, and was always taken.
    expect((await put([{ work_date: '2026-03-02', hours: 8, start_time: '16:00', end_time: '24:00' }])).res.status).toBe(200)
  })

  it('refuses shifts it cannot place, times that say something else than the shifts, and a day without hours', async () => {
    const shifts = [{ start_time: '17:00', end_time: '20:00' }, { start_time: '10:00', end_time: '13:00' }]
    const issueOf = async (day: unknown) => {
      const { res, stored } = await put([day])
      expect(res.status).toBe(400)
      expect(stored).toBeUndefined()
      return (await res.json()).error.details.issues[0] as { field: string; message: string }
    }
    expect(await issueOf({ work_date: '2026-03-07', hours: 6, shifts })).toMatchObject({ field: 'days.0.shifts.1', message: expect.stringContaining('in the order they were worked') })
    expect(await issueOf({ work_date: '2026-03-07', hours: 3, shifts: shifts.slice(0, 1), start_time: '17:00', end_time: '21:00' })).toMatchObject({ field: 'days.0.shifts' })
    expect(await issueOf({ work_date: '2026-03-07' })).toMatchObject({ field: 'days.0.hours' })
    expect(await issueOf({ work_date: '2026-03-07', shifts: [] })).toMatchObject({ field: 'days.0.hours' })
  })

  it('refuses hours counted from shifts that no day has: the nights the clocks change', async () => {
    const counted = async (work_date: string, start_time: string, end_time: string, query: string) => {
      const { res, stored } = await put([{ work_date, shifts: [{ start_time, end_time }] }], query)
      return { status: res.status, stored, issue: res.status === 200 ? null : (await res.json()).error.details.issues[0] }
    }
    for (const query of ['?dry_run=true', '']) {
      // 24 October to the 25th has an hour more than the clock shows, 29 March an hour that is not there.
      for (const night of [['2026-10-24', '04:00', '03:30'], ['2026-03-29', '02:00', '03:00']]) {
        const { status, stored, issue } = await counted(night[0], night[1], night[2], query)
        expect(status).toBe(400)
        expect(issue).toMatchObject({ field: 'days.0.hours', message: expect.stringContaining('the clocks change') })
        expect(stored).toBeUndefined()
      }
    }
    expect((await counted('2026-10-23', '04:00', '03:30', '')).stored?.[0]).toMatchObject({ hours: 23.5 })
  })

  it('refuses a date that is not in the calendar', async () => {
    for (const query of ['?dry_run=true', '']) {
      const { res, stored } = await put([{ work_date: '2026-02-30', shifts: [{ start_time: '08:00', end_time: '12:00' }] }], query)
      expect(res.status).toBe(400)
      expect((await res.json()).error.details.issues[0]).toMatchObject({ field: 'days.0.work_date' })
      expect(stored).toBeUndefined()
    }
  })

  it('rejects an empty days array with 400', async () => {
    mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: OWNER_MEMBERSHIP }).supabase)
    const res = await putWorkedDays(
      makeRequest(BASE, { method: 'PUT', body: JSON.stringify({ days: [] }) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects half a shift window (start_time without end_time) with 400', async () => {
    const supabaseMock = createTableMockSupabase({ company_members: OWNER_MEMBERSHIP })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)
    const res = await putWorkedDays(
      makeRequest(BASE, {
        method: 'PUT',
        body: JSON.stringify({ days: [{ work_date: '2026-03-02', hours: 8, start_time: '22:00' }] }),
      }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.issues[0].field).toBe('days.0.start_time')
    expect(supabaseMock.tables()).not.toContain('salary_worked_days')
  })

  it('rejects more than 92 days with 400', async () => {
    const days = Array.from({ length: 93 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 0, 1 + i))
      return { work_date: d.toISOString().slice(0, 10), hours: 8 }
    })
    mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: OWNER_MEMBERSHIP }).supabase)
    const res = await putWorkedDays(
      makeRequest(BASE, { method: 'PUT', body: JSON.stringify({ days }) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(400)
  })

  it('rejects the same work_date twice in one request with 400', async () => {
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: { id: EMPLOYEE_ID }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)
    const res = await putWorkedDays(
      makeRequest(BASE, {
        method: 'PUT',
        body: JSON.stringify({
          days: [
            { work_date: '2026-03-02', hours: 8 },
            { work_date: '2026-03-02', hours: 4 },
          ],
        }),
      }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.duplicate_dates).toEqual(['2026-03-02'])
    expect(supabaseMock.tables()).not.toContain('salary_worked_days')
  })

  it('maps the shared 24h trigger to 409 ABSENCE_HOURS_CONFLICT', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: OWNER_MEMBERSHIP,
        employees: { data: { id: EMPLOYEE_ID }, error: null },
        salary_worked_days: [
          { data: [], error: null }, // the register lock: nothing registered on the days
          {
            data: null,
            error: {
              code: '23514',
              message:
                'Total tid (arbete + frånvaro) för 2026-03-02 får inte överstiga 24 timmar (försökte boka 20, befintligt 8)',
            },
          },
        ],
      }).supabase,
    )

    const res = await putWorkedDays(
      makeRequest(BASE, { method: 'PUT', body: JSON.stringify(validBody) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('ABSENCE_HOURS_CONFLICT')
    expect(body.error.details.message).toMatch(/Total tid/)
  })

  it('refuses dates a booked run has already read through its deviation window: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN, nothing written', async () => {
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: { id: EMPLOYEE_ID }, error: null },
      salary_runs: { data: [BOOKED_RUN_APRIL_READS_MARCH], error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)

    const res = await putWorkedDays(
      makeRequest(BASE, { method: 'PUT', body: JSON.stringify(validBody) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
    expect(body.error.details).toMatchObject({
      salary_run_id: BOOKED_RUN_APRIL_READS_MARCH.id,
      status: 'booked',
      deviation_period_start: '2026-03-01',
      deviation_period_end: '2026-03-31',
      locked_dates: ['2026-03-02', '2026-03-03'],
      settled: true,
      reason: 'late_day_needs_later_run',
    })
    expect(supabaseMock.findCall('salary_worked_days', 'upsert')).toBeUndefined()
  })

  it('returns 404 EMPLOYEE_NOT_FOUND without writing', async () => {
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)
    const res = await putWorkedDays(
      makeRequest(BASE, { method: 'PUT', body: JSON.stringify(validBody) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('EMPLOYEE_NOT_FOUND')
    expect(supabaseMock.tables()).not.toContain('salary_worked_days')
  })

  it('returns a dry-run preview of the would-be rows without writing', async () => {
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: { id: EMPLOYEE_ID }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)

    const res = await putWorkedDays(
      makeRequest(`${BASE}?dry_run=true`, { method: 'PUT', body: JSON.stringify(validBody) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.count).toBe(2)
    expect(body.data.preview.days[0]).toEqual({
      work_date: '2026-03-02',
      hours: 8,
      start_time: '22:00',
      end_time: '06:00',
      shifts: [{ start_time: '22:00', end_time: '06:00' }],
      notes: null,
      carried_to_run_id: null,
    })
    expect(body.data.preview.days[1]).toEqual({
      work_date: '2026-03-03',
      hours: 4,
      start_time: null,
      end_time: null,
      shifts: [],
      notes: 'Halvdag',
      carried_to_run_id: null,
    })
    expect(supabaseMock.findCall('salary_worked_days', 'upsert')).toBeUndefined()
  })

  it('forces TEST KEYS into dry-run on PUT', async () => {
    grantScopes(['payroll:read', 'payroll:write'], 'test')
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: { id: EMPLOYEE_ID }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)

    const res = await putWorkedDays(
      makeRequest(BASE, { method: 'PUT', body: JSON.stringify(validBody) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    expect(supabaseMock.findCall('salary_worked_days', 'upsert')).toBeUndefined()
  })

  it('rejects keys without payroll:write scope', async () => {
    grantScopes(['payroll:read'])
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)

    const res = await putWorkedDays(
      makeRequest(BASE, { method: 'PUT', body: JSON.stringify(validBody) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(403)
  })

  it('returns 401 without a bearer token', async () => {
    mockValidate.mockResolvedValue(null)
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)

    const res = await putWorkedDays(
      new Request(BASE, { method: 'PUT', body: JSON.stringify(validBody) }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(401)
  })
})

describe('DELETE /api/v1/companies/:companyId/employees/:id/worked-days', () => {
  it('deletes the range and returns deleted_count', async () => {
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: { id: EMPLOYEE_ID }, error: null },
      salary_worked_days: { data: null, error: null, count: 3 },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)

    const res = await deleteWorkedDays(
      makeRequest(`${BASE}?from=2026-03-01&to=2026-03-31`, { method: 'DELETE' }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.deleted_count).toBe(3)
    expect(
      supabaseMock.calls.some((c) => c.table === 'salary_worked_days' && c.method === 'delete'),
    ).toBe(true)
  })

  it('dry-run counts the would-be deletions without deleting', async () => {
    const supabaseMock = createTableMockSupabase({
      company_members: OWNER_MEMBERSHIP,
      employees: { data: { id: EMPLOYEE_ID }, error: null },
      salary_worked_days: { data: null, error: null, count: 2 },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)

    const res = await deleteWorkedDays(
      makeRequest(`${BASE}?from=2026-03-01&to=2026-03-31&dry_run=true`, { method: 'DELETE' }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.preview.deleted_count).toBe(2)
    expect(
      supabaseMock.calls.some((c) => c.table === 'salary_worked_days' && c.method === 'delete'),
    ).toBe(false)
  })

  it('requires from and to', async () => {
    mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: OWNER_MEMBERSHIP }).supabase)
    const res = await deleteWorkedDays(
      makeRequest(BASE, { method: 'DELETE' }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(400)
  })

  it('returns 404 EMPLOYEE_NOT_FOUND for an unknown employee', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: OWNER_MEMBERSHIP,
        employees: { data: null, error: null },
      }).supabase,
    )
    const res = await deleteWorkedDays(
      makeRequest(`${BASE}?from=2026-03-01&to=2026-03-31`, { method: 'DELETE' }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('EMPLOYEE_NOT_FOUND')
  })

  it('rejects keys without payroll:write scope', async () => {
    grantScopes(['payroll:read'])
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)
    const res = await deleteWorkedDays(
      makeRequest(`${BASE}?from=2026-03-01&to=2026-03-31`, { method: 'DELETE' }),
      routeParams(COMPANY_ID, EMPLOYEE_ID),
    )
    expect(res.status).toBe(403)
  })
})
