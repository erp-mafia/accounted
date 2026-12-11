import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, withUserContext } from './setup'
import { insertDraftJournalEntry, seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for the keys of 20261211062140, 20261211062150,
// 20261211063020, 20261211063030 and 20261211063040 (validated in
// 20261211062200 and 20261211063100) and the trigger of 20261211063050: a row
// names records of its own company, and what is removed takes the same rows
// along as before. The salary rows have a file of their own
// (salary-rows-own-company.pg.test.ts).

/** A company with its owner and one of each record the keys below point at. */
interface Company {
  userId: string
  companyId: string
  fiscalPeriodId: string
  customerId: string
  supplierId: string
  accrualScheduleId: string
  assetId: string
  bankConnectionId: string
  documentId: string
  entryId: string
  lineId: string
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
    document_id: own.documentId,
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
  sales_orders: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    customer_id: own.customerId,
  }),
  recurring_invoice_schedules: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    customer_id: own.customerId,
    name: 'Serviceavtal',
    day_of_month: 1,
    next_run_date: '2026-12-01',
  }),
  self_billing_drafts: (own) => ({
    company_id: own.companyId,
    created_by: own.userId,
    supplier_id: own.supplierId,
    payload: {},
    invoice_date: '2026-11-02',
    due_date: '2026-12-02',
    currency: 'SEK',
    subtotal: 100,
    vat_amount: 25,
    total: 125,
    self_billing_agreement_ref: 'Avtal 1',
  }),
  deadlines: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    customer_id: own.customerId,
    source_document_id: own.documentId,
    title: 'Ring kunden',
    due_date: '2026-12-01',
    deadline_type: 'other',
  }),
  cash_accounts: (own) => ({
    company_id: own.companyId,
    ledger_account: '1935',
    currency: 'SEK',
    source: 'manual',
    bank_connection_id: own.bankConnectionId,
  }),
  invoice_inbox_items: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    document_id: own.documentId,
  }),
  expense_claims: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    document_id: own.documentId,
    claimant_name: 'Anna',
    description: 'Taxi',
    expense_date: '2026-11-03',
    amount_sek: 100,
    expense_account: '5800',
  }),
  document_attachments: (own) => ({
    company_id: own.companyId,
    user_id: own.userId,
    storage_path: `documents/${own.companyId}/${own.userId}/kvitto.pdf`,
    file_name: 'kvitto.pdf',
    file_size_bytes: 1,
    mime_type: 'application/pdf',
    sha256_hash: 'a'.repeat(64),
  }),
}

