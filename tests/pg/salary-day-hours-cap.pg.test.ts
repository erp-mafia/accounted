import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, withUserContext } from './setup'
import { seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for check_salary_day_hours_cap (20260512120100), the
// 24-hour cap on one employee's worked and absence hours on a date, as
// 20261210031417_day_hours_cap_counts_a_replaced_day_once has it: an upsert
// that replaces a stored day counts that day once, with its new hours, and
// the cap holds for every write as before.

let companyId: string
let ownerId: string
let employeeId: string

beforeAll(async () => {
  const seed = await seedCompany()
  companyId = seed.companyId
  ownerId = seed.userId
  await setActiveCompany(ownerId, companyId)
  employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        salary_type, hourly_rate, email)
     VALUES ($1, $2, $3, 'Anna', 'Timanställd', $4, '0000', '2026-01-01', 'hourly', 180, $5)`,
    [employeeId, companyId, ownerId, `enc-payload-${employeeId}`, `anna-${employeeId}@test.invalid`],
  )
})

type Attempt = (sql: string, params: unknown[]) => Promise<string>

/**
 * The owner's own session, as the calendar and the API write: each statement
 * in a savepoint, answered 'written' or with its refusal. Rolled back at the end.
 */
function onSession<T>(fn: (attempt: Attempt, client: PoolClient) => Promise<T>): Promise<T> {
  return withUserContext(ownerId, async (client) => {
    const attempt: Attempt = async (sql, params) => {
      await client.query('SAVEPOINT s')
      try {
        await client.query(sql, params)
        await client.query('RELEASE SAVEPOINT s')
        return 'written'
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT s')
        return (err as Error).message
      }
    }
    return fn(attempt, client)
  })
}

/** The upsert PostgREST sends for a worked day (upsertWorkedDays, onConflict employee_id,work_date). */
function upsertWorked(date: string, hours: number): [string, unknown[]] {
  return [
    `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (employee_id, work_date) DO UPDATE SET hours = EXCLUDED.hours`,
    [companyId, employeeId, date, hours],
  ]
}

/** The upsert PostgREST sends for an absence day (upsertAbsenceRange, onConflict employee_id,absence_date,absence_type). */
function upsertAbsence(date: string, type: string, hours: number): [string, unknown[]] {
  return [
    `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (employee_id, absence_date, absence_type) DO UPDATE SET hours = EXCLUDED.hours`,
    [companyId, employeeId, date, type, hours],
  ]
}

/** What the date holds, as hours per kind of day. */
async function dayHours(client: PoolClient, date: string): Promise<Record<string, number>> {
  const { rows } = await client.query<{ kind: string; hours: string }>(
    `SELECT 'worked' AS kind, hours FROM public.salary_worked_days WHERE employee_id = $1 AND work_date = $2
     UNION ALL
     SELECT absence_type, hours FROM public.salary_absence_days WHERE employee_id = $1 AND absence_date = $2`,
    [employeeId, date],
  )
  return Object.fromEntries(rows.map((r) => [r.kind, Number(r.hours)]))
}

describe('the 24-hour cap on a day (pg)', () => {
  it('an upsert that replaces a worked day counts the day once, with its new hours', async () => {
    const outcome = await onSession(async (attempt, client) => ({
      stored: await attempt(...upsertWorked('2026-11-02', 8)),
      replaced: await attempt(...upsertWorked('2026-11-02', 20)),
      day: await dayHours(client, '2026-11-02'),
    }))
    expect(outcome).toEqual({ stored: 'written', replaced: 'written', day: { worked: 20 } })
  })

  it('an upsert that replaces an absence day counts the day once, beside the other types of the date', async () => {
    const outcome = await onSession(async (attempt, client) => ({
      sick: await attempt(...upsertAbsence('2026-11-03', 'sick', 8)),
      vab: await attempt(...upsertAbsence('2026-11-03', 'vab', 4)),
      replaced: await attempt(...upsertAbsence('2026-11-03', 'sick', 20)),
      day: await dayHours(client, '2026-11-03'),
    }))
    expect(outcome).toEqual({ sick: 'written', vab: 'written', replaced: 'written', day: { sick: 20, vab: 4 } })
  })

  it('an upsert still meets the cap: the worked and absence hours of the date together', async () => {
    const outcome = await onSession(async (attempt, client) => ({
      worked: await attempt(...upsertWorked('2026-11-04', 8)),
      sick: await attempt(...upsertAbsence('2026-11-04', 'sick', 8)),
      workedTo24: await attempt(...upsertWorked('2026-11-04', 16)),
      workedTo25: await attempt(...upsertWorked('2026-11-04', 17)),
      sickTo25: await attempt(...upsertAbsence('2026-11-04', 'sick', 9)),
      sickAgain: await attempt(...upsertAbsence('2026-11-04', 'sick', 8)),
      day: await dayHours(client, '2026-11-04'),
    }))
    expect(outcome).toMatchObject({ worked: 'written', sick: 'written', workedTo24: 'written', sickAgain: 'written' })
    expect(outcome.workedTo25).toMatch(/Total tid/)
    expect(outcome.sickTo25).toMatch(/Total tid/)
    expect(outcome.day).toEqual({ worked: 16, sick: 8 })
  })

  it('the UPDATE leg of an upsert checks the replaced day as it is finally written', async () => {
    // An ON CONFLICT that adds to the stored hours: the INSERT leg sees only
    // the hours sent, so the UPDATE leg is the one that must hold the cap.
    const addWorked = (hours: number): [string, unknown[]] => [
      `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours)
       VALUES ($1, $2, '2026-11-09', $3)
       ON CONFLICT (employee_id, work_date) DO UPDATE SET hours = salary_worked_days.hours + EXCLUDED.hours`,
      [companyId, employeeId, hours],
    ]
    const outcome = await onSession(async (attempt, client) => ({
      worked: await attempt(...upsertWorked('2026-11-09', 8)),
      sick: await attempt(...upsertAbsence('2026-11-09', 'sick', 8)),
      add9: await attempt(...addWorked(9)),
      add8: await attempt(...addWorked(8)),
      day: await dayHours(client, '2026-11-09'),
    }))
    expect(outcome).toMatchObject({ worked: 'written', sick: 'written', add8: 'written' })
    expect(outcome.add9).toMatch(/Total tid/)
    expect(outcome.day).toEqual({ worked: 16, sick: 8 })
  })

  it('a multi-row upsert counts the rows it wrote before on the same date', async () => {
    const both = (sick: number, vab: number): [string, unknown[]] => [
      `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
       VALUES ($1, $2, '2026-11-10', 'sick', $3), ($1, $2, '2026-11-10', 'vab', $4)
       ON CONFLICT (employee_id, absence_date, absence_type) DO UPDATE SET hours = EXCLUDED.hours`,
      [companyId, employeeId, sick, vab],
    ]
    const outcome = await onSession(async (attempt, client) => ({
      worked: await attempt(...upsertWorked('2026-11-10', 10)),
      over: await attempt(...both(8, 7)),
      within: await attempt(...both(8, 6)),
      replacedOver: await attempt(...both(9, 6)),
      replacedWithin: await attempt(...both(4, 10)),
      day: await dayHours(client, '2026-11-10'),
    }))
    expect(outcome).toMatchObject({ worked: 'written', within: 'written', replacedWithin: 'written' })
    expect(outcome.over).toMatch(/Total tid/)
    expect(outcome.replacedOver).toMatch(/Total tid/)
    expect(outcome.day).toEqual({ worked: 10, sick: 4, vab: 10 })
  })

  it('a new day, a new absence type and a plain update are counted as before', async () => {
    const outcome = await onSession(async (attempt, client) => ({
      sick: await attempt(...upsertAbsence('2026-11-05', 'sick', 8)),
      newWorked25: await attempt(...upsertWorked('2026-11-05', 17)),
      newWorked24: await attempt(...upsertWorked('2026-11-05', 16)),
      update25: await attempt(
        `UPDATE public.salary_worked_days SET hours = 17 WHERE employee_id = $1 AND work_date = '2026-11-05'`,
        [employeeId],
      ),
      update23: await attempt(
        `UPDATE public.salary_worked_days SET hours = 15 WHERE employee_id = $1 AND work_date = '2026-11-05'`,
        [employeeId],
      ),
      newVab25: await attempt(...upsertAbsence('2026-11-05', 'vab', 2)),
      newVab24: await attempt(...upsertAbsence('2026-11-05', 'vab', 1)),
      day: await dayHours(client, '2026-11-05'),
    }))
    expect(outcome).toMatchObject({ sick: 'written', newWorked24: 'written', update23: 'written', newVab24: 'written' })
    expect(outcome.newWorked25).toMatch(/Total tid/)
    expect(outcome.update25).toMatch(/Total tid/)
    expect(outcome.newVab25).toMatch(/Total tid/)
    expect(outcome.day).toEqual({ worked: 15, sick: 8, vab: 1 })
  })

  it('a plain insert of a stored day still collides on the day, not on the cap', async () => {
    const outcome = await onSession(async (attempt) => ({
      stored: await attempt(...upsertWorked('2026-11-06', 8)),
      again: await attempt(
        `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours) VALUES ($1, $2, '2026-11-06', 20)`,
        [companyId, employeeId],
      ),
    }))
    expect(outcome.stored).toBe('written')
    expect(outcome.again).toMatch(/idx_salary_worked_days_unique/)
  })
})
