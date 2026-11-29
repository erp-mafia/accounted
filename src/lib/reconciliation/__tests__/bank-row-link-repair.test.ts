/**
 * The repair of the bank rows left open beside the verifikat that books them
 * (typed verifikat and the second legs of transfers): which verifikat it
 * hands the doors' own matcher, as whom, what it records under the run's
 * correlation id, and how a run is taken back. The matcher's run itself
 * (linkOpenBankRowsToCorrectedVoucher and below) is tested beside it and on
 * real Postgres (tests/pg/bank-row-link-repair.pg.test.ts); the matcher's
 * score and scope used here to pick the candidates are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { UNLIMITED_RUN, type RunBudget } from '@/lib/api/run-budget'
import type { UnlinkedGLLine } from '../bank-reconciliation'

const { mockFetchLines, mockUnlink, mockMeet, mockAppend } = vi.hoisted(() => ({
  mockFetchLines: vi.fn(),
  mockUnlink: vi.fn(),
  mockMeet: vi.fn(),
  mockAppend: vi.fn(),
}))
vi.mock('../bank-reconciliation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../bank-reconciliation')>()),
  fetchUnlinkedGLLines: mockFetchLines,
  unlinkReconciliation: mockUnlink,
}))
vi.mock('../voucher-bank-link', () => ({ linkOpenBankRowsToCorrectedVoucher: mockMeet }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistoryWithClient: mockAppend }))

import { BANK_ROW_LINK_REPAIR, repairBankRowLinks, undoBankRowLinkRepair } from '../bank-row-link-repair'

const COMPANY = 'company-1'
const OTHER_COMPANY = 'company-2'
const CORRELATION = '7f3c2a10-1d2e-4f5a-8b6c-9d0e1f2a3b4c'
const CASH_1930 = { id: '11111111-1111-4111-8111-111111111111', company_id: COMPANY, ledger_account: '1930', currency: 'SEK', is_primary: true }
const CASH_1931 = { id: '22222222-2222-4222-8222-222222222222', company_id: COMPANY, ledger_account: '1931', currency: 'SEK', is_primary: false }
const CASH_1932 = { id: '33333333-3333-4333-8333-333333333333', company_id: COMPANY, ledger_account: '1932', currency: 'EUR', is_primary: false }
const CASH_OTHER = { id: '44444444-4444-4444-8444-444444444444', company_id: OTHER_COMPANY, ledger_account: '1930', currency: 'SEK', is_primary: true }

/** A candidate line; linked_elsewhere is what the per-account read (20261129103517) adds. */
function line(journalEntryId: string, overrides: Partial<UnlinkedGLLine> & { linked_elsewhere?: boolean } = {}): UnlinkedGLLine {
  return {
    line_id: `line-${journalEntryId}`,
    journal_entry_id: journalEntryId,
    debit_amount: 0,
    credit_amount: 500,
    line_description: null,
    entry_date: '2026-03-10',
    voucher_number: 1,
    voucher_series: 'A',
    entry_description: 'Kortköp',
    source_type: 'manual',
    remaining_amount: null,
    ...overrides,
  }
}

/** An open bank row of a company: 500 kr out on 10 March on the primary account, unless told otherwise. */
function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'row-open',
    company_id: COMPANY,
    cash_account_id: CASH_1930.id as string | null,
    date: '2026-03-10',
    amount: -500,
    currency: 'SEK',
    reference: null as string | null,
    ...overrides,
  }
}

type Row = ReturnType<typeof row>

/** The open rows a read asks for: its company, and the account scope the matcher builds. */
function scoped(rows: Row[], chain: Array<{ method: string; args: unknown[] }>): Row[] {
  return rows.filter((r) =>
    chain.every(({ method, args }) => {
      if (method === 'eq') return (r as Record<string, unknown>)[args[0] as string] === args[1]
      if (method === 'or') {
        const [, id] = /^cash_account_id\.eq\.([^,]+),cash_account_id\.is\.null$/.exec(args[0] as string) ?? []
        return r.cash_account_id === id || r.cash_account_id === null
      }
      return true
    }),
  )
}

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
}

