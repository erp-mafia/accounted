import { describe, expect, it } from 'vitest'
import {
  computePeriodiseringsfondUppraekning,
  fondMovementsFromTrialBalance,
  hasFondReversal,
  movedBetweenFonder,
  returnedUnderNew,
  taxYearStartFor,
  upliftPercentForTaxYearStart,
} from '../periodiseringsfond-uppraekning'
import type { FondMove } from '../periodiseringsfond-moves'
import type { TrialBalanceRow } from '@/types'

const CALENDAR_2025 = '2025-01-01'

describe('upliftPercentForTaxYearStart (Skatteverket, Periodiseringsfond for aktiebolag)', () => {
  it('is 6 % before 2019, 4 % for 2019 and 2020, nothing after', () => {
    expect(upliftPercentForTaxYearStart('2018-12-31')).toBe(6)
    expect(upliftPercentForTaxYearStart('2018-07-01')).toBe(6)
    expect(upliftPercentForTaxYearStart('2019-01-01')).toBe(4)
    expect(upliftPercentForTaxYearStart('2020-12-31')).toBe(4)
    expect(upliftPercentForTaxYearStart('2021-01-01')).toBe(0)
  })
})

describe('taxYearStartFor', () => {
  it('reads the räkenskapsår in the books that ends in the cohort year', () => {
    const years = [{ start: '2018-07-01', end: '2019-06-30' }, { start: '2019-07-01', end: '2020-06-30' }]
    expect(taxYearStartFor(2019, years, '2025-07-01')).toEqual({ start: '2018-07-01' })
  })

  it('assumes a calendar year for a calendar-year company with no older years in the books', () => {
    expect(taxYearStartFor(2019, [], CALENDAR_2025)).toEqual({ start: '2019-01-01' })
  })

  it('assumes the current layout for a brutet år when both readings give the same rate', () => {
    // 2019-07-01 and 2020-01-01 are both in the 104 % band.
    expect(taxYearStartFor(2020, [], '2025-07-01')).toEqual({ start: '2019-07-01' })
  })

  it('refuses a brutet år whose two readings give different rates', () => {
    // 2020-07-01 is 104 %, 2021-01-01 is 100 %.
    expect(taxYearStartFor(2021, [], '2025-07-01')).toEqual({ ambiguous: ['2020-07-01', '2021-01-01'] })
  })
})

