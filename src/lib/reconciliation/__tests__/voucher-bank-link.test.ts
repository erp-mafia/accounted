/**
 * A typed verifikat meets the bank rows that are already in (crm#1958).
 *
 * The real sweep and the real matcher run here against per-table answers:
 * what is under test is that posting one verifikat reaches the matcher with
 * the right account, window and filter, and that the matcher's own rule then
 * decides. The first case is the reported one: a bank booking was reversed
 * and the same payment typed again by hand on the same date, and the bank row
 * stayed open beside the verifikat that books it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase, makeTransaction, type TableMockResolver, type TableMockResult } from '@/tests/helpers'
import { MAX_CHAIN_WALK } from '@/lib/core/bookkeeping/correction-chain'
import { eventBus } from '@/lib/events/bus'
import type { UnlinkedGLLine } from '../bank-reconciliation'
import {
  linkOpenBankRowsToCorrectedVoucher,
  linkOpenBankRowsToVoucher,
  linkOtherAccountRows,
  type PostedTypedVoucher,
} from '../voucher-bank-link'

// The koppla-bort history is read with the service client (most of its rows
// carry no company_id, which RLS hides from a session): each case's own.
const service = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service.client }))

const CASH_1930 = {
  id: '11111111-1111-4111-8111-111111111111',
  ledger_account: '1930',
  currency: 'SEK',
  is_primary: true,
}

const VOUCHER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_VOUCHER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ROW_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OTHER_ROW_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

/** The typed verifikat's line on the bank account, as get_unlinked_gl_lines answers it. */
function typedLine(overrides: Partial<UnlinkedGLLine> = {}): UnlinkedGLLine {
  return {
    line_id: 'line-typed',
    journal_entry_id: VOUCHER_ID,
    debit_amount: 0,
    credit_amount: 61.25,
    line_description: 'Företagskonto / checkkonto',
    entry_date: '2026-09-01',
    voucher_number: 48,
    voucher_series: 'A',
    entry_description: 'Bank till kortskuld',
    source_type: 'manual',
    ...overrides,
  }
}

/** Another unlinked verifikat that books the same money on the same account. */
function otherLine(overrides: Partial<UnlinkedGLLine> = {}): UnlinkedGLLine {
  return typedLine({ line_id: 'line-other', journal_entry_id: OTHER_VOUCHER_ID, voucher_number: 12, ...overrides })
}

/** The autogiro row the bank feed imported weeks before the verifikat was typed. */
function openRow(overrides: Record<string, unknown> = {}) {
  return makeTransaction({
    id: ROW_ID,
    date: '2026-09-01',
    amount: -61.25,
    currency: 'SEK',
    description: 'Autogiro',
    journal_entry_id: null,
    cash_account_id: CASH_1930.id,
    ...overrides,
  })
}

const TYPED_VOUCHER = {
  journalEntryId: VOUCHER_ID,
  entryDate: '2026-09-01',
  lines: [{ account_number: '1930' }, { account_number: '2890' }],
}

/**
 * The database as the sweep reads and writes it: the company's cash accounts,
 * the unlinked verifikat lines and the open bank rows of the account in the
 * window (the mock applies no filter, so each case hands it what the database
 * would answer), and a write on a bank row answering with the row.
 */
function makeDb(state: {
  cashAccounts?: TableMockResult
  glLines?: TableMockResult
  openRows?: unknown[]
  entry?: TableMockResult | TableMockResolver
  unlinks?: TableMockResult | TableMockResolver
  /** The suggestions a person has turned down, and what each verifikat paid. */
  dismissals?: TableMockResult
  payments?: TableMockResult
}) {
  const glLines = state.glLines ?? { data: [] }
  // Whether somebody once unlinked the verifikat from a bank row, on the
  // service client (linkOpenBankRowsToCorrectedVoucher).
  const serviceDb = createTableMockSupabase({ payment_match_log: state.unlinks ?? { data: [] } })
  service.client = serviceDb.supabase
  return Object.assign(createTableMockSupabase({
    // The verifikat as a rättelse left it (linkOpenBankRowsToCorrectedVoucher).
    journal_entries: state.entry ?? { data: null },
    cash_accounts: state.cashAccounts ?? { data: [CASH_1930] },
    // get_unlinked_gl_lines' answer, read in its two halves: the narrowing
    // names the lines' verifikat, the predicate answers the lines. A failed
    // read fails at the narrowing.
    'rpc:bank_account_unlinked_entries': glLines.error
      ? glLines
      : { data: [...new Set(((glLines.data ?? []) as UnlinkedGLLine[]).map((line) => line.journal_entry_id))] },
    'rpc:bank_account_unlinked_lines': glLines,
    open_bank_rows: { data: state.openRows ?? [] },
    account_reconciliation_settlements: { data: [] },
    // Read for the dismissals, written (one insert) for every link.
    payment_match_log: (chain) => (chain.some((call) => call.method === 'select') ? (state.dismissals ?? { data: [] }) : { data: null }),
    supplier_invoice_payments: state.payments ?? { data: [] },
    transactions: (chain) => (chain.some((call) => call.method === 'update') ? { data: [{ id: 'updated' }] } : { data: null }),
  }), { service: serviceDb })
}

