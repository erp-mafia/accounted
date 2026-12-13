import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, withUserContext } from './setup'
import { seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for check_salary_day_hours_cap (20260512120100), the
// 24-hour cap on one employee's worked and absence hours on a date: an upsert
// that replaces a stored day counts that day once, with its new hours
// (20261210031417_day_hours_cap_counts_a_replaced_day_once), and two writes
// of one employee's days wait for each other, so that the cap holds for both
// (20261211010100_day_hours_cap_holds_for_writes_at_once).

let companyId: string
let ownerId: string
let employeeId: string

beforeAll(async () => {
  const seed = await seedCompany()
  companyId = seed.companyId
  ownerId = seed.userId
  await setActiveCompany(ownerId, companyId)
  employeeId = await insertEmployee()
})

async function insertEmployee(): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        salary_type, hourly_rate, email)
     VALUES ($1, $2, $3, 'Anna', 'Timanställd', $4, '0000', '2026-01-01', 'hourly', 180, $5)`,
    [id, companyId, ownerId, `enc-payload-${id}`, `anna-${id}@test.invalid`],
  )
  return id
}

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

describe('the 24-hour cap on a day, for writes at the same moment (pg)', () => {
  type Session = PoolClient & { pid: number }

  /** The owner's own session on a connection of its own, its transaction ended by the test. */
  async function openSession(): Promise<Session> {
    const client = await getClient()
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [
      JSON.stringify({ sub: ownerId, role: 'authenticated' }),
      ownerId,
    ])
    await client.query('SET LOCAL ROLE authenticated')
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    return Object.assign(client, rows[0])
  }

  async function withSessions<T>(count: number, fn: (sessions: Session[]) => Promise<T>): Promise<T> {
    const sessions: Session[] = []
    try {
      for (let i = 0; i < count; i += 1) sessions.push(await openSession())
      return await fn(sessions)
    } finally {
      for (const session of sessions) {
        await session.query('ROLLBACK').catch(() => {})
        session.release()
      }
    }
  }

  /** The write, answered 'written' or with its refusal. */
  const outcomeOf = (session: PoolClient, [sql, params]: [string, unknown[]]): Promise<string> =>
    session.query(sql, params).then(
      () => 'written',
      (err: Error) => err.message,
    )

  /** Whether the write was answered, or its session waits for another one's lock. */
  async function answeredOrWaiting(session: Session, write: Promise<string>): Promise<'answered' | 'waiting'> {
    let answered = false
    void write.then(() => {
      answered = true
    })
    for (let i = 0; i < 250; i += 1) {
      if (answered) return 'answered'
      const { rows } = await getPool().query<{ wait_event_type: string | null }>(
        `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
        [session.pid],
      )
      if (rows[0]?.wait_event_type === 'Lock') return 'waiting'
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('the write neither ended nor waited for a lock')
  }

  /**
   * Two writes at the same moment: the second is sent while the first one's
   * transaction is open, which then ends, and the second one's with it when
   * it was let through.
   */
  const atOnce = (first: [string, unknown[]], second: [string, unknown[]], firstEnds: 'COMMIT' | 'ROLLBACK' = 'COMMIT') =>
    withSessions(2, async ([a, b]) => {
      const firstOutcome = await outcomeOf(a, first)
      const secondWrite = outcomeOf(b, second)
      const meanwhile = await answeredOrWaiting(b, secondWrite)
      await a.query(firstEnds)
      const secondOutcome = await secondWrite
      await b.query(secondOutcome === 'written' ? 'COMMIT' : 'ROLLBACK')
      return { first: firstOutcome, meanwhile, second: secondOutcome }
    })

  async function storedHours(date: string): Promise<Record<string, number>> {
    const client = await getClient()
    try {
      return await dayHours(client, date)
    } finally {
      client.release()
    }
  }

  const worked16 = (date: string) => upsertWorked(date, 16)
  const sick16 = (date: string) => upsertAbsence(date, 'sick', 16)
  const vab16 = (date: string) => upsertAbsence(date, 'vab', 16)

  it.each([
    ['hours worked, then an absence', '2026-12-01', worked16, sick16, { worked: 16 }],
    ['an absence, then hours worked', '2026-12-02', sick16, worked16, { sick: 16 }],
    ['two types of absence', '2026-12-03', sick16, vab16, { sick: 16 }],
  ])('%s: the day never passes 24 hours', async (_name, date, first, second, left) => {
    const outcome = await atOnce(first(date), second(date))
    expect(await storedHours(date)).toEqual(left)
    expect(outcome.first).toBe('written')
    expect(outcome.second).toMatch(/Total tid/)
  })

  it.each<[string, number, string, string]>([
    [
      'to more hours',
      4,
      '2026-12-09',
      `UPDATE public.salary_worked_days SET hours = 16 WHERE employee_id = $1 AND work_date = $2`,
    ],
    [
      'onto another date',
      16,
      '2026-12-10',
      `UPDATE public.salary_worked_days SET work_date = $2 WHERE employee_id = $1 AND work_date = '2026-12-09'`,
    ],
  ])('a stored day updated in place %s: the day never passes 24 hours', async (_name, stored, date, update) => {
    await getPool().query(...upsertWorked('2026-12-09', stored))
    const outcome = await atOnce([update, [employeeId, date]], sick16(date))
    expect(await storedHours(date)).toEqual({ worked: 16 })
    expect(outcome.first).toBe('written')
    expect(outcome.second).toMatch(/Total tid/)
  })

  it('a write that waited for one that was rolled back goes through', async () => {
    const outcome = await atOnce(worked16('2026-12-04'), sick16('2026-12-04'), 'ROLLBACK')
    expect(outcome).toEqual({ first: 'written', meanwhile: 'waiting', second: 'written' })
    expect(await storedHours('2026-12-04')).toEqual({ sick: 16 })
  })

  it('two writes of one day that fit in 24 hours both go through, and so does another employee at the same moment', async () => {
    expect(await atOnce(upsertWorked('2026-12-07', 8), upsertAbsence('2026-12-07', 'sick', 8))).toMatchObject({
      first: 'written',
      second: 'written',
    })
    expect(await storedHours('2026-12-07')).toEqual({ worked: 8, sick: 8 })

    const colleagueId = await insertEmployee()
    await withSessions(2, async ([a, b]) => {
      expect(await outcomeOf(a, upsertWorked('2026-12-08', 8))).toBe('written')
      const [sql, params] = upsertWorked('2026-12-08', 8)
      const write = outcomeOf(b, [sql, params.map((param) => (param === employeeId ? colleagueId : param))])
      expect(await answeredOrWaiting(b, write)).toBe('answered')
      expect(await write).toBe('written')
    })
  })

  it('whole months of one employee, written at once in opposite orders, all go through', async () => {
    const month = Array.from({ length: 31 }, (_, i) => `2027-01-${String(i + 1).padStart(2, '0')}`)
    const backwards = [...month].reverse()
    const workedMonth = (dates: string[]): [string, unknown[]] => [
      `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours)
       SELECT $1, $2, day, 8 FROM unnest($3::date[]) AS day
       ON CONFLICT (employee_id, work_date) DO UPDATE SET hours = EXCLUDED.hours`,
      [companyId, employeeId, dates],
    ]
    const absentMonth = (dates: string[]): [string, unknown[]] => [
      `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
       SELECT $1, $2, day, 'vab', 8 FROM unnest($3::date[]) AS day
       ON CONFLICT (employee_id, absence_date, absence_type) DO UPDATE SET hours = EXCLUDED.hours`,
      [companyId, employeeId, dates],
    ]
    for (let round = 0; round < 5; round += 1) {
      const outcomes = await withSessions(4, (sessions) =>
        Promise.all(
          [workedMonth(month), absentMonth(backwards), workedMonth(backwards), absentMonth(month)].map(async (write, i) => {
            const outcome = await outcomeOf(sessions[i], write)
            await sessions[i].query(outcome === 'written' ? 'COMMIT' : 'ROLLBACK')
            return outcome
          }),
        ),
      )
      expect(outcomes).toEqual(['written', 'written', 'written', 'written'])
    }
    for (const date of [month[0], month[30]]) expect(await storedHours(date)).toEqual({ worked: 8, vab: 8 })
  })

  it('removing a payslip its days point at does not wait for a write of those days, nor stop it', async () => {
    const runId = randomUUID()
    const payslipId = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date)
       VALUES ($1, $2, $3, 2027, 2, '2027-02-25')`,
      [runId, companyId, ownerId],
    )
    await getPool().query(
      `INSERT INTO public.salary_run_employees (id, salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree)
       VALUES ($1, $2, $3, $4, 'hourly', 0, 100)`,
      [payslipId, runId, employeeId, companyId],
    )
    await getPool().query(
      `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours, salary_run_employee_id)
       VALUES ($1, $2, '2027-02-02', 8, $3)`,
      [companyId, employeeId, payslipId],
    )
    const outcome = await withSessions(2, async ([calendar, payroll]) => {
      // The calendar's write has the employee's lock and has not reached the linked day yet.
      const started = await outcomeOf(calendar, upsertWorked('2027-02-01', 8))
      // The foreign key sets the day's link to null (ON DELETE SET NULL).
      await payroll.query(`SET LOCAL lock_timeout = '2s'`)
      const removed = await outcomeOf(payroll, [`DELETE FROM public.salary_run_employees WHERE id = $1`, [payslipId]])
      await payroll.query(removed === 'written' ? 'COMMIT' : 'ROLLBACK')
      const ended = await outcomeOf(calendar, upsertWorked('2027-02-02', 7))
      await calendar.query('COMMIT')
      return { started, removed, ended }
    })
    expect(outcome).toEqual({ started: 'written', removed: 'written', ended: 'written' })
    expect(await storedHours('2027-02-02')).toEqual({ worked: 7 })
  })
})
