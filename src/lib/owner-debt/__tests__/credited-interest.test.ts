import { describe, expect, it } from 'vitest'
import { computeCreditedInterest, creditedTax, roundKronorHalfAway, type CreditedInterestInput } from '../credited-interest'
import { buildOwnerDebtLedger, voidedEntryIds, type LedgerEntry } from '../ledger'

const flat = (pct: number) => () => pct

function input(over: Partial<CreditedInterestInput>): CreditedInterestInput {
  return { openingDebt: 0, from: '2026-01-01', through: '2026-01-31', movements: [], booked: [], annualRatePct: flat(5), ...over }
}

describe('roundKronorHalfAway and creditedTax', () => {
  it('rounds half away from zero, as a spreadsheet ROUND', () => {
    expect(roundKronorHalfAway(2.5)).toBe(3)
    expect(roundKronorHalfAway(-2.5)).toBe(-3)
    expect(roundKronorHalfAway(2.4999999999)).toBe(3) // öre first: 2,50
    expect(roundKronorHalfAway(-0.4)).toBe(0)
  })
  it('takes tax on the rounded gross', () => {
    expect(creditedTax(58.91)).toBe(18) // 59 × 0,3 = 17,7
    expect(creditedTax(1145)).toBe(344) // 343,5
  })
})

describe('computeCreditedInterest', () => {
  it('charges debt × days × rate / 365 and credits the rounded sum', () => {
    const r = computeCreditedInterest(input({ openingDebt: 10_000 }))
    // 10 000 × 30 × 5 % / 365 = 41,0959
    expect(r.credit).toEqual({ gross: 41, tax: 12, net: 29, from: '2026-01-01', through: '2026-01-31' })
    expect(r.residual).toBeCloseTo(0.0959, 4)
    expect(r.debtAfter).toBe(10_029)
  })

  it('carries the öre a booked credit left and lets its net earn interest', () => {
    const r = computeCreditedInterest(input({
      openingDebt: 10_000,
      through: '2026-03-02',
      booked: [{ date: '2026-01-31', gross: 41, tax: 12, net: 29, registeredOn: '2026-01-31', ref: 'B1' }],
    }))
    // 0,0959 carried + 10 029 × 30 × 5 % / 365 = 41,2144
    expect(r.credit?.gross).toBe(41)
    expect(r.credit?.from).toBe('2026-01-31')
    expect(r.residual).toBeCloseTo((10_000 * 30 * 0.05) / 365 - 41 + (10_029 * 30 * 0.05) / 365 - 41, 9)
  })

  it('counts each year at its own rate, 31 December being a day of its own', () => {
    const r = computeCreditedInterest(input({
      openingDebt: 36_500,
      from: '2025-12-01',
      through: '2026-01-10',
      annualRatePct: (y) => (y === 2025 ? 2 : 4),
    }))
    // 30 days at 2 % (to 31 Dec) = 60, then 10 days at 4 % = 40
    expect(r.steps.map((s) => s.date)).toEqual(['2025-12-01', '2025-12-31', '2026-01-10'])
    expect(r.credit?.gross).toBe(100)
  })

  it('applies a movement from its own date', () => {
    const r = computeCreditedInterest(input({
      movements: [
        { date: '2026-01-01', amount: 36_500, registeredOn: '2026-01-01', ref: 'M1' },
        { date: '2026-01-11', amount: -36_500, registeredOn: '2026-01-11', ref: 'M2' },
      ],
      annualRatePct: flat(10),
    }))
    expect(r.credit?.gross).toBe(100) // 10 days × 10 kr
    expect(r.debtAfter).toBe(70)
  })

  it('raises an uppräkning for a movement registered after a credit that covered its date', () => {
    const r = computeCreditedInterest(input({
      through: '2026-03-31',
      annualRatePct: flat(10),
      movements: [
        { date: '2026-01-01', amount: 36_500, registeredOn: '2026-01-01', ref: 'LOAN' },
        { date: '2026-01-21', amount: 3_650, registeredOn: '2026-03-15', ref: 'LATE' },
      ],
      booked: [{ date: '2026-01-31', gross: 300, tax: 90, net: 210, registeredOn: '2026-02-01', ref: 'B1' }],
    }))
    // LATE earned 10 days × 1 kr before B1 that B1 did not include.
    expect(r.uppraekning).toMatchObject({ gross: 10, tax: 3, net: 7 })
    expect(r.uppraekning?.items).toEqual([{ ref: 'LATE', date: '2026-01-21', until: '2026-01-31', amount: 3_650, interest: 10 }])
    // The accumulation already held those 10 kr: the new credit is what is left
    // (B1's net 210 earns from 31 January too).
    const total = (36_500 * 89 * 0.1) / 365 + (3_650 * 69 * 0.1) / 365 + (210 * 59 * 0.1) / 365
    expect(r.credit?.gross).toBe(Math.round(total - 300 - 10))
  })

  it('does not raise an uppräkning for a movement registered before the credit', () => {
    const r = computeCreditedInterest(input({
      movements: [{ date: '2026-01-05', amount: 1_000, registeredOn: '2026-01-05', ref: 'M' }],
      booked: [{ date: '2026-01-20', gross: 2, tax: 1, net: 1, registeredOn: '2026-01-20', ref: 'B' }],
    }))
    expect(r.uppraekning).toBeNull()
  })

  it('treats a movement registered the same day as the credit (one import) as included', () => {
    const r = computeCreditedInterest(input({
      movements: [{ date: '2026-01-05', amount: 1_000, registeredOn: '2026-02-03', ref: 'M' }],
      booked: [{ date: '2026-01-20', gross: 2, tax: 1, net: 1, registeredOn: '2026-02-03', ref: 'B' }],
    }))
    expect(r.uppraekning).toBeNull()
  })

  it('computes nothing when a year has no known rate', () => {
    const r = computeCreditedInterest(input({ openingDebt: 1_000, from: '2025-06-01', annualRatePct: (y) => (y === 2026 ? 5 : null) }))
    expect(r.missingRateYears).toEqual([2025])
    expect(r.credit).toBeNull()
  })

  it('credits nothing when the accumulation rounds to zero or below', () => {
    const r = computeCreditedInterest(input({ openingDebt: 10, through: '2026-01-02' }))
    expect(r.credit).toBeNull()
  })
})

