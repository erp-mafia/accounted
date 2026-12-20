/**
 * A write of a salary calculation's input clears the calculations it changes
 * in its own statement, and a register day lands only while the run that
 * reads it is a draft (salary_input_clears_open_runs, migration
 * 20261220194000), on real Postgres. The reach comes in the
 * x-accounted-salary-input request header (lib/salary/open-run.ts
 * clearsOpenRuns), set here per transaction as PostgREST sets it. Two
 * connections play an approval or a save's begin and a write in a chosen order.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { beforeEach, describe, expect, it } from 'vitest'
import { clearsOpenRuns, INPUT_HEADER, type InputReach } from '@/lib/salary/open-run'
import { seedCompany } from './fixtures'
import { getClient, getPool } from './setup'

const BREAKDOWN = JSON.stringify({ steps: [{ label: 'Bruttolön', output: 30000 }] })
const APPROVE_SQL = `SELECT id FROM public.approve_salary_run($1, $2, 'draft', $3::jsonb, $4)`
const BEGIN_SQL = `SELECT public.begin_salary_run_save($1, $2, $3::jsonb) AS token`
const NOT_OPEN = { code: 'PT409', message: 'SALARY_RUN_NOT_OPEN' }

let userId: string
let companyId: string
let anna: string
let bo: string
/** September: a draft with Anna and Bo. October: a draft with Anna. August: approved, with Anna. */
let september: string
let october: string
let august: string
let rows: Record<'annaSep' | 'boSep' | 'annaOct' | 'annaAug', string>

async function insertEmployee(firstName: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
        employment_type, employment_start, employment_degree, salary_type, monthly_salary)
     VALUES ($1, $2, $3, $4, 'Anställd', $5, '0000', 'employee', '2026-01-01', 100, 'monthly', 30000)`,
    [id, companyId, userId, firstName, `enc-${id}`],
  )
  return id
}

async function insertRun(month: number, status: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status, calculation_params)
     VALUES ($1, $2, $3, 2026, $4, make_date(2026, $4, 25), $5, '{}'::jsonb)`,
    [id, companyId, userId, month, status],
  )
  return id
}

async function insertRosterRow(runId: string, employeeId: string): Promise<string> {
  const { rows: inserted } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_run_employees
       (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type, gross_salary, calculation_breakdown)
     VALUES ($1, $2, $3, 100, 30000, 'monthly', 30000, $4::jsonb)
     RETURNING id`,
    [runId, employeeId, companyId, BREAKDOWN],
  )
  return inserted[0]!.id
}

beforeEach(async () => {
  ;({ userId, companyId } = await seedCompany())
  anna = await insertEmployee('Anna')
  bo = await insertEmployee('Bo')
  september = await insertRun(9, 'draft')
  october = await insertRun(10, 'draft')
  august = await insertRun(8, 'approved')
  rows = {
    annaSep: await insertRosterRow(september, anna),
    boSep: await insertRosterRow(september, bo),
    annaOct: await insertRosterRow(october, anna),
    annaAug: await insertRosterRow(august, anna),
  }
})

/** The header the app sends for a reach: what clearsOpenRuns sets, read off it. */
function headerOf(reach?: InputReach): Record<string, string> {
  const headers: Record<string, string> = {}
  const write = {
    setHeader(name: string, value: string) {
      headers[name] = value
      return write
    },
  }
  clearsOpenRuns(write, reach)
  return headers
}

/** One request, in one transaction: its reach, or null for a request that names none. */
async function asRequest<T>(reach: InputReach | 'all' | null, work: (client: PoolClient) => Promise<T>, client?: PoolClient): Promise<T> {
  const own = client ?? (await getClient())
  try {
    await own.query('BEGIN')
    const headers = reach === null ? {} : headerOf(reach === 'all' ? undefined : reach)
    await own.query(`SELECT set_config('request.headers', $1, true)`, [JSON.stringify(headers)])
    const result = await work(own)
    await own.query('COMMIT')
    return result
  } catch (err) {
    await own.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    if (!client) own.release()
  }
}

/** The rows that have lost their calculation, by name. */
async function cleared(): Promise<string[]> {
  const { rows: found } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.salary_run_employees WHERE company_id = $1 AND calculation_breakdown IS NULL`,
    [companyId],
  )
  const ids = new Set(found.map((row) => row.id))
  return Object.entries(rows)
    .filter(([, id]) => ids.has(id))
    .map(([name]) => name)
    .sort()
}

