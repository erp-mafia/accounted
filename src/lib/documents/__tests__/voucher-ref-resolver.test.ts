import { describe, it, expect } from 'vitest'
import {
  buildCopyIndexes,
  buildVoucherIndex,
  candidatesForNumber,
  candidatesForRef,
  isLiveCopy,
  periodIdForDate,
  resolveDatedRef,
  resolveLiveDatedRef,
  sourceVoucherLabel,
  voucherLabel,
  type FiscalPeriodRow,
  type VoucherRow,
} from '@/lib/documents/voucher-ref-resolver'

const PERIOD_2024 = 'period-2024'
const PERIOD_2025 = 'period-2025'

const periods: FiscalPeriodRow[] = [
  {
    id: PERIOD_2024,
    period_start: '2024-01-01',
    period_end: '2024-12-31',
    is_closed: false,
    locked_at: null,
  },
  {
    id: PERIOD_2025,
    period_start: '2025-01-01',
    period_end: '2025-12-31',
    is_closed: false,
    locked_at: null,
  },
]

function makeVoucher(overrides: Partial<VoucherRow> & Pick<VoucherRow, 'id'>): VoucherRow {
  return {
    fiscal_period_id: PERIOD_2024,
    entry_date: '2024-03-14',
    description: 'Import: A31',
    voucher_series: 'A',
    voucher_number: 47,
    source_voucher_series: 'A',
    source_voucher_number: 31,
    ...overrides,
  }
}

describe('buildVoucherIndex', () => {
  it('indexes an entry by both its period key and its source ref', () => {
    const index = buildVoucherIndex([makeVoucher({ id: 'je-1' })])

    expect(index.byPeriodKey.get(`${PERIOD_2024}|A|31`)).toBe('je-1')
    expect(candidatesForRef(index, { series: 'A', number: 31 })).toHaveLength(1)
    expect(index.ambiguousPeriodKeys.size).toBe(0)
  })

  it('skips entries with no source ref (non-SIE and pre-2026-04 imports)', () => {
    const index = buildVoucherIndex([
      makeVoucher({ id: 'je-1', source_voucher_series: null, source_voucher_number: null }),
    ])

    expect(index.byPeriodKey.size).toBe(0)
    expect(index.bySourceRef.size).toBe(0)
    expect(index.byNumber.size).toBe(0)
  })

  it('drops BOTH entries when one source ref repeats inside a fiscal year', () => {
    const index = buildVoucherIndex([
      makeVoucher({ id: 'je-1' }),
      makeVoucher({ id: 'je-2' }),
    ])

    expect(index.byPeriodKey.has(`${PERIOD_2024}|A|31`)).toBe(false)
    expect(index.ambiguousPeriodKeys.has(`${PERIOD_2024}|A|31`)).toBe(true)
    // Both stay discoverable so a caller can present the choice.
    expect(candidatesForRef(index, { series: 'A', number: 31 })).toHaveLength(2)
  })

  it('keeps a third repeat out of byPeriodKey once the key is ambiguous', () => {
    const index = buildVoucherIndex([
      makeVoucher({ id: 'je-1' }),
      makeVoucher({ id: 'je-2' }),
      makeVoucher({ id: 'je-3' }),
    ])

    expect(index.byPeriodKey.has(`${PERIOD_2024}|A|31`)).toBe(false)
    expect(candidatesForRef(index, { series: 'A', number: 31 })).toHaveLength(3)
  })

  it('keeps the same source ref in different fiscal years apart', () => {
    const index = buildVoucherIndex([
      makeVoucher({ id: 'je-2024' }),
      makeVoucher({ id: 'je-2025', fiscal_period_id: PERIOD_2025, entry_date: '2025-03-14' }),
    ])

    expect(index.byPeriodKey.get(`${PERIOD_2024}|A|31`)).toBe('je-2024')
    expect(index.byPeriodKey.get(`${PERIOD_2025}|A|31`)).toBe('je-2025')
    expect(candidatesForRef(index, { series: 'A', number: 31 })).toHaveLength(2)
  })

  it('matches series case-insensitively on both sides', () => {
    const index = buildVoucherIndex([makeVoucher({ id: 'je-1', source_voucher_series: 'a' })])

    expect(candidatesForRef(index, { series: 'A', number: 31 })).toHaveLength(1)
    expect(index.byPeriodKey.get(`${PERIOD_2024}|A|31`)).toBe('je-1')
  })
})