function makeDb(state: {
  cashAccounts?: unknown[]
  openRows?: Row[]
  posters?: Array<{ id: string; user_id: string }>
  /** The answers to the reads of the rows holding the verifikat, in order (the last one sticks). */
  holding?: TableMockResult[]
  events?: unknown[]
  rows?: Record<string, unknown>
  unlinkedSince?: TableMockResult
}) {
  const holding = [...(state.holding ?? [{ data: [] }, { data: [{ id: 'row-open', reconciliation_method: 'auto_exact' }] }])]
  return createTableMockSupabase({
    cash_accounts: { data: state.cashAccounts ?? [CASH_1930] },
    open_bank_rows: (chain) => ({ data: scoped(state.openRows ?? [], chain) }),
    journal_entries: { data: state.posters ?? [] },
    transactions: (chain) => {
      const id = chain.find((call) => call.method === 'eq' && call.args[0] === 'id')?.args[1] as string | undefined
      if (id) return { data: state.rows?.[id] ?? null }
      // The rows holding the verifikat: before the matcher ran, then after.
      return holding.length > 1 ? holding.shift()! : holding[0]
    },
    processing_history: { data: state.events ?? [] },
    payment_match_log: state.unlinkedSince ?? { data: [] },
  })
}

async function repair(db: ReturnType<typeof makeDb>, budget: RunBudget = UNLIMITED_RUN) {
  const log = makeLog()
  const summary = await repairBankRowLinks(db.supabase as never, { correlationId: CORRELATION, budget, log: log as never })
  return { summary, log }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockFetchLines.mockResolvedValue([])
  mockMeet.mockResolvedValue({ linked: 0, suggested: 0 })
  mockAppend.mockResolvedValue('event-1')
  mockUnlink.mockResolvedValue({ success: true })
})

