/**
 * pg-real tests for salary_runs.external_pay_lines in
 * 20261208090000_salary_run_external_pay_lines.sql.
 *
 * Verifies:
 *   - a run is created with or without the mark, and a run created without
 *     it reads false (the column default)
 *   - the mark is written once: switching a run over or back is refused by
 *     salary_runs_external_pay_lines_write_once, for any caller
 *   - the rest of the run stays editable, including an update that names the
 *     column with its current value
 */
import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool } from './setup'
import { insertAuthUser, insertCompany } from './fixtures'

async function seedRun(externalPayLines?: boolean): Promise<string> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  const runId = randomUUID()
  if (externalPayLines === undefined) {
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
       VALUES ($1, $2, $3, 2026, 9, '2026-09-25', 'draft')`,
      [runId, companyId, userId],
    )
  } else {
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status, external_pay_lines)
       VALUES ($1, $2, $3, 2026, 9, '2026-09-25', 'draft', $4)`,
      [runId, companyId, userId, externalPayLines],
    )
  }
  return runId
}

async function markOf(runId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ external_pay_lines: boolean }>(
    `SELECT external_pay_lines FROM public.salary_runs WHERE id = $1`,
    [runId],
  )
  return rows[0].external_pay_lines
}

describe('salary_runs.external_pay_lines', () => {
  it('is set when the run is created, and false when it is not given', async () => {
    expect(await markOf(await seedRun())).toBe(false)
    expect(await markOf(await seedRun(true))).toBe(true)
  })

  it('refuses switching a run over or back, for any caller', async () => {
    const ordinary = await seedRun()
    await expect(
      getPool().query(`UPDATE public.salary_runs SET external_pay_lines = true WHERE id = $1`, [ordinary]),
    ).rejects.toMatchObject({ code: '23514' })
    expect(await markOf(ordinary)).toBe(false)

    const given = await seedRun(true)
    await expect(
      getPool().query(`UPDATE public.salary_runs SET external_pay_lines = false WHERE id = $1`, [given]),
    ).rejects.toMatchObject({ code: '23514' })
    expect(await markOf(given)).toBe(true)
  })

  it('leaves the rest of the run editable, and an update that keeps the mark passes', async () => {
    const runId = await seedRun(true)
    await getPool().query(
      `UPDATE public.salary_runs SET notes = 'från tidrapporteringen', external_pay_lines = true WHERE id = $1`,
      [runId],
    )
    const { rows } = await getPool().query<{ notes: string; external_pay_lines: boolean }>(
      `SELECT notes, external_pay_lines FROM public.salary_runs WHERE id = $1`,
      [runId],
    )
    expect(rows[0]).toEqual({ notes: 'från tidrapporteringen', external_pay_lines: true })
  })
})
