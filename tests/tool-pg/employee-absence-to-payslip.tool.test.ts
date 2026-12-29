/**
 * One absence from the employee's invite to their payslip, over a real
 * PostgREST and Postgres: invited, accepted, reported, approved, calculated,
 * approved for payment, sent, and read by the employee in their own login
 * (listOwnPayslips, lib/salary/payslips/own-payslips.ts).
 *
 * What a mock cannot vouch for: that the filter on the embedded run's status
 * leaves out a run that does not stand, and that the steps, each tested on
 * its own elsewhere, meet: the days the employer approves are the ones the
 * payslip deducts, and the employee reads that payslip and no one else's.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createLogger } from '@/lib/logger'
import { createAbsenceRequest, decideAbsenceRequest } from '@/lib/salary/absence-requests'
import { approveReviewedSalaryRun } from '@/lib/salary/approve-run'
import { createSalaryRunWithEmployees } from '@/lib/salary/create-run'
import { acceptEmployeeLogin, inviteEmployeeLogin, resolveEmploymentForUser } from '@/lib/salary/employee-logins'
import { loadPayslip, preparePayslip } from '@/lib/salary/payslips/load-payslip'
import { listOwnPayslips } from '@/lib/salary/payslips/own-payslips'
import { runSalaryCalculation } from '@/lib/salary/run-calculation'
import { unapproveSalaryRun } from '@/lib/salary/run-status-recall'
import { insertAuthUser, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { serviceRpcOnPg } from './service-rpc'

const log = createLogger('tool-pg')

/** The value of a step that has to succeed, or the refusal it gave. */
function done<T>(result: { ok: true; data: T } | { ok: false; code: string }): T {
  if (!result.ok) throw new Error(`refused: ${result.code}`)
  return result.data
}

