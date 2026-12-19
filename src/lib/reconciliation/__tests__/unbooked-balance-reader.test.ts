import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const skattekontoRowsMock = vi.fn()
vi.mock('../skattekonto-reconciliation', () => ({
  readUnbookedSkattekontoRows: (...args: unknown[]) => skattekontoRowsMock(...args),
}))
vi.mock('@/lib/bookkeeping/ledger-balance', () => ({
  findOpeningBalanceFloor: vi.fn().mockResolvedValue(null),
}))

import { findOpeningBalanceFloor } from '@/lib/bookkeeping/ledger-balance'
import { bookedDepositInterval, readUnbookedMovements, UNBOOKED_READ_MAX_ROWS, type OpenBankRowForBalance } from '../unbooked-balance'

const COMPANY = 'company-1'
const TODAY = '2026-01-03'
const targets = [
  { cashAccountId: 'ca-1', ledgerAccount: '1930', currency: 'SEK', isPrimary: true },
  { cashAccountId: null, ledgerAccount: '1630', currency: 'SEK' },
]

const skvPayment = (amount: number, date: string, over: Partial<OpenBankRowForBalance> = {}): OpenBankRowForBalance => ({
  id: `pay-${date}-${amount}`,
  cash_account_id: 'ca-1',
  ledger_account: null,
  date,
  amount: -amount,
  amount_sek: null,
  currency: 'SEK',
  merchant_name: null,
  original_description: 'OCR 1234567890',
  description: 'OCR 1234567890',
  counterparty_account: '5050-1055',
  ...over,
})

