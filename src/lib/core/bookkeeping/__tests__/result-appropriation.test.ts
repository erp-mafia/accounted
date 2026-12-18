import { describe, it, expect, vi, beforeEach } from 'vitest'

// ============================================================
// Mock: client.from() returns a fresh chainable builder whose
// terminal maybeSingle()/single() draw from a per-test results array
// (same pattern as year-end-service.test.ts).
// ============================================================

let resultIdx: number
let results: Array<{ data?: unknown; error?: unknown }>

function makeBuilder() {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'limit', 'order']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  b.maybeSingle = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.single = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  return b
}

function makeClient() {
  return { from: vi.fn().mockImplementation(() => makeBuilder()) }
}

vi.mock('@/lib/reports/opening-balances', () => ({
  getOpeningBalances: vi.fn(),
}))

vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn(),
}))

// Hand-booked dispositions in the period (none unless a test says so).
vi.mock('@/lib/bookkeeping/entry-lines', () => ({
  fetchEntryLines: vi.fn(),
}))

// The year-end previews look up the next period (none unless a test says so).
vi.mock('../period-service', () => ({
  findNextPeriod: vi.fn(),
}))

import {
  generateResultAppropriation,
  planResultAppropriation,
  postResultAppropriation,
  previewResultAppropriation,
} from '../result-appropriation-service'
import { getOpeningBalances } from '@/lib/reports/opening-balances'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { findNextPeriod } from '../period-service'
import { carryAfterDispositions } from '../prior-result-carry'
import type { TrialBalanceRow } from '@/types'

const FAKE_ENTRY = { id: 'ra-1', voucher_series: 'A', voucher_number: 2 }

/**
 * Stub the period's ingående balans (IB) with the given per-account debit/credit
 * balances. The omföring reads 2099 from here, NOT the full trial balance, so
 * current-year period activity on 2099 can never skew the reclassified amount.
 */
function mockOpeningBalance(
  rows: Array<{ account_number: string; debit: number; credit: number }>
) {
  vi.mocked(getOpeningBalances).mockResolvedValue({
    balances: new Map(rows.map((r) => [r.account_number, { debit: r.debit, credit: r.credit }])),
    obEntryId: 'ob-1',
  } as never)
}

const AB = { data: { entity_type: 'aktiebolag' }, error: null }
const NO_EXISTING = { data: null, error: null }
const PERIOD = {
  data: { period_start: '2025-01-01', name: 'FY 2025', opening_balance_entry_id: 'ob-1' },
  error: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  resultIdx = 0
  results = []
  vi.mocked(createJournalEntry).mockResolvedValue(FAKE_ENTRY as never)
  vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
  vi.mocked(findNextPeriod).mockResolvedValue(null)
  nextYearActivity([])
})

/** The read of the next period's balances the year-end close hands in. */
const readPeriodRows = vi.fn<(periodId: string) => Promise<TrialBalanceRow[]>>()

/** What the next period's verifikat booked per account: [account, debit, credit]. */
function nextYearActivity(rows: Array<[string, number, number]>) {
  readPeriodRows.mockResolvedValue(
    rows.map(([account_number, period_debit, period_credit]) => ({ account_number, period_debit, period_credit })) as TrialBalanceRow[],
  )
}

/** Lines of one live entry in the period, as fetchEntryLines returns them. */
function entryLines(
  id: string,
  sourceType: string,
  voucher: number,
  lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
) {
  return lines.map((l) => ({
    journal_entry_id: id,
    ...l,
    journal_entries: { id, source_type: sourceType, voucher_series: 'A', voucher_number: voucher },
  }))
}