function entry(over: Partial<LedgerEntry> & Pick<LedgerEntry, 'id' | 'lines'>): LedgerEntry {
  return { voucher: 'X1', entryDate: '2026-02-01', status: 'posted', reversesId: null, description: '', registeredOn: '2026-02-01', fiscalPeriodId: 'fy', ...over }
}
const line = (account: string, debit: number, credit: number) => ({ account, debit, credit })
const opts = { accounts: ['2893', '2898'], from: '2026-01-01', through: '2026-12-31' }

describe('voidedEntryIds', () => {
  it('voids a reversed entry and its storno', () => {
    const v = voidedEntryIds([
      entry({ id: 'a', status: 'reversed', lines: [line('1930', 0, 500), line('2893', 500, 0)] }),
      entry({ id: 'b', reversesId: 'a', lines: [line('1930', 500, 0), line('2893', 0, 500)] }),
    ])
    expect([...v].sort()).toEqual(['a', 'b'])
  })

  it('voids an "Annullering av" voucher with the mirrored voucher it names, in the same year only', () => {
    const original = entry({ id: 'o', voucher: 'V41', lines: [line('8420', 100, 0), line('2710', 0, 30), line('2893', 0, 70)] })
    const annul = entry({ id: 'n', voucher: 'V71', description: 'Annullering av V41: ränta', lines: [line('8420', 0, 100), line('2710', 30, 0), line('2893', 70, 0)] })
    expect([...voidedEntryIds([original, annul])].sort()).toEqual(['n', 'o'])
    expect(voidedEntryIds([{ ...original, fiscalPeriodId: 'other' }, annul]).size).toBe(0)
  })

  it('does not void an annulment that does not mirror the named voucher', () => {
    const original = entry({ id: 'o', voucher: 'V41', lines: [line('1930', 0, 100), line('2893', 100, 0)] })
    const annul = entry({ id: 'n', voucher: 'V71', description: 'Annullering av V41', lines: [line('1930', 90, 0), line('2893', 0, 90)] })
    expect(voidedEntryIds([original, annul]).size).toBe(0)
  })
})

describe('buildOwnerDebtLedger', () => {
  it('splits movements from booked kontoförd ränta and sums the opening debt', () => {
    const ledger = buildOwnerDebtLedger(
      [
        entry({ id: 'open', voucher: 'V1', entryDate: '2025-12-15', lines: [line('2898', 0, 5_000), line('2091', 5_000, 0)] }),
        entry({ id: 'loan', voucher: 'V2', entryDate: '2026-01-10', lines: [line('1930', 1_000, 0), line('2893', 0, 1_000)] }),
        entry({ id: 'int', voucher: 'V3', entryDate: '2026-01-31', registeredOn: '2026-02-02', lines: [line('8400', 0.79, 0), line('8420', 58.12, 0), line('2710', 0, 18), line('2893', 0, 40.91)] }),
        entry({ id: 'other', voucher: 'V4', entryDate: '2026-01-15', lines: [line('1930', 100, 0), line('3001', 0, 100)] }),
      ],
      opts,
    )
    expect(ledger.openingDebt).toBe(5_000)
    expect(ledger.movements).toEqual([{ date: '2026-01-10', amount: 1_000, registeredOn: '2026-02-01', ref: 'V2 2026-01-10 2893' }])
    expect(ledger.booked).toEqual([{ date: '2026-01-31', gross: 58.91, tax: 18, net: 40.91, registeredOn: '2026-02-02', ref: 'V3 2026-01-31', entryId: 'int' }])
  })

  it('moves or drops a line by adjustment', () => {
    const entries = [
      entry({ id: 'pay', entryDate: '2026-03-01', lines: [line('1930', 0, 300), line('2893', 300, 0)] }),
      entry({ id: 'theirs', entryDate: '2026-03-02', lines: [line('1930', 0, 50), line('2898', 50, 0)] }),
    ]
    const ledger = buildOwnerDebtLedger(entries, {
      ...opts,
      adjustments: [
        { entryId: 'pay', account: '2893', effectiveDate: '2026-02-01' },
        { entryId: 'theirs', account: '2898', exclude: true },
      ],
    })
    expect(ledger.movements.map((m) => [m.date, m.amount])).toEqual([['2026-02-01', -300]])
  })

  it('leaves voided pairs out of the movements', () => {
    const ledger = buildOwnerDebtLedger(
      [
        entry({ id: 'a', status: 'reversed', lines: [line('1930', 0, 500), line('2893', 500, 0)] }),
        entry({ id: 'b', entryDate: '2026-05-01', reversesId: 'a', lines: [line('1930', 500, 0), line('2893', 0, 500)] }),
      ],
      opts,
    )
    expect(ledger.movements).toEqual([])
    expect(ledger.voided.sort()).toEqual(['a', 'b'])
  })
})
