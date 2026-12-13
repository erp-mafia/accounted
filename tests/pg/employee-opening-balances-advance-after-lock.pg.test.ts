import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember, setActiveCompany } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * 20261213190500_opening_balances_advance_after_lock.sql:
 *   - once the employee has a booked salary run, an UPDATE that changes only
 *     the förskott pool and the förskottsskuld goes through; any other change
 *     is refused as before
 *   - an employee locked without an opening row can get an advance_only row,
 *     and the CHECK holds such a row to those two figures
 *   - an upsert (INSERT ... ON CONFLICT DO UPDATE) of a locked row is judged
 *     by what its UPDATE changes, also for a signed-in member under RLS
 */

async function seed(): Promise<{ userId: string; companyId: string; employeeId: string }> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', 'enc-payload', '0000', '2026-01-01')`,
    [employeeId, companyId, userId],
  )
  return { userId, companyId, employeeId }
}

async function insertCutoverRow(s: { companyId: string; employeeId: string }): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employee_opening_balances
       (id, company_id, employee_id, cutover_date, ytd_gross, ytd_tax, ytd_net,
        vacation_paid_days_remaining, vacation_saved_days_by_year, vacation_advance_days_remaining)
     VALUES ($1, $2, $3, '2026-09-01', 280000, 64000, 216000, 12, '{"2025": 5}', 2)`,
    [id, s.companyId, s.employeeId],
  )
  return id
}

async function bookRun(s: { companyId: string; userId: string; employeeId: string }): Promise<void> {
  const runId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, 10, '2026-10-25', 'booked')`,
    [runId, s.companyId, s.userId],
  )
  await getPool().query(
    `INSERT INTO public.salary_run_employees (id, salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree)
     VALUES ($1, $2, $3, $4, 'monthly', 35000, 100)`,
    [randomUUID(), runId, s.employeeId, s.companyId],
  )
}

function insertAdvanceOnly(
  s: { companyId: string; employeeId: string },
  extra: { paidDays?: number; advanceOnly?: boolean } = {},
) {
  return getPool().query(
    `INSERT INTO public.employee_opening_balances
       (id, company_id, employee_id, cutover_date, vacation_advance_days_remaining,
        opening_advance_vacation_debt, vacation_paid_days_remaining, advance_only)
     VALUES ($1, $2, $3, '2026-12-01', 30, 41000, $4, $5)`,
    [randomUUID(), s.companyId, s.employeeId, extra.paidDays ?? 0, extra.advanceOnly ?? true],
  )
}

describe('a locked opening row', () => {
  it('takes a change of the förskott pool and the förskottsskuld', async () => {
    const s = await seed()
    const id = await insertCutoverRow(s)
    await bookRun(s)

    await getPool().query(
      `UPDATE public.employee_opening_balances
          SET vacation_advance_days_remaining = 30, opening_advance_vacation_debt = 41000, updated_by = $2
        WHERE id = $1`,
      [id, s.userId],
    )
    const res = await getPool().query(
      `SELECT vacation_advance_days_remaining, opening_advance_vacation_debt, ytd_gross
         FROM public.employee_opening_balances WHERE id = $1`,
      [id],
    )
    expect(Number(res.rows[0].vacation_advance_days_remaining)).toBe(30)
    expect(Number(res.rows[0].opening_advance_vacation_debt)).toBe(41000)
    expect(Number(res.rows[0].ytd_gross)).toBe(280000)
  })

  it('refuses any other change, alone or next to the förskott', async () => {
    const s = await seed()
    const id = await insertCutoverRow(s)
    await bookRun(s)

    for (const set of [
      'ytd_gross = 1',
      'vacation_paid_days_remaining = 13',
      `vacation_saved_days_by_year = '{"2025": 6}'`,
      `cutover_date = '2026-10-01'`,
      'advance_only = true',
      'vacation_advance_days_remaining = 30, karens_periods_adjustment = 1',
    ]) {
      await expect(
        getPool().query(`UPDATE public.employee_opening_balances SET ${set} WHERE id = $1`, [id]),
        set,
      ).rejects.toThrow(/låsta/)
    }
  })

  it('takes an upsert that changes only the förskott, and refuses one that changes more', async () => {
    const s = await seed()
    await insertCutoverRow(s)
    await bookRun(s)

    const upsert = (ytdGross: number) =>
      getPool().query(
        `INSERT INTO public.employee_opening_balances
           (company_id, employee_id, cutover_date, ytd_gross, ytd_tax, ytd_net,
            vacation_paid_days_remaining, vacation_saved_days_by_year, vacation_advance_days_remaining)
         VALUES ($1, $2, '2026-09-01', $3, 64000, 216000, 12, '{"2025": 5}', 25)
         ON CONFLICT (company_id, employee_id) DO UPDATE SET
           cutover_date = EXCLUDED.cutover_date,
           ytd_gross = EXCLUDED.ytd_gross,
           ytd_tax = EXCLUDED.ytd_tax,
           ytd_net = EXCLUDED.ytd_net,
           vacation_paid_days_remaining = EXCLUDED.vacation_paid_days_remaining,
           vacation_saved_days_by_year = EXCLUDED.vacation_saved_days_by_year,
           vacation_advance_days_remaining = EXCLUDED.vacation_advance_days_remaining`,
        [s.companyId, s.employeeId, ytdGross],
      )

    await expect(upsert(280000)).resolves.toBeDefined()
    await expect(upsert(280001)).rejects.toThrow(/låsta/)
    const res = await getPool().query(
      `SELECT vacation_advance_days_remaining FROM public.employee_opening_balances
        WHERE company_id = $1 AND employee_id = $2`,
      [s.companyId, s.employeeId],
    )
    expect(Number(res.rows[0].vacation_advance_days_remaining)).toBe(25)
  })
})

