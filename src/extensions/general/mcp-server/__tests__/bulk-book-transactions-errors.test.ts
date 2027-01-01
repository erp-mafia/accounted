/**
 * gnubok_bulk_book_transactions: the two per-batch homogeneity refusals are
 * legal limits (BFL 5 kap 6 § tredje stycket: one gemensam verifikation only
 * for likartade affärshändelser on the same day). Read as technical limits
 * they led an agent to propose a monthly samlingsverifikat (feedback seq
 * 378710 / 382660), so the message must cite the statute and the split, and
 * carry the registry code so the envelope resolves to a remediation.
 *
 * The tool is generated from the operation transactions.bulk-book: the
 * staging dry run (lib/transactions/bulk-book.ts) answers the RPC's refusals
 * the rows already show, and the binding's refusal hook words them.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import {
  detectBookingDuplicate,
  type BookedDuplicateCandidate,
} from '@/lib/transactions/booking-duplicate-detection'
import { tools } from '../server'

vi.mock('@/lib/transactions/booking-duplicate-detection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/transactions/booking-duplicate-detection')>()
  return { ...actual, detectBookingDuplicate: vi.fn() }
})

const ledgerCoverage = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bookkeeping/ledger-coverage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/ledger-coverage')>()),
  ledgerCoverage,
}))

const bulkBook = tools.find((t) => t.name === 'gnubok_bulk_book_transactions')!

const TX_1 = '11111111-1111-4111-8111-111111111111'
const TX_2 = '22222222-2222-4222-8222-222222222222'
const JE_1 = '33333333-3333-4333-8333-333333333333'

async function stage(txRows: Array<Record<string, unknown>>, body: Record<string, unknown> = { existing_journal_entry_id: JE_1 }) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: txRows, error: null }) // transactions fetch: the first query
  return bulkBook.execute(
    { tx_ids: txRows.map((t) => t.id), ...body },
    'company-1',
    'user-1',
    supabase as never,
  )
}

/** A new samlingsverifikat: the path the one-day rule applies to. */
const NEW_ENTRY = {
  entry_description: 'Kortavgifter',
  manual_lines: [
    { account_number: '6570', debit_amount: 300, credit_amount: 0, currency: 'SEK' },
    { account_number: '1930', debit_amount: 0, credit_amount: 300, currency: 'SEK' },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_bulk_book_transactions: BFL 5 kap 6 § refusals', () => {
  it('cites the statute and the per-day split when the dates of a new samlingsverifikat differ', async () => {
    const err = await stage(
      [
        { id: TX_1, amount: -100, currency: 'SEK', date: '2026-05-12', journal_entry_id: null },
        { id: TX_2, amount: -200, currency: 'SEK', date: '2026-05-13', journal_entry_id: null },
      ],
      NEW_ENTRY,
    ).catch((e: unknown) => e as Error & { code?: string })

    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('BFL 5 kap 6')
    expect((err as Error).message).toMatch(/likartade affärshändelser on the same day/)
    expect((err as Error).message).toMatch(/once per date/)
    // ...and names the one way rows of several days share a verifikat.
    expect((err as Error).message).toMatch(/link them with existing_journal_entry_id/)
    expect((err as Error & { code?: string }).code).toBe('BULK_BOOK_DATE_MISMATCH')
  })

  it('cites the statute and the per-direction split when signs differ', async () => {
    const err = await stage([
      { id: TX_1, amount: -100, currency: 'SEK', date: '2026-05-12', journal_entry_id: null },
      { id: TX_2, amount: 250, currency: 'SEK', date: '2026-05-12', journal_entry_id: null },
    ]).catch((e: unknown) => e as Error & { code?: string })

    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('BFL 5 kap 6')
    expect((err as Error).message).toMatch(/once for the income rows and once for the expense rows/)
    expect((err as Error & { code?: string }).code).toBe('BULK_BOOK_DIRECTION_MISMATCH')
  })
})

