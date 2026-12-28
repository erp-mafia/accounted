import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

/**
 * A payslip line for milersättning names the trips it pays: inserting it
 * books them onto its run, deleting it, its employee or its run hands them
 * back. The run could not be deleted at all before, and a trip whose line was
 * taken away stayed booked for good.
 */

type Trip = { status: string; salary_run_id: string | null }

async function draftRun() {
  const seeded = await seedCompany()
  const { companyId, userId } = seeded
  const [employeeId, runId, rosterId] = [randomUUID(), randomUUID(), randomUUID()]
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_type, employment_start,
        employment_degree, salary_type, monthly_salary)
     VALUES ($1, $2, $3, 'Anna', 'Anställd', '199001012385', '2385', 'employee', '2025-01-01', 100, 'monthly', 40000)`,
    [employeeId, companyId, userId],
  )
  await pool.query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, 5, '2026-05-25', 'draft')`,
    [runId, companyId, userId],
  )
  await pool.query(
    `INSERT INTO public.salary_run_employees
       (id, salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
     VALUES ($1, $2, $3, $4, 100, 40000, 'monthly')`,
    [rosterId, runId, employeeId, companyId],
  )
  return {
    ...seeded,
    runId,
    rosterId,
    trip: async (columns: { status?: string; journal_entry_id?: string; company?: typeof seeded; salary_run_id?: string } = {}) => {
      const owner = columns.company ?? seeded
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO public.mileage_trips
           (company_id, user_id, trip_date, distance_km, from_location, to_location, purpose, status, journal_entry_id, salary_run_id)
         VALUES ($1, $2, '2026-05-10', 100, 'Kontoret', 'Kunden', 'Kundbesök', $3, $4, $5) RETURNING id`,
        [owner.companyId, owner.userId, columns.status ?? 'draft', columns.journal_entry_id ?? null, columns.salary_run_id ?? null],
      )
      return rows[0]!.id
    },
    line: async (tripIds: string[] | null) => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO public.salary_line_items
           (salary_run_employee_id, company_id, item_type, description, amount, source_mileage_trip_ids)
         VALUES ($1, $2, 'mileage_taxfree', 'Milersättning', 250, $3) RETURNING id`,
        [rosterId, companyId, tripIds],
      )
      return rows[0]!.id
    },
  }
}

const read = async (id: string) =>
  (await getPool().query<Trip>(`SELECT status, salary_run_id FROM public.mileage_trips WHERE id = $1`, [id])).rows[0]
const FREE: Trip = { status: 'draft', salary_run_id: null }

describe('a payslip line that names körjournal trips', () => {
  it.each([
    ['the line', 'salary_line_items'],
    ['the employee', 'salary_run_employees'],
    ['the run', 'salary_runs'],
  ] as const)('books them on its run, and frees them when %s is deleted', async (_, table) => {
    const run = await draftRun()
    const trips = [await run.trip(), await run.trip()]
    const lineId = await run.line(trips)
    for (const id of trips) expect(await read(id)).toEqual({ status: 'booked', salary_run_id: run.runId })

    const id = { salary_line_items: lineId, salary_run_employees: run.rosterId, salary_runs: run.runId }[table]
    await getPool().query(`DELETE FROM public.${table} WHERE id = $1`, [id])

    for (const trip of trips) expect(await read(trip)).toEqual(FREE)
  })

  it('takes every trip or none: one already booked, deleted or in another company refuses the line', async () => {
    const run = await draftRun()
    const free = await run.trip()
    const others = [await run.trip({ status: 'booked' }), randomUUID(), await run.trip({ company: await seedCompany() })]
    for (const other of others) {
      await expect(run.line([free, other])).rejects.toMatchObject({ code: 'PT409', message: 'MILEAGE_TRIPS_CHANGED' })
    }
    expect(await read(free)).toEqual(FREE)
    expect(await read(others[2]!)).toEqual(FREE)
  })

  it('leaves the trips of other lines alone', async () => {
    const run = await draftRun()
    const [mine, theirs] = [await run.trip(), await run.trip()]
    const lineId = await run.line([mine])
    await run.line([theirs])
    const byHand = await run.line(null)

    await getPool().query(`DELETE FROM public.salary_line_items WHERE id = ANY ($1)`, [[lineId, byHand]])

    expect(await read(mine)).toEqual(FREE)
    expect(await read(theirs)).toEqual({ status: 'booked', salary_run_id: run.runId })
  })
})

it('deletes a run whose trips were pushed before the line named them', async () => {
  const run = await draftRun()
  const trip = await run.trip({ status: 'booked', salary_run_id: run.runId })

  await getPool().query(`DELETE FROM public.salary_runs WHERE id = $1`, [run.runId])

  expect(await read(trip)).toEqual(FREE)
})

it('never frees a trip a verifikat rests on', async () => {
  const run = await draftRun()
  const trip = await run.trip()
  const lineId = await run.line([trip])
  const entryId = await insertPostedJournalEntry({
    companyId: run.companyId, userId: run.userId, fiscalPeriodId: run.fiscalPeriodId, entryDate: '2026-05-31',
  })
  await getPool().query(`UPDATE public.mileage_trips SET journal_entry_id = $1 WHERE id = $2`, [entryId, trip])

  await getPool().query(`DELETE FROM public.salary_line_items WHERE id = $1`, [lineId])

  expect(await read(trip)).toMatchObject({ status: 'booked' })
})
