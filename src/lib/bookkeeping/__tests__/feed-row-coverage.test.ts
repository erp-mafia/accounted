import { beforeEach, describe, expect, it, vi } from 'vitest'

const covered = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bookkeeping/ledger-coverage', () => ({ ledgerCoverage: covered }))
// For the tests that run the real ledgerCoverage over a fake ledger.
vi.mock('@/lib/bookkeeping/migration-coverage-end', () => ({ fetchMigrationCoverageEnd: vi.fn(async () => null) }))
vi.mock('@/lib/bookkeeping/entry-lines', () => ({ fetchEntryLines: vi.fn() }))

import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { coveredDayMessage, coveredDayReason, coveredFeedRows, isFeedConnectorRow, type CoveredFeedRows } from '../feed-row-coverage'
import { fakeLedger, type FakeVoucher } from './settlement-ledger.fake'

const supabase = {} as never
const ledgerOf = (accounts: Record<string, string>) => (id: string) => accounts[id]

const MIGRATED: CoveredFeedRows = {
  settlement_account: '1686',
  covered_through: '2026-10-15',
  covered_by: 'migrated_ledger',
  transaction_ids: ['early'],
}
const BY_HAND: CoveredFeedRows = {
  settlement_account: '1686',
  covered_through: '2026-10-15',
  covered_by: 'manual_voucher',
  covering_voucher: { journal_entry_id: 'je-1', voucher_label: 'A12' },
  transaction_ids: ['early', 'same-day'],
}

beforeEach(() => {
  covered.mockReset()
})

describe('isFeedConnectorRow', () => {
  it('is a Stripe row or a payment feed row, never a bank, bank-file or manual row', () => {
    expect(isFeedConnectorRow({ import_source: 'stripe' })).toBe(true)
    expect(isFeedConnectorRow({ import_source: 'payment_feed' })).toBe(true)
    for (const import_source of [null, undefined, 'camt053', 'csv_seb', 'enable_banking', 'manual']) {
      expect(isFeedConnectorRow({ import_source })).toBe(false)
    }
  })
})

describe('coveredFeedRows', () => {
  it('reads once per settlement account from the earliest feed row and names every covered row, earliest first', async () => {
    covered.mockResolvedValue({
      through: '2026-10-15',
      source: 'manual_voucher',
      voucher: { journal_entry_id: 'je-1', voucher_label: 'A12' },
    })
    const result = await coveredFeedRows(
      supabase,
      'company-1',
      [
        { id: 'late', date: '2026-10-20', import_source: 'stripe' },
        { id: 'same-day', date: '2026-10-15T08:00:00Z', import_source: 'stripe' },
        { id: 'early', date: '2026-10-10', import_source: 'stripe' },
        { id: 'bank', date: '2026-10-01', import_source: null },
      ],
      ledgerOf({ late: '1686', 'same-day': '1686', early: '1686', bank: '1930' }),
    )
    // The row after the covered day and the bank row are left out (crm#1901).
    expect(result).toEqual([BY_HAND])
    expect(covered).toHaveBeenCalledTimes(1)
    expect(covered).toHaveBeenCalledWith(supabase, 'company-1', ['1686'], '2026-10-10')
  })

  it("refuses a payment feed's row on a day the books already hold on its account, as a Stripe row", async () => {
    covered.mockResolvedValue({ through: '2026-10-15', source: 'migrated_ledger' })
    const result = await coveredFeedRows(
      supabase,
      'company-1',
      [
        { id: 'feed-early', date: '2026-10-10', import_source: 'payment_feed' },
        { id: 'feed-late', date: '2026-10-20', import_source: 'payment_feed' },
      ],
      ledgerOf({ 'feed-early': '1941', 'feed-late': '1941' }),
    )
    expect(result).toEqual([
      { settlement_account: '1941', covered_through: '2026-10-15', covered_by: 'migrated_ledger', transaction_ids: ['feed-early'] },
    ])
    expect(covered).toHaveBeenCalledWith(supabase, 'company-1', ['1941'], '2026-10-10')
  })

  it('answers each settlement account with its own day and source', async () => {
    covered.mockImplementation(async (...args: unknown[]) =>
      (args[2] as string[])[0] === '1686' ? { through: '2026-10-15', source: 'migrated_ledger' } : null,
    )
    const result = await coveredFeedRows(
      supabase,
      'company-1',
      [
        { id: 'early', date: '2026-10-10', import_source: 'stripe' },
        { id: 'other', date: '2026-10-10', import_source: 'stripe' },
      ],
      ledgerOf({ early: '1686', other: '1687' }),
    )
    expect(result).toEqual([MIGRATED])
    expect(covered).toHaveBeenCalledTimes(2)
  })

  it('lets a feed row after the covered day through', async () => {
    covered.mockResolvedValue({ through: '2026-10-15', source: 'migrated_ledger' })
    const result = await coveredFeedRows(
      supabase,
      'company-1',
      [{ id: 'late', date: '2026-10-20T00:00:00Z', import_source: 'stripe' }],
      ledgerOf({ late: '1686' }),
    )
    expect(result).toEqual([])
  })

  it('answers nothing without reading when nothing is covered or no row is a feed row', async () => {
    covered.mockResolvedValue(null)
    expect(
      await coveredFeedRows(supabase, 'company-1', [{ id: 'a', date: '2026-10-01', import_source: 'stripe' }], ledgerOf({ a: '1686' })),
    ).toEqual([])
    covered.mockReset()
    expect(
      await coveredFeedRows(supabase, 'company-1', [{ id: 'b', date: '2026-10-01', import_source: null }], ledgerOf({ b: '1930' })),
    ).toEqual([])
    expect(covered).not.toHaveBeenCalled()
  })
})

