/**
 * A salary run is approved only with the roster the approval checked
 * (approve_salary_run, lib/salary/approve-run.ts approveRunAsChecked), on
 * real Postgres.
 *
 * The approval reads the roster, checks every row and then moves the run.
 * Every write to an input of the calculation clears the rows it reaches
 * (invalidateRunCalculation), and a clear that landed between the check and
 * the move used to go unseen: the move held to the run's status alone, so
 * the run was approved with a row whose calculation had just been cleared.
 * The move now holds to every row as the check read it (its updated_at,
 * which the sre_updated_at trigger moves on every write) and locks the rows
 * while it decides.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts).
 * The supabase-js query builder, RLS for the signed-in user, the triggers on
 * the salary tables, the row locks and the timestamps as PostgREST's JSON
 * gives them back are.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { APPROVAL_ROSTER_SELECT, approveRunAsChecked, type CheckedRosterRow } from '@/lib/salary/approve-run'
import { invalidateRunCalculation } from '@/lib/salary/invalidate-calculation'
import { createPgRest, type PgRest } from './postgrest-over-pg'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'
import { getClient, getPool } from './setup'

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

const shims: PgRest[] = []

/**
 * A signed-in session, as the dashboard's approval runs. `beforeMove`, when
 * given, is another session's write that lands just before this session's
 * first write: after the approval read and checked the roster, before the
 * run moves.
 */
function session(userId: string, beforeMove?: () => Promise<unknown>): SupabaseClient {
  const rest = createPgRest({ role: 'authenticated', userId })
  shims.push(rest)
  let landed = false
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    if (beforeMove && !landed && method !== 'GET' && method !== 'HEAD') {
      landed = true
      await beforeMove()
    }
    return rest.fetch(input, init)
  }
  return createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}

afterEach(() => {
  expect(shims.splice(0).flatMap((shim) => shim.unsupported)).toEqual([])
})

const BREAKDOWN = { steps: [{ label: 'Bruttolön', output: 30000 }] }

let userId: string
let companyId: string
let runId: string
let annaId: string
let annaRow: string

async function insertEmployee(firstName: string, last4: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
        employment_type, employment_start, employment_degree, salary_type, monthly_salary)
     VALUES ($1, $2, $3, $4, 'Anställd', $5, $6, 'employee', '2026-01-01', 100, 'monthly', 30000)`,
    [id, companyId, userId, firstName, `enc-${firstName}`, last4],
  )
  return id
}

/** A calculated roster row of the run. */
async function insertRosterRow(employeeId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_run_employees
       (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type,
        gross_salary, calculation_breakdown)
     VALUES ($1, $2, $3, 100, 30000, 'monthly', 30000, $4::jsonb)
     RETURNING id`,
    [runId, employeeId, companyId, JSON.stringify(BREAKDOWN)],
  )
  return rows[0]!.id
}

