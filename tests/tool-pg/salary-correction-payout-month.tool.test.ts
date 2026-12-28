/**
 * A correction of a filed month, moved to another payout month, over a real
 * PostgREST and Postgres.
 *
 * The declaration follows the payout month, so the moved correction became a
 * first declaration of the new month, and nothing withdrew the filed one: the
 * same pay was declared twice. The date is refused now, and the way the
 * refusal points to is walked to its end: without the employees, the
 * correction withdraws what is on file.
 */
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createLogger } from '@/lib/logger'
import { generateAgiDeclaration } from '@/lib/salary/agi/generate-declaration'
import { approveReviewedSalaryRun } from '@/lib/salary/approve-run'
import { advanceAndBookSalaryRun } from '@/lib/salary/book-run'
import { correctSalaryRun } from '@/lib/salary/correct-run'
import { createSalaryRunWithEmployees } from '@/lib/salary/create-run'
import { runSalaryCalculation } from '@/lib/salary/run-calculation'
import { removeEmployeeFromRun } from '@/lib/salary/run-employees'
import { updateDraftSalaryRun } from '@/lib/salary/update-run'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const log = createLogger('tool-pg')
const PERSONNUMMER = '199001012385'

function done<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`)
  return result as Extract<T, { ok: true }>
}

it('keeps a correction in the month its pay is filed in, and withdraws the pay when the employees are taken off it', async () => {
  const { companyId, userId } = await seedCompany()
  const pool = getPool()
  await pool.query(`UPDATE public.companies SET entity_type = 'aktiebolag', org_number = '5560000001' WHERE id = $1`, [companyId])
  await pool.query(
    `INSERT INTO public.company_settings
       (user_id, company_id, company_name, org_number, entity_type, accounting_method, tax_contact_name, tax_contact_phone, tax_contact_email)
     VALUES ($1, $2, 'Bolaget AB', '5560000001', 'aktiebolag', 'accrual', 'Anna Anställd', '0701234567', 'anna@test.invalid')`,
    [userId, companyId],
  )
  const employeeId = randomUUID()
  // Sidoinkomst: 30 % tax, so no tax table is fetched from Skatteverket.
  await pool.query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_type, employment_start,
        employment_degree, salary_type, monthly_salary, is_sidoinkomst, f_skatt_status, clearing_number, bank_account_number)
     VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, right($4, 4), 'employee', '2025-01-01', 100, 'monthly', 40000, true, 'a_skatt', '6000', '000000000')`,
    [employeeId, companyId, userId, PERSONNUMMER],
  )

  const calculateAndBook = async (salaryRunId: string) => {
    done(await runSalaryCalculation({ supabase, companyId, salaryRunId, log, requestId: 'tool-pg' }))
    await pool.query(`UPDATE public.salary_runs SET status = 'review' WHERE id = $1`, [salaryRunId])
    done(await approveReviewedSalaryRun(supabase, { companyId, userId, salaryRunId, log }, { columns: 'id, status' }))
    done(await advanceAndBookSalaryRun(supabase, { companyId, userId, salaryRunId, log }))
  }
  const declare = async (salaryRunId: string) =>
    done(await generateAgiDeclaration({ supabase, companyId, userId, userEmail: null, salaryRunId, log, requestId: 'tool-pg' }))

  // November is paid out, booked and filed.
  const created = await createSalaryRunWithEmployees(supabase, companyId, userId, {
    periodYear: 2026, periodMonth: 11, paymentDate: '2026-11-25',
  })
  const originalId = created.run.id as string
  await calculateAndBook(originalId)
  expect((await declare(originalId)).xml).toContain(PERSONNUMMER)
  await pool.query(`UPDATE public.agi_declarations SET status = 'submitted', submitted_at = now() WHERE company_id = $1`, [companyId])
  await pool.query(`UPDATE public.salary_runs SET agi_submitted_at = now() WHERE id = $1`, [originalId])

  done(await correctSalaryRun(supabase, { companyId, userId, runId: originalId }))
  const { rows: [{ id: correctionId }] } = await pool.query<{ id: string }>(
    `SELECT id FROM public.salary_runs WHERE corrects_run_id = $1`, [originalId],
  )

  const move = (payment_date: string) =>
    updateDraftSalaryRun(supabase, { companyId, salaryRunId: correctionId, patch: { payment_date } })
  expect(await move('2026-12-02')).toEqual({
    ok: false,
    code: 'SALARY_CORRECTION_PAYOUT_MONTH_FILED',
    details: { filed_period: '2026-11', payment_date: '2026-12-02' },
  })
  expect(done(await move('2026-11-27')).data).toMatchObject({ payment_date: '2026-11-27' })

  // The way out: nobody on the correction, so November is withdrawn.
  done(await removeEmployeeFromRun(supabase, { companyId, salaryRunId: correctionId, employeeId }))
  await calculateAndBook(correctionId)
  const withdrawal = await declare(correctionId)
  expect(withdrawal.xml).toMatch(/faltkod="205">1</)
  expect(withdrawal.xml).toContain(PERSONNUMMER)
  expect(withdrawal.xml).not.toMatch(/faltkod="011"/)
}, 60_000)
