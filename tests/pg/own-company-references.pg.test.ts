import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, withUserContext } from './setup'
import { seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261211062140_invoices_own_company_customer_key,
// 20261211062150_supplier_invoices_accruals_assets_own_company_keys and
// 20261211062200_validate_own_company_keys: a row names records of its own
// company, and what is removed takes the same rows along as before. The salary
// rows have a file of their own (salary-rows-own-company.pg.test.ts).

/** A company with its owner and one of each record the keys below point at. */
interface Company {
  userId: string
  companyId: string
  fiscalPeriodId: string
  customerId: string
  supplierId: string
  accrualScheduleId: string
  assetId: string
}

type Row = Record<string, unknown>

/** One row of each table, every key its own company's. */
const ROW: Record<string, (own: Company) => Row> = {
  invoices: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    customer_id: own.customerId,
    invoice_date: '2026-11-02',
    due_date: '2026-12-02',
    status: 'draft',
  }),
  supplier_invoices: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    supplier_id: own.supplierId,
    arrival_number: 1,
    invoice_date: '2026-11-02',
    due_date: '2026-12-02',
  }),
  accrual_schedule_installments: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    schedule_id: own.accrualScheduleId,
    period_month: '2026-11-01',
    amount: 100,
  }),
  depreciation_schedules: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    asset_id: own.assetId,
    fiscal_period_id: own.fiscalPeriodId,
    planned_depreciation: 100,
  }),
}

/** Each key: what it points at, what becomes of the row when that is removed, and the record as one company holds it. */
const KEYS: Array<[table: string, column: string, parent: string, onDelete: string, named: (own: Company) => string]> = [
  ['invoices', 'customer_id', 'customers', 'SET NULL (customer_id)', (own) => own.customerId],
  ['supplier_invoices', 'supplier_id', 'suppliers', 'RESTRICT', (own) => own.supplierId],
  ['accrual_schedule_installments', 'schedule_id', 'accrual_schedules', 'CASCADE', (own) => own.accrualScheduleId],
  ['depreciation_schedules', 'asset_id', 'assets', 'CASCADE', (own) => own.assetId],
]

