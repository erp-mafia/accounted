import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'
import { readMoveReceipt } from '../move-receipt'

const NOW = new Date('2026-12-20T12:00:00Z')
const COMPANY = 'company-1'
const ACCOUNT = '5560000000'

type Row = Record<string, unknown>

/** One imported year, in place unless a test says otherwise. */
const year = (start: string, overrides: Row = {}): Row => ({
  id: `sie-${start}-${String(overrides.base_import_id ?? overrides.job_state ?? '')}`,
  company_id: COMPANY,
  filename: `migration-sie-${start}.se`,
  status: 'completed',
  job_state: 'completed',
  job_kind: 'import',
  mailed_file: false,
  base_import_id: null,
  fiscal_year_start: start,
  fiscal_year_end: `${start.slice(0, 4)}-12-31`,
  transactions_count: 100,
  created_at: '2026-12-15T08:00:00Z',
  program: 'Fortnox',
  ...overrides,
})

const job = (id: string, overrides: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  provider: 'fortnox',
  account_key: ACCOUNT,
  resources: ['customers', 'suppliers', 'salesInvoices', 'supplierInvoices'],
  phase: 'completed',
  state: 'completed',
  fiscal_year_scope: { allSupplierInvoices: true },
  refused_resources: {},
  created_at: '2026-12-15T09:00:00Z',
  ...overrides,
})

const record = (resource: string, sourceId: string, provider = 'fortnox', accountKey = ACCOUNT): Row => ({
  id: `${provider}-${accountKey}-${resource}-${sourceId}`,
  company_id: COMPANY,
  provider,
  account_key: accountKey,
  resource,
  source_id: sourceId,
})

const chunk = (jobId: string, resource: string, sourceId: string, overrides: Row = {}): Row => ({
  id: `${jobId}-${resource}-${sourceId}`,
  company_id: COMPANY,
  job_id: jobId,
  resource,
  source_id: sourceId,
  state: 'done',
  target_id: `target-${sourceId}`,
  ...overrides,
})
const missing = { state: 'needs_attention', target_id: null }
const skipped = (reason: string) => ({ state: 'skipped', target_id: null, 'receipt->>reason': reason, reason })

interface Tables {
  imports?: Row[]
  jobs?: Row[]
  records?: Row[]
  chunks?: Row[]
}

const database = (tables: Tables) =>
  createRowsMockSupabase({
    sie_imports: tables.imports ?? [],
    migration_jobs: tables.jobs ?? [],
    migration_source_records: tables.records ?? [],
    migration_job_chunks: tables.chunks ?? [],
  })

const readFrom = (db: ReturnType<typeof database>, readClosedAt: () => Promise<string | null>) =>
  readMoveReceipt(db.supabase as unknown as SupabaseClient, COMPANY, NOW, readClosedAt)

const read = (tables: Tables, closedAt: string | null = null) => readFrom(database(tables), async () => closedAt)

