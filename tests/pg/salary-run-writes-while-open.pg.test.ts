/**
 * A write meant for a salary run before approval lands only while the run is
 * before approval (migration 20261213220000), on real Postgres:
 *
 *   - salary_run_employees_while_open and salary_line_items_while_open hold a
 *     write that names a hold in its x-accounted-salary-run-open request
 *     header (lib/salary/open-run.ts): 'refuse' fails it with PT409
 *     SALARY_RUN_NOT_OPEN when the row's run is past review, 'skip' leaves
 *     such rows as they are; a write without the header is not touched;
 *   - begin_salary_run_save starts a calculation's writes only while the run
 *     is a draft and its roster is as read, and clears every row in that one
 *     statement.
 *
 * The header reaches the triggers as PostgREST hands it to every request:
 * request.headers, set here per transaction. Two connections play an
 * approval and a write in a chosen order.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { beforeEach, describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { getClient, getPool } from './setup'

const BREAKDOWN = JSON.stringify({ steps: [{ label: 'Bruttolön', output: 30000 }] })

let userId: string
let companyId: string
let draftRun: string
let approvedRun: string
let annaDraftRow: string
let boDraftRow: string
let annaApprovedRow: string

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

/** A calculated roster row with its Grundlön line. */
async function insertRosterRow(runId: string, employeeId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_run_employees
       (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type, gross_salary, calculation_breakdown)
     VALUES ($1, $2, $3, 100, 30000, 'monthly', 30000, $4::jsonb)
     RETURNING id`,
    [runId, employeeId, companyId, BREAKDOWN],
  )
  await getPool().query(
    `INSERT INTO public.salary_line_items (salary_run_employee_id, company_id, item_type, description, amount)
     VALUES ($1, $2, 'monthly_salary', 'Grundlön', 30000)`,
    [rows[0]!.id, companyId],
  )
  return rows[0]!.id
}

beforeEach(async () => {
  ;({ userId, companyId } = await seedCompany())
  const anna = await insertEmployee('Anna')
  const bo = await insertEmployee('Bo')
  draftRun = await insertRun(9, 'draft')
  approvedRun = await insertRun(8, 'approved')
  annaDraftRow = await insertRosterRow(draftRun, anna)
  boDraftRow = await insertRosterRow(draftRun, bo)
  annaApprovedRow = await insertRosterRow(approvedRun, anna)
})

/** One request's statements, in one transaction, with the hold PostgREST would hand the triggers. */
async function asRequest<T>(hold: 'refuse' | 'skip' | null, work: (client: PoolClient) => Promise<T>, client?: PoolClient): Promise<T> {
  const own = client ?? (await getClient())
  try {
    await own.query('BEGIN')
    const headers = hold ? { 'x-accounted-salary-run-open': hold } : {}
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

const insertLine = (rowId: string) => (client: PoolClient) =>
  client.query(
    `INSERT INTO public.salary_line_items (salary_run_employee_id, company_id, item_type, description, amount)
     VALUES ($1, $2, 'bonus', 'Bonus', 10000)`,
    [rowId, companyId],
  )

async function lineCount(rowId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.salary_line_items WHERE salary_run_employee_id = $1`,
    [rowId],
  )
  return rows[0]!.n
}

async function breakdown(rowId: string): Promise<unknown> {
  const { rows } = await getPool().query<{ calculation_breakdown: unknown }>(
    `SELECT calculation_breakdown FROM public.salary_run_employees WHERE id = $1`,
    [rowId],
  )
  return rows[0]?.calculation_breakdown ?? null
}

const NOT_OPEN = { code: 'PT409', message: 'SALARY_RUN_NOT_OPEN' }