const insertSickDay = (day: string) => (client: PoolClient) =>
  client.query(
    `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours) VALUES ($1, $2, $3, 'sick', 8)`,
    [companyId, anna, day],
  )
const changeTaxTable = (client: PoolClient) =>
  client.query(`UPDATE public.employees SET tax_table_number = 34 WHERE id = $1`, [anna])

async function sickDays(): Promise<number> {
  const { rows: found } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.salary_absence_days WHERE company_id = $1`,
    [companyId],
  )
  return found[0]!.n
}

async function rosterAsRead(runId: string): Promise<string> {
  const { rows: found } = await getPool().query<{ roster: unknown }>(
    `SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'updated_at', updated_at)), '[]'::jsonb) AS roster
       FROM public.salary_run_employees WHERE salary_run_id = $1`,
    [runId],
  )
  return JSON.stringify(found[0]!.roster)
}

async function backendPid(client: PoolClient): Promise<number> {
  const { rows: found } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
  return found[0]!.pid
}

async function waitUntilBlockedOnLock(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const { rows: found } = await getPool().query<{ wait_event_type: string | null }>(
      `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
      [pid],
    )
    if (found[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`backend ${pid} never blocked on a lock`)
}

describe('an input write clears the calculations it changes, in its own statement.pg', () => {
  it('names the header the trigger reads', () => {
    expect(INPUT_HEADER).toBe('x-accounted-salary-input')
    expect(headerOf()).toEqual({ [INPUT_HEADER]: '{"spared":[],"drafts":[]}' })
  })

  it("the employee card clears that employee on every run before approval, and leaves an approved run", async () => {
    await getPool().query(`UPDATE public.salary_runs SET status = 'review' WHERE id = $1`, [october])
    await asRequest('all', changeTaxTable)
    expect(await cleared()).toEqual(['annaOct', 'annaSep'])
  })

  it('a request that names no reach clears nothing, as today', async () => {
    await asRequest(null, changeTaxTable)
    await asRequest(null, insertSickDay('2026-09-07'))
    expect(await cleared()).toEqual([])
  })

  it('a register write clears the runs it does not spare, on insert, update and delete', async () => {
    const reach = { spared: [october], drafts: [september] }
    const recalculate = () =>
      getPool().query(`UPDATE public.salary_run_employees SET calculation_breakdown = $2::jsonb WHERE company_id = $1`, [companyId, BREAKDOWN])

    await asRequest(reach, insertSickDay('2026-09-07'))
    expect(await cleared()).toEqual(['annaSep'])
    await recalculate()
    await asRequest(reach, (c) => c.query(`UPDATE public.salary_absence_days SET hours = 4 WHERE company_id = $1`, [companyId]))
    expect(await cleared()).toEqual(['annaSep'])
    await recalculate()
    await asRequest(reach, (c) => c.query(`DELETE FROM public.salary_absence_days WHERE company_id = $1`, [companyId]))
    expect(await cleared()).toEqual(['annaSep'])
  })

  it('a run the door never saw is cleared, not trusted', async () => {
    const november = await insertRun(11, 'draft')
    const row = await insertRosterRow(november, anna)
    await asRequest({ spared: [october], drafts: [september] }, insertSickDay('2026-09-07'))
    const { rows: found } = await getPool().query(`SELECT calculation_breakdown FROM public.salary_run_employees WHERE id = $1`, [row])
    expect(found[0]!.calculation_breakdown).toBeNull()
  })

  it('the payment date clears its own run, every employee on it', async () => {
    await asRequest('all', (c) => c.query(`UPDATE public.salary_runs SET payment_date = '2026-09-26' WHERE id = $1`, [september]))
    expect(await cleared()).toEqual(['annaSep', 'boSep'])
  })

  it("a company's shift premium rule clears everyone, and only in that company", async () => {
    const other = await seedCompany()
    await asRequest('all', (c) =>
      c.query(
        `INSERT INTO public.shift_premium_rules
           (company_id, created_by, name, day_of_week, start_time, end_time, amount_form, premium_percent, valid_from, item_type, priority, applies_to_all_employees, applies_to_employee_ids, is_active)
         VALUES ($1, $2, 'OB', '{1}', '18:00', '22:00', 'percent_of_hourly', 50, '2026-01-01', 'ob_weekday_evening', 1, true, '{}', true)`,
        [other.companyId, other.userId],
      ),
    )
    expect(await cleared()).toEqual([])
    await asRequest('all', (c) =>
      c.query(
        `INSERT INTO public.shift_premium_rules
           (company_id, created_by, name, day_of_week, start_time, end_time, amount_form, premium_percent, valid_from, item_type, priority, applies_to_all_employees, applies_to_employee_ids, is_active)
         VALUES ($1, $2, 'OB', '{1}', '18:00', '22:00', 'percent_of_hourly', 50, '2026-01-01', 'ob_weekday_evening', 1, true, '{}', true)`,
        [companyId, userId],
      ),
    )
    expect(await cleared()).toEqual(['annaOct', 'annaSep', 'boSep'])
  })

  it('is on every input table', async () => {
    const { rows: found } = await getPool().query<{ table: string }>(
      `SELECT tgrelid::regclass::text AS table FROM pg_trigger WHERE tgname = 'salary_input_clears_open_runs' ORDER BY 1`,
    )
    expect(found.map((row) => row.table.replace(/^public\./, ''))).toEqual([
      'employee_benefits',
      'employee_opening_balances',
      'employee_recurring_lines',
      'employees',
      'salary_absence_days',
      'salary_pay_inputs',
      'salary_pay_types',
      'salary_runs',
      'salary_worked_days',
      'shift_premium_rules',
    ])
  })

  it('nobody calls the trigger function', async () => {
    const { rows: found } = await getPool().query(
      `SELECT has_function_privilege('anon', 'public.salary_input_clears_open_runs()', 'EXECUTE') AS anon,
              has_function_privilege('authenticated', 'public.salary_input_clears_open_runs()', 'EXECUTE') AS authenticated`,
    )
    expect(found[0]).toEqual({ anon: false, authenticated: false })
  })
})