// Stripe day vouchers staged per day (sales, then fees) and approved in any
// order: each samlingsverifikat bulk book posted counted as a hand-entered
// voucher on 1686, so the fees of its own day and every earlier day were
// refused after it. Run over the real ledgerCoverage.
describe('coveredFeedRows after samlingsverifikat made by bulk book', () => {
  const stripe = (id: string, date: string) => ({ id, date, import_source: 'stripe' })
  const on1686 = () => '1686'
  const bulkBooked = (id: string, day: string, n: number): FakeVoucher => ({
    id,
    entry_date: day,
    voucher_number: n,
    // Its one line on 1686 (the fake's default net 100) books exactly this row.
    bank_booking_context: [{ transaction_id: `${id}-row`, settlement_account: '1686', amount: 100 }],
  })

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@/lib/bookkeeping/ledger-coverage')>(
      '@/lib/bookkeeping/ledger-coverage',
    )
    covered.mockImplementation(actual.ledgerCoverage)
  })

  it('books a second samlingsverifikat for the same day', async () => {
    // The day's sales are booked; its fees come next.
    vi.mocked(fetchEntryLines).mockImplementation(fakeLedger([bulkBooked('je-sales', '2026-11-16', 41)]))
    expect(await coveredFeedRows(supabase, 'company-1', [stripe('fee', '2026-11-16')], on1686)).toEqual([])
  })

  it('books an earlier day after a later one', async () => {
    vi.mocked(fetchEntryLines).mockImplementation(
      fakeLedger([bulkBooked('je-16', '2026-11-16', 41), bulkBooked('je-28', '2026-11-28', 53)]),
    )
    expect(
      await coveredFeedRows(supabase, 'company-1', [stripe('sale', '2026-11-02'), stripe('fee', '2026-11-02')], on1686),
    ).toEqual([])
  })

  it('still refuses the days a hand-entered verifikat on the account holds', async () => {
    vi.mocked(fetchEntryLines).mockImplementation(
      fakeLedger([
        { id: 'je-hand', entry_date: '2026-11-10', voucher_number: 35 },
        bulkBooked('je-16', '2026-11-16', 41),
      ]),
    )
    const result = await coveredFeedRows(
      supabase,
      'company-1',
      [stripe('held', '2026-11-02'), stripe('same-day', '2026-11-10'), stripe('after', '2026-11-12')],
      on1686,
    )
    expect(result).toEqual([
      {
        settlement_account: '1686',
        covered_through: '2026-11-10',
        covered_by: 'manual_voucher',
        covering_voucher: { journal_entry_id: 'je-hand', voucher_label: 'A35' },
        transaction_ids: ['held', 'same-day'],
      },
    ])
  })
})