describe('a write held to its run before approval.pg', () => {
  it('a payslip line is written to a draft and refused on an approved run', async () => {
    await asRequest('refuse', insertLine(annaDraftRow))
    expect(await lineCount(annaDraftRow)).toBe(2)

    await expect(asRequest('refuse', insertLine(annaApprovedRow))).rejects.toMatchObject(NOT_OPEN)
    expect(await lineCount(annaApprovedRow)).toBe(1)
  })

  it("an approved run's lines and roster rows are neither changed nor removed under the hold", async () => {
    await expect(
      asRequest('refuse', (c) => c.query(`UPDATE public.salary_line_items SET amount = 1 WHERE salary_run_employee_id = $1`, [annaApprovedRow])),
    ).rejects.toMatchObject(NOT_OPEN)
    await expect(
      asRequest('refuse', (c) => c.query(`DELETE FROM public.salary_line_items WHERE salary_run_employee_id = $1`, [annaApprovedRow])),
    ).rejects.toMatchObject(NOT_OPEN)
    await expect(
      asRequest('refuse', (c) => c.query(`UPDATE public.salary_run_employees SET monthly_salary = 31000 WHERE id = $1`, [annaApprovedRow])),
    ).rejects.toMatchObject(NOT_OPEN)
    await expect(
      asRequest('refuse', (c) => c.query(`DELETE FROM public.salary_run_employees WHERE id = $1`, [annaApprovedRow])),
    ).rejects.toMatchObject(NOT_OPEN)
    const cilla = await insertEmployee('Cilla')
    await expect(
      asRequest('refuse', (c) =>
        c.query(
          `INSERT INTO public.salary_run_employees (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
           VALUES ($1, $2, $3, 100, 30000, 'monthly')`,
          [approvedRun, cilla, companyId],
        ),
      ),
    ).rejects.toMatchObject(NOT_OPEN)

    expect(await lineCount(annaApprovedRow)).toBe(1)
    expect(await breakdown(annaApprovedRow)).not.toBeNull()
  })

  it('a roster row removed from a draft takes its lines along: the cascade is the row delete', async () => {
    await asRequest('refuse', (c) => c.query(`DELETE FROM public.salary_run_employees WHERE id = $1`, [boDraftRow]))
    expect(await lineCount(boDraftRow)).toBe(0)
  })

  it('the clear leaves an approved run as it is and clears the draft', async () => {
    await asRequest('skip', (c) =>
      c.query(`UPDATE public.salary_run_employees SET calculation_breakdown = NULL WHERE salary_run_id = ANY($1::uuid[])`, [
        [draftRun, approvedRun],
      ]),
    )
    expect(await breakdown(annaDraftRow)).toBeNull()
    expect(await breakdown(boDraftRow)).toBeNull()
    expect(await breakdown(annaApprovedRow)).not.toBeNull()
  })

  it('a write that names no hold is not touched: the approval and the booking write past review on purpose', async () => {
    await asRequest(null, (c) => c.query(`UPDATE public.salary_run_employees SET ytd_gross = 1 WHERE id = $1`, [annaApprovedRow]))
    await asRequest(null, insertLine(annaApprovedRow))
    expect(await lineCount(annaApprovedRow)).toBe(2)
  })

  it('a payslip line waits for an approval in flight and is then refused', async () => {
    const roster = await rosterAsRead(draftRun)
    const approver = await getClient()
    const writer = await getClient()
    try {
      await approver.query('BEGIN')
      expect((await approver.query(APPROVE_SQL, [companyId, draftRun, 'draft', roster, userId])).rows).toEqual([{ id: draftRun }])

      const pid = await backendPid(writer)
      const pending = asRequest('refuse', insertLine(annaDraftRow), writer)
      const outcome = expect(pending).rejects.toMatchObject(NOT_OPEN)
      await waitUntilBlockedOnLock(pid)
      await approver.query('COMMIT')
      await outcome
    } finally {
      await approver.query('ROLLBACK').catch(() => {})
      approver.release()
      writer.release()
    }
    expect(await lineCount(annaDraftRow)).toBe(1)
  })
})