describe('candidatesForNumber', () => {
  it('finds a number across every series', () => {
    const index = buildVoucherIndex([
      makeVoucher({ id: 'je-a', source_voucher_series: 'A' }),
      makeVoucher({ id: 'je-b', source_voucher_series: 'B' }),
    ])

    expect(candidatesForNumber(index, 31).map((v) => v.id)).toEqual(['je-a', 'je-b'])
    expect(candidatesForNumber(index, 999)).toEqual([])
  })
})

describe('periodIdForDate', () => {
  it('finds the period containing the date, inclusive of both bounds', () => {
    expect(periodIdForDate(periods, '2024-01-01')).toBe(PERIOD_2024)
    expect(periodIdForDate(periods, '2024-12-31')).toBe(PERIOD_2024)
    expect(periodIdForDate(periods, '2025-06-01')).toBe(PERIOD_2025)
    expect(periodIdForDate(periods, '2023-06-01')).toBeNull()
  })
})

describe('resolveDatedRef', () => {
  const index = buildVoucherIndex([
    makeVoucher({ id: 'je-2024' }),
    makeVoucher({ id: 'je-2025', fiscal_period_id: PERIOD_2025, entry_date: '2025-03-14' }),
  ])

  it('resolves via the fiscal period the attachment date falls in', () => {
    expect(resolveDatedRef(index, periods, { series: 'A', number: 31, date: '2024-05-02' })).toBe(
      'je-2024',
    )
    expect(resolveDatedRef(index, periods, { series: 'A', number: 31, date: '2025-05-02' })).toBe(
      'je-2025',
    )
  })

  it('returns undefined when the date falls outside every known period', () => {
    expect(
      resolveDatedRef(index, periods, { series: 'A', number: 31, date: '2023-05-02' }),
    ).toBeUndefined()
  })

  it('resolves a financial-year window when exactly one entry falls inside it', () => {
    expect(
      resolveDatedRef(index, periods, {
        series: 'A',
        number: 31,
        date: '2024-01-01',
        dateTo: '2024-12-31',
      }),
    ).toBe('je-2024')
  })

  it('refuses a financial-year window that spans two candidates', () => {
    expect(
      resolveDatedRef(index, periods, {
        series: 'A',
        number: 31,
        date: '2024-01-01',
        dateTo: '2025-12-31',
      }),
    ).toBeUndefined()
  })

  it('returns undefined for an ambiguous key rather than picking one', () => {
    const ambiguous = buildVoucherIndex([makeVoucher({ id: 'je-1' }), makeVoucher({ id: 'je-2' })])

    expect(
      resolveDatedRef(ambiguous, periods, { series: 'A', number: 31, date: '2024-05-02' }),
    ).toBeUndefined()
  })
})

