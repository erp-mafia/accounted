/**
 * /api/transactions/previous-system (crm#1954): the count behind the
 * attention line on Transaktioner, and the mark that sets the ignore flag on
 * the bank rows the previous system already booked. The selection itself is
 * tested in lib/transactions/__tests__/previous-system-rows.test.ts; here the
 * door: auth, the role gate, the body, the stale cut-off and the answer.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createRowsMockSupabase, parseJsonResponse, withImportedEntries, type TableMockResolver } from '@/tests/helpers'

const COMPANY = 'company-1'
const CUTOFF = '2026-09-30'

type Row = Record<string, unknown>
type Mock = ReturnType<typeof createRowsMockSupabase>

let db: Mock
// The sweep that runs first is covered against a real database (tests/pg/previous-system-sweep.pg.test.ts).
vi.mock('@/lib/reconciliation/unattended-sweep', () => ({
  runUnattendedReconciliationSweep: vi.fn().mockResolvedValue({ accounts: [], applied: 0, errors: 0, skippedBelowThreshold: 0, suggested: 0, unmatched: 0, matchedTransactionIds: [], failedAccounts: 0 }),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(db.supabase),
  // audit_log takes the record of a press from the service role only.
  createServiceClient: () => db.supabase,
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/require-write')>()),
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

import { GET, POST } from '../route'

function tx(id: string, date: string, extra: Row = {}): Row {
  return {
    id,
    company_id: COMPANY,
    date,
    amount: -100,
    currency: 'SEK',
    is_business: null,
    is_ignored: false,
    journal_entry_id: null,
    invoice_id: null,
    supplier_invoice_id: null,
    document_id: null,
    receipt_id: null,
    potential_journal_entry_id: null,
    ...extra,
  }
}

/** The update on transactions: applies the chain's filters, writes the rows and answers them. */
function writeTo(rows: Row[]): TableMockResolver {
  return (chain) => {
    let out = rows
    for (const { method, args } of chain) {
      const [column, value] = args as [string, unknown]
      if (method === 'eq') out = out.filter((r) => r[column] === value)
      else if (method === 'in') out = out.filter((r) => (value as unknown[]).includes(r[column]))
      else if (method === 'is') out = out.filter((r) => (r[column] ?? null) === value)
      else if (method === 'lte') out = out.filter((r) => String(r[column]) <= String(value))
    }
    const update = chain.find((c) => c.method === 'update')
    if (!update) return { data: out, error: null }
    for (const r of out) Object.assign(r, update.args[0] as Row)
    return { data: out.map((r) => ({ ...r })), error: null }
  }
}

/**
 * A migrated company: the imported books end on CUTOFF and hold each row up to
 * it on a verifikat of its own (what explains a row is tested in
 * lib/transactions). `open` is what public.open_bank_rows holds; a booked or
 * ignored row is simply not in it.
 */
function seed(
  open: Row[],
  {
    imported = true,
    importRow = {},
    cashAccounts = [],
  }: { imported?: boolean; importRow?: Row; cashAccounts?: Row[] } = {},
) {
  const own = open.filter((r) => String(r.date) <= CUTOFF)
  db = createRowsMockSupabase(withImportedEntries({
    sie_imports: imported ? [{ id: 'import-1', company_id: COMPANY, status: 'completed', ...importRow }] : [],
    journal_entries: [
      { id: 'e-1', company_id: COMPANY, entry_date: CUTOFF, status: 'posted', source_type: 'import', description: 'Bankavgift' },
      ...own.map((r) => ({ id: `own-${r.id}`, company_id: COMPANY, entry_date: r.date, status: 'posted', source_type: 'import', description: 'Inköp' })),
    ],
    cash_accounts: cashAccounts,
    open_bank_rows: open.map((r) => ({ ...r })),
    unbooked_bank_rows: open,
  }))
  db.setTable('transactions', writeTo(open))
  db.setTable('rpc:get_unexplained_bank_legs_json', (chain) => {
    const account = (chain[0].args[0] as { p_account_number: string | null }).p_account_number
    const ledger = (r: Row) => cashAccounts.find((a) => a.id === r.cash_account_id)?.ledger_account ?? '1930'
    return {
      data: own.filter((r) => !account || ledger(r) === account).map((r) => ({
        journal_entry_id: `own-${r.id}`, entry_date: r.date, status: 'posted', source_type: 'import',
        account_number: ledger(r), debit_amount: 0, credit_amount: 100,
      })),
      error: null,
    }
  })
  db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 't@t.se' } }, error: null })
}