describe('a calculation begins its save only while the run is a draft as read.pg', () => {
  const BEGIN_SQL = `SELECT public.begin_salary_run_save($1, $2, $3::jsonb) AS saved`

  async function begin(runId: string, roster: string, client?: PoolClient): Promise<Array<{ id: string; updated_at: string }> | null> {
    const run = client ?? getPool()
    const { rows } = await run.query<{ saved: Array<{ id: string; updated_at: string }> | null }>(BEGIN_SQL, [companyId, runId, roster])
    return rows[0]!.saved
  }

  it('clears every row and answers its new updated_at', async () => {
    const roster = await rosterAsRead(draftRun)
    const saved = await begin(draftRun, roster)

    expect(saved?.map((row) => row.id).sort()).toEqual([annaDraftRow, boDraftRow].sort())
    expect(await breakdown(annaDraftRow)).toBeNull()
    expect(await breakdown(boDraftRow)).toBeNull()
    const read = new Map((JSON.parse(roster) as Array<{ id: string; updated_at: string }>).map((row) => [row.id, row.updated_at]))
    for (const row of saved ?? []) expect(new Date(row.updated_at).getTime()).toBeGreaterThanOrEqual(new Date(read.get(row.id)!).getTime())
  })

  it('refuses a roster changed or grown since the read, and clears nothing', async () => {
    const roster = await rosterAsRead(draftRun)
    await getPool().query(`UPDATE public.salary_run_employees SET monthly_salary = 31000 WHERE id = $1`, [annaDraftRow])
    expect(await begin(draftRun, roster)).toBeNull()
    expect(await breakdown(boDraftRow)).not.toBeNull()

    const fresh = await rosterAsRead(draftRun)
    await insertRosterRow(draftRun, await insertEmployee('Cilla'))
    expect(await begin(draftRun, fresh)).toBeNull()
    expect(await breakdown(boDraftRow)).not.toBeNull()
  })

  it('refuses a run that is no longer a draft', async () => {
    expect(await begin(approvedRun, await rosterAsRead(approvedRun))).toBeNull()
    expect(await breakdown(annaApprovedRow)).not.toBeNull()
  })

  it('waits for an approval in flight, then refuses and leaves the approved rows as they were', async () => {
    const roster = await rosterAsRead(draftRun)
    const approver = await getClient()
    const calculator = await getClient()
    try {
      await approver.query('BEGIN')
      expect((await approver.query(APPROVE_SQL, [companyId, draftRun, 'draft', roster, userId])).rows).toEqual([{ id: draftRun }])

      const pid = await backendPid(calculator)
      const pending = begin(draftRun, roster, calculator)
      await waitUntilBlockedOnLock(pid)
      await approver.query('COMMIT')
      expect(await pending).toBeNull()
    } finally {
      await approver.query('ROLLBACK').catch(() => {})
      approver.release()
      calculator.release()
    }
    expect(await breakdown(annaDraftRow)).not.toBeNull()
  })

  it('once begun, the run cannot be approved until its rows are saved again', async () => {
    const roster = await rosterAsRead(draftRun)
    expect(await begin(draftRun, await rosterAsRead(draftRun))).not.toBeNull()
    expect((await getPool().query(APPROVE_SQL, [companyId, draftRun, 'draft', await rosterAsRead(draftRun), userId])).rows).toEqual([])
    expect((await getPool().query(APPROVE_SQL, [companyId, draftRun, 'draft', roster, userId])).rows).toEqual([])
  })

  it('runs for signed-in users and the service role, never for anon; nobody calls the triggers', async () => {
    const { rows } = await getPool().query<Record<string, boolean>>(
      `SELECT has_function_privilege('anon', 'public.begin_salary_run_save(uuid, uuid, jsonb)', 'EXECUTE') AS anon,
              has_function_privilege('authenticated', 'public.begin_salary_run_save(uuid, uuid, jsonb)', 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', 'public.begin_salary_run_save(uuid, uuid, jsonb)', 'EXECUTE') AS service,
              has_function_privilege('authenticated', 'public.salary_run_employees_while_open()', 'EXECUTE') AS roster_trigger,
              has_function_privilege('authenticated', 'public.salary_line_items_while_open()', 'EXECUTE') AS line_trigger`,
    )
    expect(rows[0]).toEqual({ anon: false, authenticated: true, service: true, roster_trigger: false, line_trigger: false })
  })
})

const APPROVE_SQL = `SELECT id FROM public.approve_salary_run($1, $2, $3, $4::jsonb, $5)`

/** The roster as read, in the shape the app sends it: updated_at to the microsecond. */
async function rosterAsRead(runId: string): Promise<string> {
  const { rows } = await getPool().query<{ roster: unknown }>(
    `SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'updated_at', updated_at)), '[]'::jsonb) AS roster
       FROM public.salary_run_employees WHERE salary_run_id = $1`,
    [runId],
  )
  return JSON.stringify(rows[0]!.roster)
}

/** Poll until the backend is parked on a row lock: a deterministic "it is blocked" signal. */
async function waitUntilBlockedOnLock(pid: number, maxAttempts = 150, intervalMs = 20): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const { rows } = await getPool().query<{ wait_event_type: string | null }>(
      `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
      [pid],
    )
    if (rows[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Backend ${pid} never blocked on a lock after ${maxAttempts * intervalMs}ms`)
}

async function backendPid(client: PoolClient): Promise<number> {
  const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
  return rows[0]!.pid
}
