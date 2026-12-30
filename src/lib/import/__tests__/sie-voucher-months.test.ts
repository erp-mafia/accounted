/**
 * Vouchers whose rows are dated in another month than the voucher
 * (sie-voucher-months.ts): booked by their rows' months when the importer
 * chooses it, with the number, the date and the rest of the voucher still to
 * be found, and on the voucher's date otherwise.
 */
import { describe, expect, it } from 'vitest'
import { roundOre } from '@/lib/money'
import { prepareSIEVouchers } from '../sie-import'
import { SIE_LIMITS } from '../sie-job-contract'
import { SIEJobValidationError, validateSIEJobInput, type SIEJobOptions } from '../sie-jobs'
import { getEffectiveOpeningBalances, parseSIEFile } from '../sie-parser'
import { furtherPartOf, furtherPartsPattern, sourceNote } from '@/lib/documents/source-note'
import { monthVouchersOf, outsideYearRefusal, splitVouchersByMonth, voucherMonthsOf, voucherMonthsTold } from '../sie-voucher-months'
import type { AccountMapping, ParsedSIEFile } from '../types'

const ACCOUNTS = ['1790', '1930', '3001', '5010']
const ACCOUNT_MAP = new Map(ACCOUNTS.map((account) => [account, account]))
const mappings: AccountMapping[] = ACCOUNTS.map((account) => ({
  sourceAccount: account, targetAccount: account, sourceName: 'Konto', targetName: 'Konto', confidence: 1, matchType: 'exact', isOverride: false,
}))

/** A voucher: its head ("T 1 20260531") and rows of account, amount and, when it has one, date. */
const ver = (head: string, ...rows: Array<[string, string, string?]>) => [
  `#VER ${head} "Hyra"`, '{', ...rows.map(([account, amount, date = '']) => `#TRANS ${account} {} ${amount} ${date}`), '}',
]
const sie = (...vouchers: string[][]) =>
  ['#FLAGGA 0', '#PROGRAM "Testprogram" 1.0', '#SIETYP 4', '#RAR 0 20260101 20261231', ...vouchers.flat()].join('\n')

const split = (parsed: ParsedSIEFile) => splitVouchersByMonth(parsed, ACCOUNT_MAP)

/** What is booked of a file: number (null when the series gives the next one), date, text and rows, by its rows' months or not. */
function booked(content: string, byMonth = true) {
  const parsed = parseSIEFile(content)
  const { preparedEntries } = prepareSIEVouchers(byMonth ? split(parsed) : parsed, ACCOUNT_MAP, 'B', 'import-1',
    { startOrdinal: 0, accountIds: new Map() })
  return preparedEntries.map(({ sourceSeries, sourceNumber, date, description, lines }) => ({
    number: sourceNumber === null ? null : `${sourceSeries ?? ''}${sourceNumber}`, date, description,
    rows: lines.map((line) => `${line.account_number} ${line.debit_amount - line.credit_amount}`),
  }))
}

/** What the import skips of a file booked by its rows' months. */
const skipped = (content: string) => prepareSIEVouchers(split(parseSIEFile(content)), ACCOUNT_MAP, 'B', 'import-1',
  { startOrdinal: 0, accountIds: new Map() }).skippedDetails

const MAY_AND_JUNE = ver('T 1 20260531',
  ['1790', '200.00', '20260531'], ['1930', '-200.00', '20260531'], ['1790', '300.00', '20260610'], ['1930', '-300.00', '20260605'])
/** The rows of such a voucher, for another head. */
const rowsOf = (voucher: string[]) => voucher.slice(2, -1).map((row) => {
  const [, account, , amount, date] = row.split(' ')
  return [account, amount, date] as [string, string, string]
})
const NEXT = ver('T 2 20260701', ['1790', '-500.00', '20260701'], ['1930', '500.00', '20260701'])