/** Inserts one row and answers its id. */
async function insertRow(client: Pick<PoolClient, 'query'>, table: string, row: Row): Promise<string> {
  const columns = Object.keys(row)
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO public.${table} (${columns.join(', ')})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
     RETURNING id`,
    Object.values(row),
  )
  return rows[0].id
}

async function seed(): Promise<Company> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  await setActiveCompany(userId, companyId)
  const own = { company_id: companyId, user_id: userId }
  return {
    userId,
    companyId,
    fiscalPeriodId,
    customerId: await insertRow(getPool(), 'customers', { ...own, name: 'Kunden AB' }),
    supplierId: await insertRow(getPool(), 'suppliers', { ...own, name: 'Leverantören AB' }),
    accrualScheduleId: await insertRow(getPool(), 'accrual_schedules', {
      ...own,
      direction: 'expense',
      source_kind: 'manual',
      balance_account: '1710',
      target_account: '5010',
      total_amount: 1200,
      period_start: '2026-01-01',
      period_end: '2026-12-31',
      months: 12,
      posting_floor_date: '2026-01-01',
      description: 'Lokalhyra',
    }),
    assetId: await insertRow(getPool(), 'assets', {
      ...own,
      name: 'Svarv',
      category: 'equipment',
      acquisition_date: '2026-01-01',
      acquisition_cost: 60000,
      useful_life_months: 60,
      bas_asset_account: '1220',
      bas_accumulated_account: '1229',
      bas_expense_account: '7832',
    }),
  }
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

/** The company and the named record of the row with this id: undefined when the row is gone. */
async function keyOf(client: PoolClient, table: string, column: string, id: string): Promise<Row | undefined> {
  const { rows } = await client.query<Row>(`SELECT company_id, ${column} FROM public.${table} WHERE id = $1`, [id])
  return rows[0]
}

let first: Company
let second: Company

beforeAll(async () => {
  first = await seed()
  second = await seed()
})

describe.each(KEYS)("%s.%s names its own company's (pg)", (table, column, parent, onDelete, named) => {
  const refused = { code: '23503', constraint: `${table}_${column}_fkey` }
  /** A row of `own`'s, its column naming what `holder` holds. */
  const rowOf = (own: Company, holder: Company): Row => ({ ...ROW[table](own), [column]: named(holder) })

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
        await client.query(`UPDATE public.${table} SET ${column} = $1 WHERE id = $2`, [named(second), id])
      }),
    ).rejects.toMatchObject(refused)
  })

  it("on the server's own connection", async () => {
    await expect(
      rolledBack((client) => insertRow(client, table, rowOf(first, second))),
    ).rejects.toMatchObject(refused)
  })

  // As the catalog writes it: one key, its ON DELETE, and no NOT VALID at the end.
  it('has one key for it, validated, that holds the company too', async () => {
    const { rows } = await getPool().query<{ name: string; definition: string }>(
      `SELECT fk.conname AS name, pg_get_constraintdef(fk.oid) AS definition
         FROM pg_constraint fk
         JOIN pg_attribute link ON link.attrelid = fk.conrelid AND link.attnum = ANY (fk.conkey)
        WHERE fk.contype = 'f' AND fk.conrelid = $1::regclass AND link.attname = $2`,
      [`public.${table}`, column],
    )
    expect(rows).toEqual([
      {
        name: refused.constraint,
        definition: `FOREIGN KEY (${column}, company_id) REFERENCES ${parent}(id, company_id) ON DELETE ${onDelete}`,
      },
    ])
  })
})

describe('a record and the rows that name it (pg)', () => {
  it('stay in one company', async () => {
    await expect(
      rolledBack(async (client) => {
        await insertRow(client, 'invoices', ROW.invoices(first))
        await client.query(`UPDATE public.customers SET company_id = $1 WHERE id = $2`, [
          second.companyId,
          first.customerId,
        ])
      }),
    ).rejects.toMatchObject({ code: '23503', constraint: 'invoices_customer_id_fkey' })
  })

  it('a customer removed leaves the invoice in its company, without a customer', async () => {
    const left = await rolledBack(async (client) => {
      const id = await insertRow(client, 'invoices', ROW.invoices(first))
      await client.query(`DELETE FROM public.customers WHERE id = $1`, [first.customerId])
      return keyOf(client, 'invoices', 'customer_id', id)
    })
    expect(left).toEqual({ company_id: first.companyId, customer_id: null })
  })

  it('an invoice without a customer is saved as before', async () => {
    await expect(
      withUserContext(first.userId, (client) =>
        insertRow(client, 'invoices', { ...ROW.invoices(first), customer_id: null }),
      ),
    ).resolves.toBeTruthy()
  })

  it('a supplier named on a supplier invoice is not removed', async () => {
    await expect(
      rolledBack(async (client) => {
        await insertRow(client, 'supplier_invoices', ROW.supplier_invoices(first))
        await client.query(`DELETE FROM public.suppliers WHERE id = $1`, [first.supplierId])
      }),
    ).rejects.toMatchObject({ constraint: 'supplier_invoices_supplier_id_fkey' })
  })

  it.each<[what: string, parent: string, table: string, column: string, id: (own: Company) => string]>([
    ['periodisering', 'accrual_schedules', 'accrual_schedule_installments', 'schedule_id', (own) => own.accrualScheduleId],
    ['asset', 'assets', 'depreciation_schedules', 'asset_id', (own) => own.assetId],
  ])('a removed %s takes its rows along', async (_what, parent, table, column, id) => {
    const left = await rolledBack(async (client) => {
      const rowId = await insertRow(client, table, ROW[table](first))
      await client.query(`DELETE FROM public.${parent} WHERE id = $1`, [id(first)])
      return keyOf(client, table, column, rowId)
    })
    expect(left).toBeUndefined()
  })
})
