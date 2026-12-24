/**
 * pg-real tests for 20261223150507_salary_rd_deduction.sql (FoU-avdrag,
 * lib/salary/rd-deduction.ts and rd-month.ts).
 *
 * Verifies:
 *   - a new employee is not ticked, and a payslip has no answer;
 *   - a change of the tick is in the behandlingshistorik with who made it,
 *     and the other pay keys still are;
 *   - the payslip takes the three answers and nothing else;
 *   - an answer names the month it is about, and a month alone is nothing;
 *   - an answer that clears the calculation in the same statement is refused
 *     once the run is approved.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { getPool, withUserContext } from './setup'

async function seedEmployee(): Promise<{ userId: string; companyId: string; employeeId: string }> {
  const { userId, companyId } = await seedCompany()
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', $4, '0000', '2026-01-01')`,
    [employeeId, companyId, userId, `enc-${employeeId}`],
  )
  return { userId, companyId, employeeId }
}

async function seedPayslip(): Promise<{ userId: string; runId: string; payslipId: string }> {
  const { userId, companyId, employeeId } = await seedEmployee()
  const runId = randomUUID()
  const payslipId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, 12, '2026-12-23', 'draft')`,
    [runId, companyId, userId],
  )
  await getPool().query(
    `INSERT INTO public.salary_run_employees
       (id, salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
     VALUES ($1, $2, $3, $4, 100, 50000, 'monthly')`,
    [payslipId, runId, employeeId, companyId],
  )
  return { userId, runId, payslipId }
}

const answer = (payslipId: string, value: string | null, month: string | null = value && '2026-12') =>
  getPool().query('UPDATE public.salary_run_employees SET rd_month = $2, rd_month_period = $3 WHERE id = $1', [payslipId, value, month])

describe('employees.rd_deduction', () => {
  it('is off until somebody says so', async () => {
    const { employeeId } = await seedEmployee()
    const { rows } = await getPool().query('SELECT rd_deduction FROM public.employees WHERE id = $1', [employeeId])
    expect(rows[0].rd_deduction).toBe(false)
  })

  it('logs who changed the tick, beside the keys logged before it', async () => {
    const { userId, employeeId } = await seedEmployee()
    const updates = await withUserContext(userId, async (client) => {
      await client.query('UPDATE public.employees SET rd_deduction = true WHERE id = $1', [employeeId])
      const { rows } = await client.query(
        `SELECT actor_id, old_state, new_state FROM public.audit_log
          WHERE table_name = 'employees' AND record_id = $1 AND action = 'UPDATE'`,
        [employeeId],
      )
      return rows
    })
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      actor_id: userId,
      old_state: { rd_deduction: false, regional_support: false, sports_compensation: false },
      new_state: { rd_deduction: true, regional_support: false, sports_compensation: false },
    })
  })
})

describe('salary_run_employees.rd_month', () => {
  it('starts unanswered and takes the three answers, and none back', async () => {
    const { payslipId } = await seedPayslip()
    const read = async () =>
      (
        await getPool().query(
          'SELECT rd_month, rd_month_period, rd_month_set_by, rd_month_set_at FROM public.salary_run_employees WHERE id = $1',
          [payslipId],
        )
      ).rows[0]
    expect(await read()).toEqual({ rd_month: null, rd_month_period: null, rd_month_set_by: null, rd_month_set_at: null })
    for (const value of ['hours_met', 'four_months_before', 'not_met', null]) {
      await answer(payslipId, value)
      expect(await read()).toMatchObject({ rd_month: value, rd_month_period: value && '2026-12' })
    }
  })

  it('refuses any other answer', async () => {
    const { payslipId } = await seedPayslip()
    await expect(answer(payslipId, 'yes')).rejects.toMatchObject({ code: '23514' })
  })

  it('refuses an answer without its month, a month without an answer, and a month that is none', async () => {
    const { payslipId } = await seedPayslip()
    await expect(answer(payslipId, 'hours_met', null)).rejects.toMatchObject({ code: '23514' })
    await expect(answer(payslipId, null, '2026-12')).rejects.toMatchObject({ code: '23514' })
    for (const month of ['2026-13', '2026-1', '202612', '']) {
      await expect(answer(payslipId, 'hours_met', month)).rejects.toMatchObject({ code: '23514' })
    }
  })

  it('is refused on an approved run when the write asks for an open one', async () => {
    const { userId, runId, payslipId } = await seedPayslip()
    await getPool().query("UPDATE public.salary_runs SET status = 'approved' WHERE id = $1", [runId])
    await expect(
      withUserContext(userId, async (client) => {
        await client.query("SELECT set_config('request.headers', $1, true)", [
          JSON.stringify({ 'x-accounted-salary-run-open': 'refuse' }),
        ])
        await client.query(
          "UPDATE public.salary_run_employees SET rd_month = 'hours_met', rd_month_period = '2026-12', calculation_breakdown = NULL WHERE id = $1",
          [payslipId],
        )
      }),
    ).rejects.toMatchObject({ code: 'PT409' })
  })
})
