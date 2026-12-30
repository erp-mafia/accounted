/**
 * GET /api/v1/companies/:companyId/salary/absence-days and /salary/worked-days:
 * what each answers and what each refuses. The keyset pages and ?updated_since
 * are judged with every other list in ../../__tests__/cursor-pagination.test.ts.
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

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { GET as listAbsenceDays } from '../absence-days/route'
import { GET as listWorkedDays } from '../worked-days/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_COMPANY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ANNA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const BENGT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const MEMBERSHIP = [{ user_id: 'user-1', company_id: COMPANY_ID, role: 'owner' }]

const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`

function row(n: number, fields: Record<string, unknown>) {
  return {
    id: id(n),
    company_id: COMPANY_ID,
    notes: null,
    salary_run_employee_id: null,
    carried_to_run_id: null,
    created_at: `2026-03-0${n}T08:00:00.000Z`,
    updated_at: `2026-03-0${n}T08:00:00.000Z`,
    ...fields,
  }
}

const ABSENCE_ROWS = [
  row(1, { employee_id: ANNA, absence_date: '2026-03-02', absence_type: 'sick', hours: '8.00' }),
  row(2, { employee_id: BENGT, absence_date: '2026-03-03', absence_type: 'vab', hours: 4 }),
  row(3, { employee_id: ANNA, absence_date: '2026-04-01', absence_type: 'vab', hours: 8 }),
  row(4, { employee_id: ANNA, absence_date: '2026-03-02', absence_type: 'sick', hours: 8, company_id: OTHER_COMPANY_ID }),
]

const WORKED_ROWS = [
  row(1, { employee_id: ANNA, work_date: '2026-03-02', hours: '7.50', start_time: '22:00:00', end_time: '06:00:00' }),
  row(2, { employee_id: BENGT, work_date: '2026-03-03', hours: 4, start_time: null, end_time: null }),
  row(3, { employee_id: ANNA, work_date: '2026-04-01', hours: 8, start_time: null, end_time: null }),
  row(4, { employee_id: ANNA, work_date: '2026-03-02', hours: 8, start_time: null, end_time: null, company_id: OTHER_COMPANY_ID }),
]

type Handler = (request: Request, params: { params: Promise<{ companyId: string }> }) => Promise<Response>

const LISTS: Array<{
  segment: string
  table: string
  idField: string
  handler: Handler
  rows: Record<string, unknown>[]
  /** The first row as the API answers it. */
  first: Record<string, unknown>
}> = [
  {
    segment: 'absence-days',
    table: 'salary_absence_days',
    idField: 'salary_absence_day_id',
    handler: listAbsenceDays as Handler,
    rows: ABSENCE_ROWS,
    first: {
      salary_absence_day_id: id(1),
      employee_id: ANNA,
      absence_date: '2026-03-02',
      absence_type: 'sick',
      hours: 8,
      notes: null,
      salary_run_employee_id: null,
      carried_to_run_id: null,
      created_at: '2026-03-01T08:00:00.000Z',
      updated_at: '2026-03-01T08:00:00.000Z',
    },
  },
  {
    segment: 'worked-days',
    table: 'salary_worked_days',
    idField: 'salary_worked_day_id',
    handler: listWorkedDays as Handler,
    rows: WORKED_ROWS,
    first: {
      salary_worked_day_id: id(1),
      employee_id: ANNA,
      work_date: '2026-03-02',
      hours: 7.5,
      start_time: '22:00:00',
      end_time: '06:00:00',
      shifts: [{ start_time: '22:00:00', end_time: '06:00:00' }],
      notes: null,
      carried_to_run_id: null,
      created_at: '2026-03-01T08:00:00.000Z',
      updated_at: '2026-03-01T08:00:00.000Z',
    },
  },
]

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['payroll:read'],
    mode: 'live',
  })
})