describe('readMoveReceipt: what came in', () => {
  it('counts the years, their verifikat and the records of one provider', async () => {
    const receipt = await read({
      imports: [year('2024-01-01', { transactions_count: 412 }), year('2025-01-01', { transactions_count: 88 })],
      jobs: [job('j1')],
      records: [record('customers', '1'), record('customers', '2'), record('salesInvoices', '10')],
    })

    expect(receipt).toEqual({
      movedAt: '2026-12-15T09:00:00.000Z',
      sources: [{ id: 'fortnox', years: 2, vouchers: 500, records: { customers: 2, salesInvoices: 1 } }],
      notIn: [],
      left: null,
      href: '/import?mode=migration',
    })
  })

  it('counts a record once however many times its register was fetched', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1'), job('j2', { created_at: '2026-12-16T09:00:00Z' })],
      records: [record('customers', '1')],
      chunks: [chunk('j1', 'customers', '1'), chunk('j2', 'customers', '1')],
    })

    expect(receipt?.sources).toEqual([{ id: 'fortnox', years: 1, vouchers: 100, records: { customers: 1 } }])
  })

  it('counts the suppliers that came with their invoices, though no job fetched the register', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1', { resources: ['supplierInvoices'] })],
      records: [record('supplierInvoices', '10'), record('suppliers', '7')],
    })
    expect(receipt?.sources[0].records).toEqual({ suppliers: 1, supplierInvoices: 1 })
    expect(receipt?.notIn).toEqual([{ kind: 'not_in_move', resources: ['customers', 'salesInvoices'] }])
  })

  it('counts a customer once when the provider gives the one on its invoices no id', async () => {
    const records = [record('customers', '1', 'wint'), record('customers', 'invoice-party:abc', 'wint'), record('salesInvoices', '10', 'wint')]
    const imports = [year('2025-01-01', { program: 'Accounted' })]
    const whole = await read({ imports, jobs: [job('j1', { provider: 'wint' })], records })
    expect(whole?.sources[0].records).toEqual({ customers: 1, salesInvoices: 1 })
    const invoicesOnly = await read({ imports, jobs: [job('j1', { provider: 'wint', resources: ['salesInvoices'] })], records: records.slice(1) })
    expect(invoicesOnly?.sources[0].records).toEqual({ customers: 1, salesInvoices: 1 })
  })

  it('keeps each source apart, and a file from another program as an SIE file', async () => {
    const receipt = await read({
      imports: [
        year('2023-01-01', { filename: 'export.se', program: 'Hogia' }),
        year('2024-01-01'),
        year('2025-01-01', { program: 'Fortnox Bokföring' }),
      ],
      jobs: [job('j1')],
      records: [record('suppliers', '7')],
    })

    expect(receipt?.sources).toEqual([
      { id: 'fortnox', years: 2, vouchers: 200, records: { suppliers: 1 } },
      { id: 'sie', years: 1, vouchers: 100, records: {} },
    ])
  })

  it.each([
    ['WINT, whose fetched years Accounted writes itself', { program: 'Accounted' }, 'wint', 'wint'],
    ["WINT's own export, uploaded by hand", { program: 'WintAccounting', filename: 'bolag 2025.se' }, 'wint', 'wint'],
    ['a fetched file signed with a product name', { program: 'BL Administration' }, 'bjornlunden', 'bjornlunden'],
    ["Accounted's own export from another company", { program: 'Accounted', filename: 'export.se' }, 'fortnox', 'sie'],
  ])('names the source of %s', async (_what, file, provider, expected) => {
    const receipt = await read({ imports: [year('2025-01-01', file)], jobs: [job('j1', { provider })] })
    expect(receipt?.sources.map((source) => source.id)).toEqual([expected])
  })

  it('adds a later top-up to the verifikat, never to the years', async () => {
    const receipt = await read({
      imports: [year('2025-01-01'), year('2025-01-01', { base_import_id: 'sie-2025-01-01-', transactions_count: 4 })],
      jobs: [job('j1')],
    })
    expect(receipt?.sources[0]).toMatchObject({ years: 1, vouchers: 104 })
  })

  it('counts no year for a supplement from another program: the year was already in', async () => {
    const supplement = { base_import_id: 'sie-2025-01-01-', transactions_count: 4, filename: 'komplettering.se', program: 'Annat program' }
    const receipt = await read({ imports: [year('2025-01-01'), year('2025-01-01', supplement)], jobs: [job('j1')] })
    expect(receipt?.sources).toEqual([
      { id: 'fortnox', years: 1, vouchers: 100, records: {} },
      { id: 'sie', years: 0, vouchers: 4, records: {} },
    ])
  })

  it('leaves out a mailed file and an import that is no longer in place', async () => {
    const receipt = await read({
      imports: [
        year('2025-01-01'),
        year('2024-01-01', { mailed_file: true }),
        year('2023-01-01', { job_state: 'undone' }),
        year('2022-01-01', { status: 'undone' }),
      ],
      jobs: [job('j1')],
    })
    expect(receipt?.sources[0]).toMatchObject({ years: 1, vouchers: 100 })
    expect(receipt?.notIn).toEqual([])
  })
})

