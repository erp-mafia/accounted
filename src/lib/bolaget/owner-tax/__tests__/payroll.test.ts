/**
 * The K10 löneunderlag read from the payroll: board members' pay is
 * styrelsearvode and stays out of the löneunderlag and the owner's own pay
 * (kept apart in board_fees), as do payslips calculated with F-skatt and
 * payslips taken out of the AGI.
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { boardFeesFromPayroll, loadPayrollCashPay, ownPayFromPayroll } from '../payroll'

const COMPANY = '00000000-0000-4000-8000-00000000c001'

/** The stored columns of a payslip calculated with avgifter, and with F-skatt. */
const withAvgifter = (gross: number) => ({ gross_salary: gross, avgifter_basis: gross, avgifter_category: 'standard' })
const withFSkatt = (gross: number) => ({ gross_salary: gross, avgifter_basis: 0, avgifter_category: 'exempt' })

function payrollTables() {
  return createTableMockSupabase({
    salary_runs: { data: [{ id: 'run-1', payment_date: '2025-06-25', status: 'booked' }, { id: 'run-2', payment_date: '2025-12-23', status: 'paid' }] },
    salary_run_employees: {
      data: [
        { id: 's1', salary_run_id: 'run-1', employee_id: 'emp-anna', ...withAvgifter(40_000), removed_from_agi: false },
        { id: 's2', salary_run_id: 'run-2', employee_id: 'emp-anna', ...withAvgifter(40_000), removed_from_agi: false },
        { id: 's3', salary_run_id: 'run-2', employee_id: 'emp-bo', ...withAvgifter(25_000), removed_from_agi: false },
        { id: 's4', salary_run_id: 'run-1', employee_id: 'emp-cia', ...withFSkatt(10_000), removed_from_agi: false },
        { id: 's5', salary_run_id: 'run-1', employee_id: 'emp-dan', ...withAvgifter(5_000), removed_from_agi: true },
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

  it('counts the pay of an employment that ended before the person took F-skatt, and not what was paid with it', async () => {
    const card = { last_name: 'Ek', employment_type: 'employee' }
    const { supabase, findCall } = createTableMockSupabase({
      salary_runs: { data: [{ id: 'run-1', payment_date: '2025-06-25', status: 'booked' }, { id: 'run-2', payment_date: '2025-12-23', status: 'booked' }] },
      salary_run_employees: {
        data: [
          // Employed until the summer, invoices with F-skatt from the autumn: the same card.
          { id: 's1', salary_run_id: 'run-1', employee_id: 'emp-eva', ...withAvgifter(30_000), removed_from_agi: false },
          { id: 's2', salary_run_id: 'run-2', employee_id: 'emp-eva', ...withFSkatt(7_000), removed_from_agi: false },
          // The other way round.
          { id: 's3', salary_run_id: 'run-1', employee_id: 'emp-ove', ...withFSkatt(9_000), removed_from_agi: false },
          { id: 's4', salary_run_id: 'run-2', employee_id: 'emp-ove', ...withAvgifter(20_000), removed_from_agi: false },
        ],
      },
      // Pay from the earlier program has no payslip: the card answers.
      employee_opening_balances: {
        data: [
          { id: 'o1', employee_id: 'emp-eva', cutover_date: '2025-03-31', ytd_gross: 90_000 },
          { id: 'o2', employee_id: 'emp-ove', cutover_date: '2025-03-31', ytd_gross: 60_000 },
          { id: 'o3', employee_id: 'emp-ulf', cutover_date: '2025-03-31', ytd_gross: 45_000 },
        ],
      },
      employees: {
        data: [
          { id: 'emp-eva', first_name: 'Eva', f_skatt_status: 'f_skatt', ...card },
          { id: 'emp-ove', first_name: 'Ove', f_skatt_status: 'a_skatt', ...card },
          { id: 'emp-ulf', first_name: 'Ulf', f_skatt_status: 'f_skatt', ...card },
        ],
      },
    })
    const payroll = await loadPayrollCashPay(supabase as never, COMPANY, 2025)
    expect(payroll).toMatchObject({
      total: 110_000,
      opening_balance_amount: 60_000,
      employees: [
        { employee_id: 'emp-ove', amount: 80_000 },
        { employee_id: 'emp-eva', amount: 30_000 },
      ],
      payments: [{ date: '2025-06-25', amount: 30_000 }, { date: '2025-12-23', amount: 20_000 }],
      opening_balances: [{ date: '2025-03-31', amount: 60_000 }],
    })
    // The card is read for a person who has only an opening balance, too.
    expect(findCall('employees', 'in')).toEqual(['id', ['emp-eva', 'emp-ove', 'emp-ulf']])
    expect(findCall('salary_run_employees', 'select')?.[0]).toContain('avgifter_basis, avgifter_category')
  })
})