describe('computePeriodiseringsfondUppraekning (INK2S 4.6d)', () => {
  it("files only the uppräknade part: Skatteverket's example gives 2 400 kr", () => {
    // (10 000 + 50 000) x 104 % + 40 000 = 102 400; 2 400 on 4.6d.
    const result = computePeriodiseringsfondUppraekning({
      funds: [
        { accountNumber: '2129', opening: 10_000, closing: 0 },
        { accountNumber: '2120', opening: 50_000, closing: 0 },
        { accountNumber: '2121', opening: 40_000, closing: 0 },
      ],
      periodStart: CALENDAR_2025,
      fiscalYears: [],
      moved: 0,
      underNew: 0,
      moves: [],
    })
    expect(result.amount).toBe(2_400)
    expect(result.reversed).toBe(100_000)
    expect(result.warnings).toEqual([])
  })

  it('takes 6 % on a fond set aside for a beskattningsår that began in 2018', () => {
    const result = computePeriodiseringsfondUppraekning({
      funds: [{ accountNumber: '2129', opening: 80_000, closing: 0 }],
      periodStart: '2024-07-01',
      fiscalYears: [{ start: '2018-07-01', end: '2019-06-30' }, { start: '2024-07-01', end: '2025-06-30' }],
      moved: 0,
      underNew: 0,
      moves: [],
    })
    expect(result.amount).toBe(4_800)
    expect(result.rows).toEqual([
      { accountNumber: '2129', cohortYear: 2019, taxYearStart: '2018-07-01', reversed: 80_000, upliftPercent: 6 },
    ])
  })

  it('drops the öre of the uppräkning', () => {
    const result = computePeriodiseringsfondUppraekning({
      funds: [{ accountNumber: '2120', opening: 12_345.67, closing: 0 }],
      periodStart: CALENDAR_2025,
      fiscalYears: [],
      moved: 0,
      underNew: 0,
      moves: [],
    })
    // 12 345,67 x 4 % = 493,8268
    expect(result.amount).toBe(493)
  })

  it('takes the oldest fond first, whatever fond the booking used, and says so', () => {
    const result = computePeriodiseringsfondUppraekning({
      funds: [
        { accountNumber: '2120', opening: 30_000, closing: 30_000 },
        { accountNumber: '2122', opening: 50_000, closing: 0 },
      ],
      periodStart: CALENDAR_2025,
      fiscalYears: [],
      moved: 0,
      underNew: 0,
      moves: [],
    })
    // 30 000 from the 2020 fond at 4 %, 20 000 from the 2022 fond at 0 %.
    expect(result.amount).toBe(1_200)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('äldsta fonden först')
  })

  it('declares nothing when no fond was återförd, and ignores a fond set aside this year', () => {
    const result = computePeriodiseringsfondUppraekning({
      funds: [
        { accountNumber: '2120', opening: 30_000, closing: 30_000 },
        { accountNumber: '2125', opening: 0, closing: 40_000 },
      ],
      periodStart: CALENDAR_2025,
      fiscalYears: [],
      moved: 0,
      underNew: 0,
      moves: [],
    })
    expect(result).toEqual({ amount: 0, reversed: 0, rows: [], warnings: [] })
  })

  it('leaves 4.6d to the user when a held fond names no year', () => {
    const result = computePeriodiseringsfondUppraekning({
      funds: [
        { accountNumber: '2110', opening: 25_000, closing: 25_000 },
        { accountNumber: '2121', opening: 40_000, closing: 0 },
      ],
      periodStart: CALENDAR_2025,
      fiscalYears: [],
      moved: 0,
      underNew: 0,
      moves: [],
    })
    expect(result.amount).toBe(0)
    expect(result.warnings[0]).toContain('konto 2110 saknar avsättningsår')
    expect(result.warnings[0]).toContain('SRU-filen saknar punkt 4.6d')
    expect(result.warnings[0]).toContain('e-tjänst Inkomstdeklaration 2, 3 och 4, med det uppräknade beloppet i punkt 4.6d')
  })

  it('leaves 4.6d to the user for a year that began before 2021', () => {
    const result = computePeriodiseringsfondUppraekning({
      funds: [{ accountNumber: '2129', opening: 10_000, closing: 0 }],
      periodStart: '2020-07-01',
      fiscalYears: [],
      moved: 0,
      underNew: 0,
      moves: [],
    })
    expect(result.amount).toBe(0)
    expect(result.warnings[0]).toContain('före 2021')
  })

  it('leaves 4.6d to the user when the fond year cannot be told', () => {
    const result = computePeriodiseringsfondUppraekning({
      funds: [{ accountNumber: '2121', opening: 40_000, closing: 0 }],
      periodStart: '2025-07-01',
      fiscalYears: [],
      moved: 0,
      underNew: 0,
      moves: [],
    })
    expect(result.amount).toBe(0)
    expect(result.warnings[0]).toContain('2020-07-01 eller 2021-01-01')
  })
})

/** An 88xx account of the year, income negative. */
function result(accountNumber: string, balance: number): TrialBalanceRow {
  const debit = Math.max(0, balance)
  const credit = Math.max(0, -balance)
  return {
    account_number: accountNumber,
    account_name: accountNumber,
    account_class: 8,
    opening_debit: 0,
    opening_credit: 0,
    period_debit: debit,
    period_credit: credit,
    closing_debit: debit,
    closing_credit: credit,
  }
}