describe('a mailed SIE file\'s verifikat on the settlement account (lib/import/sie-mail-proposal.ts)', () => {
  const on1686 = ledgerOf({ held: '1686', 'same-day': '1686', after: '1686' })
  const stripe = (id: string, date: string) => ({ id, date, import_source: 'stripe' })

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@/lib/bookkeeping/ledger-coverage')>(
      '@/lib/bookkeeping/ledger-coverage',
    )
    covered.mockImplementation(actual.ledgerCoverage)
  })

  it('refuses the days it holds on that account, as a hand-entered verifikat does, and names it', async () => {
    // A card provider mails its days: no migration, so only its own account.
    vi.mocked(fetchEntryLines).mockImplementation(
      fakeLedger([{ id: 'k-1', entry_date: '2026-11-10', voucher_series: 'K', voucher_number: 7, source_type: 'import', mailed_file: true }]),
    )
    const result = await coveredFeedRows(
      supabase,
      'company-1',
      [stripe('held', '2026-11-02'), stripe('same-day', '2026-11-10'), stripe('after', '2026-11-12')],
      on1686,
    )
    expect(result).toEqual([
      {
        settlement_account: '1686',
        covered_through: '2026-11-10',
        covered_by: 'mailed_file',
        covering_voucher: { journal_entry_id: 'k-1', voucher_label: 'K7' },
        transaction_ids: ['held', 'same-day'],
      },
    ])
  })

  it('refuses nothing on an account it does not book', async () => {
    vi.mocked(fetchEntryLines).mockImplementation(
      fakeLedger([{ id: 'k-1', entry_date: '2026-11-10', voucher_number: 7, source_type: 'import', mailed_file: true, accounts: ['1910'] }]),
    )
    expect(await coveredFeedRows(supabase, 'company-1', [stripe('held', '2026-11-02')], on1686)).toEqual([])
  })
})

describe('coveredDayReason', () => {
  it('names the migrated ledger and its last day, so nobody blames a verifikat that did not set it', () => {
    const reason = coveredDayReason(MIGRATED)
    expect(reason.sv).toBe(
      'Bokföringen du importerade från ditt förra program når till och med 2026-10-15 (dess sista verifikat). Verifikat som det förra programmet daterade efter importen räknas inte. Transaktioner som hämtats till konto 1686 räknas som redan bokförda där till och med den dagen.',
    )
    expect(reason.en).toContain('reaches 2026-10-15 (its last imported verifikat, on any account)')
  })

  it('names a mailed SIE file\'s verifikat on the settlement account as such', () => {
    const reason = coveredDayReason({
      settlement_account: '1686',
      covered_through: '2026-11-10',
      covered_by: 'mailed_file',
      covering_voucher: { journal_entry_id: 'k-1', voucher_label: 'K7' },
    })
    expect(reason.sv).toContain('SIE-fil som mejlades till inkorgen, daterat 2026-11-10 (K7)')
    expect(reason.en).toContain('an SIE file mailed to the inbox, dated 2026-11-10 (K7)')
  })

  it('names the hand-entered verifikat on the settlement account', () => {
    const reason = coveredDayReason(BY_HAND)
    expect(reason.sv).toContain('Konto 1686 har ett manuellt verifikat daterat 2026-10-15 (A12).')
    expect(reason.en).toContain('Account 1686 has a hand-entered verifikat dated 2026-10-15 (A12).')
  })
})

describe('coveredDayMessage', () => {
  it('speaks of the one row at the single-row door', () => {
    const message = coveredDayMessage([MIGRATED], 1)
    expect(message.sv).toContain('Det gäller den här raden. Koppla den till verifikatet som innehåller den eller ignorera den')
    expect(message.en).toContain('That holds for this row.')
  })

  it('counts the refused rows of a selection and says the others are not affected', () => {
    const message = coveredDayMessage([BY_HAND], 5)
    expect(message.sv).toContain('Det gäller 2 av 5 rader i urvalet.')
    expect(message.sv).toContain('De övriga 3 berörs inte och kan bokföras för sig.')
    expect(message.en).toContain('That holds for 2 of the 5 selected rows.')
    expect(message.en).toContain('The other 3 are not affected and can be booked on their own.')
  })

  it('says so when every selected row is covered', () => {
    const message = coveredDayMessage([BY_HAND], 2)
    expect(message.sv).toContain('Det gäller alla rader i urvalet.')
    expect(message.sv).not.toContain('övriga')
  })
})
