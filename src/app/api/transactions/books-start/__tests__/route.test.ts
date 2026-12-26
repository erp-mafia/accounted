/**
 * /api/transactions/books-start: the Inkorg's start step. The rules are
 * tested in lib/transactions/__tests__/books-start-rows.test.ts and
 * books-start-date.test.ts; here the door: auth, the role gate, the body,
 * the refusal while the company has books here, the answer and the company
 * it reads and writes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createRowsMockSupabase, parseJsonResponse, withImportedEntries, type TableMockResolver } from '@/tests/helpers'

const COMPANY = 'company-1'
const OTHER = 'company-2'

type Row = Record<string, unknown>
type Mock = ReturnType<typeof createRowsMockSupabase>

let db: Mock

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

// Today is fixed, so "later than today" and "60 days back" do not move with the calendar.
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-12-20',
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
    import_source: 'enable_banking',
    cash_account_id: 'acc-1',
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

let rows: Row[] = []

function seed(open: Row[], { entries = [] }: { entries?: Row[] } = {}) {
  rows = open
  db = createRowsMockSupabase(withImportedEntries({
    user_preferences: [{ user_id: 'user-1', ui_state: {} }],
    journal_entries: entries,
    sie_imports: [],
    open_bank_rows: open.map((r) => ({ ...r })),
    transaction_voucher_links: [],
    invoice_payments: [],
    supplier_invoice_payments: [],
  }))
  db.setTable('transactions', writeTo(open))
  db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 't@t.se' } }, error: null })
}

const history = () => [
  tx('a1', '2026-01-05'),
  tx('a2', '2026-11-30'),
  tx('a3', '2026-12-18'),
  tx('theirs', '2025-06-01', { company_id: OTHER }),
]

const post = (body?: unknown) =>
  POST(createMockRequest('/api/transactions/books-start', { method: 'POST', body }), { params: Promise.resolve({}) })
const get = () => GET(createMockRequest('/api/transactions/books-start'), { params: Promise.resolve({}) })

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
  seed(history())
})

describe('GET /api/transactions/books-start', () => {
  it('returns 401 when unauthenticated', async () => {
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    expect((await get()).status).toBe(401)
  })

  it('answers the step with the active company\'s open bank rows, not another company\'s', async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get())
    expect(status).toBe(200)
    expect(body.data).toEqual({ show: true, count: 3, first_date: '2026-01-05', last_date: '2026-12-18' })
  })

  it('answers no step for a company that has booked here', async () => {
    seed(history(), { entries: [{ id: 'e1', company_id: COMPANY, entry_date: '2026-03-01', status: 'posted', source_type: 'manual' }] })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get())
    expect(status).toBe(200)
    expect(body.data).toEqual({ show: false, count: 0, first_date: null, last_date: null })
  })
})

describe('POST /api/transactions/books-start', () => {
  it('returns 401 when unauthenticated', async () => {
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    expect((await post({ start_date: '2026-12-01' })).status).toBe(401)
    expect(rows.some((r) => r.is_ignored)).toBe(false)
  })

  it('returns 403 for a viewer and writes nothing', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
    expect((await post({ start_date: '2026-12-01' })).status).toBe(403)
    expect(rows.some((r) => r.is_ignored)).toBe(false)
  })

  it('returns 400 without a start date, for one that is no date, and for one after today', async () => {
    for (const body of [{}, { start_date: 'första december' }, { start_date: '2026-02-31' }, { start_date: '2026-12-21' }]) {
      expect((await post(body)).status).toBe(400)
    }
    expect(rows.some((r) => r.is_ignored)).toBe(false)
  })

  it('takes today as the start', async () => {
    const { status, body } = await parseJsonResponse<{ data: { transaction_ids: string[] } }>(await post({ start_date: '2026-12-20' }))
    expect(status).toBe(200)
    expect([...body.data.transaction_ids].sort()).toEqual(['a1', 'a2', 'a3'])
  })

  it('sets aside the active company\'s rows dated before the start and answers their ids', async () => {
    const { status, body } = await parseJsonResponse<{ data: { start_date: string; transaction_ids: string[] } }>(
      await post({ start_date: '2026-12-01' }),
    )
    expect(status).toBe(200)
    expect(body.data.start_date).toBe('2026-12-01')
    expect([...body.data.transaction_ids].sort()).toEqual(['a1', 'a2'])
    expect(rows.filter((r) => r.is_ignored).map((r) => r.id).sort()).toEqual(['a1', 'a2'])
    expect(rows.find((r) => r.id === 'theirs')?.is_ignored).toBe(false)
    // One record of the press, by the signed-in person.
    const records = db.findCalls('audit_log', 'insert')
    expect(records).toHaveLength(1)
    expect(records[0][0]).toMatchObject({
      user_id: 'user-1',
      company_id: COMPANY,
      new_state: { is_ignored: true, bulk_reason: 'books_start', bulk_date: '2026-12-01', row_count: 2 },
    })
  })

  it('returns 409 while the company has a verifikat of its own, and writes nothing', async () => {
    seed(history(), { entries: [{ id: 'e1', company_id: COMPANY, entry_date: '2026-03-01', status: 'posted', source_type: 'bank_transaction' }] })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: { reason: string } } }>(
      await post({ start_date: '2026-12-01' }),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
    expect(rows.some((r) => r.is_ignored)).toBe(false)
  })
})
