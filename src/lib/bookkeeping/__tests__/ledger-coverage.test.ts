import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('@/lib/bookkeeping/ledger-coverage')

vi.mock('@/lib/bookkeeping/migration-coverage-end', () => ({
  fetchMigrationCoverageEnd: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/entry-lines', () => ({
  fetchEntryLines: vi.fn(),
}))

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchMigrationCoverageEnd } from '@/lib/bookkeeping/migration-coverage-end'
import { fetchEntryLines, type FetchEntryLinesOptions } from '@/lib/bookkeeping/entry-lines'
import { ledgerCoverage, ledgerCoveredThrough } from '../ledger-coverage'
import { fakeLedger, type FakeVoucher } from './settlement-ledger.fake'

const supabase = {} as SupabaseClient

/** Hand-entered vouchers A1, A2, ... on 1686, one per day given. */
function handVouchers(...days: string[]) {
  vi.mocked(fetchEntryLines).mockResolvedValueOnce(
    days.map((day, i) => ({
      account_number: '1686',
      journal_entry: { id: `je-${i + 1}`, entry_date: day, voucher_series: 'A', voucher_number: i + 1 },
    })),
  )
}

/** Run a filter callback against a builder that records each call. */
function recordFilters(filter: (q: unknown) => unknown): Array<[string, unknown[]]> {
  const calls: Array<[string, unknown[]]> = []
  const builder: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_t, prop) => (...args: unknown[]) => {
        calls.push([String(prop), args])
        return builder
      },
    },
  )
  filter(builder)
  return calls
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(fetchMigrationCoverageEnd).mockResolvedValue(null)
  vi.mocked(fetchEntryLines).mockResolvedValue([])
})