describe('generateResultAppropriation', () => {
  it('posts Dr 2069 / Cr 2068 for an ideell förening profit', async () => {
    results = [{ data: { entity_type: 'ideell_forening' }, error: null }, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2069', debit: 0, credit: 25000 }])

    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    expect(entry).toEqual(FAKE_ENTRY)
    const input = vi.mocked(createJournalEntry).mock.calls[0][3] as {
      description: string
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.description).toContain('2069 → 2068')
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2069', debit_amount: 25000, credit_amount: 0 })
    )
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2068', debit_amount: 0, credit_amount: 25000 })
    )
  })

  it('posts Dr 2099 / Cr 2098 for a profit (AB)', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 100000 }])

    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    expect(entry).toEqual(FAKE_ENTRY)
    const input = vi.mocked(createJournalEntry).mock.calls[0][3] as {
      source_type: string
      entry_date: string
      voucher_series?: string
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.source_type).toBe('result_appropriation')
    expect(input.entry_date).toBe('2025-01-01')
    // No series: the engine takes the company's result_appropriation series
    // (default_voucher_series_per_source_type), not a hardcoded A (accounted#58).
    expect(input.voucher_series).toBeUndefined()
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2099', debit_amount: 100000, credit_amount: 0 })
    )
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2098', debit_amount: 0, credit_amount: 100000 })
    )
  })

  it('posts Dr 2098 / Cr 2099 for a loss (AB)', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 40000, credit: 0 }])

    await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    const input = vi.mocked(createJournalEntry).mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2098', debit_amount: 40000, credit_amount: 0 })
    )
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2099', debit_amount: 0, credit_amount: 40000 })
    )
  })

  it('returns null for a non-aktiebolag (enskild firma) without posting', async () => {
    results = [{ data: { entity_type: 'enskild_firma' }, error: null }]

    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    expect(entry).toBeNull()
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(getOpeningBalances).not.toHaveBeenCalled()
  })

  it('is idempotent: returns null when an appropriation entry already exists', async () => {
    results = [AB, { data: { id: 'ra-existing' }, error: null }]

    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    expect(entry).toBeNull()
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(getOpeningBalances).not.toHaveBeenCalled()
  })

  it('throws, posting nothing, when the existing omföring cannot be read', async () => {
    results = [AB, { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }, PERIOD]
    vi.mocked(createJournalEntry).mockResolvedValue(FAKE_ENTRY as never)
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 50000 }])

    await expect(generateResultAppropriation(makeClient() as never, 'company-1', 'user-1', 'fp-1')).rejects.toMatchObject({
      code: '57014',
    })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('idempotency filter is posted-only: a reversed omföring must not block re-planning', async () => {
    // After an administrative year-end undo, the period's omföring is
    // status='reversed' (storno-cancelled, net zero on 2099). The re-run has
    // to be able to post a fresh one, so the existence query must filter on
    // status='posted' and NOT use an .in(['posted','reversed']) filter.
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 470621.21 }])

    const builders: Array<Record<string, ReturnType<typeof vi.fn>>> = []
    const client = {
      from: vi.fn().mockImplementation(() => {
        const b = makeBuilder() as Record<string, ReturnType<typeof vi.fn>>
        builders.push(b)
        return b
      }),
    }

    const entry = await generateResultAppropriation(client as never, 'c1', 'u1', 'p1')

    expect(entry).toEqual(FAKE_ENTRY)
    // Builder 1 is the journal_entries existence query (builder 0 = settings).
    const existenceQuery = builders[1]
    expect(existenceQuery.eq).toHaveBeenCalledWith('status', 'posted')
    expect(existenceQuery.in).not.toHaveBeenCalled()
  })

  it('returns null when 2099 carries no IB balance', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '1930', debit: 5000, credit: 0 }])

    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    expect(entry).toBeNull()
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('falls back to companies.entity_type when company_settings is missing and posts', async () => {
    results = [NO_EXISTING /* settings missing */, AB /* companies fallback */, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 5000 }])

    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    expect(entry).toEqual(FAKE_ENTRY)
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
  })

  it('reclassifies the IB 2099 amount only: current-year 2099 activity is excluded', async () => {
    // getOpeningBalances reads the IB entry (the carried-forward prior result),
    // not the trial balance, so any current-year postings to 2099 in this period
    // (e.g. when the catch-up script runs mid-year) cannot inflate the omföring.
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 80000 }])

    await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    const input = vi.mocked(createJournalEntry).mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    // Exactly the IB amount (80000), regardless of any later 2099 activity.
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2099', debit_amount: 80000, credit_amount: 0 })
    )
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2098', debit_amount: 0, credit_amount: 80000 })
    )
  })
})