describe('repairBankRowLinks', () => {
  it('hands the matcher a typed verifikat its open row matches exactly, as the person who posted it, and records the link', async () => {
    const db = makeDb({ openRows: [row()], posters: [{ id: 'je-typed', user_id: 'poster-1' }] })
    mockFetchLines.mockResolvedValue([line('je-typed')])
    mockMeet.mockResolvedValue({ linked: 1, suggested: 0 })

    const { summary } = await repair(db)

    expect(mockFetchLines).toHaveBeenCalledWith(db.supabase, COMPANY, '1930', '2026-03-07', '2026-03-13')
    expect(mockMeet).toHaveBeenCalledTimes(1)
    expect(mockMeet).toHaveBeenCalledWith(db.supabase, COMPANY, 'poster-1', 'je-typed', expect.anything())
    expect(summary).toMatchObject({ correlation_id: CORRELATION, complete: true, companies_with_open_rows: 1, candidates: 1, linked: 1, left: 0, unrecorded: 0 })
    expect(mockAppend).toHaveBeenCalledTimes(1)
    expect(mockAppend).toHaveBeenCalledWith(db.supabase, expect.objectContaining({
      companyId: COMPANY,
      correlationId: CORRELATION,
      aggregateType: 'BankTransaction',
      aggregateId: 'row-open',
      eventType: 'BankTransactionStrandedRelinked',
      payload: {
        repair: BANK_ROW_LINK_REPAIR,
        journal_entry_id: 'je-typed',
        reconciliation_method: 'auto_exact',
        user_id: 'poster-1',
        previous: { journal_entry_id: null, reconciliation_method: null },
      },
    }))
    // The open rows read is the matcher's own: this company, unlinked, scoped to the account.
    expect(db.findCalls('open_bank_rows', 'eq')).toEqual(expect.arrayContaining([['company_id', COMPANY], ['currency', 'SEK']]))
    expect(db.findCalls('open_bank_rows', 'is')).toEqual([['journal_entry_id', null]])
  })

  it('hands the matcher a second leg of any source type, and records only the row this run linked', async () => {
    const db = makeDb({
      cashAccounts: [CASH_1930, CASH_1931],
      openRows: [row({ id: 'row-1931', cash_account_id: CASH_1931.id, amount: 500 })],
      posters: [{ id: 'je-transfer', user_id: 'poster-1' }],
      // The first leg's row on 1930 held it before; the 1931 row is the one this run links.
      holding: [
        { data: [{ id: 'row-1930', reconciliation_method: null }] },
        { data: [{ id: 'row-1930', reconciliation_method: null }, { id: 'row-1931', reconciliation_method: 'auto_exact' }] },
      ],
    })
    mockFetchLines.mockResolvedValue([
      line('je-transfer', { source_type: 'bank_transaction', debit_amount: 500, credit_amount: 0, linked_elsewhere: true }),
    ])
    mockMeet.mockResolvedValue({ linked: 1, suggested: 0 })

    const { summary } = await repair(db)

    // Only 1931 has an open row: 1930's run reads no ledger.
    expect(mockFetchLines).toHaveBeenCalledTimes(1)
    expect(mockFetchLines).toHaveBeenCalledWith(db.supabase, COMPANY, '1931', '2026-03-07', '2026-03-13')
    expect(mockMeet).toHaveBeenCalledWith(db.supabase, COMPANY, 'poster-1', 'je-transfer', expect.anything())
    expect(summary).toMatchObject({ candidates: 1, second_legs: 1, linked: 1, unrecorded: 0 })
    expect(mockAppend).toHaveBeenCalledTimes(1)
    expect(mockAppend).toHaveBeenCalledWith(db.supabase, expect.objectContaining({
      aggregateId: 'row-1931',
      payload: expect.objectContaining({ journal_entry_id: 'je-transfer', reconciliation_method: 'auto_exact' }),
    }))
  })

  it('hands the matcher a pair a few days apart whose bank reference the verifikat names (auto_reference, at the floor)', async () => {
    const db = makeDb({
      openRows: [row({ date: '2026-03-12', reference: '75310468' })],
      posters: [{ id: 'je-typed', user_id: 'poster-1' }],
    })
    mockFetchLines.mockResolvedValue([line('je-typed', { entry_description: 'Faktura 75310468' })])

    await repair(db)

    expect(mockMeet).toHaveBeenCalledWith(db.supabase, COMPANY, 'poster-1', 'je-typed', expect.anything())
  })

  it.each([
    ['an import no row holds', line('je-other', { source_type: 'import' })],
    ['an invoice payment no row holds', line('je-other', { source_type: 'invoice_paid' })],
    ['a verifikat bank slices settle in part', line('je-other', { remaining_amount: 120 })],
    ['a verifikat a day off its row with no reference: at most a suggestion', line('je-other', { entry_date: '2026-03-11' })],
    ['a verifikat of another amount', line('je-other', { credit_amount: 499 })],
    ['a verifikat that books the other way', line('je-other', { credit_amount: 0, debit_amount: 500 })],
    ['a verifikat four days from its row', line('je-other', { entry_date: '2026-03-14' })],
  ])('never hands the matcher %s', async (_label, candidate) => {
    const db = makeDb({ openRows: [row()] })
    mockFetchLines.mockResolvedValue([candidate])

    const { summary } = await repair(db)

    expect(mockMeet).not.toHaveBeenCalled()
    expect(summary.candidates).toBe(0)
  })

  it.each(['manual', 'vat_settlement', 'inbox_item', 'correction'])('hands the matcher a %s verifikat', async (sourceType) => {
    const db = makeDb({ openRows: [row()], posters: [{ id: 'je-typed', user_id: 'poster-1' }] })
    mockFetchLines.mockResolvedValue([line('je-typed', { source_type: sourceType })])

    await repair(db)

    expect(mockMeet).toHaveBeenCalledWith(db.supabase, COMPANY, 'poster-1', 'je-typed', expect.anything())
  })

  it('reads a row with no cash account as the primary account\'s in its currency, and no other account\'s', async () => {
    const db = makeDb({
      cashAccounts: [CASH_1930, CASH_1932],
      openRows: [row({ cash_account_id: null }), row({ id: 'row-eur', cash_account_id: null, currency: 'EUR', date: '2026-05-01' })],
    })

    await repair(db)

    // The SEK row is the primary 1930's; the EUR row with no account is no account's.
    expect(mockFetchLines).toHaveBeenCalledTimes(1)
    expect(mockFetchLines).toHaveBeenCalledWith(db.supabase, COMPANY, '1930', '2026-03-07', '2026-03-13')
  })

  it('reads no ledger for a company with no open rows', async () => {
    const db = makeDb({ openRows: [] })

    const { summary } = await repair(db)

    expect(mockFetchLines).not.toHaveBeenCalled()
    expect(summary).toMatchObject({ complete: true, companies_with_open_rows: 0, candidates: 0 })
  })

  it('counts a candidate the matcher linked nothing for (a rival, or a run that failed) as left', async () => {
    const db = makeDb({ openRows: [row()], posters: [{ id: 'je-typed', user_id: 'poster-1' }] })
    mockFetchLines.mockResolvedValue([line('je-typed')])

    const { summary } = await repair(db)

    expect(summary).toMatchObject({ candidates: 1, linked: 0, left: 1 })
    expect(mockAppend).not.toHaveBeenCalled()
  })

  it('starts nothing once the budget is spent, and says the run is not complete', async () => {
    const db = makeDb({ openRows: [row()] })
    const spent: RunBudget = { deadline: 0, allows: () => false }

    const { summary } = await repair(db, spent)

    expect(summary.complete).toBe(false)
    expect(db.tables()).toEqual(['cash_accounts'])
    expect(mockMeet).not.toHaveBeenCalled()
  })

  it('goes on with the other companies when one company\'s read fails', async () => {
    const otherRow = row({ company_id: OTHER_COMPANY, cash_account_id: CASH_OTHER.id })
    const db = makeDb({ cashAccounts: [CASH_1930, CASH_OTHER], posters: [{ id: 'je-typed', user_id: 'poster-1' }] })
    // The first company's read of its open rows fails.
    db.setTable('open_bank_rows', (chain) => {
      const company = chain.find((call) => call.method === 'eq' && call.args[0] === 'company_id')?.args[1]
      return company === COMPANY ? { data: null, error: { message: 'statement timeout' } } : { data: scoped([otherRow], chain) }
    })
    mockFetchLines.mockResolvedValue([line('je-typed')])
    mockMeet.mockResolvedValue({ linked: 1, suggested: 0 })

    const { summary, log } = await repair(db)

    expect(summary).toMatchObject({ failed_companies: 1, linked: 1 })
    expect(mockMeet).toHaveBeenCalledWith(db.supabase, OTHER_COMPANY, 'poster-1', 'je-typed', expect.anything())
    expect(log.error).toHaveBeenCalledTimes(1)
  })

  it('keeps a link whose event could not be written, and counts it as outside the undo', async () => {
    const db = makeDb({ openRows: [row()], posters: [{ id: 'je-typed', user_id: 'poster-1' }] })
    mockFetchLines.mockResolvedValue([line('je-typed')])
    mockMeet.mockResolvedValue({ linked: 1, suggested: 0 })
    mockAppend.mockRejectedValue(new Error('insert failed'))

    const { summary, log } = await repair(db)

    expect(summary).toMatchObject({ linked: 1, unrecorded: 1 })
    expect(log.error).toHaveBeenCalledTimes(1)
  })
})

