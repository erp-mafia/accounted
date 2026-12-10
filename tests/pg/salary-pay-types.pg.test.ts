import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertAuthUser, insertCompanyMember } from './fixtures'

// pg-real coverage for 20261210222100_salary_pay_types (and the key validated
// in 20261210222300): RLS (members read, strangers see nothing, viewers and
// strangers write nothing, nobody deletes), the code CHECK and the one code
// per company whatever its case, the line type CHECK, and the composite key
// from salary_line_items.pay_type_id (a line never names another company's
// pay type, and a pay type a line names is never removed).

async function insertPayType(
  companyId: string,
  overrides: Partial<{ code: string; itemType: string; account: string | null }> = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_pay_types (id, company_id, code, name, item_type, account_number)
     VALUES ($1, $2, $3, 'OB kväll', $4, $5)`,
    [id, companyId, overrides.code ?? 'OB1', overrides.itemType ?? 'other', overrides.account ?? null],
  )
  return id
}

/** A draft run with one employee: the roster row a payslip line hangs on. */
async function seedRosterRow(companyId: string, userId: string): Promise<string> {
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', 'enc-payload', '0000', '2026-01-01')`,
    [employeeId, companyId, userId],
  )
  const runId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, 12, '2026-12-25', 'draft')`,
    [runId, companyId, userId],
  )
  const sreId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_run_employees (id, salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree)
     VALUES ($1, $2, $3, $4, 'monthly', 35000, 100)`,
    [sreId, runId, employeeId, companyId],
  )
  return sreId
}

async function insertLine(sreId: string, companyId: string, payTypeId: string | null): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_line_items
       (id, salary_run_employee_id, company_id, item_type, description, quantity, amount,
        is_taxable, is_avgift_basis, is_vacation_basis, is_gross_deduction, is_net_deduction, pay_type_id)
     VALUES ($1, $2, $3, 'other', 'OB kväll', 4, 154, true, true, true, false, false, $4)`,
    [id, sreId, companyId, payTypeId],
  )
  return id
}

describe('salary_pay_types RLS', () => {
  it('lets members read and a writer create and rename, strangers see nothing', async () => {
    const { userId, companyId } = await seedCompany()
    const payTypeId = await insertPayType(companyId)
    const stranger = await insertAuthUser()

    const memberView = await withUserContext(userId, (client) =>
      client.query<{ id: string }>(`SELECT id FROM public.salary_pay_types WHERE id = $1`, [payTypeId]),
    )
    expect(memberView.rows).toHaveLength(1)

    const strangerView = await withUserContext(stranger, (client) =>
      client.query<{ id: string }>(`SELECT id FROM public.salary_pay_types WHERE id = $1`, [payTypeId]),
    )
    expect(strangerView.rows).toHaveLength(0)

    const created = await withUserContext(userId, (client) =>
      client.query(
        `INSERT INTO public.salary_pay_types (company_id, code, name, item_type) VALUES ($1, 'JOUR', 'Jourtillägg', 'other')`,
        [companyId],
      ),
    )
    expect(created.rowCount).toBe(1)

    const renamed = await withUserContext(userId, (client) =>
      client.query(`UPDATE public.salary_pay_types SET name = 'OB kväll Handels' WHERE id = $1`, [payTypeId]),
    )
    expect(renamed.rowCount).toBe(1)
  })

  it('refuses a viewer\'s and a stranger\'s writes', async () => {
    const { companyId } = await seedCompany()
    const payTypeId = await insertPayType(companyId)
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
    const stranger = await insertAuthUser()

    for (const userId of [viewer, stranger]) {
      await expect(
        withUserContext(userId, (client) =>
          client.query(
            `INSERT INTO public.salary_pay_types (company_id, code, name, item_type) VALUES ($1, 'X1', 'X', 'other')`,
            [companyId],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' })

      const updated = await withUserContext(userId, (client) =>
        client.query(`UPDATE public.salary_pay_types SET name = 'Ändrad' WHERE id = $1`, [payTypeId]),
      )
      expect(updated.rowCount).toBe(0)
    }

    const stored = await getPool().query<{ name: string }>(`SELECT name FROM public.salary_pay_types WHERE id = $1`, [payTypeId])
    expect(stored.rows[0].name).toBe('OB kväll')
  })

  it('lets nobody delete a pay type: it is switched off instead', async () => {
    const { userId, companyId } = await seedCompany()
    const payTypeId = await insertPayType(companyId)

    await expect(
      withUserContext(userId, (client) => client.query(`DELETE FROM public.salary_pay_types WHERE id = $1`, [payTypeId])),
    ).rejects.toMatchObject({ code: '42501' })

    const off = await withUserContext(userId, (client) =>
      client.query(`UPDATE public.salary_pay_types SET is_active = false WHERE id = $1`, [payTypeId]),
    )
    expect(off.rowCount).toBe(1)
  })
})

describe('salary_pay_types constraints', () => {
  it('keeps one code per company whatever its case, and lets another company use it', async () => {
    const { companyId } = await seedCompany()
    await insertPayType(companyId, { code: 'OB1' })
    await expect(insertPayType(companyId, { code: 'ob1' })).rejects.toMatchObject({ code: '23505' })

    const other = await seedCompany()
    await expect(insertPayType(other.companyId, { code: 'ob1' })).resolves.toBeTruthy()
  })

  it('refuses a malformed code, a text row or öresavrundning as the type, and a malformed account', async () => {
    const { companyId } = await seedCompany()
    await expect(insertPayType(companyId, { code: 'OB 1' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertPayType(companyId, { code: '-OB' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertPayType(companyId, { code: 'X'.repeat(21) })).rejects.toMatchObject({ code: '23514' })
    await expect(insertPayType(companyId, { code: 'T1', itemType: 'text' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertPayType(companyId, { code: 'R1', itemType: 'oresavrundning' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertPayType(companyId, { code: 'A1', account: '72100' })).rejects.toMatchObject({ code: '23514' })
  })
})

describe('salary_line_items.pay_type_id', () => {
  it('lets a line name its own company\'s pay type, never another company\'s', async () => {
    const { userId, companyId } = await seedCompany()
    const sreId = await seedRosterRow(companyId, userId)
    const own = await insertPayType(companyId)
    await expect(insertLine(sreId, companyId, own)).resolves.toBeTruthy()

    const other = await seedCompany()
    const foreign = await insertPayType(other.companyId, { code: 'OB1' })
    await expect(insertLine(sreId, companyId, foreign)).rejects.toMatchObject({ code: '23503' })
  })

  it('keeps a pay type a line names, and a line without one names nothing', async () => {
    const { userId, companyId } = await seedCompany()
    const sreId = await seedRosterRow(companyId, userId)
    const payTypeId = await insertPayType(companyId)
    await insertLine(sreId, companyId, payTypeId)
    await expect(insertLine(sreId, companyId, null)).resolves.toBeTruthy()

    await expect(
      getPool().query(`DELETE FROM public.salary_pay_types WHERE id = $1`, [payTypeId]),
    ).rejects.toMatchObject({ code: '23503' })
  })

  it('validated the key on salary_line_items', async () => {
    const { rows } = await getPool().query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'public.salary_line_items'::regclass AND conname = 'salary_line_items_pay_type_fkey'`,
    )
    expect(rows[0]?.convalidated).toBe(true)
  })
})
