/**
 * The payslips an employee sees in their own login: only what the employer
 * has sent them, only on a run that stands, pinned to the one company and
 * employee of the signed-in person's link.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { listOwnPayslips } from '../own-payslips'

const { supabase, setTable, findCalls, reset } = createTableMockSupabase()
const employment = { companyId: 'company-1', employeeId: 'emp-1' }
const list = () => listOwnPayslips(supabase as never, employment)

const payslip = (id: string, month: number, over: Record<string, unknown> = {}) => ({
  tax_withheld: 9000,
  tax_withheld_override: null,
  net_salary: 26000,
  salary_run: { id, period_year: 2026, period_month: month, payment_date: `2026-${String(month).padStart(2, '0')}-25`, status: 'paid' },
  ...over,
})

beforeEach(() => reset())

describe('listOwnPayslips', () => {
  it('lists what the employer has sent, newest payment first, and leaves out an approved run whose payslips wait', async () => {
    setTable('salary_payslip_deliveries', { data: [{ salary_run_id: 'run-10' }, { salary_run_id: 'run-11' }, { salary_run_id: 'run-11' }] })
    setTable('salary_run_employees', { data: [payslip('run-10', 10), payslip('run-12', 12), payslip('run-11', 11)] })
    expect(await list()).toEqual({
      ok: true,
      data: [
        { salary_run_id: 'run-11', period_year: 2026, period_month: 11, payment_date: '2026-11-25', net_salary: 26000 },
        { salary_run_id: 'run-10', period_year: 2026, period_month: 10, payment_date: '2026-10-25', net_salary: 26000 },
      ],
    })
  })

  it('shows the net that was paid out when the tax was set by hand, in whole öre', async () => {
    setTable('salary_payslip_deliveries', { data: [{ salary_run_id: 'run-11' }] })
    setTable('salary_run_employees', {
      data: [payslip('run-11', 11, { net_salary: 26000.1, tax_withheld: 9000.2, tax_withheld_override: 8000 })],
    })
    const result = await list()
    expect(result.ok && result.data[0].net_salary).toBe(27000.3)
  })

  it('reads one company and one employee, deliveries that went out and runs that stand', async () => {
    setTable('salary_payslip_deliveries', { data: [] })
    setTable('salary_run_employees', { data: [] })
    expect(await list()).toEqual({ ok: true, data: [] })
    for (const table of ['salary_payslip_deliveries', 'salary_run_employees']) {
      expect(findCalls(table, 'eq')).toEqual([
        ['company_id', 'company-1'],
        ['employee_id', 'emp-1'],
      ])
    }
    expect(findCalls('salary_payslip_deliveries', 'in')).toEqual([['status', ['sent', 'delivered', 'complained', 'bounced']]])
    // Not a draft, one in review, or one replaced by a correction.
    expect(findCalls('salary_run_employees', 'in')).toEqual([['salary_run.status', ['approved', 'paid', 'booked']]])
  })

  it('never reads a failed read as "no payslips"', async () => {
    const failed = { data: null, error: { message: 'connection reset' } }
    for (const table of ['salary_payslip_deliveries', 'salary_run_employees']) {
      reset()
      setTable('salary_payslip_deliveries', { data: [] })
      setTable('salary_run_employees', { data: [] })
      setTable(table, failed)
      expect(await list()).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    }
  })
})