describe('planResultAppropriation onto balanserat resultat (an SIE file\'s #IB carries it on 2091)', () => {
  it('moves the same amount off 2099, onto 2091 instead of 2098, and posts it as the close does', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 48211.37 }])

    const plan = await planResultAppropriation(makeClient() as never, 'c1', 'p1', { to: 'retained' })

    expect(plan).toMatchObject({ resultAccount: '2099', priorResultAccount: '2091', net: 48211.37, amount: 48211.37 })
    expect(plan!.lines).toEqual([
      expect.objectContaining({ account_number: '2099', debit_amount: 48211.37, credit_amount: 0 }),
      expect.objectContaining({ account_number: '2091', debit_amount: 0, credit_amount: 48211.37 }),
    ])

    await postResultAppropriation(makeClient() as never, 'c1', 'u1', plan!)
    const input = vi.mocked(createJournalEntry).mock.calls[0][3] as {
      description: string
      entry_date: string
      source_type: string
      fiscal_period_id: string
    }
    expect(input).toMatchObject({
      description: 'Omföring av föregående års resultat (2099 → 2091)',
      entry_date: '2025-01-01',
      source_type: 'result_appropriation',
      fiscal_period_id: 'p1',
    })
  })

  it('moves a loss onto 2091 the other way round', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 1204.5, credit: 0 }])

    const plan = await planResultAppropriation(makeClient() as never, 'c1', 'p1', { to: 'retained' })

    expect(plan).toMatchObject({ priorResultAccount: '2091', net: -1204.5, amount: 1204.5, direction: 'loss' })
    expect(plan!.lines).toEqual([
      expect.objectContaining({ account_number: '2091', debit_amount: 1204.5, credit_amount: 0 }),
      expect.objectContaining({ account_number: '2099', debit_amount: 0, credit_amount: 1204.5 }),
    ])
  })
})

describe('generateResultAppropriation with a disposition booked by hand (PostHog PH 108)', () => {
  it('posts no omföring when the owner already moved the whole prior result', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 30000 }])
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('m1', 'manual', 12, [
        { account_number: '2099', debit_amount: 30000, credit_amount: 0 },
        { account_number: '2091', debit_amount: 0, credit_amount: 30000 },
      ]) as never
    )

    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    expect(entry).toBeNull()
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('counts only the lines that move the carry, not this year\'s result re-homed in the same verifikat', async () => {
    // PostHog PH 108 shape: Dr 2069 30 000 moves last year's result to 2067;
    // Cr 2069 12 000 re-homes this year's result from 2099 in the same verifikat.
    // The query returns only the lines on 2069, 2068 and 2067.
    results = [{ data: { entity_type: 'ideell_forening' }, error: null }, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2069', debit: 0, credit: 30000 }])
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('m1', 'manual', 12, [
        { account_number: '2067', debit_amount: 0, credit_amount: 30000 },
        { account_number: '2069', debit_amount: 30000, credit_amount: 0 },
        { account_number: '2069', debit_amount: 0, credit_amount: 12000 },
      ]) as never
    )

    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    expect(entry).toBeNull()
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('carries only what a partial hand-booked disposition left on 2099', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 30000 }])
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('m1', 'manual', 12, [
        { account_number: '2099', debit_amount: 10000, credit_amount: 0 },
        { account_number: '2091', debit_amount: 0, credit_amount: 10000 },
      ]) as never
    )

    await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    const input = vi.mocked(createJournalEntry).mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2099', debit_amount: 20000, credit_amount: 0 })
    )
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2098', debit_amount: 0, credit_amount: 20000 })
    )
  })

  it('treats a voided disposition (its storno is a system entry) as none', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 30000 }])
    // The reversed original is not fetched (status 'posted' only); only the storno is.
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('s1', 'storno', 13, [
        { account_number: '2099', debit_amount: 0, credit_amount: 30000 },
        { account_number: '2091', debit_amount: 30000, credit_amount: 0 },
      ]) as never
    )

    await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    const input = vi.mocked(createJournalEntry).mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2099', debit_amount: 30000, credit_amount: 0 })
    )
  })

  it('does not count a manual 2099 booking without a disposition account as a disposition', async () => {
    results = [AB, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2099', debit: 0, credit: 30000 }])
    // A hand-booked closing (8999 / 2099) touches 2099 but moves nothing to 2098/2091.
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('m2', 'manual', 14, [{ account_number: '2099', debit_amount: 0, credit_amount: 5000 }]) as never
    )

    await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p1')

    const input = vi.mocked(createJournalEntry).mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines).toContainEqual(
      expect.objectContaining({ account_number: '2099', debit_amount: 30000, credit_amount: 0 })
    )
  })
})

