import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertAuthUser, insertCompanyMember } from './fixtures'

// pg-real coverage for 20261211130000_salary_pay_inputs (and the key validated
// in 20261211130100): RLS (members read and write, viewers and strangers
// write nothing, strangers see nothing), the natural key a resend converges
// on, the row CHECKs, same-company integrity of the employee, pay type and
// carried-to run, and the key from salary_line_items.source_pay_input_id (a
// line never names another company's input, and an input a line names is
// not removed).

async function insertEmployee(companyId: string, userId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', 'enc-payload', '0000', '2026-01-01')`,
    [id, companyId, userId],
  )
  return id
}

async function insertPayType(companyId: string, code = 'OB1'): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_pay_types (id, company_id, code, name, item_type, default_unit_price)
     VALUES ($1, $2, $3, 'OB kväll', 'other', 38.5)`,
    [id, companyId, code],
  )
  return id
}

type InputFields = Partial<{
  date: string
  quantity: number | null
  unitPrice: number | null
  amount: number | null
  description: string | null
  dimensions: string
  source: string
  externalRef: string
  carriedToRunId: string | null
}>

async function insertInput(
  companyId: string,
  employeeId: string,
  payTypeId: string,
  fields: InputFields = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_pay_inputs
       (id, company_id, employee_id, pay_type_id, input_date, quantity, unit_price, amount, description,
        dimensions, source, external_ref, carried_to_run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13)`,
    [
      id,
      companyId,
      employeeId,
      payTypeId,
      fields.date ?? '2026-11-14',
      fields.quantity === undefined ? 4 : fields.quantity,
      fields.unitPrice ?? null,
      fields.amount ?? null,
      fields.description ?? null,
      fields.dimensions ?? '{}',
      fields.source ?? 'api',
      fields.externalRef ?? '',
      fields.carriedToRunId ?? null,
    ],
  )
  return id
}

async function seed() {
  const { userId, companyId } = await seedCompany()
  const employeeId = await insertEmployee(companyId, userId)
  const payTypeId = await insertPayType(companyId)
  return { userId, companyId, employeeId, payTypeId }
}

