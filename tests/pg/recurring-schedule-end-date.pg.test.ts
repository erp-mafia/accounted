import { describe, it, expect } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

// pg-real coverage for migration 20261203210000: the optional end date on a
// recurring invoice schedule, NULL by default (no end), stored as a date.

async function seedCustomer(): Promise<{ companyId: string; userId: string; customerId: string }> {
  const { companyId, userId } = await seedCompany()
  const { rows } = await getPool().query(
    `INSERT INTO public.customers (company_id, user_id, name, customer_type)
     VALUES ($1, $2, 'Kund AB', 'swedish_business') RETURNING id`,
    [companyId, userId],
  )
  return { companyId, userId, customerId: rows[0].id }
}

describe('recurring_invoice_schedules.end_date', () => {
  it('is NULL when a schedule is created without one', async () => {
    const { companyId, userId, customerId } = await seedCustomer()
    const { rows } = await getPool().query(
      `INSERT INTO public.recurring_invoice_schedules
         (company_id, user_id, customer_id, name, day_of_month, next_run_date)
       VALUES ($1, $2, $3, 'Retainer', 1, '2027-01-01') RETURNING end_date`,
      [companyId, userId, customerId],
    )
    expect(rows[0].end_date).toBeNull()
  })

  it('stores an end date, and the run pauses the schedule with the same row write', async () => {
    const { companyId, userId, customerId } = await seedCustomer()
    const { rows } = await getPool().query(
      `INSERT INTO public.recurring_invoice_schedules
         (company_id, user_id, customer_id, name, day_of_month, next_run_date, end_date)
       VALUES ($1, $2, $3, 'Hyra', 25, '2027-05-25', '2027-06-30') RETURNING id, end_date::text AS end_date`,
      [companyId, userId, customerId],
    )
    expect(rows[0].end_date).toBe('2027-06-30')
    const { rows: paused } = await getPool().query(
      `UPDATE public.recurring_invoice_schedules
          SET next_run_date = '2027-07-25', status = 'paused'
        WHERE id = $1
        RETURNING status, next_run_date::text AS next_run_date, end_date::text AS end_date`,
      [rows[0].id],
    )
    expect(paused[0]).toEqual({ status: 'paused', next_run_date: '2027-07-25', end_date: '2027-06-30' })
  })

  it('refuses a value that is not a date', async () => {
    const { companyId, userId, customerId } = await seedCustomer()
    await expect(
      getPool().query(
        `INSERT INTO public.recurring_invoice_schedules
           (company_id, user_id, customer_id, name, day_of_month, next_run_date, end_date)
         VALUES ($1, $2, $3, 'Hyra', 25, '2027-05-25', 'snart')`,
        [companyId, userId, customerId],
      ),
    ).rejects.toThrow(/date/)
  })
})
