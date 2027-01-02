/**
 * Bank rows the previous system already booked (crm#1954): the cut-off, the
 * selection and the write.
 *
 * The rows are read through a mock that applies the chain's filters, with
 * open_bank_rows seeded as the view holds them (not ignored, not private, no
 * live verifikat), so a test says what a real query would return.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, withImportedEntries, type TableMockResolver } from '@/tests/helpers'
import { findPreviousSystemRows, markPreviousSystemRows } from '@/lib/transactions/previous-system-rows'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'
import { recordBulkIgnore } from '@/lib/transactions/bulk-ignore-record'

// The sweep that runs first is covered against a real database (tests/pg/previous-system-sweep.pg.test.ts).
vi.mock('@/lib/reconciliation/unattended-sweep', () => ({
  runUnattendedReconciliationSweep: vi.fn().mockResolvedValue({ accounts: [], applied: 0, errors: 0, skippedBelowThreshold: 0, suggested: 0, unmatched: 0, matchedTransactionIds: [], failedAccounts: 0 }),
}))

// The record of the press is covered in bulk-ignore-record.test.ts.
vi.mock('@/lib/transactions/bulk-ignore-record', () => ({ recordBulkIgnore: vi.fn().mockResolvedValue(undefined) }))

beforeEach(() => {
  vi.mocked(recordBulkIgnore).mockClear()
})

const COMPANY = 'company-1'
const CUTOFF = '2026-09-30'

type Row = Record<string, unknown>

/** A bank row as public.transactions holds it; `booked` stands for a live anchor of any kind. */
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
    booked: false,
    ...extra,
  }
}

/** What public.open_bank_rows holds of the rows, as a snapshot taken now. */
function openOf(rows: Row[]): Row[] {
  return rows.filter((r) => !r.is_ignored && r.is_business !== false && !r.booked).map((r) => ({ ...r }))
}

/** What public.unbooked_bank_rows holds of them: also the ignored and the private ones. */
function unbookedOf(rows: Row[]): Row[] {
  return rows.filter((r) => !r.booked)
}

/**
 * get_unexplained_bank_legs_json over the test's verifikat: the lines on the
 * account it is asked about (null: 1910 to 1949) in its window, less the
 * verifikat a bank row is linked to. The read itself is covered against a real
 * database (tests/pg/bank-reconciliation-facts.pg.test.ts).
 */
function unexplainedLegs(entries: Row[], lines: Row[], linked: string[]): TableMockResolver {
  return (chain) => {
    const args = chain[0].args[0] as { p_account_number: string | null; p_low: string; p_high: string }
    const data = lines.flatMap((line) => {
      const entry = entries.find((e) => e.id === line.journal_entry_id)
      const account = String(line.account_number)
      const asked = args.p_account_number ? account === args.p_account_number : account >= '1910' && account <= '1949'
      if (!entry || !asked || linked.includes(String(entry.id)) || entry.status !== 'posted') return []
      if (String(entry.entry_date) < args.p_low || String(entry.entry_date) > args.p_high) return []
      return [{ ...entry, ...line, journal_entry_id: entry.id }]
    })
    return { data, error: null }
  }
}

/** The update on transactions: applies the chain's filters to the rows, writes them and answers them. */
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

interface Seed {
  rows?: Row[]
  imported?: boolean
  /** The import's own columns beside its id (job state, imported_at, the bank sweep receipt). */
  importRow?: Row
  /** More sie_imports rows: a mailed SIE file's import beside the migration. */
  moreImports?: Row[]
  entries?: Row[]
  /**
   * The verifikat's lines. Left out, the old books hold each row up to the
   * cut-off on a verifikat of its own: a test of anything else than the
   * evidence says nothing about it.
   */
  lines?: Row[]
  /** The verifikat a bank row is linked to already. */
  linkedEntries?: string[]
  /** The company's cash accounts, by id and ledger account. */
  cashAccounts?: Row[]
  links?: Partial<Record<'transaction_voucher_links' | 'invoice_payments' | 'supplier_invoice_payments', Row[]>>
  /** The view's rows, when a test changes them while the code runs; else a snapshot of `rows`. */
  open?: Row[]
}