describe('a calculation and an approval meet an input write in one order or the other.pg', () => {
  it('a save that read before the write does not begin after it', async () => {
    const roster = await rosterAsRead(september)
    await asRequest('all', changeTaxTable)
    expect((await getPool().query(BEGIN_SQL, [companyId, september, roster])).rows[0].token).toBeNull()
  })

  it('a begin waits for a write in flight, then refuses', async () => {
    const roster = await rosterAsRead(september)
    const writer = await getClient()
    const calculator = await getClient()
    try {
      await writer.query('BEGIN')
      await writer.query(`SELECT set_config('request.headers', $1, true)`, [JSON.stringify(headerOf())])
      await changeTaxTable(writer)
      const pid = await backendPid(calculator)
      const pending = calculator.query(BEGIN_SQL, [companyId, september, roster])
      await waitUntilBlockedOnLock(pid)
      await writer.query('COMMIT')
      expect((await pending).rows[0].token).toBeNull()
    } finally {
      await writer.query('ROLLBACK').catch(() => {})
      writer.release()
      calculator.release()
    }
  })

  it('an approval waits for a register write in flight, then refuses the run', async () => {
    const roster = await rosterAsRead(september)
    const writer = await getClient()
    const approver = await getClient()
    try {
      await writer.query('BEGIN')
      await writer.query(`SELECT set_config('request.headers', $1, true)`, [JSON.stringify(headerOf({ spared: [october], drafts: [september] }))])
      await insertSickDay('2026-09-07')(writer)
      const pid = await backendPid(approver)
      const pending = approver.query(APPROVE_SQL, [companyId, september, roster, userId])
      await waitUntilBlockedOnLock(pid)
      await writer.query('COMMIT')
      expect((await pending).rows).toEqual([])
    } finally {
      await writer.query('ROLLBACK').catch(() => {})
      writer.release()
      approver.release()
    }
    expect(await sickDays()).toBe(1)
  })

  it('a register write waits for an approval in flight and is then refused, with nothing written', async () => {
    const roster = await rosterAsRead(september)
    const approver = await getClient()
    const writer = await getClient()
    try {
      await approver.query('BEGIN')
      expect((await approver.query(APPROVE_SQL, [companyId, september, roster, userId])).rows).toEqual([{ id: september }])
      const pid = await backendPid(writer)
      const pending = asRequest({ spared: [october], drafts: [september] }, insertSickDay('2026-09-07'), writer)
      const outcome = expect(pending).rejects.toMatchObject({ ...NOT_OPEN, hint: 'approved' })
      await waitUntilBlockedOnLock(pid)
      await approver.query('COMMIT')
      await outcome
    } finally {
      await approver.query('ROLLBACK').catch(() => {})
      approver.release()
      writer.release()
    }
    expect(await sickDays()).toBe(0)
    expect(await cleared()).toEqual([])
  })

  it('the employee card waits for an approval in flight, is written, and leaves the approved run as approved', async () => {
    const roster = await rosterAsRead(september)
    const approver = await getClient()
    const writer = await getClient()
    try {
      await approver.query('BEGIN')
      expect((await approver.query(APPROVE_SQL, [companyId, september, roster, userId])).rows).toEqual([{ id: september }])
      const pid = await backendPid(writer)
      const pending = asRequest('all', changeTaxTable, writer)
      await waitUntilBlockedOnLock(pid)
      await approver.query('COMMIT')
      await pending
    } finally {
      await approver.query('ROLLBACK').catch(() => {})
      approver.release()
      writer.release()
    }
    expect(await cleared()).toEqual(['annaOct'])
  })

  it('a register write is refused when a draft it names is in review or gone past it, and a deleted one holds nothing', async () => {
    await getPool().query(`UPDATE public.salary_runs SET status = 'review' WHERE id = $1`, [september])
    await expect(asRequest({ spared: [], drafts: [september] }, insertSickDay('2026-09-07'))).rejects.toMatchObject({ ...NOT_OPEN, hint: 'review' })
    await expect(asRequest({ spared: [], drafts: [august] }, insertSickDay('2026-08-07'))).rejects.toMatchObject({ ...NOT_OPEN, hint: 'approved' })
    expect(await sickDays()).toBe(0)
    await asRequest({ spared: [october, september], drafts: [randomUUID()] }, insertSickDay('2026-09-07'))
    expect(await sickDays()).toBe(1)
  })

  // Each would hold one employee's roster row and want the other's next.
  it('two input writes at once, the same employees in opposite order, both land', async () => {
    const insertFor = (client: PoolClient, employees: string[]) =>
      client.query(
        `INSERT INTO public.employee_benefits (company_id, user_id, employee_id, benefit_type, description, monthly_value, valid_from)
         SELECT $1, $3, e.id, 'other', 'Parkering', 500, '2026-09-01' FROM unnest($2::uuid[]) WITH ORDINALITY AS e(id, n) ORDER BY e.n`,
        [companyId, employees, userId],
      )
    const first = await getClient()
    const second = await getClient()
    try {
      await first.query('BEGIN')
      await first.query(`SELECT set_config('request.headers', $1, true)`, [JSON.stringify(headerOf())])
      await insertFor(first, [anna])
      const pid = await backendPid(second)
      const pending = asRequest('all', (client) => insertFor(client, [bo, anna]), second)
      const outcome = expect(pending).resolves.toMatchObject({ rowCount: 2 })
      await waitUntilBlockedOnLock(pid)
      await insertFor(first, [bo])
      await first.query('COMMIT')
      await outcome
    } finally {
      await first.query('ROLLBACK').catch(() => {})
      first.release()
      second.release()
    }
    expect(await cleared()).toEqual(['annaOct', 'annaSep', 'boSep'])
  })
})