describe.each(LISTS)('GET /api/v1/companies/:companyId/salary/$segment', ({ segment, table, idField, handler, rows, first }) => {
  function mount(members: Record<string, unknown>[] = MEMBERSHIP) {
    mockServiceClient.mockReturnValue(createRowsMockSupabase({ company_members: members, [table]: rows }).supabase)
  }

  async function read(query = '', withAuth = true) {
    const res = await handler(
      new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/salary/${segment}${query}`, {
        headers: withAuth ? { Authorization: 'Bearer test-fixture-not-a-real-key' } : {},
      }),
      { params: Promise.resolve({ companyId: COMPANY_ID }) },
    )
    const body = await res.json()
    return { status: res.status, body, ids: (body.data ?? []).map((r: Record<string, unknown>) => r[idField]) as string[] }
  }

  it("answers every employee's days of this company only, each naming its employee", async () => {
    mount()
    const { status, body, ids } = await read()
    expect(status).toBe(200)
    expect(ids).toEqual([id(1), id(2), id(3)])
    expect(body.data.map((r: { employee_id: string }) => r.employee_id)).toEqual([ANNA, BENGT, ANNA])
  })

  it('narrows to one employee', async () => {
    mount()
    expect((await read(`?employee_id=${BENGT}`)).ids).toEqual([id(2)])
  })

  it('narrows to a period, both ends included, and to an open one', async () => {
    mount()
    expect((await read('?from=2026-03-02&to=2026-03-03')).ids).toEqual([id(1), id(2)])
    expect((await read('?from=2026-03-03')).ids).toEqual([id(2), id(3)])
    expect((await read('?to=2026-03-02')).ids).toEqual([id(1)])
  })

  it('combines the period with updated_since', async () => {
    mount()
    const { ids } = await read('?from=2026-03-01&to=2026-03-31&updated_since=2026-03-02T00:00:00Z')
    expect(ids).toEqual([id(2)])
  })

  it('answers the documented fields, hours as a number', async () => {
    mount()
    const { body } = await read('?limit=1')
    expect(body.data[0]).toEqual(first)
    expect(body.meta.next_cursor).toBeTruthy()
  })

  it.each([
    ['a date that does not exist', '?from=2026-02-30'],
    ['a malformed date', '?to=2026/03/01'],
    ['a period that runs backwards', '?from=2026-03-02&to=2026-03-01'],
    ['an employee id that is not a UUID', '?employee_id=anna'],
    ['a malformed watermark', '?updated_since=yesterday'],
  ])('refuses %s with 400', async (_what, query) => {
    mount()
    const { status, body } = await read(query)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('answers 401 without a key', async () => {
    mount()
    expect((await read('', false)).status).toBe(401)
  })

  it('answers 403 to a key without payroll:read', async () => {
    mount()
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['invoices:read'], mode: 'live' })
    const { status, body } = await read()
    expect(status).toBe(403)
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
  })

  it('answers 404 to a key whose user is not a member of the company', async () => {
    mount([])
    expect((await read()).status).toBe(404)
  })

  it('answers a read the database gave up on as one to retry, without its text', async () => {
    const { supabase } = createTableMockSupabase({
      company_members: { data: MEMBERSHIP[0], error: null },
      [table]: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    })
    mockServiceClient.mockReturnValue(supabase)
    const { status, body } = await read()
    expect(status).toBe(503)
    expect(body.error.code).toBe('TRANSIENT_ERROR')
    expect(JSON.stringify(body)).not.toContain('statement timeout')
  })
})

describe('GET /api/v1/companies/:companyId/salary/absence-days?type', () => {
  async function read(query: string) {
    mockServiceClient.mockReturnValue(
      createRowsMockSupabase({ company_members: MEMBERSHIP, salary_absence_days: ABSENCE_ROWS }).supabase,
    )
    return listAbsenceDays(
      new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/salary/absence-days${query}`, {
        headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
      }),
      { params: Promise.resolve({ companyId: COMPANY_ID }) },
    )
  }

  it('narrows to one absence type', async () => {
    const res = await read('?type=vab')
    const body = await res.json()
    expect(body.data.map((r: { salary_absence_day_id: string }) => r.salary_absence_day_id)).toEqual([id(2), id(3)])
  })

  it('refuses an unknown absence type with 400', async () => {
    expect((await read('?type=holiday')).status).toBe(400)
  })
})