describe('a voucher with rows in several months', () => {
  it('is one verifikat per month, the first with the number and the others last in the file', () => {
    expect(booked(sie(MAY_AND_JUNE, NEXT))).toEqual([
      { number: 'T1', date: '2026-05-31', description: 'Hyra (del 1 av 2)', rows: ['1790 200', '1930 -200'] },
      { number: 'T2', date: '2026-07-01', description: 'Hyra', rows: ['1790 -500', '1930 500'] },
      // On the first day the month's rows have, and named by the voucher, its date and which part it is.
      { number: null, date: '2026-06-05', description: 'Hyra (T1 i filen, daterad 2026-05-31, del 2 av 2)', rows: ['1790 300', '1930 -300'] },
    ])
  })

  it('is booked on its own date, whole, when nobody chose otherwise', () => {
    expect(booked(sie(MAY_AND_JUNE, NEXT), false)).toEqual([
      { number: 'T1', date: '2026-05-31', description: 'Hyra', rows: ['1790 200', '1930 -200', '1790 300', '1930 -300'] },
      { number: 'T2', date: '2026-07-01', description: 'Hyra', rows: ['1790 -500', '1930 500'] },
    ])
  })

  it('gives its number to the first month when no row is in its own', () => {
    expect(booked(sie(ver('T 1 20260531', ['1790', '5.00', '20260715'], ['1930', '-5.00', '20260715'], ['1790', '7.00', '20260620'], ['1930', '-7.00', '20260620']))))
      .toEqual([
        { number: 'T1', date: '2026-06-20', description: 'Hyra (daterad 2026-05-31 i filen, del 1 av 2)', rows: ['1790 7', '1930 -7'] },
        { number: null, date: '2026-07-15', description: 'Hyra (T1 i filen, daterad 2026-05-31, del 2 av 2)', rows: ['1790 5', '1930 -5'] },
      ])
  })

  it('counts a row without a date as the voucher\'s own', () => {
    expect(booked(sie(ver('T 1 20260531', ['1790', '200.00'], ['1930', '-200.00'], ['1790', '300.00', '20260601'], ['1930', '-300.00', '20260601'])))
      .map(({ date, rows }) => [date, ...rows])).toEqual([['2026-05-31', '1790 200', '1930 -200'], ['2026-06-01', '1790 300', '1930 -300']])
  })

  it('leaves the voucher as it is for rows on another day of its month', () => {
    const file = parseSIEFile(sie(ver('T 1 20260531', ['1790', '200.00', '20260502'], ['1930', '-200.00', '20260510'])))
    expect(split(file)).toBe(file)
    expect(voucherMonthsOf(file)).toBeNull()
  })
})

describe('a voucher whose rows are all in one other month', () => {
  it('is booked there with its number, and its own date in the text', () => {
    expect(booked(sie(ver('T 1 20260131', ['1790', '200.00', '20260301'], ['1930', '-200.00', '20260301'])))).toEqual([
      { number: 'T1', date: '2026-03-01', description: 'Hyra (daterad 2026-01-31 i filen)', rows: ['1790 200', '1930 -200'] },
    ])
  })

  it('may be dated the year before, which is refused with the way in when nobody chose it', () => {
    const file = sie(ver('T 1 20251231', ['1790', '200.00', '20260201'], ['1930', '-200.00', '20260201']))
    expect(booked(file)).toEqual([
      { number: 'T1', date: '2026-02-01', description: 'Hyra (daterad 2025-12-31 i filen)', rows: ['1790 200', '1930 -200'] },
    ])
    const options: SIEJobOptions = { filename: 'f.se', createFiscalPeriod: true, importOpeningBalances: false, importTransactions: true }
    const check = (more: Partial<SIEJobOptions>) => () => validateSIEJobInput(file, parseSIEFile(file), mappings, { ...options, ...more })
    expect(check({})).toThrow(SIEJobValidationError)
    expect(check({})).toThrow('SIE-verifikation T1 (2025-12-31) ligger utanför räkenskapsåret, men raderna är daterade i det. ' +
      'Den kommer med om du väljer att bokföra raderna i den månad de är daterade.')
    expect(check({ splitVouchersByMonth: true })).not.toThrow()
    // Added to an imported year it can be booked there already: the plan refuses it, when it is new (sie-append.ts).
    expect(check({ onExistingPeriod: 'append' })).not.toThrow()
  })

  it('is refused as before when its rows are outside the year too', () => {
    const file = sie(ver('T 1 20251231', ['1790', '200.00', '20251231'], ['1930', '-200.00', '20251231']))
    const parsed = parseSIEFile(file)
    expect(outsideYearRefusal(parsed.vouchers[0], '2025-12-31', parsed, false)).toEqual({ message: 'SIE-verifikation T1 (2025-12-31) ligger utanför räkenskapsåret.' })
    expect(outsideYearRefusal(parsed.vouchers[0], '2026-01-01', parsed, false)).toBeNull()
    expect(() => validateSIEJobInput(file, parsed, mappings,
      { filename: 'f.se', createFiscalPeriod: true, importOpeningBalances: false, importTransactions: true, splitVouchersByMonth: true }))
      .toThrow('SIE-verifikation T1 (2025-12-31) ligger utanför räkenskapsåret.')
  })
})