// 2026-10 session autopsy: "One or more transactions not found" in 13
// sessions in 30 days, with nothing saying which.
describe('gnubok_bulk_book_transactions: transactions not found', () => {
  const ROW = { id: TX_1, amount: -100, currency: 'SEK', date: '2026-05-12', journal_entry_id: null }

  async function refused(txIds: string[]) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [ROW], error: null }) // the company has TX_1 only
    return bulkBook
      .execute({ tx_ids: txIds, existing_journal_entry_id: JE_1 }, 'company-1', 'user-1', supabase as never)
      .catch((e: unknown) => e as Error & { code?: string })
  }

  it('names the tx_ids this company has no bank transaction for', async () => {
    const err = await refused([TX_1, TX_2])
    expect((err as Error & { code?: string }).code).toBe('BULK_BOOK_TXS_NOT_FOUND')
    expect((err as Error).message).toContain(`Not among this company's bank transactions: ${TX_2}.`)
    expect(getStructuredError(err)).toMatchObject({ code: 'BULK_BOOK_TXS_NOT_FOUND', retryable: false })
  })

  it('says an id sent twice is a repeat, not a missing transaction', async () => {
    const err = await refused([TX_1, TX_1])
    expect((err as Error & { code?: string }).code).toBe('BULK_BOOK_TXS_NOT_FOUND')
    expect((err as Error).message).toBe('tx_ids names the same transaction more than once: send each id once.')
  })
})

/**
 * The booking-time duplicate guard the dashboard and v1 bulk-book doors run
 * (runBulkBookDuplicateGuard): a bank line the ledger already books, e.g. a
 * supplier invoice marked paid, is refused at stage with the same code
 * instead of being queued for a second verifikat. force is the override
 * (allow_duplicate on the hand-written tool), staged with the operation so
 * the approval honours it and records the dismissal.
 */
describe('gnubok_bulk_book_transactions: duplicate-booking guard at stage', () => {
  const ROW = {
    id: TX_1,
    amount: -1250,
    currency: 'SEK',
    date: '2026-05-12',
    journal_entry_id: null,
    description: 'BG 5050-1055',
    merchant_name: null,
    amount_sek: null,
    exchange_rate: null,
    cash_account_id: null,
  }
  const CANDIDATE: BookedDuplicateCandidate = {
    transaction_id: null,
    journal_entry_id: 'je-paid',
    voucher_label: 'A142',
    entry_date: '2026-05-12',
    description: 'Leverantörsfaktura betald',
    amount: 1250,
    account_number: '1930',
    currency: null,
    amount_in_currency: null,
    amount_verified: true,
    unverified_reason: null,
  }

  it('refuses a bank line the ledger already books, before staging', async () => {
    vi.mocked(detectBookingDuplicate).mockResolvedValueOnce(CANDIDATE)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [ROW], error: null }) // transactions fetch

    const err = await bulkBook
      .execute({ tx_ids: [TX_1], existing_journal_entry_id: JE_1 }, 'company-1', 'user-1', supabase as never)
      .catch((e: unknown) => e)

    expect(getStructuredError(err).code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect((err as Error).message).toContain('verifikat A142')
    expect((err as Error).message).toContain('force=true')
    // The batch's own rows and the link target never count as the duplicate.
    expect(detectBookingDuplicate).toHaveBeenCalledWith(
      supabase,
      'company-1',
      expect.objectContaining({ id: TX_1, amount: -1250, date: '2026-05-12' }),
      { excludeTransactionIds: [TX_1], excludeJournalEntryIds: [JE_1] },
    )
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })

  it('names a covering samlingsverifikat as such and points at link or ignore (issue #101)', async () => {
    vi.mocked(detectBookingDuplicate).mockResolvedValueOnce({
      ...CANDIDATE,
      journal_entry_id: 'je-sam',
      voucher_label: 'A57',
      entry_date: '2026-05-31',
      description: 'Stripe försäljning maj',
      amount: 3477,
      account_number: '1686',
      covering: { booked: 3477, held: 0, unlinked: 3477 },
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [ROW], error: null }) // transactions fetch
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)

    const err = await bulkBook
      .execute({ tx_ids: [TX_1], ...NEW_ENTRY }, 'company-1', 'user-1', supabase as never)
      .catch((e: unknown) => e)

    expect(getStructuredError(err).code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect((err as Error).message).toContain('samlingsverifikat A57 (2026-05-31)')
    expect((err as Error).message).toContain('3477 SEK on 1686')
    expect((err as Error).message).toContain('gnubok_reconcile_match')
    expect((err as Error).message).toContain('ignore it once the user agrees that it is a copy (gnubok_ignore_transaction)')
    expect((err as Error).message).toContain('force=true')
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })

  it('stages with force=true and carries the override to the approval', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [ROW], error: null }) // transactions fetch
    enqueue({
      data: {
        id: JE_1,
        entry_date: '2026-05-12',
        status: 'posted',
        journal_entry_lines: [
          { account_number: '2440', debit_amount: 1250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1250 },
        ],
      },
      error: null,
    }) // link target: its 1930 leg is the row's -1 250
    enqueue({ data: [], error: null }) // the row's ledger: no cash account, 1930
    enqueue({ data: null, error: null }) // resolvePeriodStatusForDate: 2 layers
    enqueue({ data: null, error: null })
    enqueue({ data: [], error: null }) // open operations on these rows: none (crm#1264)
    enqueue({ data: { id: 'op-dup' }, error: null }) // pending_operations insert
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)

    await bulkBook.execute(
      { tx_ids: [TX_1], existing_journal_entry_id: JE_1, force: true },
      'company-1',
      'user-1',
      supabase as never,
    )

    // Read once at staging, for the approval card; the approval re-detects
    // and records the dismissal.
    expect(detectBookingDuplicate).toHaveBeenCalledTimes(1)
    const inserts = findCalls('pending_operations', 'insert')
    expect(inserts).toHaveLength(1)
    expect((inserts[0]![0] as { params: Record<string, unknown> }).params).toEqual({
      tx_ids: [TX_1],
      existing_journal_entry_id: JE_1,
      force: true,
    })
  })

  it('refuses a link target that is not posted, before staging', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [ROW], error: null }) // transactions fetch
    enqueue({ data: { id: JE_1, entry_date: '2026-05-12', status: 'draft' }, error: null }) // link target

    const err = await bulkBook
      .execute({ tx_ids: [TX_1], existing_journal_entry_id: JE_1 }, 'company-1', 'user-1', supabase as never)
      .catch((e: unknown) => e)

    expect(getStructuredError(err).code).toBe('BULK_BOOK_VOUCHER_NOT_POSTED')
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })

  it('refuses a new samlingsverifikat over foreign-currency rows the approval could never post (the hand-written tool staged it)', async () => {
    const err = await stage(
      [{ id: TX_1, amount: -100, currency: 'EUR', date: '2026-05-12', journal_entry_id: null }],
      NEW_ENTRY,
    ).catch((e: unknown) => e)
    expect(getStructuredError(err).code).toBe('BULK_BOOK_FOREIGN_CURRENCY')
  })
})