describe('an employee locked without an opening row', () => {
  it('can get an advance_only row', async () => {
    const s = await seed()
    await bookRun(s)
    await expect(insertAdvanceOnly(s)).resolves.toBeDefined()
  })

  it('cannot get a cutover row', async () => {
    const s = await seed()
    await bookRun(s)
    await expect(insertAdvanceOnly(s, { advanceOnly: false })).rejects.toThrow(/låsta/)
  })

  it('cannot get an advance_only row that carries other figures', async () => {
    const s = await seed()
    await bookRun(s)
    await expect(insertAdvanceOnly(s, { paidDays: 12 })).rejects.toMatchObject({
      code: '23514',
      constraint: 'employee_opening_balances_advance_only_check',
    })
  })

  it('lets a signed-in member upsert the förskott on the advance_only row under RLS', async () => {
    const s = await seed()
    await insertCompanyMember({ companyId: s.companyId, userId: s.userId, role: 'owner' })
    await setActiveCompany(s.userId, s.companyId)
    await bookRun(s)
    await insertAdvanceOnly(s)

    const changed = await withUserContext(s.userId, async (client) => {
      const upsert = (paidDays: number) =>
        client.query(
          `INSERT INTO public.employee_opening_balances
             (company_id, employee_id, cutover_date, vacation_advance_days_remaining,
              opening_advance_vacation_debt, vacation_paid_days_remaining, advance_only)
           VALUES ($1, $2, '2026-12-01', 14, 19000, $3, true)
           ON CONFLICT (company_id, employee_id) DO UPDATE SET
             vacation_advance_days_remaining = EXCLUDED.vacation_advance_days_remaining,
             opening_advance_vacation_debt = EXCLUDED.opening_advance_vacation_debt,
             vacation_paid_days_remaining = EXCLUDED.vacation_paid_days_remaining
           RETURNING vacation_advance_days_remaining`,
          [s.companyId, s.employeeId, paidDays],
        )
      const ok = await upsert(0)
      await client.query('SAVEPOINT before_refused')
      await expect(upsert(12)).rejects.toMatchObject({ code: '23514' })
      await client.query('ROLLBACK TO SAVEPOINT before_refused')
      return Number(ok.rows[0].vacation_advance_days_remaining)
    })
    expect(changed).toBe(14)
  })
})

describe('an unlocked employee', () => {
  it('can turn an advance_only row into a cutover row', async () => {
    const s = await seed()
    await insertAdvanceOnly(s)
    await expect(
      getPool().query(
        `UPDATE public.employee_opening_balances
            SET advance_only = false, vacation_paid_days_remaining = 12
          WHERE company_id = $1 AND employee_id = $2`,
        [s.companyId, s.employeeId],
      ),
    ).resolves.toBeDefined()
  })
})
