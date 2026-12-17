/**
 * Bank rows the previous system already booked (crm#1954): the cut-off, the
 * selection and the write.
 *
 * The rows are read through a mock that applies the chain's filters, with
 * open_bank_rows seeded as the view holds them (not ignored, not private, no
 * live verifikat), so a test says what a real query would return.
 */
import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, withImportedEntries, type TableMockResolver } from '@/tests/helpers'
import { findPreviousSystemRows, markPreviousSystemRows } from '@/lib/transactions/previous-system-rows'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'

// The sweep that runs first is covered against a real database (tests/pg/previous-system-sweep.pg.test.ts).
vi.mock('@/lib/reconciliation/unattended-sweep', () => ({
  runUnattendedReconciliationSweep: vi.fn().mockResolvedValue({ accounts: [], applied: 0, errors: 0, skippedBelowThreshold: 0, suggested: 0, unmatched: 0, matchedTransactionIds: [], failedAccounts: 0 }),
}))

const COMPANY = 'company-1'
const CUTOFF = '2026-09-30'

type Row = Record<string, unknown>

/** A bank row as public.transactions holds it; `booked` stands for a live anchor of any kind. */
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
    booked: false,
    ...extra,
  }
}

/** What public.open_bank_rows holds of the rows, as a snapshot taken now. */
function openOf(rows: Row[]): Row[] {
  return rows.filter((r) => !r.is_ignored && r.is_business !== false && !r.booked).map((r) => ({ ...r }))
}

/** The update on transactions: applies the chain's filters to the rows, writes them and answers their ids. */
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
    return { data: out.map((r) => ({ id: r.id })), error: null }
  }
}

interface Seed {
  rows?: Row[]
  imported?: boolean
  /** The import's own columns beside its id (job state, imported_at, the bank sweep receipt). */
  importRow?: Row
  /** More sie_imports rows: a mailed SIE file's import beside the migration. */
  moreImports?: Row[]
  entries?: Row[]
  /** The imported verifikat's lines: which ledger accounts the old books booked. */
  lines?: Row[]
  /** The company's cash accounts, by id and ledger account. */
  cashAccounts?: Row[]
  links?: Partial<Record<'transaction_voucher_links' | 'invoice_payments' | 'supplier_invoice_payments', Row[]>>
  /** The view's rows, when a test changes them while the code runs; else a snapshot of `rows`. */
  open?: Row[]
}

function seed({ rows = [], imported = true, importRow = {}, moreImports = [], entries, lines = [], cashAccounts = [], links = {}, open }: Seed) {
  const mock = createRowsMockSupabase(withImportedEntries({
    sie_imports: [...(imported ? [{ id: 'import-1', company_id: COMPANY, status: 'completed', ...importRow }] : []), ...moreImports],
    journal_entries: entries ?? [
      { id: 'e-1', company_id: COMPANY, entry_date: '2026-05-01', status: 'posted', source_type: 'import', description: 'Hyra' },
      { id: 'e-2', company_id: COMPANY, entry_date: CUTOFF, status: 'posted', source_type: 'import', description: 'Bankavgift' },
    ],
    journal_entry_lines: lines,
    cash_accounts: cashAccounts,
    open_bank_rows: open ?? openOf(rows),
    transaction_voucher_links: links.transaction_voucher_links ?? [],
    invoice_payments: links.invoice_payments ?? [],
    supplier_invoice_payments: links.supplier_invoice_payments ?? [],
  }))
  mock.setTable('transactions', writeTo(rows))
  return { ...mock, client: mock.supabase as unknown as SupabaseClient }
}

