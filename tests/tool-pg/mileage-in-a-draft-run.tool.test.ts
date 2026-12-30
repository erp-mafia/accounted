/**
 * Milersättning added to a salary run and taken off it again, through the
 * app's own functions over a real PostgREST and Postgres. The trips stayed
 * booked on the run that no longer paid them, so the right run could not take
 * them, and the wrong run could not be deleted.
 */
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { pushMileageToSalaryRun } from '@/lib/mileage/mileage-service'
import { createSalaryRunWithEmployees } from '@/lib/salary/create-run'
import { deleteDraftSalaryRun } from '@/lib/salary/delete-run'
import { deletePayslipLine } from '@/lib/salary/payslip-lines'
import { removeEmployeeFromRun } from '@/lib/salary/run-employees'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()

it('gives the trips back when the line, the employee or the run goes, and the next run can pay them', async () => {
  const { companyId, userId } = await seedCompany()
  const pool = getPool()
  await pool.query(`UPDATE public.companies SET entity_type = 'aktiebolag' WHERE id = $1`, [companyId])
  const employeeId = randomUUID()
  await pool.query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_type, employment_start,
        employment_degree, salary_type, monthly_salary)
     VALUES ($1, $2, $3, 'Anna', 'Anställd', '199001012385', '2385', 'employee', '2025-01-01', 100, 'monthly', 40000)`,
    [employeeId, companyId, userId],
  )
  await pool.query(
    `INSERT INTO public.mileage_trips (company_id, user_id, trip_date, vehicle_type, vehicle_registration, distance_km, from_location, to_location, purpose)
     VALUES ($1, $2, '2026-05-10', 'own_car', NULL, 100, 'Kontoret', 'Kunden', 'Kundbesök'),
            ($1, $2, '2026-05-11', 'company_car_electric', 'ABC123', 50, 'Kontoret', 'Kunden', 'Kundbesök')`,
    [companyId, userId],
  )
  const newRun = async (periodMonth: number) =>
    (
      await createSalaryRunWithEmployees(supabase, companyId, userId, {
        periodYear: 2026, periodMonth, paymentDate: `2026-0${periodMonth}-25`,
      })
    ).run.id as string
  const push = (runId: string) =>
    pushMileageToSalaryRun(supabase, companyId, { runId, employeeId, from: '2026-05-01', to: '2026-05-31' })
  const trips = async () =>
    (await pool.query(`SELECT status, salary_run_id FROM public.mileage_trips WHERE company_id = $1 ORDER BY trip_date`, [companyId])).rows
  const draft = { status: 'draft', salary_run_id: null }

  const wrongRun = await newRun(5)
  expect(await push(wrongRun)).toMatchObject({ ok: true, tripCount: 2 })
  expect(await trips()).toEqual(Array(2).fill({ status: 'booked', salary_run_id: wrongRun }))
  expect(await push(wrongRun)).toEqual({ ok: false, code: 'NO_TRIPS' })

  // One line per vehicle type: each frees its own trip.
  const { rows: lines } = await pool.query<{ id: string }>(
    `SELECT l.id FROM public.salary_line_items l WHERE l.company_id = $1 AND l.item_type = 'mileage_taxfree' ORDER BY l.sort_order`,
    [companyId],
  )
  expect(lines).toHaveLength(2)
  expect(await deletePayslipLine(supabase, { companyId, salaryRunId: wrongRun, lineId: lines[0]!.id })).toMatchObject({ ok: true })
  expect((await trips()).filter((trip) => trip.status === 'draft')).toEqual([draft])

  expect(await removeEmployeeFromRun(supabase, { companyId, salaryRunId: wrongRun, employeeId })).toMatchObject({ ok: true })
  expect(await trips()).toEqual([draft, draft])

  const secondRun = await newRun(6)
  expect(await push(secondRun)).toMatchObject({ ok: true, tripCount: 2 })
  expect(await deleteDraftSalaryRun(supabase, { companyId, salaryRunId: secondRun })).toMatchObject({ ok: true })
  expect(await trips()).toEqual([draft, draft])

  const rightRun = await newRun(7)
  expect(await push(rightRun)).toMatchObject({ ok: true, tripCount: 2 })
  expect(await trips()).toEqual(Array(2).fill({ status: 'booked', salary_run_id: rightRun }))
})