describe('rows that cannot move', () => {
  it('stay on the voucher\'s date when their month does not balance, and are told', () => {
    // June takes the cost and July the payment: neither balances. August does.
    const file = sie(ver('T 1 20260531', ['1790', '200.00'], ['1930', '-200.00'], ['5010', '90.00', '20260630'], ['1930', '-90.00', '20260702'],
      ['1790', '40.00', '20260801'], ['1930', '-40.00', '20260801']))
    expect(booked(file)).toEqual([
      { number: 'T1', date: '2026-05-31', description: 'Hyra (del 1 av 2, rader daterade 2026-06-30 till 2026-07-02 i filen)',
        rows: ['1790 200', '1930 -200', '5010 90', '1930 -90'] },
      { number: null, date: '2026-08-01', description: 'Hyra (T1 i filen, daterad 2026-05-31, del 2 av 2)', rows: ['1790 40', '1930 -40'] },
    ])
    expect(voucherMonthsOf(parseSIEFile(file))).toMatchObject({ vouchers: 1, movable: 1, split: 1, added: 1, kept: 1, keptVouchers: ['T1'] })
  })

  it('stay when their month is outside the file\'s fiscal year', () => {
    expect(booked(sie(ver('T 1 20261231', ['1790', '200.00', '20261231'], ['1930', '-200.00', '20261231'], ['1790', '-200.00', '20270101'], ['1930', '200.00', '20270101']))))
      .toEqual([{ number: 'T1', date: '2026-12-31', description: 'Hyra (rader daterade 2027-01-01 i filen)', rows: ['1790 200', '1930 -200', '1790 -200', '1930 200'] }])
    // The rows' own date is kept in the text also when all of them are outside it.
    expect(booked(sie(ver('T 1 20260201', ['1790', '200.00', '20251231'], ['1930', '-200.00', '20251231']))))
      .toEqual([{ number: 'T1', date: '2026-02-01', description: 'Hyra (rader daterade 2025-12-31 i filen)', rows: ['1790 200', '1930 -200'] }])
  })

  it('stay when the voucher itself does not balance: the import must see that it does not', () => {
    const file = sie(ver('T 1 20260531', ['1790', '200.00'], ['1930', '-150.00'], ['1790', '300.00', '20260601'], ['1930', '-300.00', '20260601']))
    expect(split(parseSIEFile(file)).vouchers).toHaveLength(1)
    expect(skipped(file)).toMatchObject([{ voucherId: 'T1', reason: 'unbalanced', balanceDiff: 50 }])
  })

  it.each([
    ['is more than a krona off balance', [['1790', '200.00', '20260601'], ['1930', '-198.99', '20260601']], 'unbalanced'],
    ['has one row', [['1790', '200.00', '20260601']], 'single_line'],
  ] as const)('are not counted in a voucher the import skips, which %s', (_which, rows, reason) => {
    const file = sie(ver('T 1 20260531', ...rows.map((row) => [...row] as [string, string, string])), NEXT)
    expect(skipped(file)).toMatchObject([{ voucherId: 'T1', reason, date: '2026-05-31' }])
    expect(voucherMonthsOf(parseSIEFile(file))).toBeNull()
  })

  it('move with a voucher that an öresutjämning evens out', () => {
    expect(booked(sie(ver('T 1 20260531', ['1790', '200.00', '20260601'], ['1930', '-199.00', '20260601'])))).toEqual([
      { number: 'T1', date: '2026-06-01', description: 'Hyra (daterad 2026-05-31 i filen)', rows: ['1790 200', '1930 -199', '3740 -1'] }])
  })

  it('balance to the öre, not to the krona', () => {
    const file = (off: string) => sie(ver('T 1 20260531', ['1790', '200.00'], ['1930', '-200.00'], ['1790', '0.10', '20260601'], ['5010', '0.20', '20260601'], ['1930', off, '20260601']))
    expect(booked(file('-0.30')).map(({ date }) => date)).toEqual(['2026-05-31', '2026-06-01'])
    expect(split(parseSIEFile(file('-0.29'))).vouchers).toHaveLength(1)
  })

  it('balance as the import rounds them: an amount and its opposite alike', () => {
    expect(booked(sie(ver('T 1 20260531', ['1790', '200.00'], ['1930', '-200.00'], ['1790', '1.005', '20260601'], ['1930', '-1.005', '20260601'])))
      .map(({ date, rows }) => [date, ...rows])).toEqual([['2026-05-31', '1790 200', '1930 -200'], ['2026-06-01', '1790 1.01', '1930 -1.01']])
  })
})

describe('a row under half an öre', () => {
  it('is no amount, in whichever month it is dated', () => {
    const file = (...rows: Array<[string, string, string?]>) =>
      sie(ver('T 1 20260531', ['1790', '200.00', '20260531'], ['1930', '-200.00', '20260531'], ...rows))
    const small: [string, string, string] = ['5010', '0.004', '20260610']
    expect(voucherMonthsOf(parseSIEFile(file(small)))).toBeNull()
    // Beside a month that moves, it stays with the first part and stops nothing.
    expect(booked(file(small, ['1790', '300.00', '20260601'], ['1930', '-300.00', '20260601'])).map(({ rows }) => rows))
      .toEqual([['1790 200', '1930 -200', '5010 0'], ['1790 300', '1930 -300']])
  })
})