/** Each key: what it points at, what becomes of the row when that is removed, and the record as one company holds it. */
const KEYS: Array<[table: string, column: string, parent: string, onDelete: string, named: (own: Company) => string]> = [
  ['invoices', 'customer_id', 'customers', 'SET NULL (customer_id)', (own) => own.customerId],
  ['supplier_invoices', 'supplier_id', 'suppliers', 'RESTRICT', (own) => own.supplierId],
  ['accrual_schedule_installments', 'schedule_id', 'accrual_schedules', 'CASCADE', (own) => own.accrualScheduleId],
  ['depreciation_schedules', 'asset_id', 'assets', 'CASCADE', (own) => own.assetId],
  ['sales_orders', 'customer_id', 'customers', 'SET NULL (customer_id)', (own) => own.customerId],
  ['recurring_invoice_schedules', 'customer_id', 'customers', 'RESTRICT', (own) => own.customerId],
  ['self_billing_drafts', 'supplier_id', 'suppliers', 'CASCADE', (own) => own.supplierId],
  ['deadlines', 'customer_id', 'customers', 'SET NULL (customer_id)', (own) => own.customerId],
  ['deadlines', 'source_document_id', 'document_attachments', 'CASCADE', (own) => own.documentId],
  ['cash_accounts', 'bank_connection_id', 'bank_connections', 'SET NULL (bank_connection_id)', (own) => own.bankConnectionId],
  ['invoice_inbox_items', 'document_id', 'document_attachments', 'SET NULL (document_id)', (own) => own.documentId],
  ['supplier_invoices', 'document_id', 'document_attachments', 'SET NULL (document_id)', (own) => own.documentId],
  ['expense_claims', 'document_id', 'document_attachments', 'SET NULL (document_id)', (own) => own.documentId],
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
  const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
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
    bankConnectionId: await insertRow(getPool(), 'bank_connections', { ...own, bank_name: 'Banken', status: 'active' }),
    documentId: await insertRow(getPool(), 'document_attachments', {
      ...own,
      storage_path: `documents/${companyId}/${userId}/faktura.pdf`,
      file_name: 'faktura.pdf',
      file_size_bytes: 1,
      mime_type: 'application/pdf',
      sha256_hash: 'b'.repeat(64),
    }),
    entryId,
    lineId: await insertRow(getPool(), 'journal_entry_lines', {
      journal_entry_id: entryId,
      account_number: '5010',
      debit_amount: 100,
      credit_amount: 0,
      currency: 'SEK',
      sort_order: 0,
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

  type Named = [table: string, column: string]
  it.each<[what: string, parent: string, id: (own: Company) => string, left: Named[], taken: Named[]]>([
    [
      'customer',
      'customers',
      (own) => own.customerId,
      [
        ['invoices', 'customer_id'],
        ['sales_orders', 'customer_id'],
        ['deadlines', 'customer_id'],
      ],
      [],
    ],
    ['supplier', 'suppliers', (own) => own.supplierId, [], [['self_billing_drafts', 'supplier_id']]],
    ['periodisering', 'accrual_schedules', (own) => own.accrualScheduleId, [], [['accrual_schedule_installments', 'schedule_id']]],
    ['asset', 'assets', (own) => own.assetId, [], [['depreciation_schedules', 'asset_id']]],
    ['bank connection', 'bank_connections', (own) => own.bankConnectionId, [['cash_accounts', 'bank_connection_id']], []],
    [
      'document',
      'document_attachments',
      (own) => own.documentId,
      [
        ['invoice_inbox_items', 'document_id'],
        ['supplier_invoices', 'document_id'],
        ['expense_claims', 'document_id'],
      ],
      [['deadlines', 'source_document_id']],
    ],
  ])('a removed %s leaves the rows that only name it in their company, and takes the others along', async (_what, parent, id, left, taken) => {
    const after = await rolledBack(async (client) => {
      const ids = new Map<Named, string>()
      for (const named of [...left, ...taken]) ids.set(named, await insertRow(client, named[0], ROW[named[0]](first)))
      await client.query(`DELETE FROM public.${parent} WHERE id = $1`, [id(first)])
      const rows: Record<string, Row | undefined> = {}
      for (const [[table, column], rowId] of ids) rows[`${table}.${column}`] = await keyOf(client, table, column, rowId)
      return rows
    })
    expect(after).toEqual(
      Object.fromEntries([
        ...left.map(([table, column]) => [`${table}.${column}`, { company_id: first.companyId, [column]: null }]),
        ...taken.map(([table, column]) => [`${table}.${column}`, undefined]),
      ]),
    )
  })

  it.each<[what: string, parent: string, id: (own: Company) => string, table: string, constraint: string]>([
    ['supplier on a supplier invoice', 'suppliers', (own) => own.supplierId, 'supplier_invoices', 'supplier_invoices_supplier_id_fkey'],
    ['customer on a recurring invoice', 'customers', (own) => own.customerId, 'recurring_invoice_schedules', 'recurring_invoice_schedules_customer_id_fkey'],
  ])('a %s is not removed', async (_what, parent, id, table, constraint) => {
    await expect(
      rolledBack(async (client) => {
        await insertRow(client, table, ROW[table](first))
        await client.query(`DELETE FROM public.${parent} WHERE id = $1`, [id(first)])
      }),
    ).rejects.toMatchObject({ constraint })
  })

  it.each<Named>([
    ['invoices', 'customer_id'],
    ['sales_orders', 'customer_id'],
    ['deadlines', 'customer_id'],
    ['cash_accounts', 'bank_connection_id'],
    ['supplier_invoices', 'document_id'],
  ])('a row of %s without its %s is saved as before', async (table, column) => {
    await expect(
      withUserContext(first.userId, (client) => insertRow(client, table, { ...ROW[table](first), [column]: null })),
    ).resolves.toBeTruthy()
  })
})

describe.each<[what: string, column: string, named: (own: Company) => string]>([
  ['verifikat', 'journal_entry_id', (own) => own.entryId],
  ['line of a verifikat', 'journal_entry_line_id', (own) => own.lineId],
])("a document is put on a %s of its own company's (pg)", (_what, column, named) => {
  const refused = { code: '23503' }
  /** A document of `own`'s, put on what `holder` holds. */
  const putOn = (own: Company, holder: Company): Row => ({ ...ROW.document_attachments(own), [column]: named(holder) })

  it("in each company's own session", async () => {
    for (const [own, other] of [
      [first, second],
      [second, first],
    ]) {
      await expect(
        withUserContext(own.userId, (client) => insertRow(client, 'document_attachments', putOn(own, own))),
      ).resolves.toBeTruthy()
      await expect(
        withUserContext(own.userId, (client) => insertRow(client, 'document_attachments', putOn(own, other))),
      ).rejects.toMatchObject(refused)
    }
  })

  it('when it is put there later', async () => {
    const putLater = (holder: Company) =>
      withUserContext(first.userId, async (client) => {
        const id = await insertRow(client, 'document_attachments', ROW.document_attachments(first))
        await client.query(`UPDATE public.document_attachments SET ${column} = $1 WHERE id = $2`, [named(holder), id])
        return keyOf(client, 'document_attachments', column, id)
      })
    expect(await putLater(first)).toEqual({ company_id: first.companyId, [column]: named(first) })
    await expect(putLater(second)).rejects.toMatchObject(refused)
  })

  it("on the server's own connection, and not when the document is moved to another company", async () => {
    await expect(
      rolledBack((client) => insertRow(client, 'document_attachments', putOn(first, second))),
    ).rejects.toMatchObject(refused)
    await expect(
      rolledBack(async (client) => {
        const id = await insertRow(client, 'document_attachments', putOn(first, first))
        await client.query(`UPDATE public.document_attachments SET company_id = $1 WHERE id = $2`, [second.companyId, id])
      }),
    ).rejects.toMatchObject(refused)
  })

  it('leaves any other change to a document that is on one as it was', async () => {
    const changed = await withUserContext(first.userId, async (client) => {
      const id = await insertRow(client, 'document_attachments', putOn(first, first))
      // The whole row, as a client sends it back: what it is on is named, and the same.
      await client.query(`UPDATE public.document_attachments SET doc_type = 'receipt', ${column} = $1, company_id = $2 WHERE id = $3`, [
        named(first),
        first.companyId,
        id,
      ])
      return keyOf(client, 'document_attachments', 'doc_type', id)
    })
    expect(changed).toEqual({ company_id: first.companyId, doc_type: 'receipt' })
  })
})
