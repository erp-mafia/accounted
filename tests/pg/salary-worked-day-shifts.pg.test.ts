import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

// pg-real coverage for 20261226091347_worked_day_shifts: a day worked in more
// than one shift lists them in shifts, and the CHECK holds the list and the
// day's first start and last end together, so no writer can change one and
// leave the other. The OB rules read the list (src/lib/salary/worked-shifts.ts).

const TWO = [
  { start_time: '12:00:00', end_time: '16:00:00' },
  { start_time: '17:00:00', end_time: '21:00:00' },
]

let companyId: string
let employeeId: string
let nextDay = 0

beforeAll(async () => {
  const seeded = await seedCompany()
  companyId = seeded.companyId
  employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, user_id, company_id, first_name, last_name, personnummer,
        personnummer_last4, employment_start, hourly_rate, salary_type, tax_table_number)
     VALUES ($1, $2, $3, 'Test', 'Person', '199001011234', '1234', '2026-01-01', 160, 'hourly', 32)`,
    [employeeId, seeded.userId, companyId],
  )
})

/** A fresh date per row: one row per employee and date. */
function freshDate(): string {
  nextDay += 1
  return new Date(Date.UTC(2026, 2, 1) + nextDay * 86_400_000).toISOString().slice(0, 10)
}

function insertDay(start: string | null, end: string | null, shifts: unknown): Promise<{ rows: Array<{ id: string; shifts: unknown }> }> {
  return getPool().query(
    `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours, start_time, end_time, shifts)
     VALUES ($1, $2, $3, 8, $4, $5, $6::jsonb)
     RETURNING id, shifts`,
    [companyId, employeeId, freshDate(), start, end, shifts === null ? null : JSON.stringify(shifts)],
  )
}

describe('salary_worked_days.shifts', () => {
  it('stores a day with a break, a night over midnight and one that ends at 24:00', async () => {
    expect((await insertDay('12:00', '21:00', TWO)).rows[0].shifts).toEqual(TWO)
    await insertDay('22:00', '06:00', [
      { start_time: '22:00:00', end_time: '02:00:00' },
      { start_time: '02:30:00', end_time: '06:00:00' },
    ])
    await insertDay('16:00', '24:00', [
      { start_time: '16:00:00', end_time: '19:00:00' },
      { start_time: '20:00:00', end_time: '24:00:00' },
    ])
  })

  it('leaves a day of one shift, and one without times, as they were', async () => {
    expect((await insertDay('08:00', '16:00', null)).rows[0].shifts).toBeNull()
    expect((await insertDay(null, null, null)).rows[0].shifts).toBeNull()
  })

  it.each([
    ['times that are not the first start and the last end', '12:00', '20:00', TWO],
    ['no times beside the list', null, null, TWO],
    ['one shift, which is start_time and end_time alone', '12:00', '16:00', TWO.slice(0, 1)],
    ['an empty list', null, null, []],
    ['something that is no list', '12:00', '21:00', { start_time: '12:00:00', end_time: '21:00:00' }],
    ['a time that does not exist', '12:00', '21:00', [TWO[0], { start_time: '25:00:00', end_time: '21:00:00' }]],
    ['a shift without an end', '12:00', '21:00', [{ start_time: '12:00:00' }, TWO[1]]],
    ['a number for a time', '12:00', '21:00', [TWO[0], { start_time: 17, end_time: '21:00:00' }]],
    ['a list inside the list', '12:00', '21:00', [TWO[0], [TWO[1]]]],
    ['a list as the first shift, whose times no one can read', '12:00', '21:00', [[TWO[0]], TWO[1]]],
    ['a list for a time', '12:00', '21:00', [{ start_time: ['12:00:00'], end_time: '16:00:00' }, TWO[1]]],
    ['more shifts than a day of punches has', '12:00', '21:00', Array.from({ length: 25 }, (_, i) => TWO[i === 24 ? 1 : 0])],
  ])('refuses %s', async (_what, start, end, shifts) => {
    await expect(insertDay(start, end, shifts)).rejects.toMatchObject({ code: '23514', constraint: 'salary_worked_days_shifts_shape' })
  })

  it('answers yes or no and never nothing, which a CHECK lets through', async () => {
    const shapes = [[[TWO[0]], TWO[1]], [null, TWO[1]], ['x', 'y'], [{}, {}], [1, 2], 'x', 1, true, null, {}]
    for (const shifts of shapes) {
      const { rows } = await getPool().query(`SELECT public.worked_shifts_shape($1::jsonb, '12:00', '21:00') AS ok`, [JSON.stringify(shifts)])
      expect(rows[0].ok, JSON.stringify(shifts)).toBe(false)
    }
    const { rows } = await getPool().query(`SELECT public.worked_shifts_shape($1::jsonb, NULL, '21:00') AS ok`, [JSON.stringify(TWO)])
    expect(rows[0].ok).toBe(false)
  })

  it('lets a member write a day with shifts: the CHECK runs as the one who writes', async () => {
    const { rows } = await getPool().query<{ role: string; may: boolean }>(
      `SELECT role, has_function_privilege(role, 'public.worked_shifts_shape(jsonb, time, time)', 'EXECUTE') AS may
       FROM unnest(ARRAY['authenticated', 'service_role', 'anon']) AS role`,
    )
    expect(Object.fromEntries(rows.map(({ role, may }) => [role, may]))).toEqual({ authenticated: true, service_role: true, anon: false })
  })

  it('refuses a writer that moves the times and forgets the list, and takes one that writes all three', async () => {
    const { rows } = await insertDay('12:00', '21:00', TWO)
    const update = (sets: string) => getPool().query(`UPDATE public.salary_worked_days SET ${sets} WHERE id = $1`, [rows[0].id])
    await expect(update(`start_time = '08:00', end_time = '16:00'`)).rejects.toMatchObject({ code: '23514' })
    await update(`start_time = '08:00', end_time = '16:00', shifts = NULL`)
    const { rows: stored } = await getPool().query('SELECT start_time, end_time, shifts FROM public.salary_worked_days WHERE id = $1', [rows[0].id])
    expect(stored[0]).toEqual({ start_time: '08:00:00', end_time: '16:00:00', shifts: null })
  })
})