describe('movedBetweenFonder: a fond that changed account is not declared as återförd', () => {
  const fromOlder = { accountNumber: '2120', opening: 100_000, closing: 0 }
  const compute = (
    funds: Array<{ accountNumber: string; opening: number; closing: number }>,
    resultRows: TrialBalanceRow[],
    moves: FondMove[] = [],
  ) =>
    computePeriodiseringsfondUppraekning({
      funds,
      periodStart: CALENDAR_2025,
      fiscalYears: [],
      moved: movedBetweenFonder({ funds, resultRows, fiscalYear: 2025 }),
      underNew: returnedUnderNew({ funds, resultRows, fiscalYear: 2025 }),
      moves,
    })

  it('declares nothing for a whole fond moved, and says what it saw', () => {
    const moved = compute([fromOlder, { accountNumber: '2121', opening: 0, closing: 100_000 }], [])
    expect(moved.amount).toBe(0)
    expect(moved.reversed).toBe(0)
    expect(moved.warnings).toEqual([
      expect.stringMatching(/har minskat med 100000 kr i år medan andra fondkonton har ökat.*bara en flytt mellan fondkonton ska punkt 4\.6d vara tom/),
    ])
  })

  it('declares nothing for a fond moved from an account that names no year', () => {
    const moved = compute([{ accountNumber: '2110', opening: 50_000, closing: 0 }, { accountNumber: '2120', opening: 0, closing: 50_000 }], [])
    expect(moved.amount).toBe(0)
    expect(moved.warnings).toEqual([expect.stringContaining('har minskat med 50000 kr')])
  })

  it('does not call it a move when an återföring can be booked net with an avsättning on another account', () => {
    // A brutet år whose fond is on the account of the year it started in.
    const either = compute([fromOlder, { accountNumber: '2124', opening: 0, closing: 80_000 }], [result('8810', -20_000)])
    expect(either.amount).toBe(0)
    expect(either.warnings).toEqual([
      expect.stringMatching(/har minskat med 80000 kr.*går det inte att avgöra hur mycket som har återförts.*SRU-filen saknar punkt 4\.6d/),
    ])
  })

  it('settles 4.6d when a move beside the återföring does not change it', () => {
    const both = compute(
      [
        { accountNumber: '2120', opening: 40_000, closing: 0 },
        { accountNumber: '2122', opening: 60_000, closing: 0 },
        { accountNumber: '2123', opening: 0, closing: 60_000 },
      ],
      [result('8819', -40_000)],
    )
    expect(both.amount).toBe(1_600)
    expect(both.reversed).toBe(40_000)
    expect(both.warnings).toEqual([])
  })

  it('still says that a younger fond was taken before the oldest, beside a move', () => {
    const outOfOrder = compute(
      [
        { accountNumber: '2120', opening: 100_000, closing: 100_000 },
        { accountNumber: '2121', opening: 100_000, closing: 0 },
        { accountNumber: '2122', opening: 50_000, closing: 0 },
        { accountNumber: '2123', opening: 0, closing: 50_000 },
      ],
      [result('8819', -100_000)],
    )
    expect(outOfOrder.amount).toBe(4_000)
    expect(outOfOrder.warnings).toEqual([expect.stringContaining('äldsta fonden först')])
  })

  it('says nothing about a move between fonder that have no uppräkning', () => {
    const young = compute([{ accountNumber: '2122', opening: 60_000, closing: 0 }, { accountNumber: '2123', opening: 0, closing: 60_000 }], [])
    expect(young).toEqual({ amount: 0, reversed: 0, rows: [], warnings: [] })
  })

  it.each([
    ['an återföring on 8819 beside a late avsättning on an older fond', [{ accountNumber: '2124', opening: 0, closing: 80_000 }], [result('8819', -100_000), result('8811', 80_000)]],
    ['an återföring booked net with this year\'s avsättning', [{ accountNumber: '2125', opening: 0, closing: 80_000 }], [result('8810', -20_000)]],
    ['a renewal booked straight between the old fond and this year\'s', [{ accountNumber: '2125', opening: 0, closing: 100_000 }], []],
    ['a renewal on an account that names no year', [{ accountNumber: '2110', opening: 0, closing: 100_000 }], []],
    ['an återföring in books whose result accounts are emptied', [], []],
  ])('still takes 4 %% on %s', (_name, others, resultRows) => {
    const returned = compute([fromOlder, ...others], resultRows)
    expect(returned.amount).toBe(4_000)
    expect(returned.warnings).toEqual([])
  })

  describe('and then återförd from its new account', () => {
    // 2121 → 2120 and 8819: the balances show a 2021 fond återförd, at 100 %.
    const toOlder = [{ accountNumber: '2121', opening: 100_000, closing: 0 }, { accountNumber: '2120', opening: 0, closing: 0 }]
    const returned = [result('8819', -100_000)]
    const move = { from: '2121', to: '2120', amount: 100_000 }

    it.each([
      ['to the 2020 account', toOlder, [move], 0, 4_000],
      [
        'to the 2021 account',
        [fromOlder, { accountNumber: '2121', opening: 0, closing: 0 }],
        [{ from: '2120', to: '2121', amount: 100_000 }],
        4_000, 0,
      ],
      // The bokslut leaves out an account that is empty at both ends.
      ['to an account the caller did not list', [toOlder[0]], [move], 0, 4_000],
    ])('keeps the amount of the old account and says what the new one gives, for a fond moved %s', (_name, funds, moves, old, other) => {
      const computed = compute(funds, returned, moves)
      expect(computed).toMatchObject({ ...compute(funds, returned), warnings: expect.anything() })
      expect(computed.amount).toBe(old)
      expect(computed.warnings).toEqual([expect.stringContaining(`det gamla kontot: ${old} kr. Det nya kontot ger ett annat belopp, ${other} kr.`)])
      expect(computed.warnings[0]).toContain(`100000 kr från konto ${moves[0].from} till konto ${moves[0].to}`)
    })

    it('says it also when only a part is återförd', () => {
      const part = compute([{ ...toOlder[0] }, { ...toOlder[1], closing: 40_000 }], [result('8819', -60_000)], [move])
      expect(part.amount).toBe(0)
      expect(part.warnings).toEqual([expect.stringContaining('det gamla kontot: 0 kr. Det nya kontot ger ett annat belopp, 2400 kr.')])
    })

    it('does not say the amount is another one when the new account cannot tell', () => {
      // Brutet år, and 2020/21 is not in the books: 2121 is 4 % or 0 %.
      const unknown = computePeriodiseringsfondUppraekning({
        funds: [{ accountNumber: '2120', opening: 60_000, closing: 0 }, { accountNumber: '2121', opening: 0, closing: 0 }],
        periodStart: '2025-07-01',
        fiscalYears: [{ start: '2025-07-01', end: '2026-06-30' }],
        moved: 0,
        underNew: 0,
        moves: [{ from: '2120', to: '2121', amount: 60_000 }],
      })
      expect(unknown.amount).toBe(2_400)
      expect(unknown.warnings).toEqual([expect.stringContaining('Med det nya kontot går beloppet inte att räkna ut av bokföringen.')])
      expect(unknown.warnings[0]).toContain('kan beloppet i SRU-filen vara fel.')
      expect(unknown.warnings[0]).not.toContain('annat belopp')
    })

    it('does not count another fall that can be a move as återförd on the new account', () => {
      // 2122 was split on two accounts, which loadFondMoves does not list.
      const split = [
        { accountNumber: '2122', opening: 100_000, closing: 0 },
        { accountNumber: '2123', opening: 0, closing: 50_000 },
        { accountNumber: '2124', opening: 0, closing: 50_000 },
      ]
      const part = compute([toOlder[0], { ...toOlder[1], closing: 40_000 }, ...split], [result('8819', -60_000)], [move])
      expect(part).toMatchObject({ amount: 0, reversed: 60_000 })
      // 2 400 kr if it was one, 4 000 kr if it was an återföring booked net.
      expect(part.warnings).toEqual([expect.stringContaining('Med det nya kontot går beloppet inte att räkna ut av bokföringen.')])

      // With nothing left on 2120 to take it from, both readings give the same.
      const whole = compute([toOlder[0], toOlder[1], ...split], returned, [move])
      expect(whole.warnings).toEqual([expect.stringContaining('Det nya kontot ger ett annat belopp, 4000 kr.')])
    })

    it('settles 4.6d when both accounts give the same', () => {
      const funds = [{ accountNumber: '2122', opening: 60_000, closing: 0 }, { accountNumber: '2123', opening: 0, closing: 0 }]
      const young = compute(funds, [result('8819', -60_000)], [{ from: '2122', to: '2123', amount: 60_000 }])
      expect(young.amount).toBe(0)
      expect(young.warnings).toEqual([])
    })

    it('says nothing about a move of what was not held at the start of the year', () => {
      const funds = [fromOlder, { accountNumber: '2124', opening: 0, closing: 0 }]
      const computed = compute(funds, returned, [{ from: '2124', to: '2121', amount: 5_000 }])
      expect(computed.amount).toBe(4_000)
      expect(computed.warnings).toEqual([])
    })
  })

  it('counts a proposed återföring as one', () => {
    const funds = [fromOlder, { accountNumber: '2121', opening: 0, closing: 100_000 }]
    expect(movedBetweenFonder({ funds, resultRows: [], fiscalYear: 2025, pendingReturns: 100_000 })).toBe(0)
  })
})