function twoAccounts(first: string, second: string) {
  return {
    cashAccounts: [
      { id: first, company_id: COMPANY, ledger_account: '1930' },
      { id: second, company_id: COMPANY, ledger_account: '1931' },
    ],
  }
}

const post = (body?: unknown) =>
  POST(createMockRequest('/api/transactions/previous-system', { method: 'POST', body }), { params: Promise.resolve({}) })
const get = (query = '') => GET(createMockRequest(`/api/transactions/previous-system${query}`), { params: Promise.resolve({}) })

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
  seed([])
})

describe('GET /api/transactions/previous-system', () => {
  it('returns 401 when unauthenticated', async () => {
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    const response = await get()
    expect(response.status).toBe(401)
  })

  it('answers no cut-off and no rows for a company without a completed SIE import', async () => {
    seed([tx('a1', '2026-06-01')], { imported: false })

    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get())
    expect(status).toBe(200)
    expect(body.data).toEqual({ cutoff: null, count: 0, transaction_ids: [], first_date: null, last_date: null, sums: [], accounts: [] })
    expect(db.tables()).not.toContain('open_bank_rows')
  })

  it('counts the open rows on or before the cut-off, not the later ones or the linked ones', async () => {
    seed([
      tx('a1', '2026-05-04'),
      tx('a2', CUTOFF),
      tx('b-after', '2026-10-01'),
      tx('b-invoice', '2026-06-06', { invoice_id: 'inv-1' }),
    ])

    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get())
    expect(status).toBe(200)
    expect(body.data).toEqual({ cutoff: CUTOFF, count: 2, transaction_ids: ['a1', 'a2'], first_date: '2026-05-04', last_date: CUTOFF, sums: [{ currency: 'SEK', amount_out: 200, amount_in: 0 }], accounts: [{ cash_account_id: null, count: 2 }] })
  })

  it('counts only the chosen bank account, and every account for an id that is not a uuid', async () => {
    const first = '11111111-1111-4111-8111-111111111111'
    const second = '22222222-2222-4222-8222-222222222222'
    seed([
      tx('f1', '2026-05-04', { cash_account_id: first }),
      tx('s1', '2026-06-04', { cash_account_id: second }),
      tx('s2', CUTOFF, { cash_account_id: second }),
    ], twoAccounts(first, second))

    const scoped = await parseJsonResponse<{ data: unknown }>(await get(`?cash_account_id=${first}`))
    expect(scoped.status).toBe(200)
    expect(scoped.body.data).toEqual({ cutoff: CUTOFF, count: 1, transaction_ids: ['f1'], first_date: '2026-05-04', last_date: '2026-05-04', sums: [{ currency: 'SEK', amount_out: 100, amount_in: 0 }], accounts: [{ cash_account_id: first, count: 1 }] })

    const fallback = await parseJsonResponse<{ data: { count: number } }>(await get('?cash_account_id=not-a-uuid'))
    expect(fallback.status).toBe(200)
    expect(fallback.body.data.count).toBe(3)
  })
})