describe('findPreviousSystemRows', () => {
  it('has no cut-off and reads no bank rows for a company without a completed SIE import', async () => {
    const { client, tables } = seed({ imported: false, rows: [tx('a1', '2026-06-01')] })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toEqual({
      cutoff: null,
      ids: [],
      first_date: null,
      last_date: null,
      accounts: [],
    })
    expect(tables()).not.toContain('open_bank_rows')
  })

  it('takes the cut-off from the newest posted imported verifikat, not from later manual or draft ones', async () => {
    const { client } = seed({
      rows: [tx('a1', '2026-09-30'), tx('a2', '2026-10-10')],
      entries: [
        { id: 'e-1', company_id: COMPANY, entry_date: CUTOFF, status: 'posted', source_type: 'import', description: 'Leverantörsbetalning' },
        { id: 'e-2', company_id: COMPANY, entry_date: '2026-10-20', status: 'posted', source_type: 'manual', description: 'Hyra oktober' },
        { id: 'e-3', company_id: COMPANY, entry_date: '2026-10-25', status: 'draft', source_type: 'import', description: 'Utkast' },
      ],
    })

    const found = await findPreviousSystemRows(client, COMPANY)
    expect(found.cutoff).toBe(CUTOFF)
    expect(found.ids).toEqual(['a1'])
  })

  it('selects the open rows on or before the cut-off that nothing links, and nothing else', async () => {
    const { client } = seed({
      rows: [
        tx('a1', '2026-05-04'),
        tx('a2', '2026-07-31'),
        tx('a3', CUTOFF),
        tx('b-after', '2026-10-01'),
        tx('b-booked', '2026-06-01', { booked: true }),
        tx('b-ignored', '2026-06-02', { is_ignored: true }),
        tx('b-private', '2026-06-03', { is_business: false }),
        tx('b-categorized', '2026-06-04', { is_business: true }),
        tx('b-stale-pointer', '2026-06-05', { journal_entry_id: 'reversed-1' }),
        tx('b-invoice', '2026-06-06', { invoice_id: 'inv-1' }),
        tx('b-supplier-invoice', '2026-06-07', { supplier_invoice_id: 'si-1' }),
        tx('b-underlag', '2026-06-08', { document_id: 'doc-1' }),
        tx('b-receipt', '2026-06-09', { receipt_id: 'rc-1' }),
        tx('b-proposed-match', '2026-06-10', { potential_journal_entry_id: 'e-1' }),
        tx('b-voucher-link', '2026-06-11'),
        tx('b-payment', '2026-06-12'),
        tx('b-other-company', '2026-06-13', { company_id: 'company-2' }),
      ],
      links: {
        transaction_voucher_links: [{ company_id: COMPANY, transaction_id: 'b-voucher-link', role: 'other' }],
        supplier_invoice_payments: [{ company_id: COMPANY, transaction_id: 'b-payment', journal_entry_id: null }],
      },
    })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toEqual({
      cutoff: CUTOFF,
      ids: ['a1', 'a2', 'a3'],
      first_date: '2026-05-04',
      last_date: CUTOFF,
      accounts: [{ cash_account_id: null, count: 3 }],
    })
  })

  it('narrows to one bank account and tells the accounts apart', async () => {
    const { client } = seed({
      rows: [
        tx('n1', '2026-05-04', { cash_account_id: 'acct-northmill' }),
        tx('a1', '2026-06-04', { cash_account_id: 'acct-savings' }),
        tx('a2', '2026-07-04', { cash_account_id: 'acct-savings' }),
      ],
      cashAccounts: [
        { id: 'acct-northmill', company_id: COMPANY, ledger_account: '1931' },
        { id: 'acct-savings', company_id: COMPANY, ledger_account: '1932' },
      ],
      lines: [
        { id: 'l-n', journal_entry_id: 'e-2', account_number: '1931' },
        { id: 'l-a', journal_entry_id: 'e-2', account_number: '1932' },
      ],
    })
    const all = await findPreviousSystemRows(client, COMPANY)
    expect(all.accounts).toEqual([{ cash_account_id: 'acct-savings', count: 2 }, { cash_account_id: 'acct-northmill', count: 1 }])
    const one = await findPreviousSystemRows(client, COMPANY, { cashAccountId: 'acct-northmill' })
    expect(one.ids).toEqual(['n1'])
    expect(one.accounts).toEqual([{ cash_account_id: 'acct-northmill', count: 1 }])
  })

  it('answers an empty selection when every row before the cut-off is booked', async () => {
    const { client } = seed({ rows: [tx('b-booked', '2026-06-01', { booked: true }), tx('b-after', '2026-11-02')] })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toEqual({
      cutoff: CUTOFF,
      ids: [],
      first_date: null,
      last_date: null,
      accounts: [],
    })
  })

  it('fails when a link table cannot be read: the selection would be a guess', async () => {
    const { client, setTable } = seed({ rows: [tx('a1', '2026-06-01')] })
    setTable('invoice_payments', { data: null, error: { message: 'boom', code: '57014' } })

    await expect(findPreviousSystemRows(client, COMPANY)).rejects.toThrow('boom')
  })
})