describe('resolveLiveDatedRef (an SIE re-sync leaves a reversed copy beside the live one)', () => {
  const live = makeVoucher({ id: 'je-live', status: 'posted' })
  const firstCopy = makeVoucher({ id: 'je-first-copy', status: 'reversed' })
  const year2024 = { series: 'A', number: 31, date: '2024-01-01', dateTo: '2024-12-31' }
  const day2024 = { series: 'A', number: 31, date: '2024-03-14' }

  it('treats only a reversed entry as a copy that is not live', () => {
    expect(isLiveCopy(live)).toBe(true)
    expect(isLiveCopy(firstCopy)).toBe(false)
    // A row without a status stays a candidate, as the fetchers never leave one.
    expect(isLiveCopy(makeVoucher({ id: 'je-unknown' }))).toBe(true)
  })

  it('indexes the live and the reversed copies apart', () => {
    const copies = buildCopyIndexes([live, firstCopy])

    expect(candidatesForRef(copies.live, { series: 'A', number: 31 }).map((v) => v.id)).toEqual(['je-live'])
    expect(candidatesForRef(copies.reversed, { series: 'A', number: 31 }).map((v) => v.id)).toEqual(['je-first-copy'])
  })

  it('resolves to the live copy in a financial-year window and in a dated period', () => {
    const copies = buildCopyIndexes([firstCopy, live])

    expect(resolveLiveDatedRef(copies, periods, year2024)).toEqual({ resolved: true, entryId: 'je-live' })
    expect(resolveLiveDatedRef(copies, periods, day2024)).toEqual({ resolved: true, entryId: 'je-live' })
  })

  it('never resolves to a reversed copy, even when it is the only candidate', () => {
    const copies = buildCopyIndexes([firstCopy])

    expect(resolveLiveDatedRef(copies, periods, year2024)).toEqual({ resolved: false, reason: 'only_reversed' })
    expect(resolveLiveDatedRef(copies, periods, day2024)).toEqual({ resolved: false, reason: 'only_reversed' })
  })

  it('refuses two live copies, whatever reversed ones sit beside them', () => {
    const copies = buildCopyIndexes([live, firstCopy, makeVoucher({ id: 'je-live-2', status: 'posted' })])

    expect(resolveLiveDatedRef(copies, periods, year2024)).toEqual({ resolved: false, reason: 'several_posted' })
    expect(resolveLiveDatedRef(copies, periods, day2024)).toEqual({ resolved: false, reason: 'several_posted' })
  })

  it('names a ref no copy carries in that year, and a date no fiscal period covers', () => {
    const copies = buildCopyIndexes([live, firstCopy])

    expect(resolveLiveDatedRef(copies, periods, { ...year2024, date: '2025-01-01', dateTo: '2025-12-31' }))
      .toEqual({ resolved: false, reason: 'no_verifikat' })
    expect(resolveLiveDatedRef(copies, periods, { ...day2024, date: '2025-03-14' }))
      .toEqual({ resolved: false, reason: 'no_verifikat' })
    expect(resolveLiveDatedRef(copies, periods, { ...day2024, date: '2023-03-14' }))
      .toEqual({ resolved: false, reason: 'no_fiscal_year' })
  })

  it('keeps each year apart: a reversed copy in one year does not affect the live one in the next', () => {
    const copies = buildCopyIndexes([
      firstCopy,
      makeVoucher({ id: 'je-2025', status: 'posted', fiscal_period_id: PERIOD_2025, entry_date: '2025-03-14' }),
    ])

    expect(resolveLiveDatedRef(copies, periods, year2024)).toEqual({ resolved: false, reason: 'only_reversed' })
    expect(resolveLiveDatedRef(copies, periods, { ...year2024, date: '2025-01-01', dateTo: '2025-12-31' }))
      .toEqual({ resolved: true, entryId: 'je-2025' })
  })
})

describe('labels', () => {
  it('separates our voucher label from the source label', () => {
    const entry = makeVoucher({ id: 'je-1' })

    expect(voucherLabel(entry)).toBe('A47')
    expect(sourceVoucherLabel(entry)).toBe('A31')
  })

  it('writes both labels alike, so a kept number in a series with a digit is not shown as a new one', () => {
    const entry = makeVoucher({
      id: 'je-1', voucher_series: 'TR11', voucher_number: 1, source_voucher_series: 'TR11', source_voucher_number: 1,
    })

    expect(voucherLabel(entry)).toBe('TR11-1')
    expect(sourceVoucherLabel(entry)).toBe('TR11-1')
  })

  it('returns null when a label is not fully populated', () => {
    expect(voucherLabel({ voucher_series: 'A', voucher_number: null })).toBeNull()
    expect(sourceVoucherLabel({ source_voucher_series: null, source_voucher_number: 31 })).toBeNull()
  })
})