describe('POST /api/transactions/previous-system', () => {
  it('returns 401 when unauthenticated', async () => {
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    const response = await post({ cutoff: CUTOFF })
    expect(response.status).toBe(401)
  })

  it('returns 403 for a viewer and reads nothing', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const response = await post({ cutoff: CUTOFF })
    expect(response.status).toBe(403)
    expect(db.tables()).not.toContain('open_bank_rows')
  })

  it.each([
    ['no body', undefined],
    ['no cut-off', {}],
    ['a cut-off that is not a date', { cutoff: '30 september' }],
  ])('returns 400 for %s and writes nothing', async (_label, body) => {
    seed([tx('a1', '2026-05-04')])
    const response = await post(body)
    expect(response.status).toBe(400)
    expect(db.findCalls('transactions', 'update')).toEqual([])
  })

  it('returns 409 and writes nothing when the imported books now end another day', async () => {
    const rows = [tx('a1', '2026-05-04')]
    seed(rows)

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(
      await post({ cutoff: '2026-08-31' }),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
    expect(body.error.details).toEqual({ reason: 'cutoff_changed', cutoff: CUTOFF })
    expect(db.findCalls('transactions', 'update')).toEqual([])
  })

  it('returns 409 and writes nothing while the bank sweep after the import still runs', async () => {
    const rows = [tx('a1', '2026-05-04')]
    seed(rows, {
      importRow: {
        job_state: 'completed',
        job_kind: 'import',
        imported_at: new Date().toISOString(),
        bank_sweep: { state: 'running', attempt: 1 },
      },
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(
      await post({ cutoff: CUTOFF }),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
    expect(body.error.details).toEqual({ reason: 'relink_pending', cutoff: CUTOFF })
    expect(db.findCalls('transactions', 'update')).toEqual([])
    expect(rows[0].is_ignored).toBe(false)
  })

  it('returns 409 when the SIE import is gone', async () => {
    seed([tx('a1', '2026-05-04')], { imported: false })

    const { status, body } = await parseJsonResponse<{ error: { details: unknown } }>(await post({ cutoff: CUTOFF }))
    expect(status).toBe(409)
    expect(body.error.details).toEqual({ reason: 'no_import', cutoff: null })
  })

  it('refuses a cash_account_id that is not a uuid and marks nothing', async () => {
    const rows = [tx('a1', '2026-05-04')]
    seed(rows)

    const response = await post({ cutoff: CUTOFF, cash_account_id: 'not-a-uuid' })
    expect(response.status).toBe(400)
    expect(rows[0].is_ignored).toBe(false)
  })

  it('marks only the rows of the bank account the page is narrowed to', async () => {
    const first = '11111111-1111-4111-8111-111111111111'
    const second = '22222222-2222-4222-8222-222222222222'
    const rows = [
      tx('f1', '2026-05-04', { cash_account_id: first }),
      tx('s1', '2026-06-04', { cash_account_id: second }),
      tx('s2', CUTOFF, { cash_account_id: second }),
    ]
    seed(rows, twoAccounts(first, second))

    const { status, body } = await parseJsonResponse<{ data: unknown }>(await post({ cutoff: CUTOFF, cash_account_id: first }))
    expect(status).toBe(200)
    expect(body.data).toEqual({ cutoff: CUTOFF, transaction_ids: ['f1'], linked: 0, suggested: 0 })
    expect(rows.map((r) => [r.id, r.is_ignored])).toEqual([
      ['f1', true],
      ['s1', false],
      ['s2', false],
    ])
  })

  it('marks the rows on or before the cut-off with the ignore flag and answers their ids', async () => {
    const rows = [tx('a1', '2026-05-04'), tx('a2', CUTOFF), tx('b-after', '2026-10-01')]
    seed(rows)

    const { status, body } = await parseJsonResponse<{ data: unknown }>(await post({ cutoff: CUTOFF }))
    expect(status).toBe(200)
    expect(body.data).toEqual({ cutoff: CUTOFF, transaction_ids: ['a1', 'a2'], linked: 0, suggested: 0 })
    expect(rows.map((r) => [r.id, r.is_ignored])).toEqual([
      ['a1', true],
      ['a2', true],
      ['b-after', false],
    ])
  })

  it('leaves one record of the press by the signed-in person, and none when nothing was marked', async () => {
    seed([tx('a1', '2026-05-04'), tx('a2', CUTOFF)])
    await post({ cutoff: CUTOFF })
    await post({ cutoff: CUTOFF })

    const records = db.findCalls('audit_log', 'insert')
    expect(records).toHaveLength(1)
    expect(records[0][0]).toMatchObject({
      user_id: 'user-1',
      company_id: COMPANY,
      actor_type: 'user',
      new_state: {
        is_ignored: true,
        bulk_reason: 'previous_system',
        bulk_date: CUTOFF,
        row_count: 2,
        sums: [{ currency: 'SEK', amount_out: 200, amount_in: 0 }],
        transaction_ids: ['a1', 'a2'],
      },
    })
  })
})
