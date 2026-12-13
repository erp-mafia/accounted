import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createSalaryRunWithEmployees: vi.fn(),
  packageStartRefusal: vi.fn(),
}))

vi.mock('../create-run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../create-run')>()),
  createSalaryRunWithEmployees: mocks.createSalaryRunWithEmployees,
}))
vi.mock('@/lib/modules/package-gate', () => ({ packageStartRefusal: mocks.packageStartRefusal }))

import { autoRunForCompany, dueAutoRun } from '../auto-run'
import { SalaryRunExistsError } from '../create-run'

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERSON = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

/** Answers per table: what the job reads before it creates anything. */
function client(answers: {
  runs?: unknown[]
  archived_at?: string | null
  role?: string | null
  employees?: number
}) {
  return {
    from(table: string) {
      const chain: Record<string, unknown> = {}
      for (const name of ['select', 'eq', 'neq', 'limit', 'order', 'not', 'range']) chain[name] = () => chain
      chain.maybeSingle = async () => {
        if (table === 'companies') return { data: { archived_at: answers.archived_at ?? null }, error: null }
        if (table === 'company_members') return { data: answers.role === null ? null : { role: answers.role ?? 'owner' }, error: null }
        return { data: null, error: null }
      }
      chain.then = (resolve: (v: unknown) => unknown) => {
        if (table === 'salary_runs') return Promise.resolve({ data: answers.runs ?? [], error: null }).then(resolve)
        if (table === 'employees') return Promise.resolve({ count: answers.employees ?? 3, error: null }).then(resolve)
        return Promise.resolve({ data: [], error: null }).then(resolve)
      }
      return chain
    },
  } as never
}

const SETTING = { company_id: COMPANY, salary_pay_day: 25, salary_auto_run_days_before: 5, salary_auto_run_by: PERSON }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.packageStartRefusal.mockResolvedValue(null)
  mocks.createSalaryRunWithEmployees.mockResolvedValue({ run: { id: 'run-1' }, employeeCount: 3, deviationWindow: {} })
})

describe('dueAutoRun', () => {
  it('is due from the given days before payday up to the payday', () => {
    expect(dueAutoRun('2026-12-19', 25, 5)).toBeNull()
    expect(dueAutoRun('2026-12-20', 25, 5)).toEqual({ period: { period_year: 2026, period_month: 12 }, paymentDate: '2026-12-25' })
    expect(dueAutoRun('2026-12-25', 25, 5)).toEqual({ period: { period_year: 2026, period_month: 12 }, paymentDate: '2026-12-25' })
  })

  it("after this month's payday it looks at next month's, across the year", () => {
    expect(dueAutoRun('2026-12-27', 25, 5)).toBeNull()
    expect(dueAutoRun('2026-12-27', 3, 7)).toEqual({ period: { period_year: 2027, period_month: 1 }, paymentDate: '2027-01-03' })
  })
})

describe('autoRunForCompany', () => {
  it("creates the payday month's draft run as the person who turned it on", async () => {
    const result = await autoRunForCompany(client({}), SETTING, '2026-12-21')
    expect(result).toEqual({ outcome: 'created', salaryRunId: 'run-1' })
    expect(mocks.createSalaryRunWithEmployees).toHaveBeenCalledWith(expect.anything(), COMPANY, PERSON, {
      periodYear: 2026,
      periodMonth: 12,
      paymentDate: '2026-12-25',
    })
  })

  it('creates nothing before it is due or when the month has a run', async () => {
    expect((await autoRunForCompany(client({}), SETTING, '2026-12-10')).outcome).toBe('not_due')
    expect((await autoRunForCompany(client({ runs: [{ id: 'r' }] }), SETTING, '2026-12-21')).outcome).toBe('exists')
    expect(mocks.createSalaryRunWithEmployees).not.toHaveBeenCalled()
  })

  it('creates nothing for a person who no longer writes, an archived company, no employees or payroll switched off', async () => {
    expect((await autoRunForCompany(client({ role: 'viewer' }), SETTING, '2026-12-21')).outcome).toBe('person_cannot_write')
    expect((await autoRunForCompany(client({ role: null }), SETTING, '2026-12-21')).outcome).toBe('person_cannot_write')
    expect((await autoRunForCompany(client({}), { ...SETTING, salary_auto_run_by: null }, '2026-12-21')).outcome).toBe('no_person')
    expect((await autoRunForCompany(client({ archived_at: '2026-11-01T00:00:00Z' }), SETTING, '2026-12-21')).outcome).toBe('archived')
    expect((await autoRunForCompany(client({ employees: 0 }), SETTING, '2026-12-21')).outcome).toBe('no_employees')
    mocks.packageStartRefusal.mockResolvedValueOnce({ code: 'PACKAGE_OFF' })
    expect((await autoRunForCompany(client({}), SETTING, '2026-12-21')).outcome).toBe('package_off')
    expect(mocks.createSalaryRunWithEmployees).not.toHaveBeenCalled()
  })

  it('a run started by hand in between is left as it is', async () => {
    mocks.createSalaryRunWithEmployees.mockRejectedValue(new SalaryRunExistsError('r', 'draft'))
    expect((await autoRunForCompany(client({}), SETTING, '2026-12-21')).outcome).toBe('exists')
  })
})
