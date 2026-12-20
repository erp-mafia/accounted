/**
 * Idrottsersättning: the year's limit, what counts toward it, and which
 * employees need a tax table.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { reachesSportsCompensationLimit, sportsCompensationLimit } from '../sports-compensation'
import { sportsCompensationEmployeeIds, sportsCompensationYearPay } from '../sports-compensation-year'
import { needsTaxTable } from '../tax-table-rule'

describe('sportsCompensationLimit', () => {
  it('is half the prisbasbelopp: 29 600 kr for 2026', () => {
    expect(sportsCompensationLimit(59200)).toBe(29600)
  })

  it('is reached at the limit itself ("inte har uppgått till", SAL 2 kap. 19 §)', () => {
    expect(reachesSportsCompensationLimit(29599.99, 59200)).toBe(false)
    expect(reachesSportsCompensationLimit(29600, 59200)).toBe(true)
  })
})

describe('needsTaxTable', () => {
  const aSkatt = { f_skatt_status: 'a_skatt', is_sidoinkomst: false, sports_compensation: false }

  it('is A-skatt from the main income, unless the pay is idrottsersättning', () => {
    expect(needsTaxTable(aSkatt)).toBe(true)
    expect(needsTaxTable({ f_skatt_status: 'a_skatt' })).toBe(true)
    expect(needsTaxTable({ ...aSkatt, is_sidoinkomst: true })).toBe(false)
    expect(needsTaxTable({ ...aSkatt, sports_compensation: true })).toBe(false)
    for (const f_skatt_status of ['f_skatt', 'fa_skatt', 'not_verified']) {
      expect(needsTaxTable({ ...aSkatt, f_skatt_status })).toBe(false)
    }
  })
})

describe('sportsCompensationYearPay', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>
  beforeEach(() => {
    mock = createQueuedMockSupabase()
  })

  const paid = (
    taxable_income: number,
    month: number,
    avgifter_category = 'sports_compensation',
    avgifter_basis_override: number | null = null,
  ) => ({
    employee_id: 'e1',
    taxable_income,
    avgifter_category,
    avgifter_basis_override,
    salary_run_id: `run-${month}`,
    salary_run: { period_year: 2026, period_month: month },
  })
  const opening = (cutover_date: string, ytd_gross: number) => ({
    employee_id: 'e1',
    cutover_date,
    ytd_gross,
    ytd_tax: 0,
    ytd_net: 0,
    karens_periods_adjustment: 0,
  })
  const read = (over: Partial<Parameters<typeof sportsCompensationYearPay>[1]> = {}) =>
    sportsCompensationYearPay(mock.supabase as never, {
      companyId: 'c1',
      employeeIds: ['e1'],
      currentIds: ['e1'],
      paymentDate: '2026-10-25',
      excludeRunIds: ['run-10'],
      openingRows: [],
      ...over,
    })
  // Two reads: who was paid without avgifter earlier in the year, then the sums.
  const enqueueRows = (rows: ReturnType<typeof paid>[]) => {
    mock.enqueue({ data: rows.filter((row) => row.avgifter_category === 'sports_compensation' || row.avgifter_basis_override === 0) })
    mock.enqueue({ data: rows })
  }

  it('answers nobody, after one read, when nobody is or was paid idrottsersättning', async () => {
    mock.enqueue({ data: [] })
    expect((await read({ currentIds: [] })).size).toBe(0)
    expect(mock.findCall('salary_run_employees', 'or')).toEqual([
      'avgifter_category.eq.sports_compensation,avgifter_basis_override.eq.0',
    ])
    expect(mock.findCalls('salary_run_employees', 'select')).toHaveLength(1)
  })

  it('answers an employee who was paid it earlier in the year and no longer is', async () => {
    enqueueRows([paid(10000, 7), paid(12000, 8, 'standard')])
    expect((await read({ currentIds: [] })).get('e1')).toEqual({ paid: 22000, exempt: 10000 })
  })

  it('counts a month adjusted by hand to no avgiftsunderlag, but not F-skatt', async () => {
    enqueueRows([paid(10000, 7, 'standard', 0), paid(5000, 8, 'standard'), paid(2000, 9, 'sports_compensation')])
    expect((await read({ currentIds: [] })).get('e1')).toEqual({ paid: 17000, exempt: 12000 })
    enqueueRows([paid(10000, 7, 'exempt', 0)])
    expect((await read({ currentIds: [] })).size).toBe(0)
  })

  it('sums what the year has paid, without the run itself or the one it corrects', async () => {
    enqueueRows([paid(10000, 8), paid(10000.5, 9), paid(5000, 10), paid(7000, 7)])
    expect((await read({ excludeRunIds: ['run-10', 'run-7'] })).get('e1')).toEqual({ paid: 20000.5, exempt: 20000.5 })
  })

  it('counts by payment date in the calendar year, and only runs that are approved', async () => {
    enqueueRows([])
    await read()
    expect(mock.findCall('salary_run_employees', 'gte')).toEqual(['salary_run.payment_date', '2026-01-01'])
    expect(mock.findCall('salary_run_employees', 'lte')).toEqual(['salary_run.payment_date', '2026-12-31'])
    expect(mock.findCalls('salary_run_employees', 'in')).toContainEqual([
      'salary_run.status',
      ['approved', 'paid', 'booked'],
    ])
    expect(mock.findCalls('salary_run_employees', 'eq')).toContainEqual(['company_id', 'c1'])
  })

  it('adds what another payroll system paid earlier in the year, once', async () => {
    // Cutover in June: May is in the opening balance, so a May run here is not counted again.
    enqueueRows([paid(3000, 5), paid(4000, 6)])
    expect((await read({ openingRows: [opening('2026-06-01', 12000)] })).get('e1')?.paid).toBe(16000)
  })

  it('leaves out an opening balance from another year', async () => {
    enqueueRows([paid(4000, 6)])
    expect((await read({ openingRows: [opening('2025-06-01', 12000)] })).get('e1')?.paid).toBe(4000)
  })
})

describe('sportsCompensationEmployeeIds', () => {
  it('is the ticked employees of the company', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: ['e1', 'e2'].map((id) => ({ id, sports_compensation: true })) })
    expect(await sportsCompensationEmployeeIds(mock.supabase as never, 'c1')).toEqual(new Set(['e1', 'e2']))
    expect(mock.findCalls('employees', 'eq')).toEqual([['company_id', 'c1'], ['sports_compensation', true]])
  })

  it('is nobody before the migration has run, and throws on any other error', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null, error: { code: '42703', message: 'column does not exist' } })
    expect((await sportsCompensationEmployeeIds(mock.supabase as never, 'c1')).size).toBe(0)
    mock.enqueue({ data: null, error: { code: '57014', message: 'timeout' } })
    await expect(sportsCompensationEmployeeIds(mock.supabase as never, 'c1')).rejects.toMatchObject({ code: '57014' })
  })
})