describe('previewResultAppropriation (feedback seq 707985)', () => {
  // The year-end previews disclose the omföring before the close: the carry
  // is the ingående balans the close will write (projectedIbNet), less what
  // is already disposed in the next period, by the rule the close uses.
  const closing = (entityType: string, projectedIbNet: number) => ({
    periodId: 'p-2024',
    periodEnd: '2024-12-31',
    entityType: entityType as never,
    projectedIbNet,
    readPeriodRows,
  })
  const NEXT = { id: 'p-2025', period_start: '2025-01-01' }

  it('discloses Dr 2099 / Cr 2098 for an aktiebolag profit, dated the day after the close', async () => {
    const preview = await previewResultAppropriation(makeClient() as never, 'c1', closing('aktiebolag', 150000))

    expect(preview).toEqual({
      from_account: '2099',
      to_account: '2098',
      amount: 150000,
      direction: 'profit',
      entry_date: '2025-01-01',
      skipped_reason: null,
      disposed_by: [],
      mismatch: null,
    })
    // No next period yet: nothing in it can have moved the carry.
    expect(fetchEntryLines).not.toHaveBeenCalled()
  })

  it('discloses 2069 -> 2068 for an ideell förening, a loss as direction loss', async () => {
    const preview = await previewResultAppropriation(makeClient() as never, 'c1', closing('ideell_forening', -4000))

    expect(preview).toMatchObject({
      from_account: '2069',
      to_account: '2068',
      amount: 4000,
      direction: 'loss',
      skipped_reason: null,
    })
  })

  it('discloses the skip when the next period already disposes the result (feedback seq 707985, A1172)', async () => {
    vi.mocked(findNextPeriod).mockResolvedValue(NEXT as never)
    results = [NO_EXISTING] // no live omföring in the next period
    // The migrated history's own disposition, as prod holds it: Dr 2069 moves
    // the 2024 result to 2067, Cr 2069 re-homes 2025's result.
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('a1172', 'manual', 1172, [
        { account_number: '2067', debit_amount: 0, credit_amount: 35059.47 },
        { account_number: '2069', debit_amount: 35059.47, credit_amount: 0 },
        { account_number: '2069', debit_amount: 0, credit_amount: 10612.53 },
      ]) as never
    )

    const preview = await previewResultAppropriation(makeClient() as never, 'c1', closing('ideell_forening', 35059.47))

    expect(preview).toEqual({
      from_account: '2069',
      to_account: '2068',
      amount: 0,
      direction: 'profit',
      entry_date: '2025-01-01',
      skipped_reason: 'already_disposed',
      disposed_by: ['A1172'],
      mismatch: null,
    })
  })

  it('agrees with the close: what the preview skips, the omföring does not book', async () => {
    const a1172 = entryLines('a1172', 'manual', 1172, [
      { account_number: '2067', debit_amount: 0, credit_amount: 35059.47 },
      { account_number: '2069', debit_amount: 35059.47, credit_amount: 0 },
    ])
    vi.mocked(findNextPeriod).mockResolvedValue(NEXT as never)
    vi.mocked(fetchEntryLines).mockResolvedValue(a1172 as never)
    results = [NO_EXISTING]
    const preview = await previewResultAppropriation(makeClient() as never, 'c1', closing('ideell_forening', 35059.47))

    // After the close the next period's IB holds the projected amount.
    resultIdx = 0
    results = [{ data: { entity_type: 'ideell_forening' }, error: null }, NO_EXISTING, PERIOD]
    mockOpeningBalance([{ account_number: '2069', debit: 0, credit: 35059.47 }])
    const entry = await generateResultAppropriation(makeClient() as never, 'c1', 'u1', 'p-2025')

    expect(preview?.skipped_reason).toBe('already_disposed')
    expect(entry).toBeNull()
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('discloses only what a partial disposition in the next period left', async () => {
    vi.mocked(findNextPeriod).mockResolvedValue(NEXT as never)
    results = [NO_EXISTING]
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('m1', 'import', 12, [
        { account_number: '2099', debit_amount: 10000, credit_amount: 0 },
        { account_number: '2091', debit_amount: 0, credit_amount: 10000 },
      ]) as never
    )
    nextYearActivity([['2099', 10000, 0], ['2091', 0, 10000]])

    const preview = await previewResultAppropriation(makeClient() as never, 'c1', closing('aktiebolag', 30000))

    expect(preview).toMatchObject({ amount: 20000, skipped_reason: null, disposed_by: ['A12'], mismatch: null })
  })

  it('discloses the skip when a live omföring is already booked in the next period', async () => {
    vi.mocked(findNextPeriod).mockResolvedValue(NEXT as never)
    results = [{ data: { id: 'ra-existing' }, error: null }]

    const preview = await previewResultAppropriation(makeClient() as never, 'c1', closing('aktiebolag', 30000))

    expect(preview).toMatchObject({ amount: 0, skipped_reason: 'already_booked' })
    expect(fetchEntryLines).not.toHaveBeenCalled()
  })

  it('is null for an enskild firma and when there is nothing to move', async () => {
    expect(await previewResultAppropriation(makeClient() as never, 'c1', closing('enskild_firma', 50000))).toBeNull()
    expect(await previewResultAppropriation(makeClient() as never, 'c1', closing('aktiebolag', 0.004))).toBeNull()
    expect(findNextPeriod).not.toHaveBeenCalled()
  })
})

