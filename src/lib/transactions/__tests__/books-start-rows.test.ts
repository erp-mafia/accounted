/**
 * The Inkorg's start step: whether it is asked, and the start that sets
 * aside the bank rows from before it.
 *
 * The rows are read through a mock that applies the chain's filters, with
 * open_bank_rows seeded as the view holds them (not ignored, not private, no
 * live verifikat), so a test says what a real query would return.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, withImportedEntries, type TableMockResolver } from '@/tests/helpers'
import { readStartStep, startBooksAt } from '@/lib/transactions/books-start-rows'
import { recordBulkIgnore } from '@/lib/transactions/bulk-ignore-record'

// The record of the press is covered in bulk-ignore-record.test.ts.
vi.mock('@/lib/transactions/bulk-ignore-record', () => ({ recordBulkIgnore: vi.fn().mockResolvedValue(undefined) }))

beforeEach(() => {
  vi.clearAllMocks()
})

const COMPANY = 'company-1'
const OTHER = 'company-2'
const USER = 'user-1'
const TODAY = '2026-12-20'

type Row = Record<string, unknown>

function tx(id: string, date: string, extra: Row = {}): Row {
  return {
    id,
    company_id: COMPANY,
    date,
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

function seed(
  open: Row[],
  {
    entries = [],
    imports = [],
    uiState = {},
    links = [],
  }: { entries?: Row[]; imports?: Row[]; uiState?: Row; links?: Row[] } = {},
) {
  const db = createRowsMockSupabase(withImportedEntries({
    user_preferences: [{ user_id: USER, ui_state: uiState }],
    journal_entries: entries,
    sie_imports: imports,
    open_bank_rows: open.map((r) => ({ ...r })),
    transaction_voucher_links: links,
    invoice_payments: [],
    supplier_invoice_payments: [],
  }))
  db.setTable('transactions', writeTo(open))
  return { db, supabase: db.supabase as unknown as SupabaseClient }
}

const entry = (id: string, source_type: string, extra: Row = {}): Row => ({
  id, company_id: COMPANY, entry_date: '2026-03-01', status: 'posted', source_type, created_at: '2026-03-01T09:00:00Z', ...extra,
})

const history = () => [tx('a1', '2026-01-05'), tx('a2', '2026-06-10'), tx('a3', '2026-12-18')]

describe('readStartStep', () => {
  it('asks a company with nothing booked here and months of bank rows, naming the rows that wait', async () => {
    const { supabase } = seed(history())
    expect(await readStartStep(supabase, COMPANY, { userId: USER, today: TODAY })).toEqual({
      show: true, count: 3, first_date: '2026-01-05', last_date: '2026-12-18',
    })
  })

  it('counts no feed row and no row of another company, and a row without an import source as a bank row', async () => {
    const { supabase } = seed([
      tx('stripe-old', '2025-11-01', { import_source: 'stripe' }),
      tx('feed-old', '2025-11-02', { import_source: 'payment_feed' }),
      tx('stripe-new', '2026-12-19', { import_source: 'stripe' }),
      tx('other', '2025-10-01', { company_id: OTHER }),
      tx('typed-in', '2026-03-03', { import_source: null }),
      ...history(),
    ])
    expect(await readStartStep(supabase, COMPANY, { userId: USER, today: TODAY })).toEqual({
      show: true, count: 4, first_date: '2026-01-05', last_date: '2026-12-18',
    })
  })

  it('does not ask when the open rows reach back 60 days or less', async () => {
    const { supabase } = seed([tx('a1', '2026-10-21'), tx('a2', '2026-12-18')])
    expect(await readStartStep(supabase, COMPANY, { userId: USER, today: TODAY })).toEqual({ show: false, count: 0, first_date: null, last_date: null })
  })

  it('does not ask a company with a verifikat of its own, posted or reversed, nor one a mailed SIE file brought', async () => {
    for (const own of [
      entry('e1', 'bank_transaction'),
      entry('e2', 'manual', { status: 'reversed' }),
      entry('e3', 'import', { import_batch_id: 'mailed-1' }),
    ]) {
      const { supabase } = seed(history(), { entries: [own], imports: [{ id: 'mailed-1', company_id: COMPANY, status: 'completed', job_state: null, mailed_file: true }] })
      expect((await readStartStep(supabase, COMPANY, { userId: USER, today: TODAY })).show).toBe(false)
    }
  })

  it('still asks when the only verifikat are an opening balance, a draft or another company\'s', async () => {
    const { supabase } = seed(history(), {
      entries: [
        entry('ib', 'opening_balance'),
        entry('draft', 'manual', { status: 'draft' }),
        entry('theirs', 'manual', { company_id: OTHER }),
      ],
    })
    expect((await readStartStep(supabase, COMPANY, { userId: USER, today: TODAY })).show).toBe(true)
  })

  it('does not ask once the previous system\'s books are imported, or once this person answered for this company', async () => {
    const imported = seed(history(), {
      imports: [{ id: 'imp-1', company_id: COMPANY, status: 'completed', job_state: null }],
      entries: [entry('i1', 'import', { import_batch_id: 'imp-1' })],
    })
    expect((await readStartStep(imported.supabase, COMPANY, { userId: USER, today: TODAY })).show).toBe(false)

    const answered = seed(history(), { uiState: { inkorg_start_answered: { [COMPANY]: '2026-12-19T10:00:00.000Z' } } })
    expect((await readStartStep(answered.supabase, COMPANY, { userId: USER, today: TODAY })).show).toBe(false)

    const elsewhere = seed(history(), { uiState: { inkorg_start_answered: { [OTHER]: '2026-12-19T10:00:00.000Z' } } })
    expect((await readStartStep(elsewhere.supabase, COMPANY, { userId: USER, today: TODAY })).show).toBe(true)
  })
})

describe('startBooksAt', () => {
  it('sets aside the open rows dated before the start that are linked to nothing, and nothing else', async () => {
    const rows = [
      tx('before', '2026-11-30'),
      tx('older', '2026-01-05'),
      tx('on-start', '2026-12-01'),
      tx('after', '2026-12-18'),
      tx('with-document', '2026-06-01', { document_id: 'doc-1' }),
      tx('with-invoice', '2026-06-02', { invoice_id: 'inv-1' }),
      tx('proposed', '2026-06-03', { potential_journal_entry_id: 'je-1' }),
      tx('triaged', '2026-06-04', { is_business: true }),
      tx('voucher-link', '2026-06-05'),
      tx('stripe', '2026-06-06', { import_source: 'stripe' }),
      tx('theirs', '2026-06-07', { company_id: OTHER }),
    ]
    const { db, supabase } = seed(rows, { links: [{ company_id: COMPANY, transaction_id: 'voucher-link' }] })

    const outcome = await startBooksAt(supabase, COMPANY, '2026-12-01', USER)

    expect(outcome.ok && [...outcome.transaction_ids].sort()).toEqual(['before', 'older'])
    const ignored = rows.filter((r) => r.is_ignored).map((r) => r.id)
    expect(ignored.sort()).toEqual(['before', 'older'])
    // The write names the company and repeats the selection on the rows' own columns.
    const write = db.calls.filter((c) => c.table === 'transactions')
    expect(write).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'eq', args: ['company_id', COMPANY] }),
      expect.objectContaining({ method: 'lte', args: ['date', '2026-11-30'] }),
      expect.objectContaining({ method: 'is', args: ['journal_entry_id', null] }),
      expect.objectContaining({ method: 'eq', args: ['is_ignored', false] }),
    ]))
    // One record of the press, by the person, over the rows written.
    expect(vi.mocked(recordBulkIgnore).mock.calls).toEqual([[
      COMPANY,
      { userId: USER, reason: 'books_start', date: '2026-12-01' },
      true,
      [expect.objectContaining({ id: 'before' }), expect.objectContaining({ id: 'older' })],
    ]])
  })

  it('refuses while the company has a verifikat of its own or the previous system\'s books, and writes nothing', async () => {
    const own = seed(history(), { entries: [entry('e1', 'supplier_invoice_registered')] })
    expect(await startBooksAt(own.supabase, COMPANY, '2026-12-01', USER)).toEqual({ ok: false, reason: 'own_verifikat' })
    expect(own.db.calls.some((c) => c.table === 'transactions')).toBe(false)

    const imported = seed(history(), {
      imports: [{ id: 'imp-1', company_id: COMPANY, status: 'completed', job_state: null }],
      entries: [entry('i1', 'import', { import_batch_id: 'imp-1' })],
    })
    expect(await startBooksAt(imported.supabase, COMPANY, '2026-12-01', USER)).toEqual({ ok: false, reason: 'previous_system' })
    expect(imported.db.calls.some((c) => c.table === 'transactions')).toBe(false)
    expect(recordBulkIgnore).not.toHaveBeenCalled()
  })

  it('answers no rows when none is dated before the start', async () => {
    const { supabase } = seed([tx('after', '2026-12-18')])
    expect(await startBooksAt(supabase, COMPANY, '2026-12-01', USER)).toEqual({ ok: true, start_date: '2026-12-01', transaction_ids: [] })
  })
})