describe('markPreviousSystemRows', () => {
  it('sets the ignore flag on exactly the selected rows and leaves every other row as it was', async () => {
    const rows = [
      tx('a1', '2026-05-04'),
      tx('a2', CUTOFF),
      tx('b-after', '2026-10-01'),
      tx('b-booked', '2026-06-01', { booked: true }),
      tx('b-invoice', '2026-06-06', { invoice_id: 'inv-1' }),
    ]
    const { client, findCalls } = seed({ rows })

    await expect(markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })).resolves.toEqual({
      ok: true,
      cutoff: CUTOFF,
      transaction_ids: ['a1', 'a2'],
      linked: 0,
      suggested: 0,
    })
    const flags = Object.fromEntries(rows.map((r) => [r.id, r.is_ignored]))
    expect(flags).toEqual({ a1: true, a2: true, 'b-after': false, 'b-booked': false, 'b-invoice': false })
    // The write is the ignore flag alone: no pointer, category or verifikat.
    expect(findCalls('transactions', 'update').map(([payload]) => payload)).toEqual([{ is_ignored: true }])
  })

  it('marks only the chosen bank account\'s rows when the line was narrowed to it', async () => {
    const rows = [
      tx('n1', '2026-05-04', { cash_account_id: 'acct-northmill' }),
      tx('a1', '2026-06-04', { cash_account_id: 'acct-savings' }),
      tx('a2', CUTOFF, { cash_account_id: 'acct-savings' }),
    ]
    const { client } = seed({
      rows,
      cashAccounts: [
        { id: 'acct-northmill', company_id: COMPANY, ledger_account: '1931' },
        { id: 'acct-savings', company_id: COMPANY, ledger_account: '1932' },
      ],
      lines: [
        { id: 'l-n', journal_entry_id: 'e-2', account_number: '1931' },
        { id: 'l-a', journal_entry_id: 'e-2', account_number: '1932' },
      ],
    })

    await expect(markPreviousSystemRows(client, COMPANY, CUTOFF, { cashAccountId: 'acct-savings', userId: 'user-1' })).resolves.toEqual({
      ok: true,
      cutoff: CUTOFF,
      transaction_ids: ['a1', 'a2'],
      linked: 0,
      suggested: 0,
    })
    expect(Object.fromEntries(rows.map((r) => [r.id, r.is_ignored]))).toEqual({ n1: false, a1: true, a2: true })
  })

  it('skips a row categorized between the read and the write', async () => {
    const rows = [tx('a1', '2026-05-04'), tx('a2', '2026-06-01')]
    const { client } = seed({ rows })
    // The view was read before the person booked a2.
    rows[1].is_business = true

    const outcome = await markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })
    expect(outcome).toEqual({ ok: true, cutoff: CUTOFF, transaction_ids: ['a1'], linked: 0, suggested: 0 })
    expect(rows[1].is_ignored).toBe(false)
  })

  it('marks only rows the sweep ran over: a row that arrived meanwhile stays open', async () => {
    const rows = [tx('a1', '2026-05-04'), tx('a2', '2026-06-01')]
    const open = openOf(rows)
    const { client } = seed({ rows, open })
    vi.mocked(runUnattendedReconciliationSweep).mockImplementationOnce(async () => {
      // The sweep links a1; a bank-file import adds a May row meanwhile.
      rows[0].booked = true
      rows.push(tx('late', '2026-05-01'))
      open.splice(0, open.length, ...openOf(rows))
      return { accounts: [], applied: 1, errors: 0, skippedBelowThreshold: 0, suggested: 0, unmatched: 0, matchedTransactionIds: [], failedAccounts: 0 }
    })

    const outcome = await markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })
    expect(outcome).toEqual({ ok: true, cutoff: CUTOFF, transaction_ids: ['a2'], linked: 1, suggested: 0 })
    expect(Object.fromEntries(rows.map((r) => [r.id, r.is_ignored]))).toEqual({ a1: false, a2: true, late: false })
  })

  it('leaves a row open when the matcher found its verifikat but the link was not written', async () => {
    const rows = [tx('a1', '2026-05-04'), tx('a2', '2026-06-01')]
    const { client } = seed({ rows })
    // The matcher paired a1; its write lost (an error or a row that changed), so a1 is still pointer free.
    vi.mocked(runUnattendedReconciliationSweep).mockResolvedValueOnce({
      accounts: [], applied: 0, errors: 1, skippedBelowThreshold: 0, suggested: 0, unmatched: 0,
      matchedTransactionIds: ['a1'], failedAccounts: 0,
    })

    const outcome = await markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })
    expect(outcome).toEqual({ ok: true, cutoff: CUTOFF, transaction_ids: ['a2'], linked: 0, suggested: 0 })
    expect(Object.fromEntries(rows.map((r) => [r.id, r.is_ignored]))).toEqual({ a1: false, a2: true })
  })

  it('marks nothing when an account\'s sweep run failed', async () => {
    const rows = [tx('a1', '2026-05-04')]
    const { client, findCalls } = seed({ rows })
    vi.mocked(runUnattendedReconciliationSweep).mockResolvedValueOnce({
      accounts: [], applied: 0, errors: 1, skippedBelowThreshold: 0, suggested: 0, unmatched: 0,
      matchedTransactionIds: [], failedAccounts: 1,
    })

    await expect(markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })).rejects.toThrow()
    expect(findCalls('transactions', 'update')).toEqual([])
    expect(rows[0].is_ignored).toBe(false)
  })

  it('sweeps verifikat dated up to the matcher\'s date range before the first row', async () => {
    const rows = [tx('a1', '2026-06-02'), tx('a2', '2026-07-01')]
    const { client } = seed({ rows })
    vi.mocked(runUnattendedReconciliationSweep).mockClear()

    await markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })
    expect(vi.mocked(runUnattendedReconciliationSweep).mock.calls[0][3]).toMatchObject({ dateFrom: '2026-05-28', dateTo: CUTOFF })
  })

  it('asks the sweep to leave out the pairs a person has turned down: proposed again, they would hold their rows back every time', async () => {
    const { client } = seed({ rows: [tx('a1', '2026-06-02')] })
    vi.mocked(runUnattendedReconciliationSweep).mockClear()

    await markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })
    expect(vi.mocked(runUnattendedReconciliationSweep).mock.calls[0][3]).toMatchObject({ skipRejectedPairs: true })
  })

  it('writes nothing when the cut-off is not the one the person saw', async () => {
    const rows = [tx('a1', '2026-05-04')]
    const { client, findCalls } = seed({ rows })

    await expect(markPreviousSystemRows(client, COMPANY, '2026-08-31', { userId: 'user-1' })).resolves.toEqual({
      ok: false,
      reason: 'cutoff_changed',
      cutoff: CUTOFF,
    })
    expect(findCalls('transactions', 'update')).toEqual([])
    expect(rows[0].is_ignored).toBe(false)
  })

  it('writes nothing for a company whose SIE import is gone', async () => {
    const rows = [tx('a1', '2026-05-04')]
    const { client, findCalls } = seed({ rows, imported: false })

    await expect(markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })).resolves.toEqual({
      ok: false,
      reason: 'no_import',
      cutoff: null,
    })
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('writes in chunks of 100 ids', async () => {
    const rows = Array.from({ length: 205 }, (_, i) => tx(`a${String(i).padStart(3, '0')}`, '2026-06-01'))
    const { client, findCalls } = seed({ rows })

    const outcome = await markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })
    expect(outcome.ok && outcome.transaction_ids.length).toBe(205)
    expect(findCalls('transactions', 'in').map(([, ids]) => (ids as string[]).length)).toEqual([100, 100, 5])
  })
})