/**
 * Rows in another currency (a Stripe balance in USD) linked to one posted
 * verifikat: measured in their currency against the verifikat's lines on
 * their account, so the staging refuses what the RPC would and stages the rest.
 */
describe('gnubok_bulk_book_transactions: a link of rows in another currency', () => {
  const usdRow = (id: string, amount: number) => ({
    id,
    amount,
    currency: 'USD',
    date: '2026-12-01',
    journal_entry_id: null,
    description: 'Stripe charge',
    cash_account_id: 'cash-1932',
  })
  const day = (line: Record<string, unknown>) => ({
    data: {
      id: JE_1,
      entry_date: '2026-12-01',
      status: 'posted',
      source_type: 'webshop_order',
      journal_entry_lines: [line, { account_number: '3105', debit_amount: 0, credit_amount: 1312.5, currency: 'USD', amount_in_currency: 125 }],
    },
    error: null,
  })

  it('stages a link of USD rows to a day whose line states their sum in USD', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [usdRow(TX_1, 100), usdRow(TX_2, 25)], error: null }) // transactions fetch
    enqueue(day({ account_number: '1932', debit_amount: 1312.5, credit_amount: 0, currency: 'USD', amount_in_currency: 125 }))
    enqueue({ data: { ledger_account: '1932', currency: 'USD' }, error: null }) // the rows' cash account
    enqueue({ data: null, error: null }) // resolvePeriodStatusForDate: 2 layers
    enqueue({ data: null, error: null })
    enqueue({ data: [], error: null }) // open operations on these rows: none
    enqueue({ data: { id: 'op-usd' }, error: null }) // pending_operations insert

    await bulkBook.execute(
      { tx_ids: [TX_1, TX_2], existing_journal_entry_id: JE_1 },
      'company-1',
      'user-1',
      supabase as never,
    )

    expect(findCalls('pending_operations', 'insert')).toHaveLength(1)
  })

  it('refuses a day whose line on the account states no USD amount, and stages nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [usdRow(TX_1, 100), usdRow(TX_2, 25)], error: null })
    enqueue(day({ account_number: '1932', debit_amount: 1312.5, credit_amount: 0, currency: 'SEK', amount_in_currency: null }))
    enqueue({ data: { ledger_account: '1932', currency: 'USD' }, error: null })

    const err = await bulkBook
      .execute({ tx_ids: [TX_1, TX_2], existing_journal_entry_id: JE_1 }, 'company-1', 'user-1', supabase as never)
      .catch((e: unknown) => e)

    expect(getStructuredError(err).code).toBe('BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT')
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })

  it('names both amounts in the currency when the rows do not sum to the line', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [usdRow(TX_1, 100), usdRow(TX_2, 20)], error: null })
    enqueue(day({ account_number: '1932', debit_amount: 1312.5, credit_amount: 0, currency: 'USD', amount_in_currency: 125 }))
    enqueue({ data: { ledger_account: '1932', currency: 'USD' }, error: null })

    const err = await bulkBook
      .execute({ tx_ids: [TX_1, TX_2], existing_journal_entry_id: JE_1 }, 'company-1', 'user-1', supabase as never)
      .catch((e: unknown) => e as Error & { code?: string })

    expect((err as Error & { code?: string }).code).toBe('BULK_BOOK_AMOUNT_MISMATCH')
    expect((err as Error).message).toContain('own bank account 1932 by 120 USD (debit in, credit out); they move it by 125 USD')
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })
})

