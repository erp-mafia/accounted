/**
 * F-skatt approved between the approval of a salary run and its payout, over
 * a real PostgREST and Postgres: calculated and approved, the employee card
 * switched, the approval recalled to take the change in, and approved again.
 *
 * What a mock cannot vouch for: that the recall's own statement clears the
 * calculation of the run it opens (salary_input_clears_open_runs sees the
 * run's new status), only that run's, and that the approval then refuses.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createLogger } from '@/lib/logger'
import { approveReviewedSalaryRun } from '@/lib/salary/approve-run'
import { createSalaryRunWithEmployees } from '@/lib/salary/create-run'
import { updateEmployee } from '@/lib/salary/employee-commands'
import { runSalaryCalculation } from '@/lib/salary/run-calculation'
import { revertSalaryRunToDraft, unapproveSalaryRun } from '@/lib/salary/run-status-recall'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const log = createLogger('tool-pg')

/** A step that has to succeed, or the refusal it gave. */
function done(result: { ok: boolean }): void {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`)
}

describe('an approval recalled after the employee card changed, over a real PostgREST', () => {
  const client = createToolPgClient()
  let companyId: string
  let userId: string
  let annaId: string

  beforeAll(async () => {
    ;({ companyId, userId } = await seedCompany())
    annaId = randomUUID()
    // Sidoinkomst: 30 % tax, so no tax table is fetched from Skatteverket.
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
          employment_type, employment_start, employment_degree, salary_type, monthly_salary, is_sidoinkomst, f_skatt_status,
          clearing_number, bank_account_number)
       VALUES ($1, $2, $3, 'Anna', 'Anställd', '199001012385', '2385', 'employee', '2025-01-01', 100, 'monthly', 50000, true, 'a_skatt', '6000', '000000000')`,
      [annaId, companyId, userId],
    )
  })

  async function approvedRun(periodMonth: number, paymentDate: string): Promise<string> {
    const created = await createSalaryRunWithEmployees(client, companyId, userId, { periodYear: 2026, periodMonth, paymentDate })
    const runId = created.run.id as string
    done(await calculate(runId))
    done(await approve(runId))
    return runId
  }
  const calculate = (runId: string) =>
    runSalaryCalculation({ supabase: client, companyId, salaryRunId: runId, log, requestId: 'tool-pg' })
  const approve = (runId: string) =>
    approveReviewedSalaryRun(client, { companyId, userId, salaryRunId: runId, log }, { fromDraft: true })
  async function payslip(runId: string) {
    const { rows } = await getPool().query<{ tax: string; net: string; avgifter: string; calculated: boolean }>(
      `SELECT tax_withheld AS tax, net_salary AS net, avgifter_amount AS avgifter, calculation_breakdown IS NOT NULL AS calculated
         FROM public.salary_run_employees WHERE salary_run_id = $1`,
      [runId],
    )
    expect(rows).toHaveLength(1)
    const [row] = rows
    return { tax: Number(row!.tax), net: Number(row!.net), avgifter: Number(row!.avgifter), calculated: row!.calculated }
  }

  it('is calculated again before the run can be approved', async () => {
    const withASkatt = { tax: 15000, net: 35000, avgifter: 15710, calculated: true }
    const october = await approvedRun(10, '2026-10-23')
    const november = await approvedRun(11, '2026-11-25')
    expect(await payslip(november)).toEqual(withASkatt)

    // Both runs keep what they were approved with.
    done(await updateEmployee(client, { companyId, employeeId: annaId, patch: { f_skatt_status: 'f_skatt' } }))
    expect(await payslip(november)).toEqual(withASkatt)

    const ctx = { supabase: client, companyId, userId, log }
    done(await unapproveSalaryRun(ctx, november))
    expect(await approve(november)).toMatchObject({
      ok: false,
      code: 'SALARY_APPROVE_BLOCKED',
      verdict: { uncalculated: ['Anna Anställd'] },
    })
    // The run that was not recalled stands as it was approved.
    expect(await payslip(october)).toEqual(withASkatt)

    done(await revertSalaryRunToDraft(ctx, november))
    done(await calculate(november))
    done(await approve(november))
    expect(await payslip(november)).toEqual({ tax: 0, net: 50000, avgifter: 0, calculated: true })
  }, 60_000)
})