describe('readMoveReceipt: what did not come in', () => {
  it('counts the records the latest fetch could not read in, not the ones it only noted', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1', { state: 'needs_attention' })],
      chunks: [
        chunk('j1', 'salesInvoices', '1', missing),
        chunk('j1', 'salesInvoices', '2', missing),
        chunk('j1', 'supplierInvoices', '3', { state: 'needs_attention' }),
      ],
    })
    expect(receipt?.notIn).toEqual([{ kind: 'missing', resource: 'salesInvoices', count: 2 }])
    expect(receipt?.left).toEqual({ kind: 'review', count: 3 })
  })

  it('does not call a record missing that an earlier fetch brought, or that only an earlier fetch missed', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1'), job('j2', { created_at: '2026-12-16T09:00:00Z' })],
      records: [record('salesInvoices', '1'), record('salesInvoices', '3')],
      chunks: [
        chunk('j1', 'salesInvoices', '3', missing),
        chunk('j1', 'customers', '9', missing),
        chunk('j2', 'salesInvoices', '1', missing),
        chunk('j2', 'salesInvoices', '2', missing),
      ],
    })
    expect(receipt?.notIn).toEqual([{ kind: 'missing', resource: 'salesInvoices', count: 1 }])
  })

  it('does not call a customer missing or left out that its invoice brought in', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1')],
      records: [record('customers', '1'), record('customers', '3')],
      chunks: [
        chunk('j1', 'customers', '1', skipped('inactive')),
        chunk('j1', 'customers', '2', skipped('inactive')),
        chunk('j1', 'customers', '3', missing),
        chunk('j1', 'customers', '4', missing),
      ],
    })
    expect(receipt?.sources[0].records).toEqual({ customers: 2 })
    expect(receipt?.notIn).toEqual([
      { kind: 'missing', resource: 'customers', count: 1 },
      { kind: 'skipped', resource: 'customers', reason: 'inactive', count: 1 },
    ])
  })

  it('does not call an invoice left out that an earlier fetch brought, but one with the same id in another account is another', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1', { account_key: '5561111111' }), job('j2', { created_at: '2026-12-16T09:00:00Z' })],
      records: [record('salesInvoices', '1'), record('salesInvoices', '2', 'fortnox', '5561111111')],
      chunks: [
        chunk('j2', 'salesInvoices', '1', skipped('outsideFiscalYears')),
        chunk('j2', 'salesInvoices', '2', skipped('outsideFiscalYears')),
      ],
    })
    expect(receipt?.notIn).toEqual([{ kind: 'skipped', resource: 'salesInvoices', reason: 'outsideFiscalYears', count: 1 }])
  })

  it('names a register the provider refused, and counts nothing else for it', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1', { refused_resources: { suppliers: 'permission' } })],
    })
    expect(receipt?.notIn).toEqual([{ kind: 'refused', provider: 'fortnox', resource: 'suppliers' }])
  })

  it('forgets a refusal once a later fetch got the register', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [
        job('j1', { refused_resources: { suppliers: 'permission' } }),
        job('j2', { resources: ['suppliers'], created_at: '2026-12-16T09:00:00Z' }),
      ],
    })
    expect(receipt?.notIn).toEqual([])
  })

  it('names no refusal of a register an earlier fetch got, and reads what is missing from that one', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1'), job('j2', { refused_resources: { customers: 'permission' }, created_at: '2026-12-16T09:00:00Z' })],
      records: [record('customers', '1')],
      chunks: [chunk('j1', 'customers', '2', missing)],
    })
    expect(receipt?.notIn).toEqual([{ kind: 'missing', resource: 'customers', count: 1 }])
  })

  it('counts what was left out on purpose, by reason', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1')],
      chunks: [
        chunk('j1', 'customers', '1', skipped('inactive')),
        chunk('j1', 'customers', '2', skipped('inactive')),
        chunk('j1', 'supplierInvoices', '3', skipped('cancelled')),
        chunk('j1', 'salesInvoices', '4', skipped('outsideFiscalYears')),
        chunk('j1', 'supplierInvoices', '5', skipped('zeroTotal')),
        chunk('j1', 'supplierInvoices', '6', skipped('creditNoteInOldShape')),
      ],
    })
    expect(receipt?.notIn).toEqual([
      { kind: 'skipped', resource: 'customers', reason: 'inactive', count: 2 },
      { kind: 'skipped', resource: 'salesInvoices', reason: 'outsideFiscalYears', count: 1 },
      { kind: 'skipped', resource: 'supplierInvoices', reason: 'cancelled', count: 1 },
      { kind: 'skipped', resource: 'supplierInvoices', reason: 'zeroTotal', count: 1 },
    ])
  })

  it('says that paid supplier invoices stay in Fortnox, unless they were asked for', async () => {
    const imports = [year('2025-01-01')]
    const unpaidOnly = await read({ imports, jobs: [job('j1', { fiscal_year_scope: null })] })
    expect(unpaidOnly?.notIn).toEqual([{ kind: 'paid_supplier_invoices' }])
    const askedForBefore = [job('j1'), job('j2', { fiscal_year_scope: null, created_at: '2026-12-16T09:00:00Z' })]
    expect((await read({ imports, jobs: askedForBefore }))?.notIn).toEqual([])
    const other = await read({ imports, jobs: [job('j1', { provider: 'briox', fiscal_year_scope: null })] })
    expect(other?.notIn).toEqual([])
  })

  it('names the years whose import failed or stopped, unless another import brought them', async () => {
    const receipt = await read({
      imports: [
        year('2025-01-01'),
        year('2025-01-01', { status: 'failed', job_state: 'failed' }),
        year('2024-01-01', { status: 'pending', job_state: 'paused', next_attempt_at: 'infinity' }),
        year('2021-01-01', { status: 'completed', job_state: 'paused', next_attempt_at: 'infinity' }),
        year('2023-01-01', { status: 'failed', job_state: null }),
        year('2022-01-01', { status: 'undone', job_state: 'undone' }),
      ],
      jobs: [job('j1')],
    })
    expect(receipt?.notIn).toEqual([
      { kind: 'years', years: [{ start: '2023-01-01', end: '2023-12-31' }, { start: '2024-01-01', end: '2024-12-31' }] },
    ])
  })

  it('says which registers a move by SIE file alone does not hold, and leads to its history', async () => {
    const receipt = await read({ imports: [year('2025-01-01', { filename: 'export.se', program: 'Hogia' })] })
    expect(receipt?.notIn).toEqual([
      { kind: 'not_in_move', resources: ['customers', 'suppliers', 'salesInvoices', 'supplierInvoices'] },
    ])
    expect(receipt?.href).toBe('/import?history=sie')
  })
})

