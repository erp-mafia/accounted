import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, withUserContext } from './setup'
import { seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261211030500_salary_rows_own_company_keys and
// 20261211030600_validate_salary_rows_own_company_keys: a salary row names an
// employee and a payslip (salary_run_employees) of its own company, a payslip
// a run of its own, and what is removed takes the same rows along as before.

/** A company with its owner, a salary run with one payslip, and an employee who is not on the run. */
interface Company {
  userId: string
  companyId: string
  runId: string
  payslipId: string
  employeeId: string
}

type Row = Record<string, unknown>

/** One row of each salary table, every key its own company's. */
const ROW: Record<string, (own: Company) => Row> = {
  salary_run_employees: (own) => ({
    company_id: own.companyId,
    salary_run_id: own.runId,
    employee_id: own.employeeId,
    employment_degree: 100,
    monthly_salary: 30000,
    salary_type: 'monthly',
  }),
  salary_line_items: (own) => ({
    company_id: own.companyId,
    salary_run_employee_id: own.payslipId,
    item_type: 'bonus',
    description: 'Bonus',
    amount: 1000,
  }),
  salary_absence_days: (own) => ({
    company_id: own.companyId,
    employee_id: own.employeeId,
    salary_run_employee_id: own.payslipId,
    absence_date: '2026-11-02',
    absence_type: 'sick',
    hours: 8,
  }),
  salary_worked_days: (own) => ({
    company_id: own.companyId,
    employee_id: own.employeeId,
    salary_run_employee_id: own.payslipId,
    work_date: '2026-11-03',
    hours: 8,
  }),
  salary_payslip_deliveries: (own) => ({
    company_id: own.companyId,
    salary_run_id: own.runId,
    employee_id: own.employeeId,
    user_id: own.userId,
    email_address: 'anna@test.invalid',
  }),
  salary_payslip_links: (own) => ({
    company_id: own.companyId,
    salary_run_id: own.runId,
    employee_id: own.employeeId,
    user_id: own.userId,
    token_hash: randomUUID(),
    expires_at: '2027-02-25',
  }),
  employee_benefits: (own) => ({
    company_id: own.companyId,
    employee_id: own.employeeId,
    user_id: own.userId,
    benefit_type: 'bike',
    description: 'Förmånscykel',
    monthly_value: 250,
    valid_from: '2026-01-01',
  }),
  employee_opening_balances: (own) => ({
    company_id: own.companyId,
    employee_id: own.employeeId,
    cutover_date: '2026-07-01',
  }),
  employee_vacation_balances: (own) => ({
    company_id: own.companyId,
    employee_id: own.employeeId,
    vacation_year_start: '2026-04-01',
  }),
  mileage_trips: (own) => ({
    company_id: own.companyId,
    employee_id: own.employeeId,
    user_id: own.userId,
    trip_date: '2026-11-04',
    distance_km: 42,
    from_location: 'Kontoret',
    to_location: 'Kunden',
    purpose: 'Kundbesök',
  }),
}

/** What a key column names, as one company holds it. */
const NAMED: Record<string, (own: Company) => string> = {
  employee_id: (own) => own.employeeId,
  salary_run_employee_id: (own) => own.payslipId,
  salary_run_id: (own) => own.runId,
}

const KEYS: Array<[table: string, column: string]> = [
  ['salary_run_employees', 'employee_id'],
  ['salary_run_employees', 'salary_run_id'],
  ['salary_line_items', 'salary_run_employee_id'],
  ['salary_absence_days', 'employee_id'],
  ['salary_absence_days', 'salary_run_employee_id'],
  ['salary_worked_days', 'employee_id'],
  ['salary_worked_days', 'salary_run_employee_id'],
  ['salary_payslip_deliveries', 'employee_id'],
  ['salary_payslip_links', 'employee_id'],
  ['employee_benefits', 'employee_id'],
  ['employee_opening_balances', 'employee_id'],
  ['employee_vacation_balances', 'employee_id'],
  ['mileage_trips', 'employee_id'],
]

async function insertEmployee(companyId: string, userId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', $4, '0000', '2026-01-01')`,
    [id, companyId, userId, `enc-payload-${id}`],
  )
  return id
}