type Db = ReturnType<typeof makeDb>
/** The session's mock alone: what a test that builds its own reads hands the helpers below. */
type SessionDb = ReturnType<typeof createTableMockSupabase>

/** Every update written on a bank row, and whether one named this row. */
const rowWrites = (db: SessionDb) => db.payloads('transactions', 'update') as Array<Record<string, unknown>>
const wroteRow = (db: SessionDb, id: string) => db.findCalls('transactions', 'eq').some(([column, value]) => column === 'id' && value === id)

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

async function run(db: SessionDb, voucher: PostedTypedVoucher = TYPED_VOUCHER) {
  const log = makeLog()
  const result = await linkOpenBankRowsToVoucher(db.supabase as never, 'company-1', 'user-1', voucher, log as never)
  return { result, log }
}

describe('linkOpenBankRowsToVoucher', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('links the open bank row a typed verifikat books: same account, date and amount (crm#1958)', async () => {
    const db = makeDb({ glLines: { data: [typedLine()] }, openRows: [openRow()] })

    const { result } = await run(db)

    expect(result).toEqual({ linked: 1, suggested: 0 })
    expect(rowWrites(db)).toHaveLength(1)
    expect(rowWrites(db)[0]).toMatchObject({
      journal_entry_id: VOUCHER_ID,
      reconciliation_method: 'auto_exact',
      is_business: true,
    })
    expect(wroteRow(db, ROW_ID)).toBe(true)
  })

  it("asks the matcher about the verifikat's own accounts, inside the reach of its date rule", async () => {
    const db = makeDb({ glLines: { data: [typedLine()] }, openRows: [openRow()] })

    await run(db)

    const reads = db.findCalls('rpc:bank_account_unlinked_entries', 'rpc')
    expect(reads.length).toBeGreaterThan(0)
    for (const [args] of reads) {
      expect(args).toMatchObject({
        p_company_id: 'company-1',
        p_account_number: '1930',
        p_date_from: '2026-08-27',
        p_date_to: '2026-09-06',
      })
    }
  })

  it('leaves a suggestion on the row, not a link, when the verifikat is dated a day off', async () => {
    const db = makeDb({ glLines: { data: [typedLine({ entry_date: '2026-08-31' })] }, openRows: [openRow()] })

    const { result } = await run(db, { ...TYPED_VOUCHER, entryDate: '2026-08-31' })

    expect(result).toEqual({ linked: 0, suggested: 1 })
    expect(rowWrites(db)).toHaveLength(1)
    expect(rowWrites(db)[0]).toMatchObject({
      potential_journal_entry_id: VOUCHER_ID,
      potential_match_method: 'auto_date_range',
    })
    expect(rowWrites(db)[0]).not.toHaveProperty('journal_entry_id')
    expect(wroteRow(db, ROW_ID)).toBe(true)
  })

  it('only suggests for a verifikat dated on another party\'s day: even a row on its very date is not linked', async () => {
    const db = makeDb({
      glLines: { data: [typedLine({ source_type: 'tax_account', entry_description: 'Skattekonto: Inbetalning bokförd' })] },
      openRows: [openRow()],
    })

    const { result } = await run(db, { ...TYPED_VOUCHER, suggestOnly: true })

    expect(result).toEqual({ linked: 0, suggested: 1 })
    expect(rowWrites(db)).toHaveLength(1)
    expect(rowWrites(db)[0]).toMatchObject({
      potential_journal_entry_id: VOUCHER_ID,
      potential_match_method: 'auto_exact',
    })
    expect(rowWrites(db)[0]).not.toHaveProperty('journal_entry_id')
  })

  it('does not guess between two open rows that fit equally: both stay for a person to pick', async () => {
    const db = makeDb({
      glLines: { data: [typedLine()] },
      openRows: [openRow(), openRow({ id: OTHER_ROW_ID })],
    })

    const { result } = await run(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(rowWrites(db)).toEqual([])
  })

  it.each([
    ['posted before it in the ledger order', 12],
    ['posted after it in the ledger order', 60],
  ])('never takes a row another unlinked verifikat books as well (%s)', async (_order, voucherNumber) => {
    const lines = [typedLine(), otherLine({ voucher_number: voucherNumber })].sort((a, b) => a.voucher_number - b.voucher_number)
    const db = makeDb({ glLines: { data: lines }, openRows: [openRow()] })

    const { result } = await run(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(rowWrites(db)).toEqual([])
  })

  it('still links the exact pair when the only rivals are weaker: a verifikat and a row a day off', async () => {
    const db = makeDb({
      glLines: { data: [otherLine({ entry_date: '2026-08-31' }), typedLine()] },
      openRows: [openRow(), openRow({ id: OTHER_ROW_ID, date: '2026-09-02' })],
    })

    const { result } = await run(db)

    expect(result).toEqual({ linked: 1, suggested: 0 })
    expect(rowWrites(db)).toHaveLength(1)
    expect(rowWrites(db)[0]).toMatchObject({ journal_entry_id: VOUCHER_ID, reconciliation_method: 'auto_exact' })
    expect(wroteRow(db, ROW_ID)).toBe(true)
    expect(wroteRow(db, OTHER_ROW_ID)).toBe(false)
  })

  /**
   * "Markera som betald" on a supplier invoice a person has dismissed for the
   * only bank row that fits (dismissSupplierInvoiceSuggestion): the person has
   * said that row did not pay that invoice.
   */
  describe('a supplier invoice a person has dismissed for the row', () => {
    const dismissals = { data: [{ transaction_id: ROW_ID, supplier_invoice_id: 'si-1', previous_state: { potential_supplier_invoice_id: 'si-1' } }] }
    const payments = { data: [{ supplier_invoice_id: 'si-1', journal_entry_id: VOUCHER_ID }] }

    it.each([
      ['on the payment date', '2026-09-01'],
      ['a day off, where only a suggestion is left', '2026-08-31'],
    ])('its payment verifikat neither takes nor is suggested for the row: %s', async (_when, entryDate) => {
      const db = makeDb({ glLines: { data: [typedLine({ entry_date: entryDate })] }, openRows: [openRow()], dismissals, payments })

      const { result } = await run(db, { ...TYPED_VOUCHER, entryDate })

      expect(result).toEqual({ linked: 0, suggested: 0 })
      expect(rowWrites(db)).toEqual([])
    })

    // A year imported again by SIE: the payment row stays on the reversed copy.
    const copies = (live: TableMockResult): TableMockResolver => (chain) => {
      const reversed = chain.some((call) => call.method === 'eq' && call.args[0] === 'status' && call.args[1] === 'reversed')
      const ref = { fiscal_period_id: 'fp-1', source_voucher_series: 'B', source_voucher_number: 7 }
      return reversed ? { data: [{ id: OTHER_VOUCHER_ID, ...ref }] } : live.error ? live : { data: [{ id: VOUCHER_ID, ...ref }] }
    }
    const paidByReversedCopy = { data: [{ supplier_invoice_id: 'si-1', journal_entry_id: OTHER_VOUCHER_ID }] }

    it.each([
      ['never takes the row', { data: [] }, 0],
      ['links nothing when the copies cannot be read', { error: { message: 'statement timeout' } }, 1],
    ])('the new copy of its imported payment verifikat %s', async (_rule, live, warned) => {
      const db = makeDb({
        glLines: { data: [typedLine({ source_type: 'import' })] },
        openRows: [openRow()],
        dismissals,
        payments: paidByReversedCopy,
        entry: copies(live),
      })

      const { result, log } = await run(db)

      expect(result).toEqual({ linked: 0, suggested: 0 })
      expect(log.warn).toHaveBeenCalledTimes(warned)
      expect(rowWrites(db)).toEqual([])
    })

    it('another verifikat still takes the row: the dismissal names one invoice', async () => {
      const db = makeDb({
        glLines: { data: [typedLine()] },
        openRows: [openRow()],
        dismissals,
        payments: { data: [{ supplier_invoice_id: 'si-1', journal_entry_id: OTHER_VOUCHER_ID }] },
      })

      expect((await run(db)).result).toEqual({ linked: 1, suggested: 0 })
    })

    // The dismissal only ever narrows: it breaks no tie a person would have settled.
    it.each([
      ['another open row fits as well', { glLines: { data: [typedLine()] }, openRows: [openRow(), openRow({ id: OTHER_ROW_ID })], payments }],
      [
        'the verifikat that paid the invoice fits the row as well as a typed one',
        {
          glLines: { data: [otherLine(), typedLine()] },
          openRows: [openRow()],
          payments: { data: [{ supplier_invoice_id: 'si-1', journal_entry_id: OTHER_VOUCHER_ID }] },
        },
      ],
    ])('leaves the choice to a person, as before the dismissal, when %s', async (_tie, state) => {
      const db = makeDb({ ...state, dismissals })

      expect((await run(db)).result).toEqual({ linked: 0, suggested: 0 })
      expect(rowWrites(db)).toEqual([])
    })

    it.each([
      ['dismissals', { dismissals: { error: { message: 'statement timeout' } }, payments }],
      ['payments', { dismissals, payments: { error: { message: 'statement timeout' } } }],
    ])('links nothing when the %s cannot be read', async (_read, state) => {
      const db = makeDb({ glLines: { data: [typedLine()] }, openRows: [openRow()], ...state })

      const { result, log } = await run(db)

      expect(result).toEqual({ linked: 0, suggested: 0 })
      expect(log.warn).toHaveBeenCalledTimes(1)
      expect(rowWrites(db)).toEqual([])
    })
  })

  it('reads nothing but the cash accounts for a verifikat with no line on a bank-fed account', async () => {
    const db = makeDb({ glLines: { data: [typedLine()] }, openRows: [openRow()] })

    const { result } = await run(db, {
      ...TYPED_VOUCHER,
      lines: [{ account_number: '5420' }, { account_number: '2641' }, { account_number: '2440' }],
    })

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(db.tables()).toEqual(['cash_accounts'])
    expect(db.supabase.rpc).not.toHaveBeenCalled()
  })

  it('asks about a bank-fed account outside the 19xx range too: cash_accounts decides, never an account range', async () => {
    const card = { id: '22222222-2222-4222-8222-222222222222', ledger_account: '2890', currency: 'SEK', is_primary: false }
    const db = makeDb({ cashAccounts: { data: [CASH_1930, card] } })

    await run(db)

    const asked = db.findCalls('rpc:bank_account_unlinked_entries', 'rpc').map(([args]) => (args as { p_account_number: string }).p_account_number)
    expect(asked).toEqual(['1930', '2890'])
  })

  it('links a typed transfer to its row on each account: the second account still finds it once the first has linked it', async () => {
    const savings = { id: '33333333-3333-4333-8333-333333333333', ledger_account: '1940', currency: 'SEK', is_primary: false }
    const SAVINGS_ROW_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const leg1930 = typedLine({ line_id: 'line-1930', credit_amount: 5000, entry_description: 'Till sparkontot' })
    // On 1940 the verifikat is listed after its 1930 row was linked: a second leg.
    const leg1940 = typedLine({ line_id: 'line-1940', credit_amount: 0, debit_amount: 5000, linked_elsewhere: true })
    // One account run after the other, 1930 first: each read answers its own account.
    const db = createTableMockSupabase({
      cash_accounts: { data: [CASH_1930, savings] },
      'rpc:bank_account_unlinked_entries': [{ data: [VOUCHER_ID] }, { data: [VOUCHER_ID] }],
      'rpc:bank_account_unlinked_lines': [{ data: [leg1930] }, { data: [leg1940] }],
      open_bank_rows: [
        { data: [openRow({ amount: -5000 })] },
        { data: [openRow({ id: SAVINGS_ROW_ID, amount: 5000, cash_account_id: savings.id })] },
      ],
      account_reconciliation_settlements: { data: [] },
      transactions: (chain) => (chain.some((call) => call.method === 'update') ? { data: [{ id: 'updated' }] } : { data: null }),
    })

    const { result } = await run(db, { ...TYPED_VOUCHER, lines: [{ account_number: '1930' }, { account_number: '1940' }] })

    expect(result).toEqual({ linked: 2, suggested: 0 })
    expect(rowWrites(db).map((write) => write.journal_entry_id)).toEqual([VOUCHER_ID, VOUCHER_ID])
    expect(wroteRow(db, ROW_ID)).toBe(true)
    expect(wroteRow(db, SAVINGS_ROW_ID)).toBe(true)
  })

  it('never fails the posting when the matcher cannot run: the row stays open and the failure is logged', async () => {
    const db = makeDb({ cashAccounts: { data: null, error: { message: 'connection reset' } } })

    const { result, log } = await run(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(rowWrites(db)).toEqual([])
  })

  it('says so when an account run failed, and links nothing', async () => {
    const db = makeDb({ glLines: { data: null, error: { message: 'statement timeout' } }, openRows: [openRow()] })

    const { result, log } = await run(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(rowWrites(db)).toEqual([])
  })
})

describe('linkOtherAccountRows: a booked bank row meets its verifikat\'s other accounts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  const savings = { id: '33333333-3333-4333-8333-333333333333', ledger_account: '1940', currency: 'SEK', is_primary: false }
  const SAVINGS_ROW_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  /** The transfer as booked from its 1930 row. */
  const transfer = { ...TYPED_VOUCHER, lines: [{ account_number: '1940' }, { account_number: '1930' }] }

  const runOther = (db: Db, voucher = transfer) =>
    linkOtherAccountRows(db.supabase as never, 'company-1', 'user-1', voucher, ['1930'], makeLog() as never)

  it("links the other account's open row, and asks nothing about the booked row's own account", async () => {
    // On 1940 the verifikat is a second leg: its 1930 row holds it.
    const leg1940 = typedLine({ line_id: 'line-1940', credit_amount: 0, debit_amount: 5000, linked_elsewhere: true })
    const db = makeDb({
      cashAccounts: { data: [CASH_1930, savings] },
      glLines: { data: [leg1940] },
      openRows: [openRow({ id: SAVINGS_ROW_ID, amount: 5000, cash_account_id: savings.id })],
    })

    expect(await runOther(db)).toEqual({ linked: 1, suggested: 0 })
    const asked = db.findCalls('rpc:bank_account_unlinked_entries', 'rpc').map(([args]) => (args as { p_account_number: string }).p_account_number)
    expect(asked).toEqual(['1940'])
    expect(rowWrites(db)[0]).toMatchObject({ journal_entry_id: VOUCHER_ID, reconciliation_method: 'auto_exact' })
    expect(wroteRow(db, SAVINGS_ROW_ID)).toBe(true)
  })

  it('reads only the cash accounts when the verifikat books no other bank-fed account', async () => {
    const db = makeDb({ cashAccounts: { data: [CASH_1930, savings] } })

    expect(await runOther(db, { ...TYPED_VOUCHER, lines: [{ account_number: '1930' }, { account_number: '6570' }] })).toEqual({ linked: 0, suggested: 0 })
    expect(db.tables()).toEqual(['cash_accounts'])
  })
})

/**
 * The same meeting after an inline rättelse. The case behind it: a card
 * purchase typed on the credit account, then given its payment from 1930 by
 * a line rättelse an hour later; the bank row the feed had brought in stayed
 * open beside the verifikat that now books it.
 */
describe('linkOpenBankRowsToCorrectedVoucher', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  const corrected = (overrides: Record<string, unknown> = {}) => ({
    data: {
      entry_date: '2026-09-01',
      status: 'posted',
      lines: [{ account_number: '2890' }, { account_number: '5410' }, { account_number: '1930' }, { account_number: '2890' }],
      ...overrides,
    },
  })

  /** The verifikat as the rättelse left it, its line on the bank account and the open row it books. */
  const correctedDb = (state: Parameters<typeof makeDb>[0] = {}) =>
    makeDb({ entry: corrected(), glLines: { data: [typedLine()] }, openRows: [openRow()], ...state })

  async function runCorrected(db: Db) {
    const log = makeLog()
    const result = await linkOpenBankRowsToCorrectedVoucher(db.supabase as never, 'company-1', 'user-1', VOUCHER_ID, log as never)
    return { result, log }
  }

  it('links the open row the verifikat books once a rättelse gave it the bank line', async () => {
    const db = correctedDb()

    const { result } = await runCorrected(db)

    expect(result).toEqual({ linked: 1, suggested: 0 })
    expect(rowWrites(db)).toHaveLength(1)
    expect(rowWrites(db)[0]).toMatchObject({ journal_entry_id: VOUCHER_ID, reconciliation_method: 'auto_exact' })
    expect(wroteRow(db, ROW_ID)).toBe(true)
    // The verifikat's date as the rättelse left it sets the window.
    for (const [args] of db.findCalls('rpc:bank_account_unlinked_entries', 'rpc')) {
      expect(args).toMatchObject({ p_account_number: '1930', p_date_from: '2026-08-27', p_date_to: '2026-09-06' })
    }
  })

  it('reads the verifikat in the company it was corrected in', async () => {
    const db = correctedDb()

    await runCorrected(db)

    const eqs = db.findCalls('journal_entries', 'eq')
    expect(eqs).toContainEqual(['id', VOUCHER_ID])
    expect(eqs).toContainEqual(['company_id', 'company-1'])
  })

  it('leaves a verifikat somebody once unlinked from a bank row to a person', async () => {
    const db = correctedDb({ unlinks: { data: [{ id: 'unmatched-1' }] } })

    const { result } = await runCorrected(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    // The matcher never ran: nothing after the verifikat was read.
    expect(db.tables()).toEqual(['journal_entries'])
    expect(rowWrites(db)).toEqual([])
  })

  it('asks the koppla-bort history about this verifikat by its id, as the pointer and among a split row\'s verifikat', async () => {
    const db = correctedDb()

    const { result } = await runCorrected(db)

    expect(result).toEqual({ linked: 1, suggested: 0 })
    expect(db.service.tables()).toEqual(['payment_match_log', 'payment_match_log'])
    const eqs = db.service.findCalls('payment_match_log', 'eq')
    expect(eqs).toContainEqual(['action', 'unmatched'])
    expect(eqs).toContainEqual(['previous_state->>journal_entry_id', VOUCHER_ID])
    // Most rows of the log carry no company_id: never filtered on it.
    expect(eqs.some(([column]) => column === 'company_id')).toBe(false)
    expect(db.service.findCalls('payment_match_log', 'contains')).toEqual([['previous_state', { journal_entry_ids: [VOUCHER_ID] }]])
    // An ignore's release carries a reason and is no koppla bort: both reads leave it out.
    expect(db.service.findCalls('payment_match_log', 'is')).toEqual([
      ['previous_state->>reason', null],
      ['previous_state->>reason', null],
    ])
  })

  /** The rättelse chain behind the verifikat: each id read answers its own row. */
  const chainOf = (rows: Record<string, Record<string, unknown>>): TableMockResolver => (chain) => {
    const id = chain.find((call) => call.method === 'eq' && call.args[0] === 'id')?.args[1] as string
    return { data: rows[id] ?? null }
  }
  /** A koppla-bort history that names only `id`, as the pointer or in a split row. */
  const namesOnly = (id: string): TableMockResolver => (chain) =>
    chain.some(
      (call) =>
        (call.method === 'eq' && call.args[0] === 'previous_state->>journal_entry_id' && call.args[1] === id) ||
        (call.method === 'contains' && JSON.stringify(call.args[1]).includes(id)),
    )
      ? { data: [{ id: 'unmatched-1' }] }
      : { data: [] }
  const FIRST_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const SECOND_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

  it('leaves a later rättelse of a verifikat somebody once unlinked to a person, however far down the chain', async () => {
    // FIRST was unlinked; SECOND corrected it; this verifikat corrected SECOND.
    const db = makeDb({
      entry: chainOf({
        [VOUCHER_ID]: corrected({ correction_of_id: SECOND_ID }).data,
        [SECOND_ID]: { id: SECOND_ID, status: 'reversed', correction_of_id: FIRST_ID },
        [FIRST_ID]: { id: FIRST_ID, status: 'reversed', correction_of_id: null },
      }),
      glLines: { data: [typedLine()] },
      openRows: [openRow()],
      unlinks: namesOnly(FIRST_ID),
    })

    const { result } = await runCorrected(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(rowWrites(db)).toEqual([])
    // Every verifikat of the chain was asked about.
    const asked = db.service.findCalls('payment_match_log', 'eq').filter(([column]) => column === 'previous_state->>journal_entry_id')
    expect(asked.map(([, id]) => id).sort()).toEqual([FIRST_ID, SECOND_ID, VOUCHER_ID].sort())
  })

  it('links the corrected verifikat when nobody unlinked anything in its chain', async () => {
    const db = makeDb({
      entry: chainOf({
        [VOUCHER_ID]: corrected({ correction_of_id: FIRST_ID }).data,
        [FIRST_ID]: { id: FIRST_ID, status: 'reversed', correction_of_id: null },
      }),
      glLines: { data: [typedLine()] },
      openRows: [openRow()],
    })

    const { result } = await runCorrected(db)

    expect(result).toEqual({ linked: 1, suggested: 0 })
  })

  it('meets nothing for a later rättelse of a moved one: a verifikat further up the chain still stands', async () => {
    const db = makeDb({
      entry: chainOf({
        // This verifikat corrected SECOND in the open year (SECOND is reversed);
        // SECOND was FIRST's rättelse moved out of a locked year (FIRST stands).
        [VOUCHER_ID]: corrected({ correction_of_id: SECOND_ID }).data,
        [SECOND_ID]: { id: SECOND_ID, status: 'reversed', correction_of_id: FIRST_ID },
        [FIRST_ID]: { id: FIRST_ID, status: 'posted', correction_of_id: null },
      }),
      glLines: { data: [typedLine()] },
      openRows: [openRow()],
    })

    const { result, log } = await runCorrected(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(rowWrites(db)).toEqual([])
    expect(log.info).toHaveBeenCalledTimes(1)
  })

  /** A chain of `length` reversed rättelser behind the verifikat, none of them unlinked. */
  const chainOfLength = (length: number): TableMockResolver => {
    const step = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
    const rows: Record<string, Record<string, unknown>> = { [VOUCHER_ID]: corrected({ correction_of_id: step(1) }).data }
    for (let n = 1; n <= length; n++) {
      rows[step(n)] = { id: step(n), status: 'reversed', correction_of_id: n < length ? step(n + 1) : null }
    }
    return chainOf(rows)
  }

  it('links behind a chain of exactly MAX_CHAIN_WALK rättelser: the walk reads all of it', async () => {
    const db = makeDb({ entry: chainOfLength(MAX_CHAIN_WALK), glLines: { data: [typedLine()] }, openRows: [openRow()] })

    const { result } = await runCorrected(db)

    expect(result).toEqual({ linked: 1, suggested: 0 })
  })

  it('meets nothing behind a longer chain: what the walk did not read could be unlinked or still stand', async () => {
    const db = makeDb({ entry: chainOfLength(MAX_CHAIN_WALK + 1), glLines: { data: [typedLine()] }, openRows: [openRow()] })

    const { result, log } = await runCorrected(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(rowWrites(db)).toEqual([])
    expect(log.info).toHaveBeenCalledTimes(1)
  })

  it('meets nothing for a rättelse whose original still stands: a locked year corrected in the first open period', async () => {
    const db = makeDb({
      entry: chainOf({
        [VOUCHER_ID]: corrected({ correction_of_id: FIRST_ID }).data,
        // Its storno took the bank leg out in the open year; the original keeps its own row.
        [FIRST_ID]: { id: FIRST_ID, status: 'posted', correction_of_id: null },
      }),
      glLines: { data: [typedLine()] },
      openRows: [openRow()],
    })

    const { result } = await runCorrected(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(rowWrites(db)).toEqual([])
    expect(db.tables()).toEqual(['journal_entries', 'journal_entries'])
  })

  it('links nothing when the koppla-bort history cannot be read, and says so', async () => {
    const db = correctedDb({ unlinks: { data: null, error: { message: 'connection reset' } } })

    const { result, log } = await runCorrected(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(rowWrites(db)).toEqual([])
  })

  it.each([
    ['reversed', corrected({ status: 'reversed' })],
    ['draft', corrected({ status: 'draft' })],
    ['cancelled', corrected({ status: 'cancelled' })],
    ['not found', { data: null }],
  ])('meets nothing for a verifikat that is %s', async (_state, entry) => {
    const db = correctedDb({ entry })

    const { result } = await runCorrected(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(db.tables()).toEqual(['journal_entries'])
  })

  it('never fails the rättelse when the verifikat cannot be read: the row stays open and the failure is logged', async () => {
    const db = correctedDb({ entry: { data: null, error: { message: 'connection reset' } } })

    const { result, log } = await runCorrected(db)

    expect(result).toEqual({ linked: 0, suggested: 0 })
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(rowWrites(db)).toEqual([])
  })
})
