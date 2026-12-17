/**
 * A write meant for a salary run before approval lands only while the run is
 * before approval (migration 20261213220000), on real Postgres:
 *
 *   - salary_run_employees_while_open and salary_line_items_while_open hold a
 *     write that names a hold in its x-accounted-salary-run-open request
 *     header (lib/salary/open-run.ts): 'refuse' fails it with PT409
 *     SALARY_RUN_NOT_OPEN when the row's run is past review, 'skip' leaves
 *     such rows as they are; a write without the header is not touched;
 *   - a payslip line held that way clears its roster row's calculation in
 *     the same statement;
 *   - begin_salary_run_save holds a draft whose roster is as read with a new
 *     save token, a write naming the token in x-accounted-salary-save is
 *     refused (PT409 SALARY_RUN_SAVE_TAKEN_OVER) once the run's token is
 *     another, and approve_salary_run refuses a run while a save holds it.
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
async function asRequest<T>(
  hold: 'refuse' | 'skip' | { save: string } | null,
  work: (client: PoolClient) => Promise<T>,
  client?: PoolClient,
): Promise<T> {
  const own = client ?? (await getClient())
  try {
    await own.query('BEGIN')
    const headers =
      hold === null ? {} : typeof hold === 'string' ? { 'x-accounted-salary-run-open': hold } : { 'x-accounted-salary-save': hold.save }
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

  it("a held payslip line clears its roster row's calculation in the same statement", async () => {
    await asRequest('refuse', insertLine(annaDraftRow))
    expect(await breakdown(annaDraftRow)).toBeNull()
    expect(await breakdown(boDraftRow)).not.toBeNull()
    // A write that names no hold leaves the row as it is.
    await asRequest(null, insertLine(boDraftRow))
    expect(await breakdown(boDraftRow)).not.toBeNull()
  })

  it("a roster row's update waits behind an approval in flight and is then refused", async () => {
    const roster = await rosterAsRead(draftRun)
    const approver = await getClient()
    const writer = await getClient()
    try {
      await approver.query('BEGIN')
      expect((await approver.query(APPROVE_SQL, [companyId, draftRun, 'draft', roster, userId])).rows).toEqual([{ id: draftRun }])

      const pid = await backendPid(writer)
      const pending = asRequest(
        'refuse',
        (c) => c.query(`UPDATE public.salary_run_employees SET monthly_salary = 31000 WHERE id = $1`, [annaDraftRow]),
        writer,
      )
      const outcome = expect(pending).rejects.toMatchObject({ ...NOT_OPEN, hint: 'approved' })
      await waitUntilBlockedOnLock(pid)
      await approver.query('COMMIT')
      await outcome
    } finally {
      await approver.query('ROLLBACK').catch(() => {})
      approver.release()
      writer.release()
    }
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

describe("a calculation's save holds the run from its first write to its last.pg", () => {
  const BEGIN_SQL = `SELECT public.begin_salary_run_save($1, $2, $3::jsonb) AS token`

  async function begin(runId: string, roster: string, client?: PoolClient): Promise<string | null> {
    const run = client ?? getPool()
    const { rows } = await run.query<{ token: string | null }>(BEGIN_SQL, [companyId, runId, roster])
    return rows[0]!.token
  }

  async function saveToken(runId: string): Promise<string | null> {
    const { rows } = await getPool().query<{ save_token: string | null }>(`SELECT save_token FROM public.salary_runs WHERE id = $1`, [runId])
    return rows[0]!.save_token
  }

  it('holds a draft whose roster is as read with a new token, and a later begin takes it over', async () => {
    const first = await begin(draftRun, await rosterAsRead(draftRun))
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(await saveToken(draftRun)).toBe(first)
    // Nothing of the run is written by the begin itself.
    expect(await breakdown(annaDraftRow)).not.toBeNull()

    const second = await begin(draftRun, await rosterAsRead(draftRun))
    expect(second).not.toBe(first)
    expect(await saveToken(draftRun)).toBe(second)
  })

  it("lets the save's own writes through and refuses a save that was taken over", async () => {
    const first = (await begin(draftRun, await rosterAsRead(draftRun)))!
    await asRequest({ save: first }, insertLine(annaDraftRow))
    const second = (await begin(draftRun, await rosterAsRead(draftRun)))!

    await expect(asRequest({ save: first }, insertLine(annaDraftRow))).rejects.toMatchObject({
      code: 'PT409',
      message: 'SALARY_RUN_SAVE_TAKEN_OVER',
    })
    await expect(
      asRequest({ save: first }, (c) => c.query(`UPDATE public.salary_run_employees SET gross_salary = 1 WHERE id = $1`, [annaDraftRow])),
    ).rejects.toMatchObject({ code: 'PT409', message: 'SALARY_RUN_SAVE_TAKEN_OVER' })
    await asRequest({ save: second }, (c) =>
      c.query(`UPDATE public.salary_run_employees SET gross_salary = 2 WHERE id = $1`, [annaDraftRow]),
    )
    // The save's own lines are not a door's: they leave the row's calculation alone.
    expect(await breakdown(annaDraftRow)).not.toBeNull()
  })

  it("a save's roster write waits for a later begin in flight, then is refused as taken over", async () => {
    const first = (await begin(draftRun, await rosterAsRead(draftRun)))!
    const roster = await rosterAsRead(draftRun)
    const other = await getClient()
    const writer = await getClient()
    try {
      await other.query('BEGIN')
      expect(await begin(draftRun, roster, other)).not.toBeNull()

      const pid = await backendPid(writer)
      const pending = asRequest(
        { save: first },
        (c) => c.query(`UPDATE public.salary_run_employees SET gross_salary = 1 WHERE id = $1`, [annaDraftRow]),
        writer,
      )
      void pending.catch(() => {})
      await waitUntilBlockedOnLock(pid)
      await other.query('COMMIT')
      await expect(pending).rejects.toMatchObject({ code: 'PT409', message: 'SALARY_RUN_SAVE_TAKEN_OVER' })
    } finally {
      await other.query('ROLLBACK').catch(() => {})
      other.release()
      writer.release()
    }
  })

  it('refuses a roster changed or grown since the read, and a run that is no longer a draft', async () => {
    const roster = await rosterAsRead(draftRun)
    await getPool().query(`UPDATE public.salary_run_employees SET monthly_salary = 31000 WHERE id = $1`, [annaDraftRow])
    expect(await begin(draftRun, roster)).toBeNull()

    const fresh = await rosterAsRead(draftRun)
    await insertRosterRow(draftRun, await insertEmployee('Cilla'))
    expect(await begin(draftRun, fresh)).toBeNull()

    expect(await begin(approvedRun, await rosterAsRead(approvedRun))).toBeNull()
    expect(await saveToken(draftRun)).toBeNull()
    expect(await saveToken(approvedRun)).toBeNull()
  })

  it('a run held by a save is not approved, and is again once the save ends', async () => {
    const roster = await rosterAsRead(draftRun)
    const token = await begin(draftRun, roster)
    expect((await getPool().query(APPROVE_SQL, [companyId, draftRun, 'draft', roster, userId])).rows).toEqual([])

    // The save's last write, the run totals, ends it.
    await getPool().query(`UPDATE public.salary_runs SET save_token = NULL WHERE id = $1 AND save_token = $2`, [draftRun, token])
    expect((await getPool().query(APPROVE_SQL, [companyId, draftRun, 'draft', roster, userId])).rows).toEqual([{ id: draftRun }])
  })

  it('waits for an approval in flight, then refuses', async () => {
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
    expect(await saveToken(draftRun)).toBeNull()
  })

  it('an approval waits for a begin in flight, then refuses the held run', async () => {
    const roster = await rosterAsRead(draftRun)
    const calculator = await getClient()
    const approver = await getClient()
    try {
      await calculator.query('BEGIN')
      expect(await begin(draftRun, roster, calculator)).not.toBeNull()

      const pid = await backendPid(approver)
      const pending = approver.query(APPROVE_SQL, [companyId, draftRun, 'draft', roster, userId])
      await waitUntilBlockedOnLock(pid)
      await calculator.query('COMMIT')
      expect((await pending).rows).toEqual([])
    } finally {
      await calculator.query('ROLLBACK').catch(() => {})
      calculator.release()
      approver.release()
    }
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