describe('rows on a bank account the imported books never booked', () => {
  const accounts = [
    { id: 'ca-1930', company_id: COMPANY, ledger_account: '1930' },
    { id: 'ca-1931', company_id: COMPANY, ledger_account: '1931' },
    { id: 'ca-1940', company_id: COMPANY, ledger_account: '1940' },
    { id: 'ca-1686', company_id: COMPANY, ledger_account: '1686' },
  ]
  const entries = [
    { id: 'e-0', company_id: COMPANY, entry_date: '2026-03-01', status: 'posted', source_type: 'import', description: 'Sparkonto' },
    { id: 'e-1', company_id: COMPANY, entry_date: '2026-05-01', status: 'posted', source_type: 'import', description: 'Hyra' },
    { id: 'e-2', company_id: COMPANY, entry_date: CUTOFF, status: 'posted', source_type: 'import', description: 'Bankavgift' },
  ]
  // The old books booked 1930 through the cut-off, 1940 only in March, and never 1931 or 1686.
  const lines = [
    { id: 'l-0', journal_entry_id: 'e-0', account_number: '1940' },
    { id: 'l-1', journal_entry_id: 'e-1', account_number: '1930' },
    { id: 'l-2', journal_entry_id: 'e-1', account_number: '5010' },
    { id: 'l-3', journal_entry_id: 'e-2', account_number: '1930' },
    { id: 'l-4', journal_entry_id: 'e-2', account_number: '6570' },
  ]

  it('offers only the rows of an account the old books booked in their time, up to the cut-off', async () => {
    const { client } = seed({
      rows: [
        tx('on-1930', '2026-06-01', { cash_account_id: 'ca-1930' }),
        tx('on-1931', '2026-06-02', { cash_account_id: 'ca-1931' }),
        tx('on-1940', '2026-06-03', { cash_account_id: 'ca-1940' }),
        tx('also-1930', CUTOFF, { cash_account_id: 'ca-1930' }),
      ],
      entries,
      lines,
      cashAccounts: accounts,
    })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toEqual({
      cutoff: CUTOFF,
      ids: ['on-1930', 'also-1930'],
      first_date: '2026-06-01',
      last_date: CUTOFF,
      accounts: [{ cash_account_id: 'ca-1930', count: 2 }],
    })
  })

  it('keeps a Stripe feed row and a row bound to no cash account on the company-wide cut-off', async () => {
    const { client } = seed({
      rows: [
        tx('stripe', '2026-06-01', { cash_account_id: 'ca-1686', import_source: 'stripe' }),
        tx('unbound', '2026-06-02', { cash_account_id: null }),
        tx('on-1931', '2026-06-03', { cash_account_id: 'ca-1931', import_source: 'enable_banking' }),
      ],
      entries,
      lines,
      cashAccounts: accounts,
    })

    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(['stripe', 'unbound'])
  })

  it('passes over an imported voucher dated ahead of its import, as the cut-off does', async () => {
    const { client } = seed({
      rows: [tx('on-1931', '2026-06-02', { cash_account_id: 'ca-1931' })],
      entries: [
        ...entries,
        // Planned in the old system for the end of September, imported in June.
        { id: 'e-ahead', company_id: COMPANY, entry_date: '2026-09-15', created_at: '2026-06-10T08:00:00Z', status: 'posted', source_type: 'import', description: 'Avskrivning' },
      ],
      lines: [...lines, { id: 'l-ahead', journal_entry_id: 'e-ahead', account_number: '1931' }],
      cashAccounts: accounts,
    })

    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual([])
  })

  it('a register\'s mailed SIE files move neither the cut-off nor the accounts the old books booked', async () => {
    // The register mails its days from October (lib/import/sie-mail-proposal.ts):
    // its verifikat book 1930 and 1931, but they are the books kept here.
    const mailed = { id: 'mailed-1', company_id: COMPANY, status: 'completed', job_state: 'completed', job_kind: 'import', mailed_file: true, bank_sweep: { state: 'done' } }
    const { client } = seed({
      rows: [
        tx('on-1930', '2026-06-01', { cash_account_id: 'ca-1930' }),
        tx('october-1930', '2026-10-14', { cash_account_id: 'ca-1930' }),
        tx('on-1931', '2026-06-02', { cash_account_id: 'ca-1931' }),
      ],
      moreImports: [mailed],
      entries: [
        ...entries,
        { id: 'm-1', company_id: COMPANY, entry_date: '2026-10-20', status: 'posted', source_type: 'import', description: 'Dagskassa', import_batch_id: 'mailed-1' },
      ],
      lines: [
        ...lines,
        { id: 'l-m1', journal_entry_id: 'm-1', account_number: '1930' },
        { id: 'l-m2', journal_entry_id: 'm-1', account_number: '1931' },
      ],
      cashAccounts: accounts,
    })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toEqual({
      cutoff: CUTOFF,
      ids: ['on-1930'],
      first_date: '2026-06-01',
      last_date: '2026-06-01',
      accounts: [{ cash_account_id: 'ca-1930', count: 1 }],
    })
  })

  it('has no cut-off when the only import is a mailed file', async () => {
    const { client } = seed({
      imported: false,
      rows: [tx('on-1930', '2026-10-14', { cash_account_id: 'ca-1930' })],
      moreImports: [{ id: 'mailed-1', company_id: COMPANY, status: 'completed', job_state: 'completed', job_kind: 'import', mailed_file: true, bank_sweep: { state: 'done' } }],
      entries: [
        { id: 'm-1', company_id: COMPANY, entry_date: '2026-10-20', status: 'posted', source_type: 'import', description: 'Dagskassa', import_batch_id: 'mailed-1' },
      ],
      lines: [{ id: 'l-m1', journal_entry_id: 'm-1', account_number: '1930' }],
      cashAccounts: accounts,
    })

    expect((await findPreviousSystemRows(client, COMPANY)).cutoff).toBeNull()
  })

  it('marks only the rows it offers', async () => {
    const rows = [
      tx('on-1930', '2026-06-01', { cash_account_id: 'ca-1930' }),
      tx('on-1931', '2026-06-02', { cash_account_id: 'ca-1931' }),
    ]
    const { client } = seed({ rows, entries, lines, cashAccounts: accounts })

    await expect(markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })).resolves.toEqual({
      ok: true,
      cutoff: CUTOFF,
      transaction_ids: ['on-1930'],
      linked: 0,
      suggested: 0,
    })
    expect(rows.map((r) => [r.id, r.is_ignored])).toEqual([['on-1930', true], ['on-1931', false]])
  })

  it('fails when the cash accounts cannot be read: the selection would be a guess', async () => {
    const { client, setTable } = seed({
      rows: [tx('on-1930', '2026-06-01', { cash_account_id: 'ca-1930' })],
      entries,
      lines,
    })
    setTable('cash_accounts', { data: null, error: { message: 'boom', code: '57014' } })

    await expect(findPreviousSystemRows(client, COMPANY)).rejects.toThrow('boom')
  })
})