describe('salary_pay_inputs RLS', () => {
  it('lets a member read, write and delete, and a stranger see nothing', async () => {
    const { userId, companyId, employeeId, payTypeId } = await seed()
    const inputId = await insertInput(companyId, employeeId, payTypeId)
    const stranger = await insertAuthUser()

    const memberView = await withUserContext(userId, (client) =>
      client.query(`SELECT id FROM public.salary_pay_inputs WHERE id = $1`, [inputId]),
    )
    expect(memberView.rows).toHaveLength(1)
    const strangerView = await withUserContext(stranger, (client) =>
      client.query(`SELECT id FROM public.salary_pay_inputs WHERE id = $1`, [inputId]),
    )
    expect(strangerView.rows).toHaveLength(0)

    const created = await withUserContext(userId, (client) =>
      client.query(
        `INSERT INTO public.salary_pay_inputs (company_id, employee_id, pay_type_id, input_date, quantity)
         VALUES ($1, $2, $3, '2026-11-15', 2.5)`,
        [companyId, employeeId, payTypeId],
      ),
    )
    expect(created.rowCount).toBe(1)
    const updated = await withUserContext(userId, (client) =>
      client.query(`UPDATE public.salary_pay_inputs SET quantity = 6 WHERE id = $1`, [inputId]),
    )
    expect(updated.rowCount).toBe(1)
    const deleted = await withUserContext(userId, (client) =>
      client.query(`DELETE FROM public.salary_pay_inputs WHERE id = $1`, [inputId]),
    )
    expect(deleted.rowCount).toBe(1)
  })

  it("refuses a viewer's and a stranger's writes", async () => {
    const { companyId, employeeId, payTypeId } = await seed()
    const inputId = await insertInput(companyId, employeeId, payTypeId)
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
    const stranger = await insertAuthUser()

    for (const userId of [viewer, stranger]) {
      await expect(
        withUserContext(userId, (client) =>
          client.query(
            `INSERT INTO public.salary_pay_inputs (company_id, employee_id, pay_type_id, input_date, quantity)
             VALUES ($1, $2, $3, '2026-11-20', 1)`,
            [companyId, employeeId, payTypeId],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' })
      const updated = await withUserContext(userId, (client) =>
        client.query(`UPDATE public.salary_pay_inputs SET quantity = 99 WHERE id = $1`, [inputId]),
      )
      expect(updated.rowCount).toBe(0)
      const deleted = await withUserContext(userId, (client) =>
        client.query(`DELETE FROM public.salary_pay_inputs WHERE id = $1`, [inputId]),
      )
      expect(deleted.rowCount).toBe(0)
    }

    const stored = await getPool().query<{ quantity: string }>(
      `SELECT quantity FROM public.salary_pay_inputs WHERE id = $1`,
      [inputId],
    )
    expect(Number(stored.rows[0].quantity)).toBe(4)
  })
})

describe('salary_pay_inputs constraints', () => {
  it('keeps one row per employee, date, pay type, source and external_ref', async () => {
    const { companyId, employeeId, payTypeId } = await seed()
    await insertInput(companyId, employeeId, payTypeId)
    await expect(insertInput(companyId, employeeId, payTypeId)).rejects.toMatchObject({ code: '23505' })

    // Another source, another external_ref or another date is another row.
    await expect(insertInput(companyId, employeeId, payTypeId, { source: 'planday' })).resolves.toBeTruthy()
    await expect(insertInput(companyId, employeeId, payTypeId, { externalRef: 'shift-17' })).resolves.toBeTruthy()
    await expect(insertInput(companyId, employeeId, payTypeId, { date: '2026-11-15' })).resolves.toBeTruthy()
  })

  it('refuses a row with neither quantity nor amount, a zero quantity and a negative price', async () => {
    const { companyId, employeeId, payTypeId } = await seed()
    await expect(
      insertInput(companyId, employeeId, payTypeId, { quantity: null, amount: null }),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(insertInput(companyId, employeeId, payTypeId, { quantity: 0 })).rejects.toMatchObject({ code: '23514' })
    await expect(
      insertInput(companyId, employeeId, payTypeId, { unitPrice: -1, date: '2026-11-16' }),
    ).rejects.toMatchObject({ code: '23514' })

    // A correction the sender makes may be negative; an amount alone is enough.
    await expect(insertInput(companyId, employeeId, payTypeId, { quantity: -2, date: '2026-11-17' })).resolves.toBeTruthy()
    await expect(
      insertInput(companyId, employeeId, payTypeId, { quantity: null, amount: 1500, date: '2026-11-18' }),
    ).resolves.toBeTruthy()
  })

  it('refuses a malformed source, a long external_ref, a blank description and dimensions that are not an object', async () => {
    const { companyId, employeeId, payTypeId } = await seed()
    await expect(insertInput(companyId, employeeId, payTypeId, { source: 'Planday' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertInput(companyId, employeeId, payTypeId, { source: 'plan day' })).rejects.toMatchObject({ code: '23514' })
    await expect(
      insertInput(companyId, employeeId, payTypeId, { externalRef: 'x'.repeat(101) }),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(insertInput(companyId, employeeId, payTypeId, { description: '  ' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertInput(companyId, employeeId, payTypeId, { dimensions: '[]' })).rejects.toMatchObject({ code: '23514' })
  })

  it("never names another company's employee, pay type or run", async () => {
    const { userId, companyId, employeeId, payTypeId } = await seed()
    const other = await seedCompany()
    const foreignEmployee = await insertEmployee(other.companyId, other.userId)
    const foreignPayType = await insertPayType(other.companyId)
    const foreignRun = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
       VALUES ($1, $2, $3, 2026, 12, '2026-12-25', 'draft')`,
      [foreignRun, other.companyId, other.userId],
    )
    expect(userId).toBeTruthy()

    await expect(insertInput(companyId, foreignEmployee, payTypeId)).rejects.toMatchObject({ code: '23503' })
    await expect(insertInput(companyId, employeeId, foreignPayType)).rejects.toMatchObject({ code: '23503' })
    await expect(
      insertInput(companyId, employeeId, payTypeId, { carriedToRunId: foreignRun }),
    ).rejects.toMatchObject({ code: '23503' })
  })
})

describe('salary_line_items.source_pay_input_id', () => {
  async function seedRosterRow(companyId: string, userId: string, employeeId: string): Promise<string> {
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

  async function insertDerivedLine(sreId: string, companyId: string, inputId: string): Promise<void> {
    await getPool().query(
      `INSERT INTO public.salary_line_items
         (salary_run_employee_id, company_id, item_type, description, quantity, amount,
          is_taxable, is_avgift_basis, is_vacation_basis, is_gross_deduction, is_net_deduction, source_pay_input_id)
       VALUES ($1, $2, 'other', 'OB kväll', 4, 154, true, true, true, false, false, $3)`,
      [sreId, companyId, inputId],
    )
  }

  it("keeps an input a line names, and never lets a line name another company's input", async () => {
    const { userId, companyId, employeeId, payTypeId } = await seed()
    const sreId = await seedRosterRow(companyId, userId, employeeId)
    const inputId = await insertInput(companyId, employeeId, payTypeId)
    await insertDerivedLine(sreId, companyId, inputId)

    await expect(
      getPool().query(`DELETE FROM public.salary_pay_inputs WHERE id = $1`, [inputId]),
    ).rejects.toMatchObject({ code: '23503' })

    const other = await seed()
    const foreignInput = await insertInput(other.companyId, other.employeeId, other.payTypeId)
    await expect(insertDerivedLine(sreId, companyId, foreignInput)).rejects.toMatchObject({ code: '23503' })
  })

  it('validated the key on salary_line_items', async () => {
    const { rows } = await getPool().query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'public.salary_line_items'::regclass AND conname = 'salary_line_items_source_pay_input_fkey'`,
    )
    expect(rows[0]?.convalidated).toBe(true)
  })
})