function seed({ rows = [], imported = true, importRow = {}, moreImports = [], entries, lines, linkedEntries = [], cashAccounts = [], links = {}, open }: Seed) {
  const own = lines ? [] : rows.filter((r) => String(r.date) <= CUTOFF)
  const books = [
    ...(entries ?? [
      { id: 'e-1', company_id: COMPANY, entry_date: '2026-05-01', status: 'posted', source_type: 'import', description: 'Hyra' },
      { id: 'e-2', company_id: COMPANY, entry_date: CUTOFF, status: 'posted', source_type: 'import', description: 'Bankavgift' },
    ]),
    ...own.map((r) => ({ id: `own-${r.id}`, company_id: COMPANY, entry_date: r.date, status: 'posted', source_type: 'import', description: 'Inköp' })),
  ]
  const booked = lines ?? own.map((r) => ({
    id: `line-${r.id}`,
    journal_entry_id: `own-${r.id}`,
    account_number: cashAccounts.find((a) => a.id === r.cash_account_id)?.ledger_account ?? '1930',
    debit_amount: 0,
    credit_amount: 100,
  }))
  const mock = createRowsMockSupabase(withImportedEntries({
    sie_imports: [...(imported ? [{ id: 'import-1', company_id: COMPANY, status: 'completed', ...importRow }] : []), ...moreImports],
    journal_entries: books,
    journal_entry_lines: booked,
    cash_accounts: cashAccounts,
    open_bank_rows: open ?? openOf(rows),
    unbooked_bank_rows: unbookedOf(rows),
    transaction_voucher_links: links.transaction_voucher_links ?? [],
    invoice_payments: links.invoice_payments ?? [],
    supplier_invoice_payments: links.supplier_invoice_payments ?? [],
  }))
  mock.setTable('transactions', writeTo(rows))
  mock.setTable('rpc:get_unexplained_bank_legs_json', unexplainedLegs(books, booked, linkedEntries))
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
      sums: [],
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
      sums: [{ currency: 'SEK', amount_out: 300, amount_in: 0 }],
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
      sums: [],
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
    // One record of the press, by the person, over the rows written.
    expect(vi.mocked(recordBulkIgnore).mock.calls).toEqual([[
      COMPANY,
      { userId: 'user-1', reason: 'previous_system', date: CUTOFF, cashAccountId: undefined },
      true,
      [expect.objectContaining({ id: 'a1' }), expect.objectContaining({ id: 'a2' })],
    ]])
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

  it('skips a row moved to another bank account between the read and the write', async () => {
    const rows = [
      tx('a1', '2026-06-04', { cash_account_id: 'acct-savings' }),
      tx('a2', CUTOFF, { cash_account_id: 'acct-savings' }),
    ]
    const { client } = seed({ rows, cashAccounts: [{ id: 'acct-savings', company_id: COMPANY, ledger_account: '1932' }] })
    const sweep = await runUnattendedReconciliationSweep(client, COMPANY, 'user-1', {})
    vi.mocked(runUnattendedReconciliationSweep).mockImplementationOnce(async () => {
      rows[1].cash_account_id = 'acct-northmill'
      return sweep
    })

    const outcome = await markPreviousSystemRows(client, COMPANY, CUTOFF, { cashAccountId: 'acct-savings', userId: 'user-1' })
    expect(outcome).toMatchObject({ ok: true, transaction_ids: ['a1'] })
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
    { id: 'e-1', company_id: COMPANY, entry_date: '2026-06-01', status: 'posted', source_type: 'import', description: 'Hyra' },
    { id: 'e-2', company_id: COMPANY, entry_date: CUTOFF, status: 'posted', source_type: 'import', description: 'Bankavgift' },
  ]
  // The old books booked 1930 through the cut-off, 1940 only in March, and never 1931 or 1686.
  const lines = [
    { id: 'l-0', journal_entry_id: 'e-0', account_number: '1940', debit_amount: 0, credit_amount: 100 },
    { id: 'l-1', journal_entry_id: 'e-1', account_number: '1930', debit_amount: 0, credit_amount: 100 },
    { id: 'l-2', journal_entry_id: 'e-1', account_number: '5010', debit_amount: 100, credit_amount: 0 },
    { id: 'l-3', journal_entry_id: 'e-2', account_number: '1930', debit_amount: 0, credit_amount: 100 },
    { id: 'l-4', journal_entry_id: 'e-2', account_number: '6570', debit_amount: 100, credit_amount: 0 },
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
      sums: [{ currency: 'SEK', amount_out: 200, amount_in: 0 }],
      accounts: [{ cash_account_id: 'ca-1930', count: 2 }],
    })
  })

  it('keeps a Stripe feed row on the company-wide cut-off, and reads a row bound to no cash account against every bank account', async () => {
    const { client } = seed({
      rows: [
        tx('stripe', '2026-06-01', { cash_account_id: 'ca-1686', import_source: 'stripe' }),
        tx('unbound', '2026-06-02', { cash_account_id: null }),
        tx('on-1931', '2026-06-03', { cash_account_id: 'ca-1931', import_source: 'enable_banking' }),
        tx('unbound-unexplained', '2026-07-15', { cash_account_id: null }),
      ],
      entries,
      lines,
      cashAccounts: accounts,
    })

    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(['stripe', 'unbound'])
    // A count that has the feed's rows as one row of their feed asks without them.
    const bankOnly = await findPreviousSystemRows(client, COMPANY, { withoutFeedRows: true })
    expect(bankOnly).toMatchObject({ cutoff: CUTOFF, ids: ['unbound'], first_date: '2026-06-02', accounts: [{ cash_account_id: null, count: 1 }] })
  })

  it('passes over an imported voucher dated ahead of its import, as the cut-off does', async () => {
    const { client } = seed({
      rows: [tx('on-1931', '2026-09-14', { cash_account_id: 'ca-1931' })],
      entries: [
        ...entries,
        // Planned in the old system for the end of September, imported in June.
        { id: 'e-ahead', company_id: COMPANY, entry_date: '2026-09-15', created_at: '2026-06-10T08:00:00Z', status: 'posted', source_type: 'import', description: 'Avskrivning' },
      ],
      lines: [...lines, { id: 'l-ahead', journal_entry_id: 'e-ahead', account_number: '1931', debit_amount: 0, credit_amount: 100 }],
      cashAccounts: accounts,
    })

    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual([])
  })

  it('a register\'s mailed SIE files neither move the cut-off nor explain a row', async () => {
    // The register mails its days (lib/import/sie-mail-proposal.ts): its
    // verifikat book 1930 and 1931, but they are the books kept here.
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
        { id: 'm-2', company_id: COMPANY, entry_date: '2026-06-02', status: 'posted', source_type: 'import', description: 'Dagskassa', import_batch_id: 'mailed-1' },
      ],
      lines: [
        ...lines,
        { id: 'l-m1', journal_entry_id: 'm-1', account_number: '1930', debit_amount: 0, credit_amount: 100 },
        { id: 'l-m2', journal_entry_id: 'm-2', account_number: '1931', debit_amount: 0, credit_amount: 100 },
      ],
      cashAccounts: accounts,
    })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toEqual({
      cutoff: CUTOFF,
      ids: ['on-1930'],
      first_date: '2026-06-01',
      last_date: '2026-06-01',
      sums: [{ currency: 'SEK', amount_out: 100, amount_in: 0 }],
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
      lines: [{ id: 'l-m1', journal_entry_id: 'm-1', account_number: '1930', debit_amount: 0, credit_amount: 100 }],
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

describe('what the imported books explain', () => {
  const cashAccounts = [{ id: 'ca-1930', company_id: COMPANY, ledger_account: '1930' }]
  const row = (id: string, date: string, amount: number, extra: Row = {}) => tx(id, date, { amount, cash_account_id: 'ca-1930', ...extra })
  /** Posted verifikat that credit 1930, [id, date, amount], as seed() takes them. */
  function paid(...booked: Array<[string, string, number]>): Pick<Seed, 'entries' | 'lines'> {
    return {
      entries: booked.map(([id, date]) => ({ id, company_id: COMPANY, entry_date: date, status: 'posted', source_type: 'import', description: id })),
      lines: booked.map(([id, , amount]) => ({ id: `l-${id}`, journal_entry_id: id, account_number: '1930', debit_amount: 0, credit_amount: amount })),
    }
  }

  // The daily books stop on 17 April. A payroll program wrote the salaries of
  // May and June into them, so the cut-off is 25 June.
  const payroll = paid(['hotel', '2026-04-17', 1840], ['salary-may', '2026-05-27', 28000], ['salary-june', '2026-06-25', 32000])
  const unbookedRows = () => [
    row('card', '2026-04-21', -2750),
    row('sale', '2026-05-13', 41000),
    row('rent', '2026-06-01', -12500),
    row('fee', '2026-06-22', -149),
    row('lunch', '2026-06-25', -210),
  ]

  it('offers no row the old books never held, however late their newest verifikat is', async () => {
    const rows = unbookedRows()
    const { client, findCalls } = seed({ rows, cashAccounts, ...payroll, linkedEntries: ['hotel', 'salary-may', 'salary-june'] })

    await expect(findPreviousSystemRows(client, COMPANY)).resolves.toMatchObject({ cutoff: '2026-06-25', ids: [], accounts: [] })
    await expect(markPreviousSystemRows(client, COMPANY, '2026-06-25', { userId: 'user-1' })).resolves.toMatchObject({ ok: true, transaction_ids: [] })
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('a verifikat no bank row is linked to yet explains its own payment and no other row', async () => {
    const { client } = seed({ rows: [...unbookedRows(), row('salary', '2026-06-25', -32000)], cashAccounts, ...payroll })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(['salary'])

    // Paid in two transfers: neither is the verifikat's amount, and what they leave open explains nothing.
    const twoTransfers = seed({ rows: [...unbookedRows(), row('pay-1', '2026-06-25', -18000), row('pay-2', '2026-06-25', -14000)], cashAccounts, ...payroll })
    expect((await findPreviousSystemRows(twoTransfers.client, COMPANY)).ids).toEqual([])
  })

  it('offers a payment the old system booked as several verifikat', async () => {
    const { client } = seed({
      rows: [row('three-invoices', '2026-09-29', -2250), row('one-krona-off', '2026-09-29', -2251)],
      cashAccounts,
      ...paid(['a', '2026-09-28', 1000], ['b', '2026-09-28', 750], ['c', '2026-09-28', 500], ['last', CUTOFF, 12]),
    })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(['three-invoices'])
  })

  it('verifikat of different days that happen to add up explain nothing, nor does last week\'s of the same amount', async () => {
    const { client } = seed({
      rows: [row('chance', '2026-09-18', -1500), row('weekly', '2026-09-30', -250)],
      cashAccounts,
      ...paid(['a', '2026-09-16', 700], ['b', '2026-09-17', 800], ['last-week', '2026-09-23', 250], ['last', CUTOFF, 12]),
    })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual([])
  })

  it('a verifikat the person has turned down for the row does not explain it', async () => {
    const { client, setTable } = seed({
      rows: [row('turned-down', '2026-09-28', -640), row('other', CUTOFF, -500)],
      cashAccounts,
      ...paid(['a', '2026-09-28', 640], ['b', CUTOFF, 500]),
    })
    setTable('payment_match_log', { data: [{ transaction_id: 'turned-down', supplier_invoice_id: null, previous_state: { potential_journal_entry_id: 'a' } }] })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(['other'])

    // Turned down as the supplier invoice the verifikat paid.
    setTable('payment_match_log', { data: [{ transaction_id: 'turned-down', supplier_invoice_id: 'si-1', previous_state: null }] })
    setTable('supplier_invoice_payments', { data: [{ supplier_invoice_id: 'si-1', journal_entry_id: 'a' }] })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(['other'])
  })

  it('a verifikat proposed for a row of another amount explains no other row', async () => {
    const { client } = seed({
      rows: [row('with-fee', '2026-09-28', -505, { potential_journal_entry_id: 'a' }), row('exact', '2026-09-28', -500)],
      cashAccounts,
      ...paid(['a', '2026-09-28', 500], ['last', CUTOFF, 12]),
    })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual([])
  })

  it('a row set aside before keeps its verifikat also when a later row is dated on their day', async () => {
    const { client } = seed({
      rows: [row('marked', '2026-09-22', -777, { is_ignored: true }), row('arrived-later', '2026-09-20', -777)],
      cashAccounts,
      ...paid(['a', '2026-09-20', 500], ['b', '2026-09-20', 277], ['last', CUTOFF, 12]),
    })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual([])
  })

  // Two purchases of 100, each booked as 60 + 40. Which row takes which pair must not shift between presses.
  const twoPairs = paid(['a', '2026-09-17', 60], ['b', '2026-09-17', 40], ['c', '2026-09-22', 60], ['d', '2026-09-22', 40], ['last', CUTOFF, 12])
  it.each([
    ['the row set aside first is no longer among the days read', '2026-09-18', '2026-09-27'],
    ['the row marked last lies nearer the other pair', '2026-09-17', '2026-09-26'],
  ])('a second press offers no row on a verifikat an earlier one used: %s', async (_what, first, second) => {
    const rows = [row('before', '2026-09-12', -100, { is_ignored: true }), row('first', first, -100), row('second', second, -100)]
    const press = async () => {
      const { client } = seed({ rows, cashAccounts, ...twoPairs })
      const outcome = await markPreviousSystemRows(client, COMPANY, CUTOFF, { userId: 'user-1' })
      return outcome.ok ? outcome.transaction_ids : outcome.reason
    }
    // Two pairs, and the row set aside may be what one of them books: they never explain both the others.
    const marked = [...(await press()), ...(await press())]
    expect(marked.length).toBeLessThan(2)
  })

  it('a verifikat the cut-off passes over explains nothing: one dated ahead of its import, and the omföringsverifikation', async () => {
    const books = paid(['planned', '2026-09-15', 5000], ['skipped', '2026-09-20', 300], ['last', CUTOFF, 12])
    books.entries![0].created_at = '2026-06-10T08:00:00Z'
    books.entries![1].description = 'Omföringsverifikation: justering för 1 exkluderade verifikationer'
    const { client } = seed({ rows: [row('real', '2026-09-12', -5000), row('small', '2026-09-20', -300)], cashAccounts, ...books })
    expect(await findPreviousSystemRows(client, COMPANY)).toMatchObject({ cutoff: CUTOFF, ids: [] })
  })

  it.each([
    ['open', {}, ['bound']],
    ['set aside before', { is_ignored: true }, []],
  ])('one verifikat explains one row: a row without a cash account yields to one that has, %s', async (_what, extra, offered) => {
    const { client } = seed({
      rows: [row('bound', '2026-09-28', -500, extra), row('unbound', '2026-09-28', -500, { cash_account_id: null })],
      cashAccounts,
      ...paid(['a', '2026-09-28', 500], ['last', CUTOFF, 12]),
    })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(offered)
  })

  it('a row set aside without a cash account keeps the verifikat too', async () => {
    const { client } = seed({
      rows: [row('unbound', '2026-09-28', -500, { cash_account_id: null, is_ignored: true }), row('bound', '2026-09-28', -500)],
      cashAccounts,
      ...paid(['a', '2026-09-28', 500], ['last', CUTOFF, 12]),
    })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual([])
  })

  it('verifikat of several days that also add up do not hide the ones of one day', async () => {
    const { client } = seed({
      rows: [row('three-invoices', '2026-09-20', -1000)],
      cashAccounts,
      ...paid(['x', '2026-09-20', 900], ['y', '2026-09-21', 100], ['a', '2026-09-22', 500], ['b', '2026-09-22', 300], ['c', '2026-09-22', 200], ['last', CUTOFF, 12]),
    })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(['three-invoices'])
  })

  it.each([
    ['a row set aside before', { is_ignored: true }],
    ['a private row', { is_business: false }],
    ['a row with a proposed match', { potential_journal_entry_id: 'b' }],
  ])('%s keeps the verifikat that explain it: the next row of the same amount is not offered on them', async (_what, taken) => {
    const { client } = seed({
      rows: [row('first', '2026-09-28', -777, taken), row('second', '2026-09-29', -777)],
      cashAccounts,
      ...paid(['a', '2026-09-28', 500], ['b', '2026-09-28', 277], ['last', CUTOFF, 12]),
    })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual([])
  })

  it('a verifikat booked here explains a row, but not as the previous system\'s', async () => {
    const books = paid(['old', CUTOFF, 640], ['here', '2026-09-20', 500])
    books.entries![1].source_type = 'manual'
    const { client } = seed({ rows: [row('booked-here', '2026-09-20', -500), row('booked-there', CUTOFF, -640)], cashAccounts, ...books })
    expect((await findPreviousSystemRows(client, COMPANY)).ids).toEqual(['booked-there'])
  })

  it('fails when the ledger, the rows or the verifikat cannot be read', async () => {
    const books = { rows: [row('a1', CUTOFF, -640)], cashAccounts, ...paid(['old', CUTOFF, 640]) }
    const ledger = seed(books)
    ledger.setTable('rpc:get_unexplained_bank_legs_json', { data: null, error: { message: 'statement timeout' } })
    await expect(findPreviousSystemRows(ledger.client, COMPANY)).rejects.toThrow('statement timeout')

    // One account's read alone: the row without an account must not take that account's verifikat.
    const oneAccount = seed({ ...books, rows: [row('a1', CUTOFF, -640, { is_ignored: true }), row('unbound', CUTOFF, -640, { cash_account_id: null })] })
    const legs = unexplainedLegs(books.entries ?? [], books.lines ?? [], [])
    oneAccount.setTable('rpc:get_unexplained_bank_legs_json', (chain) =>
      (chain[0].args[0] as { p_account_number: string | null }).p_account_number
        ? { data: null, error: { message: 'statement timeout' } }
        : legs(chain))
    await expect(findPreviousSystemRows(oneAccount.client, COMPANY)).rejects.toThrow('statement timeout')

    const bankRows = seed(books)
    bankRows.setTable('unbooked_bank_rows', { data: null, error: { message: 'boom' } })
    await expect(findPreviousSystemRows(bankRows.client, COMPANY)).rejects.toThrow('boom')

    const verifikat = seed(books)
    // The first read is the cut-off's.
    verifikat.setTable('imported_entries', [{ data: [{ id: 'old', entry_date: CUTOFF }] }, { data: null, error: { message: 'boom' } }])
    await expect(findPreviousSystemRows(verifikat.client, COMPANY)).rejects.toThrow('boom')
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
      sums: [],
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