beforeEach(async () => {
  ;({ userId, companyId } = await seedCompany())
  runId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status, calculation_params)
     VALUES ($1, $2, $3, 2026, 9, '2026-09-25', 'review', '{}'::jsonb)`,
    [runId, companyId, userId],
  )
  annaId = await insertEmployee('Anna', '1234')
  annaRow = await insertRosterRow(annaId)
  await insertRosterRow(await insertEmployee('Bo', '5678'))
})

/** The roster as the approval reads it before it checks the rules. */
async function readAsTheApproval(supabase: SupabaseClient): Promise<CheckedRosterRow[]> {
  const roster = await supabase
    .from('salary_run_employees')
    .select(APPROVAL_ROSTER_SELECT)
    .eq('salary_run_id', runId)
    .eq('company_id', companyId)
  expect(roster.error).toBeNull()
  expect(roster.data).toHaveLength(2)
  return roster.data as unknown as CheckedRosterRow[]
}

/** The move from review, held to `checked`. */
function approveAsChecked(supabase: SupabaseClient, checked: CheckedRosterRow[], as = userId) {
  return approveRunAsChecked(supabase, {
    companyId,
    userId: as,
    salaryRunId: runId,
    fromStatus: 'review',
    run: { status: 'review', calculation_params: {} },
    checked,
  })
}

async function storedRun() {
  const { rows } = await getPool().query<{ status: string; approved_by: string | null; approved_at: Date | null }>(
    `SELECT status, approved_by, approved_at FROM public.salary_runs WHERE id = $1`,
    [runId],
  )
  return rows[0]!
}

describe('a salary run is approved only with the roster the approval checked.pg', () => {
  it('moves the run when every row is as the approval read it', async () => {
    const supabase = session(userId)
    const checked = await readAsTheApproval(supabase)

    const result = await approveAsChecked(supabase, checked)

    expect(result).toMatchObject({ ok: true, run: { id: runId, status: 'approved', approved_by: userId } })
    expect(await storedRun()).toMatchObject({ status: 'approved', approved_by: userId })
    expect((await storedRun()).approved_at).not.toBeNull()
  })

  it('refuses when a clear lands between the check and the move, and names who lost the calculation', async () => {
    const reader = session(userId)
    const checked = await readAsTheApproval(reader)
    const raced = session(userId, () => invalidateRunCalculation(session(userId), companyId, { employeeId: annaId }))

    const result = await approveAsChecked(raced, checked)

    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_APPROVE_BLOCKED',
      verdict: { uncalculated: ['Anna Anställd'] },
    })
    expect(await storedRun()).toEqual({ status: 'review', approved_by: null, approved_at: null })
  })

  it('refuses figures calculated since the check, though every row has a calculation', async () => {
    const reader = session(userId)
    const checked = await readAsTheApproval(reader)
    const raced = session(userId, () =>
      getPool().query(
        `UPDATE public.salary_run_employees SET calculation_breakdown = $2::jsonb, gross_salary = 31000 WHERE id = $1`,
        [annaRow, JSON.stringify({ steps: [{ label: 'Bruttolön', output: 31000 }] })],
      ),
    )

    const result = await approveAsChecked(raced, checked)

    expect(result).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED', verdict: { uncalculated: [] } })
    expect(result.ok === false && result.verdict?.blocking[0]).toMatch(/ändrades medan den godkändes/)
    expect((await storedRun()).status).toBe('review')
  })

  it('refuses a row added to the run since the check', async () => {
    const reader = session(userId)
    const checked = await readAsTheApproval(reader)
    const raced = session(userId, async () => insertRosterRow(await insertEmployee('Cilla', '9012')))

    const result = await approveAsChecked(raced, checked)

    expect(result).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED' })
    expect((await storedRun()).status).toBe('review')
  })

  it('answers NOT_REVIEW for a run sent back since the check, and moves nothing', async () => {
    const reader = session(userId)
    const checked = await readAsTheApproval(reader)
    const raced = session(userId, () => getPool().query(`UPDATE public.salary_runs SET status = 'draft' WHERE id = $1`, [runId]))

    expect(await approveAsChecked(raced, checked)).toEqual({
      ok: false,
      code: 'SALARY_RUN_APPROVE_NOT_REVIEW',
      details: { reason: 'race' },
    })
    expect((await storedRun()).status).toBe('draft')
  })

  it('a member who may not write approves nothing', async () => {
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
    const supabase = session(viewer)
    const checked = await readAsTheApproval(supabase)

    const result = await approveAsChecked(supabase, checked, viewer)

    expect(result).toMatchObject({ ok: false, code: 'SALARY_RUN_APPROVE_FAILED', dbError: { code: '42501' } })
    expect((await storedRun()).status).toBe('review')
  })

  it('a user outside the company approves nothing: the run is not there for them', async () => {
    const checked = await readAsTheApproval(session(userId))
    const outsider = await insertAuthUser()

    const result = await approveAsChecked(session(outsider), checked, outsider)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    expect((await storedRun()).status).toBe('review')
  })

  it('runs for signed-in users and the service role, never for anon', async () => {
    const signature = 'public.approve_salary_run(uuid, uuid, text, jsonb, uuid)'
    const { rows } = await getPool().query<{ anon: boolean; authenticated: boolean; service: boolean }>(
      `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', $1, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', $1, 'EXECUTE') AS service`,
      [signature],
    )
    expect(rows[0]).toEqual({ anon: false, authenticated: true, service: true })
  })
})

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

/** The roster as read, in the shape the approval sends it: updated_at to the microsecond, as PostgREST gives it. */
async function rosterAsRead(): Promise<string> {
  const { rows } = await getPool().query<{ roster: unknown }>(
    `SELECT jsonb_agg(jsonb_build_object('id', id, 'updated_at', updated_at)) AS roster
       FROM public.salary_run_employees WHERE salary_run_id = $1`,
    [runId],
  )
  return JSON.stringify(rows[0]!.roster)
}

const APPROVE_SQL = `SELECT id FROM public.approve_salary_run($1, $2, 'review', $3::jsonb, $4)`

describe('the approval locks the roster while it decides.pg', () => {
  it('waits for a clear still in flight, then sees it and moves nothing', async () => {
    const roster = await rosterAsRead()
    const clearer = await getClient()
    const approver = await getClient()
    try {
      await clearer.query('BEGIN')
      await clearer.query(`UPDATE public.salary_run_employees SET calculation_breakdown = NULL WHERE id = $1`, [annaRow])

      const pid = await backendPid(approver)
      const pending = approver.query<{ id: string }>(APPROVE_SQL, [companyId, runId, roster, userId])
      await waitUntilBlockedOnLock(pid)
      await clearer.query('COMMIT')

      expect((await pending).rows).toEqual([])
    } finally {
      await clearer.query('ROLLBACK').catch(() => {})
      clearer.release()
      approver.release()
    }
    expect((await storedRun()).status).toBe('review')
  })

  it('a clear that comes after the check waits until the approval has committed', async () => {
    const roster = await rosterAsRead()
    const approver = await getClient()
    const clearer = await getClient()
    try {
      await approver.query('BEGIN')
      expect((await approver.query<{ id: string }>(APPROVE_SQL, [companyId, runId, roster, userId])).rows).toEqual([{ id: runId }])

      const pid = await backendPid(clearer)
      const pending = clearer.query(`UPDATE public.salary_run_employees SET calculation_breakdown = NULL WHERE id = $1`, [annaRow])
      await waitUntilBlockedOnLock(pid)
      // Every row is still calculated when the approval commits.
      const { rows } = await approver.query<{ uncalculated: number }>(
        `SELECT count(*)::int AS uncalculated FROM public.salary_run_employees
          WHERE salary_run_id = $1 AND calculation_breakdown IS NULL`,
        [runId],
      )
      expect(rows[0]!.uncalculated).toBe(0)
      await approver.query('COMMIT')
      // The clear then lands on the approved run: a write that found the run
      // before approval and writes after the commit is the writer's to hold
      // (accounted#5082), not the approval's.
      await pending
    } finally {
      await approver.query('ROLLBACK').catch(() => {})
      approver.release()
      clearer.release()
    }
    expect((await storedRun()).status).toBe('approved')
  })
})