describe('previewResultAppropriation: the next year\'s result account does not hold what the omföring moves', () => {
  const preview = (entityType: string, projectedIbNet: number) => {
    resultIdx = 0
    results = [NO_EXISTING]
    return previewResultAppropriation(makeClient() as never, 'c1', {
      periodId: 'p-2024',
      periodEnd: '2024-12-31',
      entityType: entityType as never,
      projectedIbNet,
      readPeriodRows,
    })
  }

  beforeEach(() => {
    vi.mocked(findNextPeriod).mockResolvedValue({ id: 'p-2025', period_start: '2025-01-01', is_closed: false } as never)
  })

  it('says so when a dividend was booked straight off 2099', async () => {
    nextYearActivity([['2099', 400, 0], ['2898', 0, 400]])

    expect(await preview('aktiebolag', 1000)).toMatchObject({
      amount: 1000,
      skipped_reason: null,
      mismatch: { on_account: 600, booked_directly: 400 },
    })
    expect(readPeriodRows).toHaveBeenCalledWith('p-2025')
  })

  it('says so when all of the result, or more, was booked off it', async () => {
    nextYearActivity([['2099', 1000, 0], ['2898', 0, 1000]])
    expect((await preview('aktiebolag', 1000))?.mismatch).toEqual({ on_account: 0, booked_directly: 1000 })

    nextYearActivity([['2099', 1500, 0], ['1930', 0, 1500]])
    expect((await preview('aktiebolag', 1000))?.mismatch).toEqual({ on_account: -500, booked_directly: 1500 })
  })

  it('says so for a loss, covered in part or with money taken out on top of it', async () => {
    // Dr 2093 / Cr 2099: a contribution covers part of the loss.
    nextYearActivity([['2093', 400, 0], ['2099', 0, 400]])
    expect(await preview('aktiebolag', -1000)).toMatchObject({
      amount: 1000,
      direction: 'loss',
      mismatch: { on_account: 600, booked_directly: 400 },
    })

    nextYearActivity([['2099', 200, 0], ['1930', 0, 200]])
    expect((await preview('aktiebolag', -1000))?.mismatch).toEqual({ on_account: 1200, booked_directly: 200 })
  })

  it('reads the form\'s own accounts for an ideell förening', async () => {
    nextYearActivity([['2069', 400, 0], ['1930', 0, 400]])
    expect(await preview('ideell_forening', 1000)).toMatchObject({
      from_account: '2069',
      to_account: '2068',
      mismatch: { on_account: 600, booked_directly: 400 },
    })
  })

  it('says so when the rest was then moved by hand: the omföring would still move the dividend\'s amount', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('m1', 'manual', 7, [
        { account_number: '2099', debit_amount: 600, credit_amount: 0 },
        { account_number: '2098', debit_amount: 0, credit_amount: 600 },
      ]) as never
    )
    nextYearActivity([['2099', 1000, 0], ['2098', 0, 600], ['2898', 0, 400]])

    expect(await preview('aktiebolag', 1000)).toMatchObject({
      amount: 400,
      mismatch: { on_account: 0, booked_directly: 400 },
    })
  })

  it('is clear once the dividend is corrected to go through 2098', async () => {
    // Dr 2099 / Cr 2898 stornoed, Dr 2098 / Cr 2898 booked instead.
    vi.mocked(fetchEntryLines).mockResolvedValue([
      ...entryLines('s1', 'storno', 8, [{ account_number: '2099', debit_amount: 0, credit_amount: 400 }]),
      ...entryLines('c1', 'correction', 9, [{ account_number: '2098', debit_amount: 400, credit_amount: 0 }]),
    ] as never)
    nextYearActivity([['2098', 400, 0], ['2099', 400, 400], ['2898', 400, 800]])

    expect(await preview('aktiebolag', 1000)).toMatchObject({ amount: 1000, mismatch: null })
  })

  it('is clear when the next year only has its own result closed by hand', async () => {
    nextYearActivity([['2099', 0, 700], ['8999', 700, 0]])
    expect(await preview('aktiebolag', 1000)).toMatchObject({ amount: 1000, mismatch: null })

    // Closed straight to 2091, or not booked on at all: nothing on 2099.
    nextYearActivity([['2091', 0, 700], ['8999', 700, 0]])
    expect(await preview('aktiebolag', 1000)).toMatchObject({ amount: 1000, mismatch: null })
  })

  it('does not read a next year that is closed, and has nothing to say where no omföring is booked', async () => {
    vi.mocked(findNextPeriod).mockResolvedValue({ id: 'p-2025', period_start: '2025-01-01', is_closed: true } as never)
    expect(await preview('aktiebolag', 1000)).toMatchObject({ amount: 1000, mismatch: null })
    expect(await preview('enskild_firma', 1000)).toBeNull()
    expect(readPeriodRows).not.toHaveBeenCalled()
  })
})

