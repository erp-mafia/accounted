/**
 * Approving a salary run over a real PostgREST and Postgres: the move is
 * approve_salary_run, held to the roster as the approval read it
 * (approveRunAsChecked, lib/salary/approve-run.ts).
 *
 * What only PostgREST can vouch for: that each roster row's updated_at, as
 * PostgREST hands it to the approval, comes back through the function's jsonb
 * argument equal to the stored one (otherwise every approval would be
 * refused), that the set-returning function answers the approved run to
 * `.maybeSingle()`, and that a clear landing between the approval's read and
 * its move is seen.
 */
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { createLogger } from '@/lib/logger'
import { approveReviewedSalaryRun } from '@/lib/salary/approve-run'
import { invalidateRunCalculation } from '@/lib/salary/invalidate-calculation'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

/** The columns v1 :approve answers with. */
const V1_COLUMNS = 'id, status, approved_at, approved_by'

describe('approving a salary run over a real PostgREST', () => {
  let companyId: string
  let userId: string
  let runId: string
  let annaId: string

  async function insertEmployee(firstName: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
          employment_type, employment_start, employment_degree, salary_type, monthly_salary)
       VALUES ($1, $2, $3, $4, 'Anställd', $5, '0000', 'employee', '2026-01-01', 100, 'monthly', 30000)`,
      [id, companyId, userId, firstName, `enc-payload-${id}`],
    )
    await getPool().query(
      `INSERT INTO public.salary_run_employees
         (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type,
          gross_salary, calculation_breakdown)
       VALUES ($1, $2, $3, 100, 30000, 'monthly', 30000, '{"steps": [{"label": "Bruttolön", "output": 30000}]}'::jsonb)`,
      [runId, id, companyId],
    )
    return id
  }

  beforeEach(async () => {
    ;({ companyId, userId } = await seedCompany())
    runId = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status, calculation_params)
       VALUES ($1, $2, $3, 2026, 9, '2026-09-25', 'review', '{}'::jsonb)`,
      [runId, companyId, userId],
    )
    annaId = await insertEmployee('Anna')
    await insertEmployee('Bo')
  })

  const approve = (client: ReturnType<typeof createToolPgClient>) =>
    approveReviewedSalaryRun(
      client,
      { companyId, userId, salaryRunId: runId, log: createLogger('tool-pg') },
      { columns: V1_COLUMNS },
    )

  async function storedStatus(): Promise<string> {
    const { rows } = await getPool().query<{ status: string }>(`SELECT status FROM public.salary_runs WHERE id = $1`, [runId])
    return rows[0]!.status
  }

  it('approves a run whose roster is as the approval read it, and answers the columns the door asked for', async () => {
    const result = await approve(createToolPgClient())

    expect(result).toMatchObject({ ok: true })
    if (result.ok) {
      expect(Object.keys(result.data.run ?? {}).sort()).toEqual(['approved_at', 'approved_by', 'id', 'status'])
      expect(result.data.run).toMatchObject({ id: runId, status: 'approved', approved_by: userId })
    }
    expect(await storedStatus()).toBe('approved')
  })

  it('refuses when a clear lands between the check and the move, and moves nothing', async () => {
    const state = { cleared: false }
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (!state.cleared && method === 'POST' && new URL(url).pathname === '/rpc/approve_salary_run') {
          state.cleared = true
          expect(await invalidateRunCalculation(createToolPgClient(), companyId, { employeeId: annaId })).toBeNull()
        }
      },
    })

    const result = await approve(client)

    expect(state.cleared).toBe(true)
    expect(result).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED', verdict: { uncalculated: ['Anna Anställd'] } })
    expect(await storedStatus()).toBe('review')
  })
})
