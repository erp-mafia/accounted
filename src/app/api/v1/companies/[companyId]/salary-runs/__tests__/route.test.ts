/**
 * Integration tests for the v1 salary-runs CRUD (Phase 5 PR-1).
 *
 * Covers list / detail / create / patch / delete on /salary-runs. The lifecycle
 * verbs (:calculate / :approve / :mark-paid / :book / :generate-agi) ship in
 * Phase 5 PR-2.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `salary-runs route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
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
import { GET as listSalaryRuns, POST as createSalaryRun } from '../route'
import {
  GET as getSalaryRun,
  PATCH as updateSalaryRun,
  DELETE as deleteSalaryRun,
} from '../[id]/route'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { SALARY_RUN_DETAIL_KEYS } from '@/lib/salary/run-detail'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const USER_ID = 'user-1'

function makeRequest(url: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': 'b1aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ...(init?.headers ?? {}),
    },
  })
}

function companyParams(companyId: string) {
  return { params: Promise.resolve({ companyId }) }
}

function detailParams(companyId: string, id: string) {
  return { params: Promise.resolve({ companyId, id }) }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['payroll:read', 'payroll:write'],
    mode: 'live',
  })
})

const SAMPLE_RUN = {
  id: RUN_ID,
  period_year: 2026,
  period_month: 5,
  payment_date: '2026-05-25',
  status: 'draft',
  voucher_series: 'L',
  total_gross: 0,
  total_tax: 0,
  total_net: 0,
  total_avgifter: 0,
  total_vacation_accrual: 0,
  total_employer_cost: 0,
  salary_entry_id: null,
  avgifter_entry_id: null,
  vacation_entry_id: null,
  agi_generated_at: null,
  agi_submitted_at: null,
  calculation_params: null,
  approved_by: null,
  approved_at: null,
  paid_at: null,
  booked_at: null,
  booked_by: null,
  notes: null,
  created_at: '2026-05-01T08:00:00Z',
  updated_at: '2026-05-01T08:00:00Z',
}

describe('GET /api/v1/companies/:companyId/salary-runs', () => {
  it('returns paginated salary runs', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: [SAMPLE_RUN], error: null },
      }).supabase,
    )

    const res = await listSalaryRuns(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toHaveLength(1)
    expect(body.data[0].period_year).toBe(2026)
    expect(body.data[0].status).toBe('draft')
  })

  it('rejects an out-of-range period_year filter', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )
    const res = await listSalaryRuns(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs?period_year=1999`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
  })

  it('rejects keys without payroll:read scope', async () => {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'wrong scope',
      scopes: ['invoices:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)

    const res = await listSalaryRuns(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(403)
  })
})

describe('GET /api/v1/companies/:companyId/salary-runs/:id', () => {
  it('returns the salary run', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: SAMPLE_RUN, error: null },
      }).supabase,
    )

    const res = await getSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.id).toBe(RUN_ID)
  })

  it('says whether the run takes its pay lines as given', async () => {
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      // The row as select('*') reads it: undocumented columns too, which the answer must drop.
      salary_runs: { data: { ...SAMPLE_RUN, external_pay_lines: true, company_id: COMPANY_ID, user_id: USER_ID }, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await getSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    const data = (await res.json()).data
    expect(data.external_pay_lines).toBe(true)
    // Read whole, so the read works before the column's migration, and projected to the documented keys.
    expect(mock.findCall('salary_runs', 'select')?.[0]).toBe('*')
    // The documented keys and the response's own handle; nothing else of the row (company_id, user_id, ...).
    expect(Object.keys(data).sort()).toEqual([...SALARY_RUN_DETAIL_KEYS, 'external_pay_lines', 'handle'].sort())
  })

  it('answers external_pay_lines false for a row without the column', async () => {
    expect(SAMPLE_RUN).not.toHaveProperty('external_pay_lines')
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: SAMPLE_RUN, error: null },
      }).supabase,
    )

    const res = await getSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    expect((await res.json()).data.external_pay_lines).toBe(false)
  })

  it('returns 404 SALARY_RUN_NOT_FOUND when missing', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: null, error: null },
      }).supabase,
    )

    const res = await getSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_NOT_FOUND')
  })
})

describe('POST /api/v1/companies/:companyId/salary-runs', () => {
  const validBody = {
    period_year: 2026,
    period_month: 5,
    payment_date: '2026-05-25',
    voucher_series: 'L',
  }

  it('creates a salary run and emits salary_run.created (happy path)', async () => {
    const emitSpy = vi.spyOn(eventBus, 'emit').mockResolvedValue()
    try {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          // 1. the previous month's run (where its window ended), 2. overlap
          // guard reads live runs, 3. the insert returns the row
          salary_runs: [
            { data: [], error: null },
            { data: [], error: null },
            { data: { ...SAMPLE_RUN, user_id: USER_ID, company_id: COMPANY_ID }, error: null },
          ],
          idempotency_keys: { data: null, error: null },
        }).supabase,
      )

      const res = await createSalaryRun(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
          method: 'POST',
          body: JSON.stringify(validBody),
        }),
        companyParams(COMPANY_ID),
      )

      expect(res.status).toBe(201)
      const body = await res.json()
      expect(body.data.id).toBe(RUN_ID)
      expect(body.data.status).toBe('draft')
      // The documented projection: no internal columns.
      expect(body.data).not.toHaveProperty('user_id')
      expect(body.data).not.toHaveProperty('company_id')
      expect(emitSpy).toHaveBeenCalledTimes(1)
      expect(emitSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'salary_run.created' }))
    } finally {
      emitSpy.mockRestore()
    }
  })

  it("books an omitted voucher_series into the company's salary series and leaves the run empty", async () => {
    const emitSpy = vi.spyOn(eventBus, 'emit').mockResolvedValue()
    try {
      const mock = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        // The standard series set: lön in K (the systemdokumentation's map).
        company_settings: {
          data: { default_voucher_series_per_source_type: { salary_payment: 'K' } },
          error: null,
        },
        // 1. the previous month's run, 2. overlap guard, 3. the insert
        salary_runs: [
          { data: [], error: null },
          { data: [], error: null },
          { data: { ...SAMPLE_RUN, voucher_series: 'K' }, error: null },
        ],
        idempotency_keys: { data: null, error: null },
      })
      mockServiceClient.mockReturnValue(mock.supabase)

      const { voucher_series: _omitted, ...bodyWithoutSeries } = validBody
      const res = await createSalaryRun(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
          method: 'POST',
          body: JSON.stringify(bodyWithoutSeries),
        }),
        companyParams(COMPANY_ID),
      )

      expect(res.status).toBe(201)
      expect(mock.payloads('salary_runs', 'insert')[0]).toMatchObject({ voucher_series: 'K' })
      // v1 documents an empty run: no roster read, no roster rows.
      expect(mock.tables()).not.toContain('employees')
      expect(mock.tables()).not.toContain('salary_run_employees')
    } finally {
      emitSpy.mockRestore()
    }
  })

  it('creates a run whose pay lines are given and answers external_pay_lines', async () => {
    const emitSpy = vi.spyOn(eventBus, 'emit').mockResolvedValue()
    try {
      const mock = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: [
          { data: [], error: null },
          { data: [], error: null },
          { data: { ...SAMPLE_RUN, external_pay_lines: true }, error: null },
        ],
        idempotency_keys: { data: null, error: null },
      })
      mockServiceClient.mockReturnValue(mock.supabase)

      const res = await createSalaryRun(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
          method: 'POST',
          body: JSON.stringify({ ...validBody, external_pay_lines: true }),
        }),
        companyParams(COMPANY_ID),
      )

      expect(res.status).toBe(201)
      expect(mock.payloads('salary_runs', 'insert')[0]).toMatchObject({ external_pay_lines: true })
      const body = await res.json()
      expect(body.data.external_pay_lines).toBe(true)
    } finally {
      emitSpy.mockRestore()
    }
  })

  it('answers external_pay_lines false for an ordinary run, also when the column is not on the row', async () => {
    const emitSpy = vi.spyOn(eventBus, 'emit').mockResolvedValue()
    try {
      const mock = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: [
          { data: [], error: null },
          { data: [], error: null },
          { data: SAMPLE_RUN, error: null },
        ],
        idempotency_keys: { data: null, error: null },
      })
      mockServiceClient.mockReturnValue(mock.supabase)

      const res = await createSalaryRun(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
          method: 'POST',
          body: JSON.stringify(validBody),
        }),
        companyParams(COMPANY_ID),
      )

      expect(res.status).toBe(201)
      expect(mock.payloads('salary_runs', 'insert')[0]).not.toHaveProperty('external_pay_lines')
      expect((await res.json()).data.external_pay_lines).toBe(false)
    } finally {
      emitSpy.mockRestore()
    }
  })

  it('returns 400 for an external_pay_lines that is not a boolean', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await createSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
        method: 'POST',
        body: JSON.stringify({ ...validBody, external_pay_lines: 'yes' }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('returns 400 for a voucher_series that is not a single A-Z letter', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await createSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
        method: 'POST',
        body: JSON.stringify({ ...validBody, voucher_series: 'LK' }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
  })

  it('returns 401 without a bearer token', async () => {
    mockValidate.mockResolvedValue({ error: 'Missing API key', status: 401 })
    const res = await createSalaryRun(
      new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
        method: 'POST',
        headers: { 'Idempotency-Key': 'b1aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        body: JSON.stringify(validBody),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(401)
  })

  it('returns 409 SALARY_RUN_DEVIATION_PERIOD_OVERLAP when another run already reads those days', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        company_settings: { data: { salary_deviation_period: 'previous_month' }, error: null },
        salary_runs: {
          data: [
            {
              id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              period_year: 2026,
              period_month: 4,
              deviation_period_start: null,
              deviation_period_end: null,
            },
          ],
          error: null,
        },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await createSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
        method: 'POST',
        body: JSON.stringify({ ...validBody, deviation_period_start: '2026-04-01', deviation_period_end: '2026-04-30' }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_DEVIATION_PERIOD_OVERLAP')
    expect(body.error.details.conflicting_run_id).toBe('dddddddd-dddd-4ddd-8ddd-dddddddddddd')
  })

  it('returns 400 SALARY_RUN_DEVIATION_PERIOD_INVALID for one deviation date without the other', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await createSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
        method: 'POST',
        body: JSON.stringify({ ...validBody, deviation_period_start: '2026-04-01' }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_DEVIATION_PERIOD_INVALID')
  })

  it('returns 409 SALARY_RUN_DUPLICATE_PERIOD on unique-constraint violation, naming the existing run', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: [
          // 1. the previous month's run (where its window ended), 2. overlap
          // guard, 3. the insert trips the live-run unique index, 4. the
          // shared create service reads back the run that won.
          { data: [], error: null },
          { data: [], error: null },
          { data: null, error: { code: '23505', message: 'duplicate' } },
          { data: { id: RUN_ID, status: 'review' }, error: null },
        ],
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await createSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
        method: 'POST',
        body: JSON.stringify(validBody),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_DUPLICATE_PERIOD')
    expect(body.error.details).toMatchObject({
      field: 'period',
      period_year: 2026,
      period_month: 5,
      existing_id: RUN_ID,
      existing_status: 'review',
    })
  })

  it("previews the company's salary series on a dry run without writing", async () => {
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      company_settings: {
        data: { default_voucher_series_per_source_type: { salary_payment: 'K' } },
        error: null,
      },
      salary_runs: { data: [], error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const { voucher_series: _omitted, ...bodyWithoutSeries } = validBody
    const res = await createSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs?dry_run=true`, {
        method: 'POST',
        body: JSON.stringify(bodyWithoutSeries),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview.voucher_series).toBe('K')
    expect(mock.findCalls('salary_runs', 'insert')).toEqual([])
  })

  it('returns 400 for period_month out of range', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )
    const res = await createSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
        method: 'POST',
        body: JSON.stringify({ ...validBody, period_month: 13 }),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
  })

  it('returns 400 when Idempotency-Key is missing', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const req = new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: JSON.stringify(validBody),
    })

    const res = await createSalaryRun(req, companyParams(COMPANY_ID))
    expect(res.status).toBe(400)
  })

  it.each([false, true])('returns a dry-run preview without committing when ?dry_run=true (external_pay_lines %s)', async (given) => {
    // Records every builder method per table so the assertion can separate
    // the read the avvikelseperiod overlap guard makes from a write.
    const calls: Array<{ table: string; method: string }> = []
    mockServiceClient.mockReturnValue({
      from: (table: string) => {
        const proxy: ProxyHandler<object> = {
          get(_t, prop) {
            if (prop === 'then') {
              const data = table === 'company_members'
                ? { company_id: COMPANY_ID, role: 'owner' }
                : null
              return (resolve: (v: unknown) => void) => resolve({ data, error: null })
            }
            calls.push({ table, method: String(prop) })
            return () => new Proxy({}, proxy)
          },
        }
        return new Proxy({}, proxy)
      },
    })

    const res = await createSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs?dry_run=true`, {
        method: 'POST',
        body: JSON.stringify(given ? { ...validBody, external_pay_lines: true } : validBody),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    expect(calls.filter((c) => c.table === 'salary_runs').map((c) => c.method)).not.toContain('insert')
    const body = await res.json()
    // No settings row in this mock → same_month → the pay month itself.
    expect(body.data.preview.deviation_period_start).toBe('2026-05-01')
    expect(body.data.preview.deviation_period_end).toBe('2026-05-31')
    expect(body.data.preview.external_pay_lines).toBe(given)
  })
})

describe('PATCH /api/v1/companies/:companyId/salary-runs/:id', () => {
  it('updates a draft salary run and clears roster calculation_breakdown', async () => {
    const updated = { ...SAMPLE_RUN, payment_date: '2026-05-23' }
    const flex = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      salary_runs: [{ data: SAMPLE_RUN, error: null }, { data: [SAMPLE_RUN], error: null }, { data: updated, error: null }, { data: [SAMPLE_RUN], error: null }],
      salary_run_employees: { data: null, error: null },
      idempotency_keys: { data: null, error: null },
    }).supabase
    mockServiceClient.mockReturnValue(flex)

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_date: '2026-05-23' }),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.payment_date).toBe('2026-05-23')
    expect(body.data.external_pay_lines).toBe(false)
    // A supplied payment_date invalidates any existing calculation so the
    // book preflights force a recalculation against the new date.
    expect(flex.from).toHaveBeenCalledWith('salary_run_employees')
  })

  it('answers external_pay_lines true for a marked run, reading it whole', async () => {
    const marked = { ...SAMPLE_RUN, external_pay_lines: true, company_id: COMPANY_ID, user_id: USER_ID }
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      salary_runs: [{ data: marked, error: null }, { data: [marked], error: null }, { data: { ...marked, payment_date: '2026-05-23' }, error: null }, { data: [marked], error: null }],
      salary_run_employees: { data: null, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_date: '2026-05-23' }),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    const data = (await res.json()).data
    expect(data.external_pay_lines).toBe(true)
    expect(Object.keys(data).sort()).toEqual([...SALARY_RUN_DETAIL_KEYS, 'external_pay_lines', 'handle'].sort())
    // Both the read and the write-back answer read the whole row (the
    // clears before and after the write read the open runs' columns).
    expect(mock.findCall('salary_runs', 'select')?.[0]).toBe('*')
    expect(mock.payloads('salary_runs', 'select').filter((columns) => columns === '*')).toHaveLength(2)
  })

  it('accepts a cross-month payment_date: the AGI follows the payout month (#2191)', async () => {
    // Period 2026-05 paid 5 June (lön i efterskott): the verifikat books in
    // June and the AGI is declared for 202606, so nothing is out of step.
    const updated = { ...SAMPLE_RUN, payment_date: '2026-06-05' }
    const flex = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      salary_runs: [{ data: SAMPLE_RUN, error: null }, { data: [SAMPLE_RUN], error: null }, { data: updated, error: null }, { data: [SAMPLE_RUN], error: null }],
      salary_run_employees: { data: null, error: null },
      idempotency_keys: { data: null, error: null },
    }).supabase
    mockServiceClient.mockReturnValue(flex)

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_date: '2026-06-05' }),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.payment_date).toBe('2026-06-05')
  })

  it('grandfathers day adjustments when the current date is already outside the period', async () => {
    // Creation does not enforce the period coupling, so a legally created
    // out-of-period date must stay correctable within its own month.
    const grandfathered = { ...SAMPLE_RUN, payment_date: '2026-06-05' }
    const updated = { ...SAMPLE_RUN, payment_date: '2026-06-07' }
    const flex = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      salary_runs: [{ data: grandfathered, error: null }, { data: [grandfathered], error: null }, { data: updated, error: null }, { data: [grandfathered], error: null }],
      salary_run_employees: { data: null, error: null },
      idempotency_keys: { data: null, error: null },
    }).supabase
    mockServiceClient.mockReturnValue(flex)

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_date: '2026-06-07' }),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.payment_date).toBe('2026-06-07')
  })

  it('returns 400 SALARY_RUN_PATCH_NOT_DRAFT for non-draft status', async () => {
    const approved = { ...SAMPLE_RUN, status: 'approved' }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: approved, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_date: '2026-05-23' }),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_PATCH_NOT_DRAFT')
    expect(body.error.details.current_status).toBe('approved')
  })

  it('returns 404 SALARY_RUN_NOT_FOUND when row missing', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_date: '2026-05-23' }),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(404)
  })

  it('answers an empty body with the run unchanged, writing nothing', async () => {
    const flex = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      salary_runs: { data: SAMPLE_RUN, error: null },
      idempotency_keys: { data: null, error: null },
    }).supabase
    mockServiceClient.mockReturnValue(flex)

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({}),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.payment_date).toBe('2026-05-25')
    expect(flex.from).not.toHaveBeenCalledWith('salary_run_employees')
  })

  it('previews the merged row on a dry run without writing or clearing calculations', async () => {
    const tables = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      salary_runs: { data: { ...SAMPLE_RUN, company_id: COMPANY_ID }, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(tables.supabase)

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}?dry_run=true`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_date: '2026-05-23' }),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview.payment_date).toBe('2026-05-23')
    expect(body.data.preview.voucher_series).toBe('L')
    // The preview is the projected detail too.
    expect(body.data.preview.external_pay_lines).toBe(false)
    expect(body.data.preview).not.toHaveProperty('company_id')
    expect(tables.supabase.from).not.toHaveBeenCalledWith('salary_run_employees')
  })

  it('rejects voucher_series that is not a single A-Z letter', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: SAMPLE_RUN, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await updateSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ voucher_series: 'AB' }),
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(400)
  })
})

describe('DELETE /api/v1/companies/:companyId/salary-runs/:id', () => {
  it('deletes a draft salary run', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: [
          // First read: existing row check
          { data: { id: RUN_ID, status: 'draft' }, error: null },
          // Second op: the DELETE call
          { error: null, count: 1 },
        ],
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await deleteSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(204)
  })

  it('refuses to delete a non-draft salary run (BFL 5 kap immutability)', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: { id: RUN_ID, status: 'booked' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await deleteSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_DELETE_NOT_DRAFT')
    expect(body.error.details.current_status).toBe('booked')
  })

  it('returns 404 SALARY_RUN_NOT_FOUND for unknown ids', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await deleteSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(404)
  })

  it.each([
    {
      // Kept seven years.
      held: 'a payment file',
      constraint: 'salary_payment_files_salary_run_id_fkey',
      table: 'salary_payment_files',
      register: 'payment_file',
      code: 'SALARY_RUN_DELETE_BLOCKED_BY_PAYMENT_FILE',
      en: /payment file was generated/,
    },
    {
      // It reached the bank before the run was taken back to draft, and is kept.
      held: 'a bank payment',
      constraint: 'fk_payment_orders_salary_run',
      table: 'payment_orders',
      register: 'bank_payment',
      code: 'SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT',
      en: /was put up for signing or sent to the bank/,
    },
  ])('tells an API client why a draft with $held cannot be deleted, and what to do instead (#2831)', async ({ constraint, table, register, code, en }) => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: [
          { data: { id: RUN_ID, status: 'draft' }, error: null },
          // What the run is held by still points at it.
          {
            error: {
              code: '23503',
              message: `update or delete on table "salary_runs" violates foreign key constraint "${constraint}" on table "${table}"`,
              details: `Key (id)=(${RUN_ID}) is still referenced from table "${table}".`,
              hint: null,
            },
            count: null,
          },
        ],
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await deleteSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe(code)
    expect(body.error.message_en).toMatch(en)
    expect(body.error.message_en).not.toMatch(/violates foreign key/)
    expect(body.error.recovery_hint).toMatch(/Edit the draft run instead/)
    expect(body.error.details).toMatchObject({ referenced_by: table, register })
  })

  it('refuses to delete a draft that already has journal-entry foreign keys set (BFL 5 kap)', async () => {
    // Defense in depth: if a hypothetical partial failure ever left a row
    // in status=draft with non-null salary_entry_id, the DELETE must NOT
    // orphan the verifikation. The route's .is('salary_entry_id', null)
    // filter trips, count comes back 0, and we surface the race-style
    // 400 SALARY_RUN_DELETE_NOT_DRAFT.
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        salary_runs: [
          // First read: row is status=draft (passes the pre-flight)
          { data: { id: RUN_ID, status: 'draft' }, error: null },
          // DELETE: the FK-null guards trip, count=0
          { error: null, count: 0 },
        ],
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await deleteSalaryRun(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${RUN_ID}`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, RUN_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    // Phase 5 PR-2 swapped this to a distinct BFL 5 kap code so an
    // operator seeing this in logs immediately knows a verifikation may
    // be attached, not just that the status raced.
    expect(body.error.code).toBe('SALARY_RUN_DELETE_HAS_JOURNAL_ENTRY')
    expect(body.error.details.reason).toBe('fk_non_null_or_status_race')
  })
})
