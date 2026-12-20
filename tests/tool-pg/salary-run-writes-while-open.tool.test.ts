/**
 * Salary writes held to their run being before approval, over a real
 * PostgREST and Postgres (lib/salary/open-run.ts, migration 20261213220000).
 *
 * What only PostgREST can vouch for: that the x-accounted-salary-run-open
 * and x-accounted-salary-save headers a write names reach the triggers as
 * request.headers, and that the save token begin_salary_run_save answers
 * comes back through the header and the run totals' filter as the same
 * token (otherwise every calculation would refuse itself).
 */
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { clearsOpenRuns, heldToSave, onlyOpenRuns, whileRunOpen } from '@/lib/salary/open-run'
import { writeRosterRowAsRead } from '@/lib/salary/run-calculation'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

describe('salary writes held to an open run over a real PostgREST', () => {
  let companyId: string
  let userId: string
  let draftRun: string
  let approvedRun: string
  let draftRow: string
  let approvedRow: string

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
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.salary_run_employees
         (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type, gross_salary, calculation_breakdown)
       VALUES ($1, $2, $3, 100, 30000, 'monthly', 30000, '{"steps": [{"label": "Bruttolön", "output": 30000}]}'::jsonb)
       RETURNING id`,
      [runId, employeeId, companyId],
    )
    return rows[0]!.id
  }

  beforeEach(async () => {
    ;({ companyId, userId } = await seedCompany())
    const employeeId = randomUUID()
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
          employment_type, employment_start, employment_degree, salary_type, monthly_salary)
       VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, '0000', 'employee', '2026-01-01', 100, 'monthly', 30000)`,
      [employeeId, companyId, userId, `enc-payload-${employeeId}`],
    )
    draftRun = await insertRun(9, 'draft')
    approvedRun = await insertRun(8, 'approved')
    draftRow = await insertRosterRow(draftRun, employeeId)
    approvedRow = await insertRosterRow(approvedRun, employeeId)
  })

  const bonusOn = (rowId: string) => ({
    salary_run_employee_id: rowId,
    company_id: companyId,
    item_type: 'bonus',
    description: 'Bonus',
    amount: 10000,
  })

  async function breakdown(rowId: string): Promise<unknown> {
    const { rows } = await getPool().query<{ calculation_breakdown: unknown }>(
      `SELECT calculation_breakdown FROM public.salary_run_employees WHERE id = $1`,
      [rowId],
    )
    return rows[0]?.calculation_breakdown ?? null
  }

  it("a door's held write lands on a draft and is refused on an approved run", async () => {
    const client = createToolPgClient()

    const landed = await whileRunOpen(client.from('salary_line_items').insert(bonusOn(draftRow)))
    expect(landed.error).toBeNull()

    const refused = await whileRunOpen(client.from('salary_line_items').insert(bonusOn(approvedRow)))
    expect(refused.error).toMatchObject({ code: 'PT409', message: 'SALARY_RUN_NOT_OPEN' })
    const { rows } = await getPool().query(`SELECT 1 FROM public.salary_line_items WHERE salary_run_employee_id = $1`, [approvedRow])
    expect(rows).toEqual([])
  })

  it('the clear of the calculation leaves an approved run as it is', async () => {
    const client = createToolPgClient()

    const cleared = await onlyOpenRuns(client.from('salary_run_employees').update({ calculation_breakdown: null }))
      .eq('company_id', companyId)
      .in('salary_run_id', [draftRun, approvedRun])
    expect(cleared.error).toBeNull()

    expect(await breakdown(draftRow)).toBeNull()
    expect(await breakdown(approvedRow)).not.toBeNull()
  })

  it('an input write names its reach: the draft is cleared, and a day is refused once its run is approved', async () => {
    const client = createToolPgClient()
    const { rows } = await getPool().query<{ employee_id: string }>(`SELECT employee_id FROM public.salary_run_employees WHERE id = $1`, [draftRow])
    const sickDay = (date: string) => ({ company_id: companyId, employee_id: rows[0]!.employee_id, absence_date: date, absence_type: 'sick', hours: 8 })
    const upsert = (date: string, drafts: string[]) =>
      clearsOpenRuns(
        client.from('salary_absence_days').upsert(sickDay(date), { onConflict: 'employee_id,absence_date,absence_type' }).select('id').single(),
        { spared: [], drafts },
      )

    expect((await upsert('2026-09-07', [draftRun])).error).toBeNull()
    expect(await breakdown(draftRow)).toBeNull()
    expect(await breakdown(approvedRow)).not.toBeNull()

    const refused = await upsert('2026-08-07', [approvedRun])
    expect(refused.error).toMatchObject({ code: 'PT409', message: 'SALARY_RUN_NOT_OPEN', hint: 'approved' })
  })

  it("holds the run with a calculation's save token, which the save's writes and its end name", async () => {
    const client = createToolPgClient()
    const { data: read, error: readError } = await client
      .from('salary_run_employees')
      .select('id, updated_at')
      .eq('salary_run_id', draftRun)
      .eq('company_id', companyId)
    expect(readError).toBeNull()

    const { data: token, error } = await client.rpc('begin_salary_run_save', {
      p_company_id: companyId,
      p_salary_run_id: draftRun,
      p_roster: read,
    })
    expect(error).toBeNull()
    expect(typeof token).toBe('string')

    const line = await heldToSave(client.from('salary_line_items').insert(bonusOn(draftRow)), token as string)
    expect(line.error).toBeNull()
    const written = await writeRosterRowAsRead(
      client,
      companyId,
      { id: draftRow, readAt: (read as Array<{ updated_at: string }>)[0]!.updated_at, columns: { calculation_breakdown: { steps: [] } } },
      token as string,
    )
    expect(written.error).toBeNull()
    expect(written.data).toEqual({ id: draftRow })

    // The save's end: the run totals, held to the token, clear it.
    const ended = await client
      .from('salary_runs')
      .update({ save_token: null })
      .eq('id', draftRun)
      .eq('company_id', companyId)
      .eq('save_token', token as string)
      .select('id')
      .maybeSingle()
    expect(ended.data).toEqual({ id: draftRun })

    // A write naming a save that no longer holds the run is refused.
    const late = await heldToSave(client.from('salary_line_items').insert(bonusOn(draftRow)), token as string)
    expect(late.error).toMatchObject({ code: 'PT409', message: 'SALARY_RUN_SAVE_TAKEN_OVER' })

    // The approved run is never begun.
    const { data: refused } = await client.rpc('begin_salary_run_save', {
      p_company_id: companyId,
      p_salary_run_id: approvedRun,
      p_roster: [],
    })
    expect(refused).toBeNull()
  })
})
