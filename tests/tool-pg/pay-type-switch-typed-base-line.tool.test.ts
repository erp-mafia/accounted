/**
 * The per-run salary command (setRunEmployeeSalary, lib/salary/run-employees.ts)
 * over a real PostgREST and Postgres, on a payslip whose employee moved to
 * hourly pay after the run row was made, while the payslip has a Timlön row
 * typed as mertid on top of the monthly salary.
 *
 * The command swaps the payslip to the employee's pay type before it writes
 * the hours. The swap would make the mertid row the Timlön display, which
 * the calculation never pays (base-salary-line.ts rowsTheSwapTakesOver), so
 * the command refuses by name and writes nothing.
 */
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { setRunEmployeeSalary } from '@/lib/salary/run-employees'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

describe('setting the hours on a payslip with a typed Timlön row after a move to hourly pay, over a real PostgREST', () => {
  let companyId: string
  let runId: string
  let employeeId: string
  let rowId: string

  beforeEach(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId
    employeeId = randomUUID()
    // Paid by the hour now; the run row below was made while the pay was monthly.
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
          employment_type, employment_start, employment_degree, salary_type, monthly_salary, hourly_rate)
       VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, '0000', 'employee', '2026-01-01', 100, 'hourly', 0, 200)`,
      [employeeId, companyId, seed.userId, `enc-payload-${employeeId}`],
    )
    runId = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
       VALUES ($1, $2, $3, 2026, 11, '2026-11-25', 'draft')`,
      [runId, companyId, seed.userId],
    )
    rowId = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_run_employees (id, salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree)
       VALUES ($1, $2, $3, $4, 'monthly', 42000, 100)`,
      [rowId, runId, employeeId, companyId],
    )
    await getPool().query(
      `INSERT INTO public.salary_line_items
         (id, salary_run_employee_id, company_id, item_type, description, quantity, unit_price, amount,
          is_taxable, is_avgift_basis, is_vacation_basis, is_gross_deduction, is_net_deduction, sort_order)
       VALUES
         ($1, $3, $4, 'monthly_salary', 'Grundlön', NULL, NULL, 42000, true, true, true, false, false, 0),
         ($2, $3, $4, 'hourly_salary', 'Mertid', 10, 200, 2000, true, true, true, false, false, 0)`,
      [randomUUID(), randomUUID(), rowId, companyId],
    )
  })

  async function storedLines() {
    const { rows } = await getPool().query<{ item_type: string; description: string; quantity: string | null; amount: string }>(
      `SELECT item_type, description, quantity, amount FROM public.salary_line_items
        WHERE salary_run_employee_id = $1 ORDER BY item_type`,
      [rowId],
    )
    return rows.map((row) => ({ ...row, quantity: row.quantity === null ? null : Number(row.quantity), amount: Number(row.amount) }))
  }

  for (const dryRun of [true, false]) {
    it(`refuses by name${dryRun ? ' on a dry run' : ''} and leaves the payslip and the run row as they were`, async () => {
      const result = await setRunEmployeeSalary(createToolPgClient(), {
        companyId,
        salaryRunId: runId,
        employeeId,
        hoursWorked: 120,
        dryRun,
      })

      expect(await storedLines()).toEqual([
        { item_type: 'hourly_salary', description: 'Mertid', quantity: 10, amount: 2000 },
        { item_type: 'monthly_salary', description: 'Grundlön', quantity: null, amount: 42000 },
      ])
      const { rows } = await getPool().query<{ salary_type: string; hours_worked: string | null }>(
        `SELECT salary_type, hours_worked FROM public.salary_run_employees WHERE id = $1`,
        [rowId],
      )
      expect(rows[0]).toEqual({ salary_type: 'monthly', hours_worked: null })
      expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'pay_type_swap_takes_over_line' } })
    })
  }
})
