import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertAuthUser, insertCompanyMember } from './fixtures'

// pg-real coverage for 20261213230000_salary_payslip_checks: RLS (members read
// and write, viewers and strangers write nothing, strangers see nothing), one
// check per run and employee, a check that never names another company's
// run or employee, and checks that go with their run.

async function seedRun(companyId: string, userId: string, month = 12): Promise<{ runId: string; employeeId: string }> {
  const runId = randomUUID()
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start, monthly_salary)
     VALUES ($1, $2, $3, 'Sara', 'Kontroll', $4, '0000', '2026-01-01', 30000)`,
    [employeeId, companyId, userId, `enc-payload-${employeeId}`],
  )
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, $4::int, make_date(2026, $4::int, 23), 'review')`,
    [runId, companyId, userId, month],
  )
  return { runId, employeeId }
}

const insertCheck = (companyId: string, runId: string, employeeId: string, checkedBy: string | null) =>
  getPool().query(
    `INSERT INTO public.salary_payslip_checks (salary_run_id, employee_id, company_id, checked_by, checked_net)
     VALUES ($1, $2, $3, $4, 23456.78)`,
    [runId, employeeId, companyId, checkedBy],
  )

describe('salary_payslip_checks', () => {
  it('lets a member check and uncheck, and a stranger see nothing', async () => {
    const { userId, companyId } = await seedCompany()
    const { runId, employeeId } = await seedRun(companyId, userId)
    const stranger = await insertAuthUser()

    // withUserContext rolls back at its end: check, read and uncheck in one.
    const counts = await withUserContext(userId, async (client) => {
      const created = await client.query(
        `INSERT INTO public.salary_payslip_checks (salary_run_id, employee_id, company_id, checked_by, checked_net) VALUES ($1, $2, $3, $4, 100)`,
        [runId, employeeId, companyId, userId],
      )
      const seen = await client.query(`SELECT 1 FROM public.salary_payslip_checks WHERE salary_run_id = $1`, [runId])
      const deleted = await client.query(
        `DELETE FROM public.salary_payslip_checks WHERE salary_run_id = $1 AND employee_id = $2`,
        [runId, employeeId],
      )
      return { created: created.rowCount, seen: seen.rows.length, deleted: deleted.rowCount }
    })
    expect(counts).toEqual({ created: 1, seen: 1, deleted: 1 })

    await insertCheck(companyId, runId, employeeId, userId)
    const strangerView = await withUserContext(stranger, (client) =>
      client.query(`SELECT 1 FROM public.salary_payslip_checks WHERE salary_run_id = $1`, [runId]),
    )
    expect(strangerView.rows).toHaveLength(0)
  })

  it("refuses a viewer's and a stranger's check", async () => {
    const { userId, companyId } = await seedCompany()
    const { runId, employeeId } = await seedRun(companyId, userId)
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
    const stranger = await insertAuthUser()
    for (const who of [viewer, stranger]) {
      await expect(
        withUserContext(who, (client) =>
          client.query(
            `INSERT INTO public.salary_payslip_checks (salary_run_id, employee_id, company_id, checked_by, checked_net) VALUES ($1, $2, $3, $4, 100)`,
            [runId, employeeId, companyId, who],
          ),
        ),
      ).rejects.toThrow()
    }
  })

  it('holds one check per run and employee, and never names another company', async () => {
    const { userId, companyId } = await seedCompany()
    const { runId, employeeId } = await seedRun(companyId, userId)
    await insertCheck(companyId, runId, employeeId, userId)
    await expect(insertCheck(companyId, runId, employeeId, userId)).rejects.toMatchObject({ code: '23505' })

    // A run and employee of this company that have no check yet (November:
    // one run per period), named under another company: the composite
    // foreign keys refuse it.
    const unchecked = await seedRun(companyId, userId, 11)
    const other = await seedCompany()
    await expect(insertCheck(other.companyId, unchecked.runId, unchecked.employeeId, other.userId)).rejects.toMatchObject({ code: '23503' })
  })

  it('goes with its run', async () => {
    const { userId, companyId } = await seedCompany()
    const { runId, employeeId } = await seedRun(companyId, userId)
    await insertCheck(companyId, runId, employeeId, userId)
    await getPool().query(`DELETE FROM public.salary_runs WHERE id = $1`, [runId])
    const left = await getPool().query(`SELECT 1 FROM public.salary_payslip_checks WHERE salary_run_id = $1`, [runId])
    expect(left.rows).toHaveLength(0)
  })
})