describe('a voucher over the largest size', () => {
  it('refuses the file as the import stores it: by the month, or whole when it is added to an imported year', () => {
    const month = (date: string) => Array.from({ length: SIE_LIMITS.voucherLines / 2 + 1 },
      (_, i) => (i % 2 ? ['1930', '-1.00', date] : ['1790', '1.00', date]) as [string, string, string])
    // An uneven number of rows would not balance.
    const even = (rows: Array<[string, string, string]>) => rows.slice(0, rows.length - (rows.length % 2))
    const content = sie(ver('T 1 20260531', ...even(month('20260531')), ...even(month('20260601')), ['1790', '1.00', '20260531'], ['1930', '-1.00', '20260531']))
    const file = parseSIEFile(content)
    expect(file.vouchers[0].lines.length).toBeGreaterThan(SIE_LIMITS.voucherLines)
    const check = (more: Partial<SIEJobOptions>) => () => validateSIEJobInput(content, file, mappings,
      { filename: 'f.se', createFiscalPeriod: true, importOpeningBalances: false, importTransactions: true, ...more })
    expect(check({})).toThrow('SIE-verifikation T1 är för stor')
    expect(check({ splitVouchersByMonth: true })).not.toThrow()
    expect(check({ splitVouchersByMonth: true, onExistingPeriod: 'append' })).toThrow('SIE-verifikation T1 är för stor')
  })
})

describe('an account without a target', () => {
  const withoutTarget = mappings.map((mapping) => (mapping.sourceAccount === '5010' ? { ...mapping, targetAccount: '' } : mapping))
  const mapped = new Map([...ACCOUNT_MAP].filter(([account]) => account !== '5010'))
  /** Checked as the import checks it, the rows on the voucher's date and by their months. */
  const checks = (file: string) => [{}, { splitVouchersByMonth: true }].map((byMonth) => () => validateSIEJobInput(file, parseSIEFile(file), withoutTarget,
    { filename: 'f.se', createFiscalPeriod: true, importOpeningBalances: false, importTransactions: true, ...byMonth }))

  it('refuses a voucher that moves a balance, also when only one of its months uses the account', () => {
    // May's rows on 5010 cancel out: left to itself, that part would be left out and June booked.
    for (const check of checks(sie(ver('T 1 20260531', ['5010', '5.00'], ['5010', '-5.00'], ['1790', '300.00', '20260601'], ['1930', '-300.00', '20260601'])))) {
      expect(check).toThrow('Ett konto med belopp i SIE-filen saknar målkonto: 5010')
    }
  })

  it('leaves one that moves none out whole: no month of it is booked alone, or counted', () => {
    const content = sie(ver('T 1 20260531', ['1790', '100.00'], ['1930', '-100.00'], ['1790', '-100.00', '20260601'], ['1930', '100.00', '20260601'],
      ['5010', '5.00', '20260701'], ['5010', '-5.00', '20260701']), NEXT)
    const file = parseSIEFile(content)
    for (const check of checks(content)) expect(check).not.toThrow()
    expect(splitVouchersByMonth(file, mapped)).toBe(file)
    expect(voucherMonthsOf(file, { mapped })).toBeNull()
    expect(split(file).vouchers.map(({ byMonth }) => byMonth?.part)).toEqual([1, undefined, 2, 3])
    expect(voucherMonthsOf(file, { mapped: ACCOUNT_MAP })).toMatchObject({ vouchers: 1, split: 1, added: 2 })
  })

  it('is not told that the choice takes it in, when it is dated in another year', () => {
    for (const check of checks(sie(ver('T 1 20251231', ['5010', '5.00', '20260201'], ['5010', '-5.00', '20260201']), NEXT))) {
      expect(check).toThrow(/ \(2025-12-31\) ligger utanför räkenskapsåret\.$/)
    }
  })
})