describe('carryAfterDispositions: a prior result moved off too often (a migrated aktiebolag)', () => {
  it('reports what went beyond the carry and leaves nothing for another omföring', async () => {
    // FY2022: the automatic omföring AND the previous system's imported
    // disposition both moved 2021's result off 2099.
    vi.mocked(fetchEntryLines).mockResolvedValue([
      ...entryLines('a181', 'result_appropriation', 181, [
        { account_number: '2099', debit_amount: 151986.05, credit_amount: 0 },
        { account_number: '2098', debit_amount: 0, credit_amount: 151986.05 },
      ]),
      ...entryLines('a176', 'import', 176, [
        { account_number: '2091', debit_amount: 0, credit_amount: 151178.05 },
        { account_number: '2099', debit_amount: 151178.05, credit_amount: 0 },
      ]),
    ] as never)

    const carry = await carryAfterDispositions(makeClient() as never, 'c1', 'p-2022', 'aktiebolag' as never, 151986.05)

    expect(carry).toMatchObject({ ibNet: 151986.05, remaining: 0, overMoved: -151178.05, movedBy: ['A181', 'A176'] })
  })

  it('reports no over-move for a carry disposed exactly once', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(
      entryLines('a181', 'result_appropriation', 181, [
        { account_number: '2099', debit_amount: 151986.05, credit_amount: 0 },
        { account_number: '2098', debit_amount: 0, credit_amount: 151986.05 },
      ]) as never
    )

    const carry = await carryAfterDispositions(makeClient() as never, 'c1', 'p-2022', 'aktiebolag' as never, 151986.05)

    expect(carry).toMatchObject({ remaining: 0, overMoved: 0 })
  })
})