describe('returnedUnderNew: an avsättning on the account of a fond that is återförd', () => {
  /** A fond account over the year: held at its start, taken off it, and put on it. */
  function fond(accountNumber: string, held: number, taken: number, put: number): TrialBalanceRow {
    return {
      ...result(accountNumber, 0),
      account_class: 2,
      opening_credit: held,
      period_debit: taken,
      period_credit: put,
      closing_credit: held - taken + put,
    }
  }
  /** As the declaration reads a year. */
  const read = (rows: TrialBalanceRow[]) => {
    const year = { funds: fondMovementsFromTrialBalance(rows), resultRows: rows, fiscalYear: 2025 }
    if (!hasFondReversal(year)) return 'nothing to look at'
    return computePeriodiseringsfondUppraekning({
      funds: year.funds,
      periodStart: CALENDAR_2025,
      fiscalYears: [],
      moved: movedBetweenFonder(year),
      underNew: returnedUnderNew(year),
      moves: [],
    })
  }
  const returned = result('8819', -60_000)
  const setAside = (amount: number) => result('8811', amount)

  it('keeps the amount of the fall, and says what the whole återföring gives', () => {
    const part = read([fond('2120', 60_000, 60_000, 30_000), returned, setAside(30_000)])
    expect(part).toMatchObject({ amount: 1_200, reversed: 30_000 })
    expect(part).toMatchObject({
      warnings: [
        expect.stringMatching(
          /kan 60000 kr ha återförts .*bara minskat med 30000 kr\. Så kan det bli när .*på minskningen: 1200 kr\. .*ska den vara 2400 kr\. Boka då om avsättningen till ett eget konto.*redan undertecknad eller fastställd bokar du om den nästa år/,
        ),
      ],
    })
  })

  it.each([
    ['the difference alone is taken off the older fond', [fond('2120', 60_000, 30_000, 0), setAside(30_000)], 1_200],
    ["the difference alone is put on this year's fond", [fond('2120', 60_000, 0, 0), fond('2125', 0, 0, 20_000), setAside(80_000)], 0],
    ['they are as large, and no fond account shows either', [fond('2120', 60_000, 0, 0), setAside(60_000)], 0],
  ])('says so when the återföring is booked net with the avsättning: %s', (_name, rows, byFall) => {
    expect(read([...rows, returned])).toMatchObject({
      amount: byFall,
      warnings: [expect.stringMatching(/kan 60000 kr ha återförts .*eller netto mot återföringen\..*ska den vara 2400 kr\./)],
    })
  })

  it('names the whole återföring when the avsättning beside it was lowered over 8811', () => {
    expect(read([fond('2120', 60_000, 65_000, 30_000), returned, setAside(25_000)])).toMatchObject({
      amount: 1_400,
      warnings: [expect.stringMatching(/kan 60000 kr ha återförts .*bara minskat med 35000 kr\..*ska den vara 2400 kr\./)],
    })
  })

  it.each([60_000, 80_000])('says so when no account fell: 60 000 återfört and %d kr set aside', (amount) => {
    const hidden = read([fond('2120', 60_000, 60_000, amount), returned, setAside(amount)])
    expect(hidden).toMatchObject({
      amount: 0,
      reversed: 0,
      warnings: [expect.stringMatching(/fondkontona har inte minskat\..*på minskningen: 0 kr\. .*ska den vara 2400 kr\./)],
    })
  })

  it('has the amount right, without a warning, once each fond is on its own account', () => {
    const rebooked = read([fond('2120', 60_000, 90_000, 30_000), fond('2125', 0, 0, 30_000), returned, setAside(30_000)])
    expect(rebooked).toMatchObject({ amount: 2_400, reversed: 60_000, warnings: [] })
  })

  it.each([30_000, 80_000])('leaves 4.6d to the user when the account names no year and %d kr is set aside on it', (amount) => {
    const undated = read([fond('2110', 60_000, 60_000, amount), returned, setAside(amount)])
    expect(undated).toMatchObject({
      amount: 0,
      rows: [],
      warnings: [
        expect.stringMatching(/^Periodiseringsfonder på 60000 kr kan ha återförts i år, och konto 2110 saknar avsättningsår.*SRU-filen saknar punkt 4\.6d/),
        expect.stringMatching(/Räkna på det belopp som har återförts\.$/),
      ],
    })
  })

  it('says nothing when 4.6d is the same either way', () => {
    // No uppräkning on a fond set aside for 2022.
    expect(read([fond('2122', 60_000, 60_000, 30_000), returned, setAside(30_000)])).toMatchObject({ amount: 0, warnings: [] })
    // The 2020 fond is counted in full already.
    expect(
      read([fond('2120', 40_000, 40_000, 0), fond('2122', 20_000, 20_000, 10_000), returned, setAside(10_000)]),
    ).toMatchObject({ amount: 1_600, warnings: [] })
  })

  it.each([
    ["this year's avsättning is taken back over 8819", [fond('2120', 60_000, 0, 0), fond('2125', 0, 50_000, 50_000), result('8819', -50_000), setAside(50_000)]],
    ['an återföring is booked and taken back', [fond('2120', 60_000, 60_000, 60_000), result('8819', 0)]],
    ['the year began without a fond', [fond('2125', 0, 0, 50_000), result('8819', -20_000), setAside(50_000)]],
    ['a part of it is, and the rest was put on the account of an older fond', [fond('2120', 60_000, 0, 30_000), fond('2125', 0, 10_000, 10_000), result('8819', -10_000), setAside(40_000)]],
  ])('sees no återföring when %s', (_name, rows) => {
    expect(read(rows)).toBe('nothing to look at')
  })

  // The 2019 fond is återförd. Read as an återföring, the rest of the income would fall on the 2020 fond, at 4 % too.
  it.each([
    ["on this year's account", [fond('2129', 60_000, 60_000, 0), fond('2125', 0, 20_000, 50_000), result('8819', -80_000), setAside(50_000)]],
    ['on the account of the fond, with it', [fond('2129', 60_000, 90_000, 30_000), result('8819', -90_000), setAside(30_000)]],
  ])("counts the fall alone when this year's avsättning was %s and taken back over 8819", (_name, rows) => {
    expect(read([...rows, fond('2120', 40_000, 0, 0)])).toMatchObject({ amount: 2_400, reversed: 60_000, warnings: [] })
  })

  it('counts a proposed återföring as one', () => {
    const rows = [fond('2120', 60_000, 0, 80_000), setAside(80_000)]
    const funds = [{ accountNumber: '2120', opening: 60_000, closing: 80_000 }]
    expect(returnedUnderNew({ funds, resultRows: rows, fiscalYear: 2025, pendingReturns: 60_000 })).toBe(60_000)
    expect(returnedUnderNew({ funds, resultRows: rows, fiscalYear: 2025 })).toBe(0)
  })
})

describe('fondMovementsFromTrialBalance', () => {
  function row(accountNumber: string, opening: number, closing: number): TrialBalanceRow {
    return {
      account_number: accountNumber,
      account_name: `Konto ${accountNumber}`,
      account_class: Number(accountNumber[0]),
      opening_debit: 0,
      opening_credit: opening,
      period_debit: Math.max(0, opening - closing),
      period_credit: Math.max(0, closing - opening),
      closing_debit: 0,
      closing_credit: closing,
    }
  }

  it('reads the fond accounts credit-positive and skips every other account', () => {
    const movements = fondMovementsFromTrialBalance([row('2129', 60_000, 0), row('2081', 25_000, 25_000)])
    expect(movements).toEqual([{ accountNumber: '2129', opening: 60_000, closing: 0 }])
    expect(hasFondReversal({ funds: movements, resultRows: [], fiscalYear: 2025 })).toBe(true)
    const setAside = [{ accountNumber: '2125', opening: 0, closing: 10_000 }]
    expect(hasFondReversal({ funds: setAside, resultRows: [], fiscalYear: 2025 })).toBe(false)
  })
})