describe('a voucher that is the year\'s opening balance', () => {
  const opening = (...rows: string[]) => ['#VER A 1 20260101 "Ingående balans"', '{', ...rows, '}']
  const LAST_YEAR = ['#UB -1 1930 100.00', '#UB -1 1790 -100.00']
  const read = (rows: string[], balances: string[]) => parseSIEFile(sie(opening(...rows), balances))
  /** What the year opens on besides its vouchers, and what each of them is booked as. */
  const books = (parsed: ParsedSIEFile) => [getEffectiveOpeningBalances(parsed).balances.length,
    ...prepareSIEVouchers(parsed, ACCOUNT_MAP, 'B', 'import-1', { startOrdinal: 0, accountIds: new Map() })
      .preparedEntries.map(({ date, sourceType }) => `${date} ${sourceType}`)]

  it.each([
    ['all of them', ['#TRANS 1930 {} 100.00 20260201', '#TRANS 1790 {} -100.00 20260201']],
    ['some of them', ['#TRANS 1930 {} 93.00', '#TRANS 1790 {} -93.00', '#TRANS 1930 {} 7.00 20260201', '#TRANS 1790 {} -7.00 20260201']],
  ])('stays it, whole on the first day, with rows in another month: %s', (_which, rows) => {
    const file = read(rows, LAST_YEAR)
    expect(books(file)).toEqual([0, '2026-01-01 opening_balance'])
    expect(split(file)).toBe(file)
    expect(voucherMonthsOf(file)).toBeNull()
  })

  it.each([
    ['all of them on the first', ['#TRANS 1930 {} 100.00 20260101', '#TRANS 1790 {} -100.00 20260101']],
    ['some in a later month', ['#TRANS 1930 {} 93.00 20260101', '#TRANS 1790 {} -93.00 20260101', '#TRANS 1930 {} 7.00 20260201', '#TRANS 1790 {} -7.00 20260201']],
  ])('is one dated before the year with its rows on the first day too, and is booked there whole: %s', (_which, rows) => {
    const file = parseSIEFile(sie(['#VER A 1 20251231 "Ingående balans"', '{', ...rows, '}'], LAST_YEAR))
    expect(books(split(file))).toEqual([0, '2026-01-01 opening_balance'])
    expect(voucherMonthsOf(file)).toMatchObject({ vouchers: 1, movable: 1, split: 0, added: 0, kept: 0 })
    expect(split(split(file))).toEqual(split(file))
  })

  it('is not one the file dates later in the year: that corrects the balance the year opened on', () => {
    const file = parseSIEFile(sie(['#VER A 1 20260331 "Ingående balans"', '{', '#TRANS 1930 {} 5.00 20260101', '#TRANS 1790 {} -5.00 20260101', '}'], LAST_YEAR))
    expect(books(split(file))).toEqual([2, '2026-01-01 import'])
  })

  it('is a voucher like any other in a file with an ingående balans of its own', () => {
    const file = read(['#TRANS 1930 {} 100.00 20260201', '#TRANS 1790 {} -100.00 20260201'], ['#IB 0 1930 5.00', '#IB 0 1790 -5.00'])
    expect(books(file)).toEqual([2, '2026-01-01 import'])
    expect(books(split(file))).toEqual([2, '2026-02-01 import'])
    expect(voucherMonthsOf(file)).toMatchObject({ vouchers: 1, movable: 1 })
  })

  it('is never one month of a voucher that is not', () => {
    // Whole it has a sale, so the year opens on last year's closing balance. January alone looks like an ingående balans.
    const file = read(['#TRANS 1930 {} 100.00', '#TRANS 1790 {} -100.00', '#TRANS 1930 {} 7.00 20260201', '#TRANS 3001 {} -7.00 20260201'], LAST_YEAR)
    expect(books(file)).toEqual([2, '2026-01-01 import'])
    expect(books(split(file))).toEqual([2, '2026-01-01 import', '2026-02-01 import'])
  })
})

describe('the rest of the voucher', () => {
  it('stays with the first part: rows without an amount and what was corrected in the old program', () => {
    const file = sie(['#VER T 1 20260531 "Hyra"', '{', '#TRANS 1790 {} 200.00 20260531', '#TRANS 1930 {} -200.00 20260531',
      '#TRANS 5010 {} 0.00 20260601', '#BTRANS 5010 {} 45.00 20260601 "Fel" 0 "AA"', '#TRANS 1790 {} 300.00 20260601', '#TRANS 1930 {} -300.00 20260601', '}'])
    const [first, second] = split(parseSIEFile(file)).vouchers
    expect(first.lines.map(({ account, amount }) => [account, amount])).toEqual([['1790', 200], ['1930', -200], ['5010', 0]])
    expect(first.corrections?.struck).toHaveLength(1)
    expect(second).not.toHaveProperty('corrections')
    expect(second.lines).toHaveLength(2)
    // A row without an amount in another month moves nothing by itself.
    expect(voucherMonthsOf(parseSIEFile(sie(ver('T 1 20260531', ['1790', '200.00'], ['1930', '-200.00'], ['5010', '0.00', '20260601']))))).toBeNull()
  })

  it('books a voucher the file does not number without a number, by its date and part', () => {
    expect(booked(sie(ver('"" "" 20260531', ['1790', '200.00'], ['1930', '-200.00'], ['1790', '300.00', '20260601'], ['1930', '-300.00', '20260601'])))).toEqual([
      { number: null, date: '2026-05-31', description: 'Hyra (del 1 av 2)', rows: ['1790 200', '1930 -200'] },
      { number: null, date: '2026-06-01', description: 'Hyra (daterad 2026-05-31 i filen, del 2 av 2)', rows: ['1790 300', '1930 -300'] },
    ])
  })

  it('keeps apart a number the file uses twice from the parts of one voucher', () => {
    expect(booked(sie(MAY_AND_JUNE, ver('T 1 20260610', ['1790', '1.00'], ['1930', '-1.00'], ['1790', '2.00', '20260801'], ['1930', '-2.00', '20260801'])))
      .map(({ number, description }) => [number, description])).toEqual([
      ['T1', 'Hyra (del 1 av 2)'],
      [null, 'Hyra (T1 i filen, numret upprepas, del 1 av 2)'],
      [null, 'Hyra (T1 i filen, daterad 2026-05-31, del 2 av 2)'],
      [null, 'Hyra (T1 i filen, numret upprepas, daterad 2026-06-10, del 2 av 2)'],
    ])
  })

  it('keeps a series that ends in a digit apart from the number, in the text of a part', () => {
    const inSeries = (head: string) => booked(sie([`#VER ${head} 20260531 "Hyra"`, ...MAY_AND_JUNE.slice(1)])).at(-1)!.description
    expect(inSeries('TR1 11')).toBe('Hyra (TR1-11 i filen, daterad 2026-05-31, del 2 av 2)')
    expect(inSeries('TR11 1')).toBe('Hyra (TR11-1 i filen, daterad 2026-05-31, del 2 av 2)')
  })
})

