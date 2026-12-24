import { describe, it, expect } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'
import { MAX_INTERVAL_MONTHS } from '@/lib/invoices/recurring-run-date'

// pg-real coverage for migration 20261223134730: a schedule can run every
// other year, and the database cap is the one the code refuses past.

async function insertSchedule(intervalMonths: number): Promise<number> {
  const { companyId, userId } = await seedCompany()
  const customer = await getPool().query(
    `INSERT INTO public.customers (company_id, user_id, name, customer_type)
     VALUES ($1, $2, 'Kund AB', 'swedish_business') RETURNING id`,
    [companyId, userId],
  )
  const { rows } = await getPool().query(
    `INSERT INTO public.recurring_invoice_schedules
       (company_id, user_id, customer_id, name, day_of_month, next_run_date, interval_months)
     VALUES ($1, $2, $3, 'Besiktning', 15, '2027-02-15', $4) RETURNING interval_months`,
    [companyId, userId, customer.rows[0].id, intervalMonths],
  )
  return rows[0].interval_months
}

describe('recurring_invoice_schedules.interval_months', () => {
  it('stores every interval up to the cap in code', async () => {
    expect(await insertSchedule(1)).toBe(1)
    expect(await insertSchedule(12)).toBe(12)
    // The cap in code, not a 24 of its own: raised without a migration, it is
    // the longest interval a person can choose that the database would refuse.
    expect(await insertSchedule(MAX_INTERVAL_MONTHS)).toBe(MAX_INTERVAL_MONTHS)
  })

  it('refuses the first interval past the cap in code, and none at all', async () => {
    await expect(insertSchedule(MAX_INTERVAL_MONTHS + 1)).rejects.toThrow(/interval_months_check/)
    await expect(insertSchedule(0)).rejects.toThrow(/interval_months_check/)
  })
})
