/**
 * The K10 löneunderlag read from the payroll: board members' pay is
 * styrelsearvode and stays out of the löneunderlag and the owner's own pay
 * (kept apart in board_fees), as do F-skatt payees and payslips taken out
 * of the AGI.
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { boardFeesFromPayroll, loadPayrollCashPay, ownPayFromPayroll } from '../payroll'

const COMPANY = '00000000-0000-4000-8000-00000000c001'

function payrollTables() {
  return createTableMockSupabase({
    salary_runs: { data: [{ id: 'run-1', payment_date: '2025-06-25', status: 'booked' }, { id: 'run-2', payment_date: '2025-12-23', status: 'paid' }] },
    salary_run_employees: {
      data: [
        { id: 's1', salary_run_id: 'run-1', employee_id: 'emp-anna', gross_salary: 40_000, removed_from_agi: false },
        { id: 's2', salary_run_id: 'run-2', employee_id: 'emp-anna', gross_salary: 40_000, removed_from_agi: false },
        { id: 's3', salary_run_id: 'run-2', employee_id: 'emp-bo', gross_salary: 25_000, removed_from_agi: false },
        { id: 's4', salary_run_id: 'run-1', employee_id: 'emp-cia', gross_salary: 10_000, removed_from_agi: false },
        { id: 's5', salary_run_id: 'run-1', employee_id: 'emp-dan', gross_salary: 5_000, removed_from_agi: true },
      ],
    },
    employee_opening_balances: { data: [] },
    employees: {
      data: [
        { id: 'emp-anna', first_name: 'Anna', last_name: 'Ek', f_skatt_status: null, employment_type: 'company_owner' },
        { id: 'emp-bo', first_name: 'Bo', last_name: 'Ek', f_skatt_status: null, employment_type: 'board_member' },
        { id: 'emp-cia', first_name: 'Cia', last_name: 'Berg', f_skatt_status: 'f_skatt', employment_type: 'employee' },
      ],
    },
  })
}

describe('loadPayrollCashPay', () => {
  it('leaves a board member\'s pay (styrelsearvode) out of the löneunderlag and keeps it apart', async () => {
    const { supabase, findCall } = payrollTables()
    const payroll = await loadPayrollCashPay(supabase as never, COMPANY, 2025)
    expect(findCall('employees', 'select')).toEqual(['id, first_name, last_name, f_skatt_status, employment_type'])
    expect(payroll.total).toBe(80_000)
    expect(payroll.employees).toEqual([{ employee_id: 'emp-anna', name: 'Anna Ek', amount: 80_000 }])
    expect(payroll.board_fees).toEqual([{ employee_id: 'emp-bo', name: 'Bo Ek', amount: 25_000 }])
    // The pay per betalningsdag counts the löneunderlag only.
    expect(payroll.payments).toEqual([{ date: '2025-06-25', amount: 40_000 }, { date: '2025-12-23', amount: 40_000 }])
  })

  it('a board member\'s fee is no own cash pay for the 50 times cap', async () => {
    const { supabase } = payrollTables()
    const payroll = await loadPayrollCashPay(supabase as never, COMPANY, 2025)
    expect(ownPayFromPayroll(payroll, 'Bo Ek')).toEqual({ amount: 0, employees: [] })
    expect(boardFeesFromPayroll(payroll, 'bo  ek')).toBe(25_000)
    expect(boardFeesFromPayroll(payroll, 'Anna Ek')).toBe(0)
  })
})