async function seed(): Promise<Company> {
  const { userId, companyId } = await seedCompany()
  await setActiveCompany(userId, companyId)
  const runId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date)
     VALUES ($1, $2, $3, 2026, 11, '2026-11-25')`,
    [runId, companyId, userId],
  )
  const payslipId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_run_employees
       (id, salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
     VALUES ($1, $2, $3, $4, 100, 30000, 'monthly')`,
    [payslipId, runId, await insertEmployee(companyId, userId), companyId],
  )
  return { userId, companyId, runId, payslipId, employeeId: await insertEmployee(companyId, userId) }
}

/** Inserts one row and answers its id. */
async function insertRow(client: PoolClient, table: string, row: Row): Promise<string> {
  const columns = Object.keys(row)
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO public.${table} (${columns.join(', ')})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
     RETURNING id`,
    Object.values(row),
  )
  return rows[0].id
}

/** Runs `fn` on the server's own connection, outside RLS, and rolls it back. */
async function rolledBack<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    return await fn(client)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

let first: Company
let second: Company

beforeAll(async () => {
  first = await seed()
  second = await seed()
})

describe.each(KEYS)("%s.%s names its own company's (pg)", (table, column) => {
  const refused = { code: '23503', constraint: `${table}_${column}_fkey` }
  /** A row of `own`'s, its column naming what `named` holds. */
  const rowOf = (own: Company, named: Company): Row => ({ ...ROW[table](own), [column]: NAMED[column](named) })

  it("in each company's own session", async () => {
    for (const [own, other] of [
      [first, second],
      [second, first],
    ]) {
      await expect(
        withUserContext(own.userId, (client) => insertRow(client, table, rowOf(own, own))),
      ).resolves.toBeTruthy()
      await expect(
        withUserContext(own.userId, (client) => insertRow(client, table, rowOf(own, other))),
      ).rejects.toMatchObject(refused)
    }
  })

  it('when the row is changed', async () => {
    await expect(
      withUserContext(first.userId, async (client) => {
        const id = await insertRow(client, table, rowOf(first, first))
        await client.query(`UPDATE public.${table} SET ${column} = $1 WHERE id = $2`, [NAMED[column](second), id])
      }),
    ).rejects.toMatchObject(refused)
  })

  it("on the server's own connection", async () => {
    await expect(
      rolledBack((client) => insertRow(client, table, rowOf(first, second))),
    ).rejects.toMatchObject(refused)
  })
})

describe('an employee and their salary rows (pg)', () => {
  it('stay in one company', async () => {
    await expect(
      rolledBack(async (client) => {
        await insertRow(client, 'salary_absence_days', ROW.salary_absence_days(first))
        // specification_number is unique within a company: one the other company has not given out.
        await client.query(`UPDATE public.employees SET company_id = $1, specification_number = 99 WHERE id = $2`, [
          second.companyId,
          first.employeeId,
        ])
      }),
    ).rejects.toMatchObject({ code: '23503', constraint: 'salary_absence_days_employee_id_fkey' })
  })

  it('an employee removed takes the days, benefits and balances along, and the trips stay without a name', async () => {
    const taken = [
      'salary_absence_days',
      'salary_worked_days',
      'employee_benefits',
      'employee_opening_balances',
      'employee_vacation_balances',
    ]
    const left = await rolledBack(async (client) => {
      for (const table of [...taken, 'mileage_trips']) await insertRow(client, table, ROW[table](first))
      await client.query(`DELETE FROM public.employees WHERE id = $1`, [first.employeeId])
      const rows = await client.query<{ n: number }>(
        taken.map((table) => `SELECT count(*)::int AS n FROM public.${table} WHERE employee_id = $1`).join(' UNION ALL '),
        [first.employeeId],
      )
      const trips = await client.query<{ company_id: string; employee_id: string | null }>(
        `SELECT company_id, employee_id FROM public.mileage_trips WHERE company_id = $1`,
        [first.companyId],
      )
      return { rows: rows.rows.map((row) => row.n), trips: trips.rows }
    })
    expect(left).toEqual({
      rows: taken.map(() => 0),
      trips: [{ company_id: first.companyId, employee_id: null }],
    })
  })

  it.each(['salary_run_employees', 'salary_payslip_deliveries', 'salary_payslip_links'])(
    'an employee named in %s is not removed',
    async (table) => {
      await expect(
        rolledBack(async (client) => {
          await insertRow(client, table, ROW[table](first))
          await client.query(`DELETE FROM public.employees WHERE id = $1`, [first.employeeId])
        }),
      ).rejects.toMatchObject({ constraint: `${table}_employee_id_fkey` })
    },
  )

  it.each<[what: string, remove: string, id: (own: Company) => string]>([
    ['payslip', `DELETE FROM public.salary_run_employees WHERE id = $1`, (own) => own.payslipId],
    ['run', `DELETE FROM public.salary_runs WHERE id = $1`, (own) => own.runId],
  ])('a %s removed takes the pay lines along, and the registered days stay without a payslip', async (_what, remove, id) => {
    const left = await rolledBack(async (client) => {
      const ids: Record<string, string> = {}
      for (const table of ['salary_line_items', 'salary_absence_days', 'salary_worked_days']) {
        ids[table] = await insertRow(client, table, ROW[table](first))
      }
      await client.query(remove, [id(first)])
      const rows: Record<string, unknown> = {}
      for (const [table, rowId] of Object.entries(ids)) {
        const answer = await client.query(`SELECT company_id, salary_run_employee_id FROM public.${table} WHERE id = $1`, [
          rowId,
        ])
        rows[table] = answer.rows
      }
      return rows
    })
    const day = [{ company_id: first.companyId, salary_run_employee_id: null }]
    expect(left).toEqual({ salary_line_items: [], salary_absence_days: day, salary_worked_days: day })
  })
})

describe('every table that names an employee or a payslip beside a company (pg)', () => {
  it('has one key for it, validated, that holds the company too', async () => {
    const { rows } = await getPool().query<{ link: string; keys: number; with_company: boolean; validated: boolean }>(
      `SELECT child.relname || '.' || link.attname AS link,
              count(fk.oid)::int AS keys,
              coalesce(bool_and(own.attnum = ANY (fk.conkey)), false) AS with_company,
              coalesce(bool_and(fk.convalidated), false) AS validated
         FROM pg_class child
         JOIN pg_attribute own ON own.attrelid = child.oid AND own.attname = 'company_id' AND NOT own.attisdropped
         JOIN pg_attribute link ON link.attrelid = child.oid AND NOT link.attisdropped
          AND (link.attname IN ('employee_id', 'salary_run_employee_id')
               OR (child.relname = 'salary_run_employees' AND link.attname = 'salary_run_id'))
         LEFT JOIN pg_constraint fk ON fk.conrelid = child.oid AND fk.contype = 'f' AND link.attnum = ANY (fk.conkey)
          AND fk.confrelid = CASE link.attname
                               WHEN 'employee_id' THEN 'public.employees'::regclass
                               WHEN 'salary_run_id' THEN 'public.salary_runs'::regclass
                               ELSE 'public.salary_run_employees'::regclass
                             END
        WHERE child.relnamespace = 'public'::regnamespace AND child.relkind = 'r'
        GROUP BY 1
        ORDER BY 1`,
    )
    const links = rows.map((row) => row.link)
    for (const [table, column] of KEYS) expect(links).toContain(`${table}.${column}`)
    expect(rows.filter((row) => row.keys !== 1 || !row.with_company || !row.validated)).toEqual([])
  })
})