describe('readMoveReceipt: what is left, and when there is a receipt', () => {
  it('says that a move stopped part-way, and does not judge what it had not reached', async () => {
    const receipt = await read({
      imports: [year('2025-01-01')],
      jobs: [job('j1', { state: 'needs_attention', phase: 'import' })],
      chunks: [chunk('j1', 'customers', '1', missing)],
    })
    expect(receipt?.left).toEqual({ kind: 'stopped', provider: 'fortnox' })
    expect(receipt?.notIn).toEqual([])
  })

  it.each(['queued', 'running', 'retry_wait'])('shows nothing while the registers are being fetched (%s)', async (state) => {
    expect(await read({ imports: [year('2025-01-01')], jobs: [job('j1', { state, phase: 'import' })] })).toBeNull()
  })

  it('shows nothing while a year is being imported, but a nightly top-up hides nothing', async () => {
    const running = year('2024-01-01', { status: 'pending', job_state: 'running' })
    expect(await read({ imports: [year('2025-01-01'), running], jobs: [job('j1')] })).toBeNull()
    const triedAgain = { ...running, job_state: 'paused', next_attempt_at: '2026-12-20T12:04:00Z' }
    expect(await read({ imports: [year('2025-01-01'), triedAgain], jobs: [job('j1')] })).toBeNull()
    const topUp = { ...running, base_import_id: 'sie-2025-01-01-' }
    expect(await read({ imports: [year('2025-01-01'), topUp], jobs: [job('j1')] })).not.toBeNull()
  })

  it('shows nothing when nothing came in', async () => {
    expect(await read({})).toBeNull()
    expect(await read({ jobs: [job('j1', { refused_resources: { customers: 'license' } })] })).toBeNull()
  })

  it('ends 30 days after the move, with two reads and no question about the person', async () => {
    const old = { created_at: '2026-11-01T08:00:00Z' }
    // Last night's top-up of an old move is not a new one.
    const topUp = year('2025-01-01', { base_import_id: 'sie-2025-01-01-' })
    const db = database({ imports: [year('2025-01-01', old), topUp], jobs: [job('j1', old)] })
    const readClosedAt = vi.fn(async () => null)
    expect(await readFrom(db, readClosedAt)).toBeNull()
    expect(readClosedAt).not.toHaveBeenCalled()
    expect(db.tables()).toEqual(['migration_jobs', 'sie_imports'])
  })

  it('stays past 30 days while records wait to be reviewed', async () => {
    const old = { created_at: '2026-11-01T08:00:00Z' }
    const receipt = await read({
      imports: [year('2025-01-01', old)],
      jobs: [job('j1', { ...old, state: 'needs_attention' })],
      chunks: [chunk('j1', 'supplierInvoices', '1', { state: 'needs_attention' })],
    })
    expect(receipt?.left).toEqual({ kind: 'review', count: 1 })
  })

  it('stays closed until something newer is moved', async () => {
    const imports = [year('2025-01-01')]
    const jobs = [job('j1')]
    const closed = (await read({ imports, jobs }))!.movedAt
    expect(await read({ imports, jobs }, closed)).toBeNull()
    const later = [...imports, year('2024-01-01', { created_at: '2026-12-15T09:00:01Z' })]
    expect(await read({ imports: later, jobs }, closed)).not.toBeNull()
  })

  it.each(['migration_jobs', 'sie_imports', 'migration_source_records', 'migration_job_chunks'])(
    'fails when %s cannot be read, and never states a part of the move as none',
    async (table) => {
      const db = database({ imports: [year('2025-01-01')], jobs: [job('j1')] })
      db.setTable(table, { error: { message: 'no answer' } })
      await expect(readFrom(db, async () => null)).rejects.toThrow()
    },
  )
})