describe('the file', () => {
  it('is not changed, and a second reading changes nothing more', () => {
    const file = parseSIEFile(sie(MAY_AND_JUNE, NEXT))
    const before = JSON.stringify(file)
    const once = split(file)
    expect(JSON.stringify(file)).toBe(before)
    expect(once.vouchers).toHaveLength(3)
    expect(once.stats).toBe(file.stats)
    expect(split(once)).toBe(once)
  })

  it('books the same amounts per account whichever way it is read', () => {
    const file = sie(MAY_AND_JUNE, NEXT, ver('T 3 20260815', ['5010', '12.34', '20260901'], ['1930', '-12.34', '20260901'], ['5010', '1.11'], ['1930', '-1.11']))
    const perAccount = (byMonth: boolean) => {
      const sums = new Map<string, number>()
      for (const [account, amount] of booked(file, byMonth).flatMap(({ rows }) => rows.map((row) => row.split(' ')))) {
        sums.set(account, roundOre((sums.get(account) ?? 0) + Number(amount)))
      }
      return Object.fromEntries([...sums].sort())
    }
    expect(perAccount(true)).toEqual(perAccount(false))
  })

  it('has a first part that changes with any other, so that the number tells of a change in all of them', () => {
    const [first] = split(parseSIEFile(sie(MAY_AND_JUNE, NEXT))).vouchers
    const other = (from: string, to: string) => split(parseSIEFile(sie(MAY_AND_JUNE.map((row) => row.replace(from, to))))).vouchers[0].byMonth?.otherParts
    expect(first.byMonth?.otherParts).toBe(other('', ''))
    expect(other('300.00 20260610', '300.00 20260611')).toBe(first.byMonth?.otherParts)
    expect(other('300.00 20260605', '300.00 20260604')).not.toBe(first.byMonth?.otherParts)
    expect(other('1790 {} 300.00', '5010 {} 300.00')).not.toBe(first.byMonth?.otherParts)
    // What is booked: the target, whatever the file's own number for it is.
    const onTarget = (source: string, target: string) => splitVouchersByMonth(parseSIEFile(sie(ver('T 1 20260531', ['1790', '200.00'], ['1930', '-200.00'],
      [source, '300.00', '20260610'], ['1930', '-300.00', '20260605']), NEXT)), new Map([...ACCOUNT_MAP, [source, target]])).vouchers[0].byMonth?.otherParts
    expect(onTarget('5010', '5020')).not.toBe(onTarget('5010', '5010'))
    expect(onTarget('5011', '5010')).toBe(onTarget('5010', '5010'))
    // Without a number the books know no part by it.
    const unnumbered = split(parseSIEFile(sie(['#VER "" "" 20260531 "Hyra"', ...MAY_AND_JUNE.slice(1)]))).vouchers
    expect(unnumbered.map(({ byMonth }) => byMonth?.otherParts)).toEqual([undefined, undefined])
  })

  it('gives one voucher\'s parts on their own as it has them in the file, once', () => {
    const file = parseSIEFile(sie(MAY_AND_JUNE, NEXT))
    const { vouchers: [first, , second] } = split(file)
    expect(monthVouchersOf(file.vouchers[0], file, ACCOUNT_MAP)).toEqual([first, second])
    expect(monthVouchersOf(file.vouchers[1], file, ACCOUNT_MAP)).toBeNull()
    expect(monthVouchersOf(first, file, ACCOUNT_MAP)).toBeNull()
  })
})

