/**
 * pg-real tests for 20261220180537_employees_sports_compensation.sql
 * (idrottsersättning, lib/salary/sports-compensation.ts).
 *
 * Verifies:
 *   - a new employee is not ticked;
 *   - a payslip can be frozen with the avgifter_category the calculation
 *     writes, the older values still can, and anything else is refused;
 *   - a change of the tick is in the behandlingshistorik with who made it,
 *     since the tick decides the skatteavdrag and the avgifter.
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

describe('employees.sports_compensation', () => {
  it('is off until somebody says so', async () => {
    const { employeeId } = await seedEmployee()
    const { rows } = await getPool().query('SELECT sports_compensation FROM public.employees WHERE id = $1', [employeeId])
    expect(rows[0].sports_compensation).toBe(false)
  })

  it('logs who changed the tick', async () => {
    const { userId, employeeId } = await seedEmployee()
    const updates = await withUserContext(userId, async (client) => {
      await client.query('UPDATE public.employees SET sports_compensation = true WHERE id = $1', [employeeId])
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
      old_state: { sports_compensation: false },
      new_state: { sports_compensation: true },
    })
  })
})

describe('salary_run_employees.avgifter_category', () => {
  it('has one CHECK, which takes idrottsersättning and the older values and refuses the rest', async () => {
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

    for (const category of ['sports_compensation', 'standard', 'reduced_65plus', 'youth', 'vaxa_stod', 'exempt', null]) {
      await setCategory(category)
    }
    await expect(setCategory('idrott')).rejects.toMatchObject({ code: '23514' })

    const { rows } = await getPool().query(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conrelid = 'public.salary_run_employees'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%avgifter_category%'`,
    )
    expect(rows).toEqual([{ conname: 'salary_run_employees_avgifter_category_check', convalidated: true }])
  })
})