describe('while the bank sweep after an import has still to run', () => {
  /** An import that just completed, as sie_imports holds it, with the receipt its bank sweep has so far. */
  function justImported(bankSweep: Row | null, importedAt = new Date().toISOString()): Row {
    return { job_state: 'completed', job_kind: 'import', imported_at: importedAt, bank_sweep: bankSweep }
  }

  it('offers no rows while the sweep runs: every row it is about to pair still reads as open', async () => {
    const { client, tables } = seed({
      rows: [tx('a1', '2026-05-04'), tx('a2', CUTOFF)],
      importRow: justImported({ state: 'running', attempt: 1 }),
    })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toEqual({
      cutoff: CUTOFF,
      ids: [],
      first_date: null,
      last_date: null,
      accounts: [],
      relink_pending: true,
    })
    expect(tables()).not.toContain('open_bank_rows')
  })

  it('offers no rows before the sweep has claimed the import', async () => {
    const { client } = seed({ rows: [tx('a1', '2026-05-04')], importRow: justImported(null) })

    const found = await findPreviousSystemRows(client, COMPANY)
    expect(found.ids).toEqual([])
    expect(found.relink_pending).toBe(true)
  })

  it('offers the rows the sweep left once its receipt is done', async () => {
    const { client } = seed({
      rows: [tx('a1', '2026-05-04'), tx('a2', CUTOFF)],
      importRow: justImported({ state: 'done', auto_linked: 3, errors: 0, unmatched: 2 }),
    })

    const found = await findPreviousSystemRows(client, COMPANY)
    expect(found.ids).toEqual(['a1', 'a2'])
    expect(found.relink_pending).toBeUndefined()
  })

  it('stops waiting on an import older than the cron looks back, receipt or not', async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
    const { client } = seed({ rows: [tx('a1', '2026-05-04')], importRow: justImported(null, twoDaysAgo) })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toMatchObject({ ids: ['a1'] })
  })

  it('fails when the imports cannot be read: the selection would be a guess', async () => {
    const { client, setTable, tables } = seed({ rows: [tx('a1', '2026-05-04')], importRow: justImported(null) })
    setTable('sie_imports', (chain) =>
      chain.some((c) => c.method === 'gte') ? { data: null, error: { message: 'boom' } } : { data: [{ id: 'import-1' }], error: null },
    )

    await expect(findPreviousSystemRows(client, COMPANY)).rejects.toThrow(/sie_imports read failed/)
    expect(tables()).not.toContain('open_bank_rows')
  })

  it('refuses the mark and leaves every row open for the sweep to pair', async () => {
    const rows = [tx('a1', '2026-05-04'), tx('a2', CUTOFF)]
    const { client, findCalls } = seed({ rows, importRow: justImported({ state: 'running', attempt: 1 }) })

    await expect(markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })).resolves.toEqual({
      ok: false,
      reason: 'relink_pending',
      cutoff: CUTOFF,
    })
    expect(findCalls('transactions', 'update')).toEqual([])
    expect(rows.map((r) => r.is_ignored)).toEqual([false, false])
  })
})
