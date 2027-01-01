/**
 * crm#1501: what bulk_book_transactions refuses at commit is refused by the
 * dry run that staging runs.
 *
 * An agent staged a transfer between the company's own cash accounts (one
 * row out of 1930, lines D 1931 / K 1930); the dry run and the staging said
 * OK, the approval failed with BULK_BOOK_AMOUNT_MISMATCH: the RPC counts
 * every 1900-1999 line into the bank net, so the transfer's other end
 * cancels the row. The dry run now asks the same bank net (bankNetMismatch)
 * and refuses before staging, naming the doors that book a transfer:
 * categorize the row with the other account, link the other row.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { detectBookingDuplicate } from '@/lib/transactions/booking-duplicate-detection'
import { bankNetMismatch, bulkBookTransactions, detectSkippedDuplicates, foreignBankNetRefusal, type BulkBookInput } from '../bulk-book'

const covered = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bookkeeping/ledger-coverage', () => ({ ledgerCoverage: covered }))

vi.mock('@/lib/transactions/booking-duplicate-detection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/transactions/booking-duplicate-detection')>()
  return { ...actual, detectBookingDuplicate: vi.fn() }
})

const TX_OUT = '11111111-1111-4111-8111-111111111111'
const JE = '33333333-3333-4333-8333-333333333333'

const transferOut = {
  id: TX_OUT,
  amount: -5000,
  currency: 'SEK',
  description: 'Överföring sparkonto',
  merchant_name: null,
  date: '2026-10-20',
  journal_entry_id: null,
  cash_account_id: 'cash-1930',
}

const TX_LATER = '22222222-2222-4222-8222-222222222222'
const stripeFee = {
  ...transferOut,
  amount: -37.5,
  description: 'Stripe-avgift',
  cash_account_id: 'cash-1686',
  import_source: 'stripe',
}

const line = (account_number: string, debit_amount: number, credit_amount: number) => ({
  account_number,
  debit_amount,
  credit_amount,
  currency: 'SEK',
})

function run(supabase: unknown, body: Partial<BulkBookInput>, door: { forApproval?: true } = {}) {
  return bulkBookTransactions(
    { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test'), ...door },
    { tx_ids: [TX_OUT], ...body } as BulkBookInput,
    { dryRun: true },
  )
}

const messageOf = (outcome: unknown) => (outcome as { messageSv?: string }).messageSv ?? ''

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
  covered.mockResolvedValue(null)
})

describe('bankNetMismatch: the RPC bank net', () => {
  it('passes lines that move the row\'s account by its amount', () => {
    expect(bankNetMismatch([{ ledger: '1930', amount: -5000 }], [line('6570', 5000, 0), line('1930', 0, 5000)])).toBeNull()
  })

  it('names a transfer between own cash accounts: the row\'s account moves right, another 19xx account cancels it', () => {
    const transfer = [line('1931', 5000, 0), line('1930', 0, 5000)]
    expect(bankNetMismatch([{ ledger: '1930', amount: -5000 }], transfer)).toEqual({
      tx_sum: -5000,
      lines_bank_net: 0,
      transfer_accounts: ['1931'],
    })
    expect(bankNetMismatch([{ ledger: '1931', amount: 5000 }], transfer)).toEqual({
      tx_sum: 5000,
      lines_bank_net: 0,
      transfer_accounts: ['1930'],
    })
  })

  it('reports the rows\' sum against what the lines move on their ledger', () => {
    expect(bankNetMismatch([{ ledger: '1930', amount: -5000 }], [line('6570', 4000, 0), line('1930', 0, 4000)])).toEqual({
      tx_sum: -5000,
      lines_bank_net: -4000,
      account: '1930',
      account_tx_sum: -5000,
      account_net: -4000,
    })
  })

  it('names the ledger when the total is right but split over the wrong ledgers', () => {
    const rows = [
      { ledger: '1930', amount: 100 },
      { ledger: '1686', amount: 25 },
    ]
    expect(bankNetMismatch(rows, [line('1930', 25, 0), line('1686', 100, 0), line('3001', 0, 125)])).toEqual({
      tx_sum: 125,
      lines_bank_net: 125,
      account: '1686',
      account_tx_sum: 25,
      account_net: 100,
    })
  })

  it('measures a Stripe balance on 1686 alone: its payout to 1930 passes', () => {
    expect(bankNetMismatch([{ ledger: '1686', amount: -1000 }], [line('1930', 1000, 0), line('1686', 0, 1000)])).toBeNull()
  })

  it('reads the string amounts PostgREST returns for numeric columns', () => {
    const lines = [
      { account_number: '1930', debit_amount: '0', credit_amount: '12.34' },
      { account_number: '6570', debit_amount: '12.34', credit_amount: '0' },
    ]
    expect(bankNetMismatch([{ ledger: '1930', amount: -12.34 }], lines)).toBeNull()
  })
})

describe('foreignBankNetRefusal: a link of rows in another currency', () => {
  const usdLine = (account: string, debit: number, credit: number, usd: number) => ({
    account_number: account,
    debit_amount: debit,
    credit_amount: credit,
    currency: 'USD',
    amount_in_currency: usd,
  })
  const day = [usdLine('1932', 73.5, 0, 7), usdLine('3105', 0, 73.5, 7)]

  it('passes rows that sum to the line in USD', () => {
    expect(
      foreignBankNetRefusal(
        [
          { id: 'a', ledger: '1932', amount: 4.25 },
          { id: 'b', ledger: '1932', amount: 2.75 },
        ],
        day,
        'USD',
      ),
    ).toBeNull()
  })

  it('refuses a row with more decimals than its link slice holds, as the RPC does, though the sum matches', () => {
    // allocated_amount is numeric(15,2): 1.234, 2.344 and 3.422 would be
    // stored as 1.23, 2.34 and 3.42, 6.99 against the line's 7.
    const refusal = foreignBankNetRefusal(
      [
        { id: 'a', ledger: '1932', amount: 1.234 },
        { id: 'b', ledger: '1932', amount: 2.344 },
        { id: 'c', ledger: '1932', amount: 3.422 },
      ],
      day,
      'USD',
    )
    expect(refusal).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_TX_AMOUNT_DECIMALS',
      details: { tx_id: 'a', amount: 1.234, currency: 'USD', link_existing: true },
    })
    expect(messageOf(refusal)).toContain('fler än två decimaler')
  })
})

describe('bulk booking dry run (what staging runs)', () => {
  // #203: a verifikat posted from the row whose claim never landed books it
  // already, though no pointer or link says so.
  it('refuses a new samlingsverifikat over a row a posted verifikat names, naming that verifikat', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null }) // transactions
    enqueue({ data: [{ id: JE, status: 'posted', source_type: 'bank_transaction', source_id: TX_OUT, voucher_series: 'A', voucher_number: 31 }], error: null }) // booked from the row

    const outcome = await run(supabase, {
      entry_description: 'Bankavgift',
      manual_lines: [line('6570', 5000, 0), line('1930', 0, 5000)],
    })

    expect(outcome).toEqual({
      ok: false,
      code: 'BULK_BOOK_TX_ALREADY_BOOKED',
      details: { tx_id: TX_OUT, via: 'named', journal_entry_id: JE, voucher: 'A31' },
    })
    expect(findCalls('journal_entries', 'in')).toEqual([['source_id', [TX_OUT]], ['status', ['posted', 'reversed']]])
  })

  it('asks no verifikat about a row its pointer already books, nor when linking rows to an existing verifikat', async () => {
    const asked = (calls: unknown[][]) => calls.some(([column]) => column === 'source_id')
    const booked = createQueuedMockSupabase()
    booked.enqueue({ data: [{ ...transferOut, journal_entry_id: JE }], error: null })
    const outcome = await run(booked.supabase, { entry_description: 'Bankavgift', manual_lines: [line('6570', 5000, 0), line('1930', 0, 5000)] })
    expect(outcome).toMatchObject({ ok: false, code: 'BULK_BOOK_TX_ALREADY_BOOKED', details: { tx_id: TX_OUT } })
    expect(asked(booked.findCalls('journal_entries', 'in'))).toBe(false)

    // Linking the row to the verifikat that names it is the way on, never refused for it.
    const link = createQueuedMockSupabase()
    link.enqueue({ data: [transferOut], error: null })
    await run(link.supabase, { existing_journal_entry_id: JE })
    expect(asked(link.findCalls('journal_entries', 'in'))).toBe(false)
  })

  it('reads the booked-from rows by their stored ids, however the caller spelled them', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({ data: [{ id: JE, status: 'posted', source_type: 'bank_transaction', source_id: TX_OUT, voucher_series: 'A', voucher_number: 31 }], error: null })
    const outcome = await run(supabase, {
      tx_ids: [TX_OUT.toUpperCase()],
      entry_description: 'Bankavgift',
      manual_lines: [line('6570', 5000, 0), line('1930', 0, 5000)],
    })
    expect(outcome).toMatchObject({ ok: false, code: 'BULK_BOOK_TX_ALREADY_BOOKED', details: { tx_id: TX_OUT, via: 'named' } })
    expect(findCalls('journal_entries', 'in')).toEqual([['source_id', [TX_OUT]], ['status', ['posted', 'reversed']]])
  })

  it('fails closed when the booked-from read fails', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({ error: { message: 'timeout' } })
    const outcome = await run(supabase, { entry_description: 'Bankavgift', manual_lines: [line('6570', 5000, 0), line('1930', 0, 5000)] })
    expect(outcome).toEqual({ ok: false, code: 'BANK_ROW_READ_FAILED' })
  })

  it('refuses manual lines that balance only before each line is rounded', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null }) // transactions

    const outcome = await run(supabase, {
      entry_description: 'Tre decimaler',
      manual_lines: [line('6570', 100.004, 0), line('6571', 100.004, 0), line('1930', 0, 200.01)],
    })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_UNBALANCED',
      details: { total_debit: 200, total_credit: 200.01 },
    })
  })

  it('refuses the crm#1501 transfer at staging and names the doors that book it', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null }) // transactions
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({
      data: [
        { account_number: '1930', is_active: true },
        { account_number: '1931', is_active: true },
      ],
      error: null,
    }) // chart_of_accounts
    enqueue({ data: [], error: null }) // account_dimension_rules
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // the row's cash account

    const outcome = await run(supabase, {
      entry_description: 'Överföring till sparkonto',
      manual_lines: [line('1931', 5000, 0), line('1930', 0, 5000)],
    })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_AMOUNT_MISMATCH',
      details: { tx_sum: -5000, lines_bank_net: 0, transfer_accounts: ['1931'], bank_accounts: ['1930'] },
    })
    expect(messageOf(outcome)).toContain('överföring mellan egna konton (1930 och 1931)')
    expect(messageOf(outcome)).toContain('categorize_transaction med account_override 1931')
    expect(messageOf(outcome)).toContain('link_transaction_to_journal_entry')
  })

  it('refuses a new samlingsverifikat over Stripe rows on days the ledger already covers, with one read', async () => {
    covered.mockResolvedValue({ through: '2026-10-20', source: 'migrated_ledger' })
    const second = { ...stripeFee, id: TX_LATER, amount: -37.5 }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [second, stripeFee], error: null })
    enqueue({ data: [], error: null }) // posted verifikat booked from the rows: none
    enqueue({ data: [{ account_number: '1686', is_active: true }, { account_number: '6570', is_active: true }], error: null })
    enqueue({ data: { ledger_account: '1686', currency: 'SEK' }, error: null })

    const outcome = await run(supabase, {
      tx_ids: [TX_LATER, TX_OUT],
      entry_description: 'Stripeavgifter',
      manual_lines: [line('6570', 75, 0), line('1686', 0, 75)],
    })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_LEDGER_DAY_COVERED',
      details: {
        transaction_id: TX_LATER,
        covered_through: '2026-10-20',
        settlement_account: '1686',
        // Every covered row, and what covers it (crm#1901).
        transaction_ids: [TX_LATER, TX_OUT],
        uncovered_transaction_ids: [],
        coverage: [
          {
            settlement_account: '1686',
            covered_through: '2026-10-20',
            covered_by: 'migrated_ledger',
            transaction_ids: [TX_LATER, TX_OUT],
          },
        ],
      },
    })
    expect(messageOf(outcome)).toContain('når till och med 2026-10-20')
    expect(messageOf(outcome)).toContain('Det gäller alla rader i urvalet.')
    // One read per settlement account, not one per row.
    expect(covered).toHaveBeenCalledTimes(1)
    expect(covered).toHaveBeenCalledWith(supabase, 'company-1', ['1686'], '2026-10-20')
  })

  // crm#1901: one verifikat is all or nothing, so the call is still refused
  // as a whole, but it names the rows the coverage stops and the rows it does
  // not, so one retry without the former goes through.
  it('refuses the whole call but names the covered Stripe row and the bank row it does not concern', async () => {
    covered.mockResolvedValue({
      through: '2026-10-20',
      source: 'manual_voucher',
      voucher: { journal_entry_id: JE, voucher_label: 'A12' },
    })
    const bankFee = { ...transferOut, id: TX_LATER, amount: -12.5 }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [stripeFee, bankFee], error: null })
    enqueue({ data: [], error: null }) // posted verifikat booked from the rows: none
    enqueue({
      data: [
        { account_number: '1686', is_active: true },
        { account_number: '1930', is_active: true },
        { account_number: '6570', is_active: true },
      ],
      error: null,
    })
    enqueue({ data: { ledger_account: '1686', currency: 'SEK' }, error: null }) // the Stripe row's cash account
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // the bank row's cash account

    const outcome = await run(supabase, {
      tx_ids: [TX_OUT, TX_LATER],
      entry_description: 'Avgifter',
      manual_lines: [line('6570', 50, 0), line('1686', 0, 37.5), line('1930', 0, 12.5)],
    })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_LEDGER_DAY_COVERED',
      details: {
        transaction_id: TX_OUT,
        transaction_ids: [TX_OUT],
        uncovered_transaction_ids: [TX_LATER],
        coverage: [
          {
            settlement_account: '1686',
            covered_through: '2026-10-20',
            covered_by: 'manual_voucher',
            covering_voucher: { journal_entry_id: JE, voucher_label: 'A12' },
            transaction_ids: [TX_OUT],
          },
        ],
      },
    })
    expect(messageOf(outcome)).toContain('Konto 1686 har ett manuellt verifikat daterat 2026-10-20 (A12).')
    expect(messageOf(outcome)).toContain('Det gäller 1 av 2 rader i urvalet.')
    expect(messageOf(outcome)).toContain('De övriga 1 berörs inte och kan bokföras för sig.')
  })

  it('never reads coverage for bank rows', async () => {
    covered.mockResolvedValue({ through: '2026-12-31', source: 'manual_voucher' })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({ data: [{ account_number: '1930', is_active: true }, { account_number: '6570', is_active: true }], error: null })
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null })

    await run(supabase, {
      entry_description: 'Bankavgift',
      manual_lines: [line('6570', 5000, 0), line('1930', 0, 5000)],
    })

    expect(covered).not.toHaveBeenCalled()
  })

  it('refuses a bulk link of a transfer\'s row to its verifikat, pointing at the single link', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({
      data: {
        id: JE,
        status: 'posted',
        entry_date: '2026-10-20',
        journal_entry_lines: [
          { account_number: '1931', debit_amount: '5000', credit_amount: '0' },
          { account_number: '1930', debit_amount: '0', credit_amount: '5000' },
        ],
      },
      error: null,
    }) // link target
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // the row's cash account

    const outcome = await run(supabase, { existing_journal_entry_id: JE })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_AMOUNT_MISMATCH',
      details: { transfer_accounts: ['1931'], link_existing: true },
    })
    expect(messageOf(outcome)).toContain('Koppla raden till verifikationen en och en (link_transaction_to_journal_entry)')
  })

  it('refuses at staging lines that do not move the row\'s account by its amount, naming both amounts', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({
      data: [
        { account_number: '1930', is_active: true },
        { account_number: '6570', is_active: true },
      ],
      error: null,
    })
    enqueue({ data: [], error: null }) // account_dimension_rules
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // the row's cash account

    const outcome = await run(supabase, {
      entry_description: 'Bankavgift',
      manual_lines: [line('6570', 4000, 0), line('1930', 0, 4000)],
    })

    expect(outcome).toMatchObject({ ok: false, code: 'BULK_BOOK_AMOUNT_MISMATCH', details: { tx_sum: -5000, lines_bank_net: -4000 } })
    expect(messageOf(outcome)).toMatch(/konto 1930 med \S*5\s000\skr, men raderna rör det med \S*4\s000\skr/)
  })

  it.each(['storno', 'opening_balance'])('refuses at staging a link to a %s, as the other link doors do', async (source_type) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({
      data: {
        id: JE,
        status: 'posted',
        entry_date: '2026-10-20',
        source_type,
        journal_entry_lines: [
          { account_number: '2440', debit_amount: '5000', credit_amount: '0' },
          { account_number: '1930', debit_amount: '0', credit_amount: '5000' },
        ],
      },
      error: null,
    })

    expect(await run(supabase, { existing_journal_entry_id: JE })).toMatchObject({
      ok: false,
      code: 'LINK_TX_JE_NOT_BANK_MOVEMENT',
      details: { source_type },
    })
  })

  it('stages a link whose verifikat moves the row\'s account by its amount', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({
      data: {
        id: JE,
        status: 'posted',
        entry_date: '2026-10-20',
        journal_entry_lines: [
          { account_number: '2440', debit_amount: '5000', credit_amount: '0' },
          { account_number: '1930', debit_amount: '0', credit_amount: '5000' },
        ],
      },
      error: null,
    })
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null })

    const outcome = await run(supabase, { existing_journal_entry_id: JE })

    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { mode: 'link_existing', tx_sum: -5000 } })
  })

  it('refuses at staging an account that is deactivated or missing from the chart, saying which', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({
      data: [
        { account_number: '1930', is_active: true },
        { account_number: '6570', is_active: false },
      ],
      error: null,
    })

    const outcome = await run(supabase, {
      entry_description: 'Bankavgift',
      manual_lines: [line('6570', 4000, 0), line('2645', 1000, 0), line('1930', 0, 5000)],
    })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_INVALID_ACCOUNT',
      details: { invalid_accounts: ['2645', '6570'], inactive_accounts: ['6570'], not_in_chart: ['2645'] },
    })
  })

  // A standard BAS account the chart lacks: a proposal names it and the
  // approval adds it; a call that books directly is refused (above).
  it('names a BAS account the chart lacks on a proposal, and refuses it on a direct call', async () => {
    const answers = () => {
      const queued = createQueuedMockSupabase()
      queued.enqueue({ data: [transferOut], error: null })
      queued.enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
      queued.enqueue({ data: [{ account_number: '1930', is_active: true }], error: null }) // chart_of_accounts
      queued.enqueue({ data: [], error: null }) // account_dimension_rules
      queued.enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // the row's cash account
      queued.enqueue({ data: [{ account_number: '1930', account_name: 'Företagskonto' }], error: null }) // names
      return queued
    }
    const body = { entry_description: 'Avgift', manual_lines: [line('6990', 5000, 0), line('1930', 0, 5000)] }

    const proposal = answers()
    expect(await run(proposal.supabase, body, { forApproval: true })).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        will_activate_accounts: ['6990'],
        lines: [{ account_number: '6990', account_name: 'Övriga externa kostnader' }, { account_number: '1930', account_name: 'Företagskonto' }],
      },
    })
    expect(proposal.findCalls('chart_of_accounts', 'insert')).toHaveLength(0)

    expect(await run(answers().supabase, body)).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_INVALID_ACCOUNT',
      details: { invalid_accounts: ['6990'], not_in_chart: ['6990'] },
    })
  })

  it('refuses at staging a row booked through a voucher link, which the RPC refuses at commit', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ ...transferOut, transaction_voucher_links: [{ journal_entry_id: JE }] }] })

    expect(await run(supabase, { existing_journal_entry_id: JE })).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_TX_ALREADY_BOOKED',
      details: { tx_id: TX_OUT, via: 'transaction_voucher_links' },
    })
  })

  it('refuses an ignored row, on a dry run and a commit alike: it can carry no verifikat', async () => {
    for (const dryRun of [true, false]) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [{ ...transferOut, is_ignored: true }] })

      const outcome = await bulkBookTransactions(
        { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') },
        { tx_ids: [TX_OUT], existing_journal_entry_id: JE } as BulkBookInput,
        { dryRun },
      )

      expect(outcome).toMatchObject({ ok: false, code: 'BANK_ROW_IGNORED', details: { tx_id: TX_OUT } })
    }
  })
})

describe('bulk booking from a booking template', () => {
  const TPL = '44444444-4444-4444-8444-444444444444'
  const templateRow = (lines: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
    id: TPL,
    name: 'Bankavgift',
    lines,
    is_active: true,
    is_system: false,
    company_id: 'company-1',
    team_id: null,
    ...extra,
  })
  const labelled: Array<Record<string, unknown>> = [
    { account: '6570', label: 'Bankavgift', side: 'debit', type: 'business', ratio: 1 },
    { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1 },
  ]
  const body: Partial<BulkBookInput> = { template_id: TPL, mode: 'sum_per_account', entry_description: 'Bankavgift' }
  // The chart check that stops the dry run once the lines are computed.
  const chartWithInactive6570 = {
    data: [
      { account_number: '1930', is_active: true },
      { account_number: '6570', is_active: false },
    ],
    error: null,
  }

  it('refuses a per-line template: it has no shares to split the rows by', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({ data: templateRow(labelled, { amount_mode: 'per_line' }), error: null })

    expect(await run(supabase, body)).toEqual({ ok: false, code: 'BULK_BOOK_TEMPLATE_PER_LINE' })
  })

  it('reads no account names when every line has its own text', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: templateRow(labelled, { amount_mode: 'ratio' }), error: null })
    enqueue(chartWithInactive6570)

    expect(await run(supabase, body)).toMatchObject({ ok: false, code: 'BULK_BOOK_INVALID_ACCOUNT' })
    expect(findCalls('chart_of_accounts', 'select')).toEqual([['account_number, is_active']])
  })

  it('reads the chart names of the lines saved without text, and only those', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [transferOut], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: templateRow([{ ...labelled[0], label: '' }, labelled[1]]), error: null })
    enqueue({ data: [{ account_number: '6570', account_name: 'Bankkostnader' }], error: null }) // names
    enqueue(chartWithInactive6570)

    expect(await run(supabase, body)).toMatchObject({ ok: false, code: 'BULK_BOOK_INVALID_ACCOUNT' })
    expect(findCalls('chart_of_accounts', 'select')).toEqual([['account_number, account_name'], ['account_number, is_active']])
    expect(findCalls('chart_of_accounts', 'in')[0]).toEqual(['account_number', ['6570']])
  })
})

describe('detectSkippedDuplicates: what force goes past', () => {
  it('answers the verifikat found, and that a row could not be read', async () => {
    const candidate = { journal_entry_id: JE, voucher_label: 'A7' }
    vi.mocked(detectBookingDuplicate).mockResolvedValueOnce(candidate as never).mockRejectedValueOnce(new Error('timeout'))
    const rows = [transferOut, { ...transferOut, id: TX_LATER }]
    expect(await detectSkippedDuplicates({} as never, 'company-1', rows as never)).toEqual({ found: [candidate], unread: true })
  })
})
