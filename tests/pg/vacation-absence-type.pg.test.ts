import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { ABSENCE_TYPES } from '@/lib/salary/absence-types'
import { insertAuthUser, seedCompany } from './fixtures'
import { getPool, runAsServiceRole } from './setup'

/**
 * 20261213121500 (absence_type gains 'vacation' on salary_absence_days and
 * employee_absence_requests), validated by 20261213121600.
 *
 * The database holds exactly the types the code offers (ABSENCE_TYPES), and
 * an employee's vacation report goes through the same decision function as
 * any other absence: claimed, its days written under the claim, approved.
 */

const TABLES = ['salary_absence_days', 'employee_absence_requests'] as const

interface Seed {
  companyId: string
  ownerId: string
  employeeId: string
  employeeUser: string
  loginId: string
}

let seed: Seed

beforeAll(async () => {
  const { companyId, userId: ownerId } = await seedCompany()
  const employeeUser = await insertAuthUser()
  const employeeId = randomUUID()
  const loginId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start, monthly_salary)
     VALUES ($1, $2, $3, 'Sara', 'Semester', $4, '0000', '2026-01-01', 30000)`,
    [employeeId, companyId, ownerId, `enc-payload-${employeeId}`],
  )
  await getPool().query(
    `INSERT INTO public.employee_logins (id, company_id, employee_id, email, user_id, invited_by, accepted_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [loginId, companyId, employeeId, `login-${loginId}@test.invalid`, employeeUser, ownerId],
  )
  seed = { companyId, ownerId, employeeId, employeeUser, loginId }
})

const insertDay = (date: string, type: string) =>
  getPool().query(
    `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
     VALUES ($1, $2, $3, $4, 1)`,
    [seed.companyId, seed.employeeId, date, type],
  )

const insertRequest = async (from: string, to: string, type: string): Promise<string> => {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employee_absence_requests
       (id, company_id, employee_id, login_id, requested_by, date_from, date_to, absence_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, from, to, type],
  )
  return id
}

describe('vacation as a type of absence', () => {
  it.each(TABLES)('%s: the validated constraint lists exactly the types the code offers', async (table) => {
    const { rows } = await getPool().query<{ def: string; validated: boolean }>(
      `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated
         FROM pg_constraint
        WHERE conrelid = ('public.' || $1)::regclass AND conname = $1 || '_absence_type_check'`,
      [table],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].validated).toBe(true)
    const listed = [...rows[0].def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1])
    expect(listed.sort()).toEqual([...ABSENCE_TYPES].sort())
  })

  it('the calendar and the reports take every type, and refuse an unknown one', async () => {
    for (const type of ABSENCE_TYPES) {
      await insertDay('2026-07-01', type)
      await insertRequest('2026-07-01', '2026-07-01', type)
    }
    await expect(insertDay('2026-07-02', 'holiday')).rejects.toMatchObject({ code: '23514' })
    await expect(insertRequest('2026-07-02', '2026-07-02', 'holiday')).rejects.toMatchObject({ code: '23514' })
  })

  it('a vacation report is approved like any other, its days registered first', async () => {
    const requestId = await insertRequest('2026-07-06', '2026-07-07', 'vacation')
    const step = (action: string, claimedAt: string | null = null) =>
      runAsServiceRole(async (pg) => {
        const { rows } = await pg.query<{ r: { status: string; absence_type: string; decided_at: string } }>(
          `SELECT public.decide_employee_absence_request($1, $2, $3, $4, $5) AS r`,
          [seed.companyId, requestId, seed.ownerId, action, claimedAt],
        )
        return rows[0].r
      })

    const claimed = await step('claim')
    expect(claimed).toMatchObject({ status: 'approving', absence_type: 'vacation' })
    await insertDay('2026-07-06', 'vacation')
    await insertDay('2026-07-07', 'vacation')
    expect(await step('approve', claimed.decided_at)).toMatchObject({ status: 'approved', absence_type: 'vacation' })
  })
})