/**
 * crm#1501: the staging refused nothing and the approval failed with
 * BULK_BOOK_AMOUNT_MISMATCH. The dry run now asks the RPC's bank net, so the
 * agent hears it at staging, with the doors that book a transfer between own
 * accounts; nothing is staged.
 */
describe('gnubok_bulk_book_transactions: bank net and accounts at stage (crm#1501)', () => {
  const OUT = { id: TX_1, amount: -5000, currency: 'SEK', date: '2026-10-20', journal_entry_id: null, cash_account_id: 'cash-1930' }

  it('refuses a transfer between own cash accounts, naming categorize + link, and stages nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [OUT], error: null }) // transactions fetch
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1930', is_active: true }, { account_number: '1931', is_active: true }], error: null }) // chart
    enqueue({ data: [], error: null }) // account_dimension_rules
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // the row's cash account

    const err = await bulkBook
      .execute(
        {
          tx_ids: [TX_1],
          entry_description: 'Överföring',
          manual_lines: [
            { account_number: '1931', debit_amount: 5000, credit_amount: 0, currency: 'SEK' },
            { account_number: '1930', debit_amount: 0, credit_amount: 5000, currency: 'SEK' },
          ],
        },
        'company-1',
        'user-1',
        supabase as never,
      )
      .catch((e: unknown) => e as Error & { code?: string })

    expect((err as Error & { code?: string }).code).toBe('BULK_BOOK_AMOUNT_MISMATCH')
    expect((err as Error).message).toContain("transfer between the company's own cash accounts (1930 and 1931)")
    expect((err as Error).message).toContain('gnubok_categorize_transaction (account_override "1931")')
    expect((err as Error).message).toContain('gnubok_link_transaction_to_journal_entry')
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })

  it('names the account and both amounts for a plain mismatch', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [OUT], error: null })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1930', is_active: true }, { account_number: '6570', is_active: true }], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null })

    const err = await bulkBook
      .execute(
        {
          tx_ids: [TX_1],
          entry_description: 'Bankavgift',
          manual_lines: [
            { account_number: '6570', debit_amount: 4000, credit_amount: 0, currency: 'SEK' },
            { account_number: '1930', debit_amount: 0, credit_amount: 4000, currency: 'SEK' },
          ],
        },
        'company-1',
        'user-1',
        supabase as never,
      )
      .catch((e: unknown) => e as Error & { code?: string })

    expect((err as Error).message).toContain('own bank account 1930 by -5000 (debit in, credit out); they move it by -4000')
  })

  const EU_SERVICE = {
    tx_ids: [TX_1],
    entry_description: 'Tjänst från EU',
    manual_lines: [
      { account_number: '2645', debit_amount: 5000, credit_amount: 0, currency: 'SEK' },
      { account_number: '1930', debit_amount: 0, credit_amount: 5000, currency: 'SEK' },
    ],
  }

  it('names the deactivated accounts and the tool that activates them, and asks for the user', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [OUT], error: null })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1930', is_active: true }, { account_number: '2645', is_active: false }], error: null })

    const err = await bulkBook
      .execute(EU_SERVICE, 'company-1', 'user-1', supabase as never)
      .catch((e: unknown) => e as Error & { code?: string })

    expect((err as Error & { code?: string }).code).toBe('BULK_BOOK_INVALID_ACCOUNT')
    // The single door's own words (lib/bookkeeping/unusable-accounts.ts).
    const error = getStructuredError(err)
    expect(error.message_en).toContain('Account 2645 is deactivated in the chart of accounts. Ask the user')
    expect(error.remediation).toMatchObject({ tool: 'gnubok_activate_accounts', args: { account_numbers: ['2645'] } })
  })

  it('refuses a number outside the chart and BAS 2026, and leaves out the BAS account the approval would add', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [OUT], error: null })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1930', is_active: true }], error: null }) // neither 4020 nor 2645 in the chart

    const err = await bulkBook
      .execute(
        {
          ...EU_SERVICE,
          manual_lines: [
            { account_number: '2645', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
            { account_number: '4020', debit_amount: 4000, credit_amount: 0, currency: 'SEK' },
            EU_SERVICE.manual_lines[1],
          ],
        },
        'company-1',
        'user-1',
        supabase as never,
      )
      .catch((e: unknown) => e)

    const error = getStructuredError(err)
    expect(error.code).toBe('BULK_BOOK_INVALID_ACCOUNT')
    expect(error.message_en).toContain('Account 4020 is in neither the chart of accounts nor BAS 2026')
    expect(error.message_en).not.toContain('2645')
    expect(error.remediation).toMatchObject({ tool: 'gnubok_create_account', args: { account_number: '4020' } })
  })
})