describe('a part, read back from what the books say of it', () => {
  /** The same rent in every month of the year, in one voucher. */
  const wholeYear = (head: string) => ver(`${head} 20260131`, ...Array.from({ length: 12 }, (_, month) => `2026${String(month + 1).padStart(2, '0')}15`)
    .flatMap((date): Array<[string, string, string]> => [['5010', '10.00', date], ['1930', '-10.00', date]]))
  /** Every verifikat the file is booked as, and the part its text and series say it is. */
  const read = (...vouchers: string[][]) => {
    const parsed = split(parseSIEFile(sie(...vouchers)))
    const { preparedEntries } = prepareSIEVouchers(parsed, ACCOUNT_MAP, 'B', 'import-1', { startOrdinal: 0, accountIds: new Map() })
    return preparedEntries.map(({ sourceSeries, sourceNumber, description }) =>
      [sourceNumber, furtherPartOf(description, sourceSeries ?? '')])
  }
  const further = (number: number, parts: number) =>
    Array.from({ length: parts - 1 }, (_, index) => [null, { number, part: index + 2, parts }])

  it.each([['T 1', 1], ['TR11 1', 1], ['TR1 11', 11], ['"" 7', 7], ['"A(" 3', 3], ['B_ 205', 205]])('of the voucher %s', (head, number) => {
    expect(read(ver(`${head} 20260531`, ...rowsOf(MAY_AND_JUNE)))).toEqual([[number, null], ...further(number, 2)])
  })

  it('of a voucher over the whole year, and of one with rows that stay', () => {
    expect(read(wholeYear('T 1'))).toEqual([[1, null], ...further(1, 12)])
    expect(read(ver('T 1 20260531', ...rowsOf(MAY_AND_JUNE), ['5010', '4.00', '20270101'], ['1930', '-4.00', '20270101'])))
      .toEqual([[1, null], ...further(1, 2)])
  })

  it('of no voucher when the number is another\'s, or there is none', () => {
    const [, , ofFirst, ...ofSecond] = read(MAY_AND_JUNE, MAY_AND_JUNE)
    expect(ofFirst).toEqual([null, { number: 1, part: 2, parts: 2 }])
    expect(ofSecond).toEqual([[null, null]])
    expect(read(['#VER "" "" 20260531 "Hyra"', ...MAY_AND_JUNE.slice(1)])).toEqual([[null, null], [null, null]])
  })

  it('not of a text that only looks like it', () => {
    const text = 'Hyra (T1 i filen, daterad 2026-05-31, del 2 av 2)'
    expect(furtherPartOf(text, 'T')).toEqual({ number: 1, part: 2, parts: 2 })
    for (const [other, series] of [
      [text, ''], [text, 'AT'], [text.replace('T1', 'AT1'), 'T'], [text.replace('T1', 'TT1'), 'T'], [text.replace('(T1', '(se T1'), 'T'],
      [`${text}, ändrad`, 'T'], [`${text} `, 'T'], [text.replace('del 2', 'del 1'), 'T'], [text.replace('del 2', 'del 02'), 'T'],
      ['Hyra (del 2 av 2)', 'T'], ['Hyra (T1 i filen, del 2 av 2)', 'T'], ['Hyra', 'T'],
    ]) expect(furtherPartOf(other, series), other).toBeNull()
  })

  it('at once, however long a text the file gives', { timeout: 5_000 }, () => {
    // Read digit by digit from every digit, as many as these take half a minute.
    const digits = '1'.repeat(200_000)
    expect(furtherPartOf(`${digits} (T1 i filen, daterad 2026-05-31, del 2 av 2)`, 'T')).toEqual({ number: 1, part: 2, parts: 2 })
    expect(furtherPartOf(`${digits} i filen, daterad 2026-05-31, del 2 av 2)`, 'T')).toBeNull()
  })

  it('by the pattern of its own voucher and of no other', () => {
    const vouchers = ([['T', 1], ['T', 11], ['TR1', 11], ['TR11', 1], ['', 7], ['A(', 3], ['B_', 205], ['C*', 1], ['D|T', 1], ['E.', 1], ['F\\', 1], ['G"', 1], ['H[a', 1]] as const)
      .map(([series, number]) => ({ series, number }))
    const texts = vouchers.map((voucher) =>
      `Hyra (${sourceNote({ ...voucher, numberRepeated: true, byMonth: { fileDate: '2026-05-31', part: 2, parts: 2 } }, '')})`)
    for (const [index, voucher] of vouchers.entries()) {
      const pattern = new RegExp(furtherPartsPattern([voucher]))
      expect(texts.map((text) => pattern.test(text)), voucher.series).toEqual(vouchers.map((_, other) => other === index))
    }
    const all = new RegExp(furtherPartsPattern(vouchers))
    expect(texts.every((text) => all.test(text))).toBe(true)
    expect(all.test('Hyra (T2 i filen, daterad 2026-05-31, del 2 av 2)')).toBe(false)
  })
})

