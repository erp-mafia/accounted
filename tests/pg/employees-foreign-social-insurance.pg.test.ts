/**
 * pg-real tests for 20261229034000_employees_foreign_social_insurance.sql and
 * its validation (A1 certificate, lib/salary/foreign-social-insurance.ts).
 *
 * Verifies:
 *   - a new employee has no certificate, and the dates are stored both or
 *     neither, in order;
 *   - a payslip can be frozen with the avgifter_category the calculation
 *     writes, the older values still can, and anything else is refused;
 *   - a change of the dates is in the behandlingshistorik with who made it,
 *     since they decide the avgifter.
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

const SET_DATES = `UPDATE public.employees
   SET foreign_social_insurance_from = $2, foreign_social_insurance_to = $3 WHERE id = $1`

describe('employees.foreign_social_insurance_from and _to', () => {
  it('are empty until somebody enters them, and stored both or neither, in order', async () => {
    const { employeeId } = await seedEmployee()
    const { rows } = await getPool().query(
      'SELECT foreign_social_insurance_from, foreign_social_insurance_to FROM public.employees WHERE id = $1',
      [employeeId],
    )
    expect(rows[0]).toEqual({ foreign_social_insurance_from: null, foreign_social_insurance_to: null })

    const set = (from: string | null, to: string | null) => getPool().query(SET_DATES, [employeeId, from, to])
    await set('2026-01-01', '2026-12-31')
    await set('2026-01-01', '2026-01-01')
    await set(null, null)
    for (const [from, to] of [['2026-01-01', null], [null, '2026-12-31'], ['2026-01-02', '2026-01-01']]) {
      await expect(set(from, to)).rejects.toMatchObject({
        code: '23514',
        constraint: 'employees_foreign_social_insurance_dates_check',
      })
    }
  })

  it('log who changed them', async () => {
    const { userId, employeeId } = await seedEmployee()
    const updates = await withUserContext(userId, async (client) => {
      await client.query(SET_DATES, [employeeId, '2026-01-01', '2026-12-31'])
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
      old_state: { foreign_social_insurance_from: null, foreign_social_insurance_to: null, rd_deduction: false },
      new_state: { foreign_social_insurance_from: '2026-01-01', foreign_social_insurance_to: '2026-12-31', rd_deduction: false },
    })
  })
})

describe('salary_run_employees.avgifter_category', () => {
  it('takes the certificate and the older values, refuses the rest, and both CHECKs are validated', async () => {
    const { userId, companyId, employeeId } = await seedEmployee()
    const runId = randomUUID()
    const sreId = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date)
       VALUES ($1, $2, $3, 2026, 12, '2026-12-23')`,
      [runId, companyId, userId],
    )
    await getPool().query(
      `INSERT INTO public.salary_run_employees
         (id, salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
       VALUES ($1, $2, $3, $4, 100, 5000, 'monthly')`,
      [sreId, runId, employeeId, companyId],
    )
    const setCategory = (category: string | null) =>
      getPool().query('UPDATE public.salary_run_employees SET avgifter_category = $2 WHERE id = $1', [sreId, category])

    for (const category of ['foreign_social_insurance', 'sports_compensation', 'standard', 'reduced_65plus', 'youth', 'vaxa_stod', 'exempt', null]) {
      await setCategory(category)
    }
    await expect(setCategory('a1')).rejects.toMatchObject({ code: '23514' })

    const { rows } = await getPool().query(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conname IN ('salary_run_employees_avgifter_category_check', 'employees_foreign_social_insurance_dates_check')
        ORDER BY conname`,
    )
    expect(rows).toEqual([
      { conname: 'employees_foreign_social_insurance_dates_check', convalidated: true },
      { conname: 'salary_run_employees_avgifter_category_check', convalidated: true },
    ])
  })
})