describe('readUnbookedMovements', () => {
  beforeEach(() => {
    skattekontoRowsMock.mockReset()
    skattekontoRowsMock.mockResolvedValue({ open: [], upcoming: [] })
  })

  it('reads booked deposits from skattekonto_transactions with a verifikat, over the payments\' window', async () => {
    const { supabase, findCall, findCalls, tables } = createTableMockSupabase({
      open_bank_rows: { data: [skvPayment(4_000, '2026-01-02')] },
      skattekonto_transactions: { data: [{ id: 'skv-1', transaktionsdatum: '2025-12-31', belopp_skatteverket: 4_000, journal_entry_id: 'je-1' }] },
      journal_entries: { data: [{ id: 'je-1' }] },
    })

    const out = await readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)

    // The booked deposit from 31 December covers the payment: nothing is added twice.
    expect(out.skattekonto).toBe(0)
    expect(out.byCashAccount.get('ca-1')).toBe(-4_000)
    expect(tables()).not.toContain('skattekonto_rows')
    expect(findCalls('skattekonto_transactions', 'not')).toContainEqual(['journal_entry_id', 'is', null])
    expect(findCalls('skattekonto_transactions', 'eq')).toContainEqual(['status', 'booked'])
    // From the earliest payment less the bank's lag, not 1 January; never past today.
    expect(findCall('skattekonto_transactions', 'gte')).toEqual(['transaktionsdatum', '2025-12-28'])
    expect(findCall('skattekonto_transactions', 'lte')).toEqual(['transaktionsdatum', TODAY])
    // Paged in a stable order, never cut at 100.
    expect(findCall('skattekonto_transactions', 'order')).toEqual(['id', { ascending: true }])
    expect(findCall('skattekonto_transactions', 'range')).toBeDefined()
    expect(findCall('skattekonto_transactions', 'limit')).toBeUndefined()
  })

  it('only lets a deposit whose verifikat is posted cover a payment', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      open_bank_rows: { data: [skvPayment(4_000, '2026-01-02')] },
      // A booking whose commit failed keeps its draft link: the books do not hold this deposit.
      skattekonto_transactions: { data: [{ id: 'skv-1', transaktionsdatum: '2025-12-31', belopp_skatteverket: 4_000, journal_entry_id: 'je-draft' }] },
      journal_entries: { data: [] },
    })

    const out = await readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)

    // The open payment is not suppressed: its 4 000 reaches the skattekonto.
    expect(out.skattekonto).toBe(4_000)
    expect(out.byCashAccount.get('ca-1')).toBe(-4_000)
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['status', 'posted'])
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(findCalls('journal_entries', 'in')).toEqual([['id', ['je-draft']]])
  })

  it('reads the linked verifikat in slices', async () => {
    const deposits = Array.from({ length: 150 }, (_, i) => ({
      id: `skv-${i}`,
      transaktionsdatum: '2025-12-31',
      belopp_skatteverket: 1 + i,
      journal_entry_id: `je-${i}`,
    }))
    const { supabase, findCalls } = createTableMockSupabase({
      open_bank_rows: { data: [skvPayment(4_000, '2026-01-02')] },
      skattekonto_transactions: [{ data: deposits }, { data: [] }],
      journal_entries: { data: [] },
    })

    await readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)

    const slices = findCalls('journal_entries', 'in').map((args) => (args[1] as string[]).length)
    expect(slices).toEqual([100, 50])
  })

  it('throws when the posted-verifikat read fails, instead of guessing either way', async () => {
    const { supabase } = createTableMockSupabase({
      open_bank_rows: { data: [skvPayment(4_000, '2026-01-02')] },
      skattekonto_transactions: { data: [{ id: 'skv-1', transaktionsdatum: '2025-12-31', belopp_skatteverket: 4_000, journal_entry_id: 'je-1' }] },
      journal_entries: { data: null, error: { message: 'timeout', code: '57014' } },
    })
    await expect(readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)).rejects.toThrow(/posted journal entries/)
  })

  it('throws when the booked-deposit read fails, instead of counting a booked payment again', async () => {
    const { supabase } = createTableMockSupabase({
      open_bank_rows: { data: [skvPayment(4_000, '2026-01-02')] },
      skattekonto_transactions: { data: null, error: { message: 'timeout', code: '57014' } },
    })
    await expect(readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)).rejects.toBeTruthy()
  })

  it('does not read booked deposits without an open payment to Skatteverket', async () => {
    const { supabase, tables } = createTableMockSupabase({
      open_bank_rows: { data: [skvPayment(4_000, '2026-01-02', { original_description: 'Kortköp', description: 'Kortköp', counterparty_account: null })] },
    })
    await readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)
    expect(tables()).not.toContain('skattekonto_transactions')
  })

  it('bounds the skattekonto reads by its IB date and caps them', async () => {
    vi.mocked(findOpeningBalanceFloor).mockClear()
    vi.mocked(findOpeningBalanceFloor).mockImplementation(async (_s, _c, account) => (account === '1630' ? ({ date: '2025-01-01' } as never) : null))
    const { supabase } = createTableMockSupabase({ open_bank_rows: { data: [] } })
    try {
      await readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)
    } finally {
      vi.mocked(findOpeningBalanceFloor).mockResolvedValue(null)
    }
    expect(skattekontoRowsMock).toHaveBeenCalledWith(supabase, COMPANY, TODAY, { openingDate: '2025-01-01', maxRows: UNBOOKED_READ_MAX_ROWS })
    expect(UNBOOKED_READ_MAX_ROWS).toBe(20_000)
    // The skattekonto IB is read once, not again for the floors.
    expect(vi.mocked(findOpeningBalanceFloor).mock.calls.filter((c) => c[2] === '1630')).toHaveLength(1)
  })

  it('fails the third balance when a skattekonto read is past the cap, never a partial sum', async () => {
    skattekontoRowsMock.mockRejectedValue(new Error(`more than ${UNBOOKED_READ_MAX_ROWS} open skattekonto rows`))
    const { supabase } = createTableMockSupabase({ open_bank_rows: { data: [] } })
    await expect(readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)).rejects.toThrow(/open skattekonto rows/)
  })

  it('caps the open bank row read', async () => {
    const { supabase, findCalls } = createTableMockSupabase({ open_bank_rows: { data: [] } })
    await readUnbookedMovements(supabase as never, COMPANY, targets, TODAY)
    // Paged through range; the cap bounds how far it goes.
    expect(findCalls('open_bank_rows', 'range').length).toBeGreaterThan(0)
  })
})

describe('bookedDepositInterval', () => {
  it('spans the open payments less the bank lag to plus the crediting days, never past today', () => {
    expect(bookedDepositInterval([skvPayment(1, '2026-03-10'), skvPayment(2, '2026-02-01')], '2026-12-01')).toEqual({ from: '2026-01-27', to: '2026-03-24' })
    expect(bookedDepositInterval([skvPayment(1, '2026-03-10')], '2026-03-12')).toEqual({ from: '2026-03-05', to: '2026-03-12' })
  })

  it('is null without an outgoing payment to Skatteverket', () => {
    expect(bookedDepositInterval([skvPayment(-500, '2026-03-10')], '2026-03-12')).toBeNull()
    expect(bookedDepositInterval([], '2026-03-12')).toBeNull()
  })
})