describe('what is told of it', () => {
  const file = parseSIEFile(sie(MAY_AND_JUNE, NEXT, ver('K 1 20260131', ['1790', '4.00', '20260301'], ['1930', '-4.00', '20260301']),
    ver('K 2 20261231', ['1790', '4.00', '20270101'], ['1930', '-4.00', '20270101'])))
  const months = voucherMonthsOf(file)!

  it('counts and names the vouchers, with the dates the file gives them', () => {
    expect(months).toEqual({ vouchers: 3, movable: 2, split: 1, added: 1, kept: 1, outside: 0, keptVouchers: ['K2'], examples: [
      { voucher: 'T1', date: '2026-05-31', rowDates: ['2026-06-05', '2026-06-10'] },
      { voucher: 'K1', date: '2026-01-31', rowDates: ['2026-03-01'] },
      { voucher: 'K2', date: '2026-12-31', rowDates: ['2027-01-01'] },
    ] })
  })

  it('counts only the ones an append adds, group by group, by their place in the file', () => {
    const group = (from: number, to: number) => ({ ...file, vouchers: file.vouchers.slice(from, to) })
    const added = new Set([0, 3])
    const first = voucherMonthsOf(group(0, 2), { among: added })
    const both = voucherMonthsOf(group(2, 4), { startOrdinal: 2, among: added, counted: first })
    expect(both).toEqual({ ...months, vouchers: 2, movable: 1, examples: [months.examples[0], months.examples[2]] })
    // What was counted before is not changed, and nothing found is nothing told.
    expect(first).toMatchObject({ vouchers: 1, kept: 0 })
    expect(voucherMonthsOf(group(1, 2), { startOrdinal: 1, among: added })).toBeNull()
    expect(voucherMonthsOf(group(1, 2), { startOrdinal: 1, counted: first })).toEqual(first)
  })

  it('says where the rows are booked, either way', () => {
    expect(voucherMonthsTold({ ...months, byMonth: false })).toEqual([{
      text: '3 verifikationer har rader daterade i en annan månad än verifikationen (T1, K1, K2). De bokförs på verifikationens datum.',
      notice: { code: 'sie_rows_on_voucher_date', severity: 'info', params: { count: 3, vouchers: 'T1, K1, K2', more: 0 } },
    }])
    expect(voucherMonthsTold({ ...months, byMonth: true })).toEqual([{
      text: '1 verifikation delas upp i en per månad: den första delen behåller numret, och de andra får nästa lediga nummer i serien. ' +
        '1 verifikation bokförs i sin helhet i den månad raderna är daterade i.',
      notice: { code: 'sie_rows_by_month', severity: 'info', params: { split: 1, whole: 1 } },
    }, {
      text: '1 verifikation har rader i en annan månad som inte kan flyttas (K2): ' +
        'månadens rader eller hela verifikationen går inte jämnt upp, eller så ligger raderna utanför räkenskapsåret. De bokförs på verifikationens datum.',
      notice: { code: 'sie_rows_kept', severity: 'notice', params: { count: 1, vouchers: 'K2', more: 0 } },
    }])
  })

  it('says of an append that every part takes the next number', () => {
    expect(voucherMonthsTold({ ...months, byMonth: true }, true)[0]).toEqual({
      text: '1 verifikation delas upp i en per månad, och varje del får nästa lediga nummer i serien. ' +
        '1 verifikation bokförs i sin helhet i den månad raderna är daterade i.',
      notice: { code: 'sie_rows_by_month_appended', severity: 'info', params: { split: 1, whole: 1 } },
    })
  })

  it('says apart, without the choice, that a voucher dated outside the year comes in only with it', () => {
    const outside = voucherMonthsOf(parseSIEFile(sie(MAY_AND_JUNE, ver('V 1 20251231', ['1790', '4.00', '20260201'], ['1930', '-4.00', '20260201']))))!
    expect(outside).toMatchObject({ vouchers: 2, movable: 2, outside: 1 })
    expect(voucherMonthsTold({ ...outside, byMonth: false })).toEqual([{
      text: '1 verifikation har rader daterade i en annan månad än verifikationen. De bokförs på verifikationens datum.',
      notice: { code: 'sie_rows_on_voucher_date', severity: 'info', params: { count: 1, vouchers: 'T1, V1', more: 0 } },
    }, {
      text: '1 verifikation är daterad utanför räkenskapsåret, men raderna är daterade i det. ' +
        'Filen kan bara importeras om du väljer att bokföra raderna i den månad de är daterade.',
      notice: { code: 'sie_rows_only_by_month', severity: 'action', params: { count: 1 } },
    }])
    expect(voucherMonthsTold({ ...outside, byMonth: true }).map(({ notice }) => notice.code)).toEqual(['sie_rows_by_month'])
  })

  it('names only the first of many', () => {
    const many = parseSIEFile(sie(...Array.from({ length: 30 }, (_, i) => ver(`K ${i + 1} 20260131`, ['1790', '4.00', '20270101'], ['1930', '-4.00', '20270101']))))
    const found = voucherMonthsOf(many)!
    expect([found.vouchers, found.kept, found.keptVouchers.length, found.examples.length]).toEqual([30, 30, 10, 5])
    expect(voucherMonthsTold({ ...found, byMonth: false })[0]).toMatchObject({
      text: expect.stringContaining('(K1, K2, K3, K4, K5 och 25 till)'), notice: { params: { vouchers: 'K1, K2, K3, K4, K5', more: 25 } } })
    expect(voucherMonthsTold({ ...found, byMonth: true })[0].notice.params).toEqual({ count: 30, vouchers: found.keptVouchers.join(', '), more: 20 })
  })
})