/**
 * crm#1901: the refusal for a feed row on a day the books already hold said
 * only "already booked". An agent found the boundary by staging day after
 * day and blamed a verifikat that did not set it. One verifikat is all or
 * nothing, so the call is still refused as a whole; the answer names the
 * refused rows, the day, what holds it, and the rows a retry may carry.
 */
describe('gnubok_bulk_book_transactions: a feed row on a day the books already hold', () => {
  const STRIPE_ROW = {
    id: TX_1,
    amount: -100,
    currency: 'SEK',
    date: '2026-05-12',
    journal_entry_id: null,
    cash_account_id: 'cash-1686',
    import_source: 'stripe',
  }
  const BANK_ROW = { id: TX_2, amount: -200, currency: 'SEK', date: '2026-05-12', journal_entry_id: null, cash_account_id: 'cash-1930' }

  async function refused(coverage: Record<string, unknown>) {
    ledgerCoverage.mockResolvedValue(coverage)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [STRIPE_ROW, BANK_ROW], error: null }) // transactions fetch
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows
    enqueue({
      data: [
        { account_number: '6570', is_active: true },
        { account_number: '1930', is_active: true },
      ],
      error: null,
    }) // chart_of_accounts
    enqueue({ data: { ledger_account: '1686', currency: 'SEK' }, error: null }) // the Stripe row's cash account
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // the bank row's cash account
    const err = await bulkBook
      .execute({ tx_ids: [TX_1, TX_2], ...NEW_ENTRY }, 'company-1', 'user-1', supabase as never)
      .catch((e: unknown) => e as Error & { code?: string })
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
    return err as Error & { code?: string }
  }

  it('names the refused row, the day the imported ledger reaches, and the row a retry may carry', async () => {
    const err = await refused({ through: '2026-05-12', source: 'migrated_ledger' })

    expect(err.code).toBe('BULK_BOOK_LEDGER_DAY_COVERED')
    expect(err.message).toContain('Nothing was staged.')
    expect(err.message).toContain('reaches 2026-05-12 (its last imported verifikat, on any account)')
    expect(err.message).toContain(`Refused for that reason: ${TX_1}.`)
    expect(err.message).toContain('force does not lift this refusal')
    expect(err.message).toContain('ignore them once the user agrees that they are copies (gnubok_ignore_transaction)')
    expect(err.message).toContain(`Not affected: ${TX_2}. Stage those in a call of their own.`)
    expect(getStructuredError(err)).toMatchObject({ code: 'BULK_BOOK_LEDGER_DAY_COVERED', retryable: false })
  })

  it('names the hand-entered verifikat on the settlement account when that sets the day', async () => {
    const err = await refused({
      through: '2026-05-31',
      source: 'manual_voucher',
      voucher: { journal_entry_id: JE_1, voucher_label: 'A57' },
    })

    expect(err.code).toBe('BULK_BOOK_LEDGER_DAY_COVERED')
    expect(err.message).toContain('Account 1686 has a hand-entered verifikat dated 2026-05-31 (A57).')
  })
})