describe('undoBankRowLinkRepair', () => {
  const event = (rowId: string, overrides: Record<string, unknown> = {}) => ({
    company_id: COMPANY,
    aggregate_id: rowId,
    correlation_id: CORRELATION,
    occurred_at: '2026-12-01T05:17:30Z',
    payload: { repair: BANK_ROW_LINK_REPAIR, journal_entry_id: 'je-typed', reconciliation_method: 'auto_exact', user_id: 'poster-1', ...overrides },
  })

  async function undo(db: ReturnType<typeof makeDb>, correlationIds: string[]) {
    return undoBankRowLinkRepair(db.supabase as never, { correlationIds, budget: UNLIMITED_RUN, log: makeLog() as never })
  }

  it('reads nothing when no run is named', async () => {
    const db = makeDb({})

    const summary = await undo(db, [])

    expect(summary).toMatchObject({ recorded: 0, unlinked: 0, complete: true })
    expect(db.tables()).toEqual([])
    expect(mockUnlink).not.toHaveBeenCalled()
  })

  it('unlinks, through koppla bort, every row that still carries the link the named run recorded', async () => {
    const db = makeDb({
      events: [event('row-1'), event('row-2'), event('row-3')],
      rows: {
        'row-1': { id: 'row-1', journal_entry_id: 'je-typed', reconciliation_method: 'auto_exact' },
        // Somebody linked it to another verifikat since.
        'row-2': { id: 'row-2', journal_entry_id: 'je-elsewhere', reconciliation_method: 'manual' },
        // Somebody unlinked it already.
        'row-3': { id: 'row-3', journal_entry_id: null, reconciliation_method: null },
      },
    })

    const summary = await undo(db, [CORRELATION])

    expect(summary).toMatchObject({ correlation_ids: [CORRELATION], recorded: 3, unlinked: 1, changed_since: 2, failed: 0 })
    expect(mockUnlink).toHaveBeenCalledTimes(1)
    expect(mockUnlink).toHaveBeenCalledWith(db.supabase, COMPANY, 'row-1', 'poster-1')
    // The repair's own events of the named run.
    expect(db.findCalls('processing_history', 'eq')).toEqual(expect.arrayContaining([
      ['event_type', 'BankTransactionStrandedRelinked'],
      ['payload->>repair', BANK_ROW_LINK_REPAIR],
    ]))
    expect(db.findCalls('processing_history', 'in')).toEqual([['correlation_id', [CORRELATION]]])
  })

  it('leaves a row unlinked since the run: the same link again is somebody else\'s', async () => {
    const db = makeDb({
      events: [event('row-1')],
      rows: { 'row-1': { id: 'row-1', journal_entry_id: 'je-typed', reconciliation_method: 'auto_exact' } },
      unlinkedSince: { data: [{ id: 'unmatched-1' }] },
    })

    const summary = await undo(db, [CORRELATION])

    expect(summary).toMatchObject({ unlinked: 0, changed_since: 1 })
    expect(mockUnlink).not.toHaveBeenCalled()
    expect(db.findCalls('payment_match_log', 'eq')).toEqual(expect.arrayContaining([['transaction_id', 'row-1'], ['action', 'unmatched']]))
    expect(db.findCalls('payment_match_log', 'gt')).toEqual([['created_at', '2026-12-01T05:17:30Z']])
  })

  it('counts a refused koppla bort and goes on', async () => {
    const db = makeDb({
      events: [event('row-1')],
      rows: { 'row-1': { id: 'row-1', journal_entry_id: 'je-typed', reconciliation_method: 'auto_exact' } },
    })
    mockUnlink.mockResolvedValue({ success: false, code: 'DB_ERROR', error: 'Failed to unlink transaction' })

    const summary = await undo(db, [CORRELATION])

    expect(summary).toMatchObject({ unlinked: 0, failed: 1 })
  })
})