describe('ledgerCoveredThrough', () => {
  it('is null when nothing from the day on is booked outside the feed', async () => {
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBeNull()
  })

  it('reaches the last hand-entered voucher on the settlement account (crm#1386)', async () => {
    // A samlingsverifikat for 1-17 October, dated the 17th.
    handVouchers('2026-10-09', '2026-10-17')
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-17')).toBe('2026-10-17')

    const options = vi.mocked(fetchEntryLines).mock.calls[0][0] as FetchEntryLinesOptions
    expect(recordFilters(options.filterEntries)).toEqual([
      ['eq', ['company_id', 'company-1']],
      ['eq', ['status', 'posted']],
      ['eq', ['source_type', 'manual']],
      ['gte', ['entry_date', '2026-10-17']],
    ])
    expect(options.entryColumns).toContain('bank_booking_context')
    expect(options.lineColumns).toBe('account_number, debit_amount, credit_amount')
    expect(recordFilters(options.filterLines!)).toEqual([['in', ['account_number', ['1686']]]])
  })

  it('reads a mailed SIE file\'s verifikat on the settlement account through imported_entries, per account', async () => {
    vi.mocked(fetchEntryLines).mockImplementation(async (options) =>
      (options.entryTable === 'imported_entries'
        ? [{ account_number: '1686', journal_entry: { id: 'k-1', entry_date: '2026-10-20', voucher_series: 'K', voucher_number: 7 } }]
        : []) as never)
    expect(await ledgerCoverage(supabase, 'company-1', ['1686'], '2026-10-01')).toEqual({
      through: '2026-10-20',
      source: 'mailed_file',
      voucher: { journal_entry_id: 'k-1', voucher_label: 'K7' },
    })
    const mailed = vi.mocked(fetchEntryLines).mock.calls
      .map(([options]) => options as FetchEntryLinesOptions)
      .find((options) => options.entryTable === 'imported_entries')!
    expect(mailed.entryTable).toBe('imported_entries')
    expect(recordFilters(mailed.filterEntries)).toEqual([
      ['eq', ['mailed_file', true]],
      ['eq', ['company_id', 'company-1']],
      ['eq', ['status', 'posted']],
      ['gte', ['entry_date', '2026-10-01']],
    ])
    expect(recordFilters(mailed.filterLines!)).toEqual([['in', ['account_number', ['1686']]]])
  })

  /** One voucher dated 2026-10-20 with the given lines and bank_booking_context. */
  function contextVoucher(
    lines: Array<[account: string, debit: number, credit: number]>,
    context: Array<{ settlement_account: string; amount: number; currency?: string }>,
  ) {
    const entry = {
      id: 'je-1',
      entry_date: '2026-10-20',
      voucher_series: 'A',
      voucher_number: 1,
      bank_booking_context: context,
    }
    vi.mocked(fetchEntryLines).mockResolvedValueOnce(
      lines.map(([account_number, debit_amount, credit_amount]) => ({
        account_number,
        debit_amount,
        credit_amount,
        journal_entry: entry,
      })),
    )
  }

  it('leaves out lines that move exactly the voucher\'s own rows on the account, row by row', async () => {
    contextVoucher(
      [['1686', 125, 0], ['1686', 0, 5.25]],
      [{ settlement_account: '1686', amount: 125 }, { settlement_account: '1686', amount: -5.25 }],
    )
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBeNull()
  })

  it('leaves out one line that moves the voucher\'s own rows netted', async () => {
    contextVoucher(
      [['1686', 119.75, 0]],
      [{ settlement_account: '1686', amount: 125 }, { settlement_account: '1686', amount: -5.25 }],
    )
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBeNull()
  })

  it('matches only the rows named on the account when the voucher also names a row on another', async () => {
    contextVoucher(
      [['1686', 125, 0]],
      [{ settlement_account: '1686', amount: 125 }, { settlement_account: '1930', amount: 800 }],
    )
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBeNull()
  })

  it('counts a voucher that names one row but books more on the account (a period entered by hand)', async () => {
    contextVoucher([['1686', 500, 0]], [{ settlement_account: '1686', amount: 125 }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBe('2026-10-20')
  })

  it('counts a voucher whose lines on the account go both ways and net to its one named row', async () => {
    contextVoucher([['1686', 500, 0], ['1686', 0, 375]], [{ settlement_account: '1686', amount: 125 }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBe('2026-10-20')
  })

  it('leaves out the 1686 line of a payout booked from its row on 1930 (the transfer off 1686)', async () => {
    contextVoucher([['1686', 0, 800]], [{ settlement_account: '1930', amount: 800 }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBeNull()
  })

  it('counts the 1686 lines of a payout on 1930 that also books the period\'s sales there', async () => {
    contextVoucher([['1686', 125, 0], ['1686', 0, 125]], [{ settlement_account: '1930', amount: 121.25 }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBe('2026-10-20')
  })

  it('counts the 1686 lines of a payout on 1930 that books sales there and still nets to the payout', async () => {
    contextVoucher([['1686', 125, 0], ['1686', 0, 925]], [{ settlement_account: '1930', amount: 800 }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBe('2026-10-20')
  })

  it('counts 1686 lines that go both ways though they net to the mirror of rows on 1930', async () => {
    contextVoucher(
      [['1686', 0, 1000], ['1686', 200, 0]],
      [{ settlement_account: '1930', amount: 1000 }, { settlement_account: '1930', amount: -200 }],
    )
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBe('2026-10-20')
  })

  it('counts a voucher whose row on the account is in another currency, whatever its figure', async () => {
    contextVoucher([['1686', 100, 0]], [{ settlement_account: '1686', amount: 100, currency: 'EUR' }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBe('2026-10-20')
  })

  it('counts a 1686 line that mirrors a payout row in another currency on another account', async () => {
    contextVoucher([['1686', 0, 800]], [{ settlement_account: '1932', amount: 800, currency: 'EUR' }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBe('2026-10-20')
  })

  it('matches its kronor row on the account though it also names a foreign row on another', async () => {
    contextVoucher(
      [['1686', 125, 0]],
      [
        { settlement_account: '1686', amount: 125, currency: 'SEK' },
        { settlement_account: '1932', amount: 800, currency: 'EUR' },
      ],
    )
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBeNull()
  })

  it('reads a row without a currency as kronor', async () => {
    contextVoucher([['1686', 125, 0]], [{ settlement_account: '1686', amount: 125 }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBeNull()
  })

  it('counts a 1686 line that moves more than the payout it was booked from', async () => {
    contextVoucher([['1686', 0, 800]], [{ settlement_account: '1930', amount: 790 }])
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBe('2026-10-20')
  })

  it('reaches the end of the migrated ledger on any account', async () => {
    vi.mocked(fetchMigrationCoverageEnd).mockResolvedValueOnce('2026-09-28')
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2024-01-01')).toBe('2026-09-28')
  })

  it('ignores a migration that ended before the chosen day', async () => {
    vi.mocked(fetchMigrationCoverageEnd).mockResolvedValueOnce('2026-09-04')
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-17')).toBeNull()
  })

  it('takes the later of the two', async () => {
    vi.mocked(fetchMigrationCoverageEnd).mockResolvedValueOnce('2026-09-04')
    handVouchers('2026-09-30')
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-09-01')).toBe('2026-09-30')
  })

  it('reads no hand vouchers for a connector without a settlement account', async () => {
    expect(await ledgerCoveredThrough(supabase, 'company-1', [], '2026-10-01')).toBeNull()
    expect(fetchEntryLines).not.toHaveBeenCalled()
  })

  it('throws when the vouchers cannot be read: the floor is never guessed', async () => {
    vi.mocked(fetchEntryLines).mockRejectedValueOnce(new Error('statement timeout'))
    await expect(ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).rejects.toThrow(
      'statement timeout',
    )
  })
})

// crm#1901: a refusal that says only "already booked" leaves the day and its
// source to be found by probing; the coverage names both.
describe('ledgerCoverage', () => {
  it('names the migrated ledger when its last imported voucher sets the day', async () => {
    vi.mocked(fetchMigrationCoverageEnd).mockResolvedValueOnce('2026-11-13')
    // A hand-entered voucher earlier in the range does not set it.
    handVouchers('2026-11-02')
    expect(await ledgerCoverage(supabase, 'company-1', ['1686'], '2026-10-29')).toEqual({
      through: '2026-11-13',
      source: 'migrated_ledger',
    })
  })

  it('names the hand-entered voucher that sets the day', async () => {
    vi.mocked(fetchMigrationCoverageEnd).mockResolvedValueOnce('2026-09-04')
    handVouchers('2026-09-12', '2026-09-30')
    expect(await ledgerCoverage(supabase, 'company-1', ['1686'], '2026-09-01')).toEqual({
      through: '2026-09-30',
      source: 'manual_voucher',
      voucher: { journal_entry_id: 'je-2', voucher_label: 'A2' },
    })
  })

  it('names the hand-entered voucher on a tie: it is the one a reader can open', async () => {
    vi.mocked(fetchMigrationCoverageEnd).mockResolvedValueOnce('2026-09-30')
    handVouchers('2026-09-30')
    expect(await ledgerCoverage(supabase, 'company-1', ['1686'], '2026-09-01')).toMatchObject({
      through: '2026-09-30',
      source: 'manual_voucher',
      voucher: { voucher_label: 'A1' },
    })
  })

  it('is null when nothing from the day on is booked outside the feed', async () => {
    vi.mocked(fetchMigrationCoverageEnd).mockResolvedValueOnce('2026-09-04')
    expect(await ledgerCoverage(supabase, 'company-1', ['1686'], '2026-10-17')).toBeNull()
  })
})

// A samlingsverifikat bulk book makes over feed rows is source_type 'manual'
// too, but it books the rows its bank_booking_context names: counted, it
// refused every feed row of its own day or an earlier day booked after it.
describe('a samlingsverifikat made by bulk book', () => {
  const bulkBooked = (id: string, day: string, n: number): FakeVoucher => ({
    id,
    entry_date: day,
    voucher_number: n,
    // Its one line on 1686 (the fake's default net 100) books exactly this row.
    bank_booking_context: [{ transaction_id: `${id}-row`, settlement_account: '1686', amount: 100 }],
  })

  it('is not hand-entered coverage of its day', async () => {
    vi.mocked(fetchEntryLines).mockImplementation(fakeLedger([bulkBooked('je-bulk', '2026-11-16', 41)]))
    expect(await ledgerCoverage(supabase, 'company-1', ['1686'], '2026-11-01')).toBeNull()
  })

  it('leaves a hand-entered voucher on the account to set the day', async () => {
    vi.mocked(fetchEntryLines).mockImplementation(
      fakeLedger([
        { id: 'je-hand', entry_date: '2026-11-02', voucher_number: 30 },
        bulkBooked('je-bulk-1', '2026-11-16', 41),
        bulkBooked('je-bulk-2', '2026-11-28', 53),
      ]),
    )
    expect(await ledgerCoverage(supabase, 'company-1', ['1686'], '2026-11-01')).toEqual({
      through: '2026-11-02',
      source: 'manual_voucher',
      voucher: { journal_entry_id: 'je-hand', voucher_label: 'A30' },
    })
  })

  it('does not floor a backfill: its rows came from the feed, which knows them', async () => {
    vi.mocked(fetchEntryLines).mockImplementation(fakeLedger([bulkBooked('je-bulk', '2026-11-16', 41)]))
    expect(await ledgerCoveredThrough(supabase, 'company-1', ['1686'], '2026-10-01')).toBeNull()
  })
})