describe('an absence from the invite to the payslip, over a real PostgREST', () => {
  const client = createToolPgClient()
  let companyId: string
  let ownerId: string
  let anna: { employeeId: string; userId: string; email: string }
  let boId: string

  async function insertEmployee(firstName: string, personnummer: string, email: string): Promise<string> {
    const id = randomUUID()
    // Sidoinkomst: 30 % tax, so no tax table is fetched from Skatteverket.
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, email,
          employment_type, employment_start, employment_degree, salary_type, monthly_salary, is_sidoinkomst)
       VALUES ($1, $2, $3, $4, 'Anställd', $5, right($5, 4), $6, 'employee', '2025-01-01', 100, 'monthly', 30000, true)`,
      [id, companyId, ownerId, firstName, personnummer, email],
    )
    return id
  }

  async function send(salaryRunId: string, employeeId: string): Promise<void> {
    await getPool().query(
      `INSERT INTO public.salary_payslip_deliveries (company_id, salary_run_id, employee_id, user_id, email_address, status)
       VALUES ($1, $2, $3, $4, 'payslip@test.invalid', 'sent')`,
      [companyId, salaryRunId, employeeId, ownerId],
    )
  }

  beforeAll(async () => {
    ;({ companyId, userId: ownerId } = await seedCompany())
    const email = `anna-${randomUUID()}@test.invalid`
    anna = { employeeId: await insertEmployee('Anna', '199001012385', email), userId: await insertAuthUser(), email }
    boId = await insertEmployee('Bo', '198406012388', `bo-${randomUUID()}@test.invalid`)
  })

  it('the sick days the employee reports are on the payslip they read, once it is sent', async () => {
    // The employer invites, the employee accepts with the invited email.
    const invite = done(await inviteEmployeeLogin(client, { companyId, employeeId: anna.employeeId, invitedBy: ownerId }))
    const accepted = done(await acceptEmployeeLogin(client, { token: invite.token, userId: anna.userId, userEmail: anna.email }))
    const employment = done(await resolveEmploymentForUser(client, anna.userId, accepted.loginId))
    if (!employment) throw new Error('the accepted login resolves to no employment')
    expect(employment).toMatchObject({ companyId, employeeId: anna.employeeId })

    // Two sick days reported, a Monday and a Tuesday, and approved by the employer.
    const report = done(
      await createAbsenceRequest(client, employment, anna.userId, {
        date_from: '2026-11-09',
        date_to: '2026-11-10',
        absence_type: 'sick',
        hours_per_day: null,
      }),
    )
    expect(report.status).toBe('pending')
    const decided = done(
      await decideAbsenceRequest(client, serviceRpcOnPg('decide_employee_absence_request'), {
        companyId,
        requestId: report.id,
        decision: 'approve',
        userId: ownerId,
      }),
    )
    expect(decided).toMatchObject({ status: 'approved', days_registered: 2 })

    // November's payroll: calculated and approved.
    const created = await createSalaryRunWithEmployees(client, companyId, ownerId, {
      periodYear: 2026,
      periodMonth: 11,
      paymentDate: '2026-11-25',
    })
    const runId = created.run.id as string
    const calculated = await runSalaryCalculation({ supabase: client, companyId, salaryRunId: runId, log, requestId: 'tool-pg' })
    expect(calculated).toMatchObject({ ok: true })
    const approved = await approveReviewedSalaryRun(
      client,
      { companyId, userId: ownerId, salaryRunId: runId, log },
      { fromDraft: true, force: true },
    )
    expect(approved).toMatchObject({ ok: true })

    // Approved is not sent: the employee sees nothing yet, nor when only a colleague's is sent.
    expect(await listOwnPayslips(client, employment)).toEqual({ ok: true, data: [] })
    await send(runId, boId)
    expect(await listOwnPayslips(client, employment)).toEqual({ ok: true, data: [] })

    await send(runId, anna.employeeId)
    const own = done(await listOwnPayslips(client, employment))
    expect(own).toHaveLength(1)
    expect(own[0]).toMatchObject({ salary_run_id: runId, period_year: 2026, period_month: 11, payment_date: '2026-11-25' })

    // The payslip prints the karensavdrag of the days they reported, and the net the list shows.
    const loaded = await loadPayslip(client, { companyId, salaryRunId: runId, employeeId: anna.employeeId })
    if (!loaded.ok) throw new Error(`payslip not loaded: ${loaded.reason}`)
    const prepared = await preparePayslip(client, loaded.payslip, { companyId, audience: 'employee', mayIssue: true })
    if (!prepared.ok) throw new Error('payslip not prepared')
    expect(prepared.data.employeeName).toContain('Anna')
    expect(prepared.data.lineItems.map((line) => line.description).join('\n')).toContain('Karensavdrag (2026-11-09')
    expect(prepared.data.grossSalary).toBeLessThan(30000)
    expect(own[0].net_salary).toBe(prepared.data.netSalary)
  })

  it('leaves out a sent payslip while its run is pulled back, and shows it again once the run stands', async () => {
    const runId = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status, calculation_params)
       VALUES ($1, $2, $3, 2026, 10, '2026-10-23', 'review', '{}'::jsonb)`,
      [runId, companyId, ownerId],
    )
    await getPool().query(
      `INSERT INTO public.salary_run_employees
         (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type, gross_salary, tax_withheld, net_salary, calculation_breakdown)
       VALUES ($1, $2, $3, 100, 30000, 'monthly', 30000, 9000, 21000, '{"steps": [{"label": "Bruttolön", "output": 30000}]}'::jsonb)`,
      [runId, boId, companyId],
    )
    const october = async () =>
      done(await listOwnPayslips(client, { companyId, employeeId: boId })).filter((payslip) => payslip.salary_run_id === runId)
    const approve = () =>
      approveReviewedSalaryRun(client, { companyId, userId: ownerId, salaryRunId: runId, log }, { force: true })
    const listed = [{ salary_run_id: runId, period_year: 2026, period_month: 10, payment_date: '2026-10-23', net_salary: 21000 }]

    expect(await approve()).toMatchObject({ ok: true })
    await send(runId, boId)
    expect(await october()).toEqual(listed)

    expect(await unapproveSalaryRun({ supabase: client, companyId, userId: ownerId, log }, runId)).toMatchObject({ ok: true })
    expect(await october()).toEqual([])

    // The recall cleared the calculation: calculated again, to the same figures.
    await getPool().query(`UPDATE public.salary_run_employees SET calculation_breakdown = '{"steps": []}'::jsonb WHERE salary_run_id = $1`, [runId])
    // Not sent again: the employee reads the figures as approved now, as their mailed link does.
    expect(await approve()).toMatchObject({ ok: true })
    expect(await october()).toEqual(listed)
  })
})
