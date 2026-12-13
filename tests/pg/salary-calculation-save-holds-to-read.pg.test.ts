/**
 * A salary calculation saves a roster row only while the row is as the
 * calculation read it (lib/salary/run-calculation.ts, writeRosterRowAsRead),
 * on real Postgres.
 *
 * Every write to an input of the calculation clears it before and after it
 * writes (invalidateRunCalculation, invalidateRunCalculationAgain). A
 * calculation that read the inputs before a clear used to write its breakdown
 * back after it, and the run read as current with figures from the inputs as
 * they were. The save now holds to the row's updated_at as read, which the
 * sre_updated_at trigger moves on every update of the row: also on the clear
 * of a row it leaves as it was, one without a breakdown already, which is the
 * row a first calculation reads.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts).
 * The supabase-js query builder, RLS for the signed-in owner, the triggers on
 * the salary tables and the timestamps as PostgREST's JSON gives them back
 * are.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { invalidateRunCalculation } from '@/lib/salary/invalidate-calculation'
import { writeRosterRowAsRead } from '@/lib/salary/run-calculation'
import { createPgRest, type PgRest } from './postgrest-over-pg'
import { seedCompany } from './fixtures'
import { getPool } from './setup'

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

const shims: PgRest[] = []

/** A signed-in session of the company's owner, as the dashboard's calculation runs. */
function session(userId: string): SupabaseClient {
  const rest = createPgRest({ role: 'authenticated', userId })
  shims.push(rest)
  return createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}

afterEach(() => {
  expect(shims.splice(0).flatMap((shim) => shim.unsupported)).toEqual([])
})

const CALCULATED = { calculation_breakdown: { steps: [{ label: 'Bruttolön', output: 30000 }] }, gross_salary: 30000 }

let userId: string
let companyId: string
let employeeId: string
let runId: string
let rowId: string

beforeEach(async () => {
  ;({ userId, companyId } = await seedCompany())
  employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
        employment_type, employment_start, employment_degree, salary_type, monthly_salary)
     VALUES ($1, $2, $3, 'Anna', 'Anställd', 'enc-payload', '1234', 'employee', '2026-01-01', 100, 'monthly', 30000)`,
    [employeeId, companyId, userId],
  )
  runId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, 9, '2026-09-25', 'draft')`,
    [runId, companyId, userId],
  )
  // Never calculated: no breakdown, as a first calculation reads it.
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_run_employees
       (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
     VALUES ($1, $2, $3, 100, 30000, 'monthly')
     RETURNING id`,
    [runId, employeeId, companyId],
  )
  rowId = rows[0]!.id
  await getPool().query(
    `INSERT INTO public.salary_line_items (salary_run_employee_id, company_id, item_type, description, amount)
     VALUES ($1, $2, 'monthly_salary', 'Grundlön', 30000)`,
    [rowId, companyId],
  )
})

/** The roster as the calculation reads it, first thing. */
async function readAsTheCalculation(supabase: SupabaseClient) {
  const roster = await supabase
    .from('salary_run_employees')
    .select('*, employee:employees(*), line_items:salary_line_items(*)')
    .eq('salary_run_id', runId)
    .eq('company_id', companyId)
  expect(roster.error).toBeNull()
  return { roster: roster.data as Array<{ id: string; updated_at: string }> }
}

async function stored() {
  const { rows } = await getPool().query<{ calculation_breakdown: unknown; gross_salary: string }>(
    `SELECT calculation_breakdown, gross_salary FROM public.salary_run_employees WHERE id = $1`,
    [rowId],
  )
  return rows[0]!
}

describe('the calculation saves a roster row only as it read it.pg', () => {
  it('writes the row when nothing touched it since the read', async () => {
    const supabase = session(userId)
    const { roster } = await readAsTheCalculation(supabase)

    const saved = await writeRosterRowAsRead(supabase, companyId, { id: rowId, readAt: roster[0]!.updated_at, columns: CALCULATED })

    expect(saved.error).toBeNull()
    expect(saved.data).toEqual({ id: rowId })
    expect(await stored()).toMatchObject({ calculation_breakdown: CALCULATED.calculation_breakdown, gross_salary: '30000' })
  })

  it('writes nothing over a clear that came after the read, though the clear changed no value', async () => {
    const supabase = session(userId)
    const { roster } = await readAsTheCalculation(supabase)

    // Another session's input write: the clear first, then the write itself.
    expect(await invalidateRunCalculation(session(userId), companyId, { employeeId })).toBeNull()
    await getPool().query(`UPDATE public.employees SET tax_table_number = 34 WHERE id = $1`, [employeeId])

    const saved = await writeRosterRowAsRead(supabase, companyId, { id: rowId, readAt: roster[0]!.updated_at, columns: CALCULATED })

    expect(saved.error).toBeNull()
    expect(saved.data).toBeNull()
    // The run stays without a calculation for the row: it reads stale.
    expect(await stored()).toMatchObject({ calculation_breakdown: null, gross_salary: '0' })
  })

  it('writes nothing over a row calculated before and cleared since the read', async () => {
    await getPool().query(
      `UPDATE public.salary_run_employees SET calculation_breakdown = $2::jsonb, gross_salary = 30000 WHERE id = $1`,
      [rowId, JSON.stringify(CALCULATED.calculation_breakdown)],
    )
    const supabase = session(userId)
    const { roster } = await readAsTheCalculation(supabase)

    expect(await invalidateRunCalculation(session(userId), companyId, { employeeId })).toBeNull()
    const saved = await writeRosterRowAsRead(supabase, companyId, {
      id: rowId,
      readAt: roster[0]!.updated_at,
      columns: { ...CALCULATED, gross_salary: 31000 },
    })

    expect(saved.data).toBeNull()
    expect(await stored()).toMatchObject({ calculation_breakdown: null })
  })
})
