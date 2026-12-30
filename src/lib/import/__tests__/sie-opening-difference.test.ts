import { describe, expect, it } from 'vitest'
import { validateBalance } from '@/lib/bookkeeping/engine'
import { roundOre } from '@/lib/money'
import {
  differencesAfterBooking,
  openingDifferenceAmount,
  openingDifferenceBooking,
  openingDifferenceEntry,
  openingDifferenceNotice,
  openingDifferenceOvertakenReason,
  openingDifferenceReason,
  openingDifferenceRefusal,
  type OpeningDifferenceBooking,
  type OpeningDifferenceYear,
} from '../sie-opening-difference'
import { resultTransferAccounts } from '../sie-result-transfer-shape'
import type { OpeningBalanceDifference } from '../types'

const row = (account: string, file: number, books: number): OpeningBalanceDifference =>
  ({ account, file, books, difference: roundOre(books - file) })

// A loan the source system split over next year's instalments at the turn of
// the year: 1000 on 2350 becomes 600 there, 300 on 2390 and 100 on 2391.
const LOAN_SPLIT = [row('2350', -600, -1000), row('2390', -300, 0), row('2391', -100, 0)]

const YEAR: OpeningDifferenceYear = { ownOpeningBalance: false, earlierBooks: true, yearBeforeMissing: false, finished: false,
  closedOn: { books: new Map(), file: null }, resultAccounts: resultTransferAccounts('aktiebolag') }

describe('openingDifferenceBooking', () => {
  it.each([
    ['a loan over its instalments', LOAN_SPLIT],
    ['a claim over its instalments', [row('1385', 600, 1000), row('1685', 400, 0)]],
    ['a debt to the owner over two accounts', [row('2893', -300, -1000), row('2890', -700, 0)]],
    ['the redovisningskonto for moms', [row('2650', -400, 0), row('2890', 0, -400)]],
    ['a loan, and last year\'s result with it', [...LOAN_SPLIT, row('2091', -500, 0), row('2099', 0, -500)]],
    ['the owner\'s withdrawals and deposits into eget kapital', [row('2010', -700, -500), row('2013', 0, 300), row('2018', 0, -500)]],
  ])('offers a balance split over other accounts: %s', (_what, differences) => {
    expect(openingDifferenceBooking(differences, YEAR)).toBe('offered')
  })

  it('leaves last year\'s result moved in the #IB to the omföring the import books itself', () => {
    const moved = [row('2091', -500, 0), row('2099', 0, -500)]
    expect(openingDifferenceBooking(moved, YEAR)).toBe('result_transfer')
    // Booked where a year is missing too, so that is not the reason given.
    expect(openingDifferenceBooking(moved, { ...YEAR, yearBeforeMissing: true })).toBe('result_transfer')
    // A form without a carry account (enskild firma) has no such omföring.
    expect(openingDifferenceBooking([row('2010', -500, 0), row('2019', 0, -500)],
      { ...YEAR, resultAccounts: resultTransferAccounts('enskild_firma') })).toBe('offered')
  })

  it('refuses differences that do not add up to zero', () => {
    expect(openingDifferenceBooking([row('2350', -600, -1000), row('2390', -300, 0)], YEAR)).toBe('unbalanced')
    // Last year is not closed in the source system: its #IB has no result.
    expect(openingDifferenceBooking([...LOAN_SPLIT, row('2099', 0, -200)], YEAR)).toBe('unbalanced')
  })

  // Each was booked in last year after the source system carried its balances over, or is missing there.
  it.each([
    ['an asset and the debt it stands against', [row('1220', 400, 0), row('2890', -400, 0)]],
    ['last year\'s tax', [row('2099', -357, -450), row('2512', -93, 0)]],
    ['a purchase: it has moms, but moms is not what to look into', [row('2099', -200, -100), row('2440', 0, -125), row('2641', 0, 25)]],
    ['a customer\'s payment', [row('1510', 5000, 0), row('1930', 1700, 6700)]],
    ['a payment to the skattekonto', [row('1630', 0, 900), row('1930', 2600, 1700)]],
    ['a move between two bank accounts', [row('1930', 500, 800), row('1940', 300, 0)]],
    ['a tax drawn from the skattekonto', [row('1630', 900, 0), row('1640', 0, 900)]],
    ['a supplier the owner paid', [row('2440', -500, 0), row('2893', 0, -500)]],
    ['a loan paid with the kontokredit', [row('2350', -1000, -600), row('2480', 0, -400)]],
    ['tax drawn on a skattekonto in debt', [row('2710', -300, 0), row('2850', 0, -300)]],
    ['a claim found doubtful', [row('1510', 1000, 700), row('1515', 0, 300)]],
    ['the owner\'s tax on an enskild firma\'s skattekonto', [row('2012', 900, 0), row('2013', 0, 900)]],
    ['aktiekapital made of free equity', [row('2081', -250, -500), row('2091', -250, 0)]],
    ['uppskrivningsfond made into aktiekapital', [row('2081', -250, -500), row('2085', -250, 0)]],
  ])('refuses what is more than a new split: %s', (_what, differences) => {
    expect(openingDifferenceBooking(differences, YEAR)).toBe('not_a_split')
  })

  it.each([
    ['moms', [row('2350', -600, -1000), row('2611', -400, 0)]],
    ['an account that can have a momsruta of its own', [row('2350', -600, -1000), row('2671', -400, 0)]],
    ['a periodiseringsfond moved to another account', [row('2110', -300, 0), row('2120', 0, -300)]],
    ['an untaxed reserve made a tax debt', [row('2120', 0, -300), row('2510', -300, 0)]],
    ['a dividend moved to the owner\'s account', [row('2893', -1000, 0), row('2898', 0, -1000)]],
  ])('refuses an account a declaration reads: %s', (_what, differences) => {
    expect(openingDifferenceBooking(differences, YEAR)).toBe('declared_accounts')
  })

  describe('a file that says what last year closed on (#UB -1)', () => {
    const closedOn = (differences: readonly OpeningBalanceDifference[], file: Record<string, number>): OpeningDifferenceYear =>
      ({ ...YEAR, closedOn: { books: new Map(differences.map((d) => [d.account, d.books])), file: new Map(Object.entries(file)) } })

    it('is offered the split when last year closed there as it does in the books', () => {
      expect(openingDifferenceBooking(LOAN_SPLIT, closedOn(LOAN_SPLIT, { 1930: 1000, 2350: -1000 }))).toBe('offered')
    })

    it('is not when last year closed on something else there: that is the year that differs', () => {
      // On the split already, as the program's last year has it now.
      expect(openingDifferenceBooking(LOAN_SPLIT, closedOn(LOAN_SPLIT, { 1930: 1000, 2350: -600, 2390: -300, 2391: -100 }))).toBe('last_year_differs')
      // An account the file leaves out closed at zero.
      expect(openingDifferenceBooking(LOAN_SPLIT, closedOn(LOAN_SPLIT, { 1930: 1000, 2390: -1000 }))).toBe('last_year_differs')
      expect(openingDifferenceBooking(LOAN_SPLIT, closedOn(LOAN_SPLIT, { 1930: 1000, 2350: -1000, 2391: 0.01 }))).toBe('last_year_differs')
      // Also when the #IB does not balance: that alone says less of what to do.
      const uneven = [...LOAN_SPLIT, row('2099', 0, -200)]
      expect(openingDifferenceBooking(uneven, closedOn(uneven, { 1930: 1000, 2350: -600, 2390: -300, 2391: -100 }))).toBe('last_year_differs')
    })

    it('is not held to it on the equity, where the result may not be booked in it', () => {
      const withResult = [...LOAN_SPLIT, row('2091', -500, 0), row('2099', 0, -500)]
      expect(openingDifferenceBooking(withResult, closedOn(withResult, { 1930: 1500, 2350: -1000 }))).toBe('offered')
    })
  })

  it('refuses a year whose year before is not in the books', () => {
    expect(openingDifferenceBooking(LOAN_SPLIT, { ...YEAR, yearBeforeMissing: true })).toBe('missing_year')
  })

  it('refuses a finished year whatever differs, but for what the import books itself or another import has to mend first', () => {
    const finished = { ...YEAR, finished: true }
    const uneven = [...LOAN_SPLIT, row('2099', 0, -200)]
    for (const differences of [LOAN_SPLIT, uneven, [row('2099', -357, -450), row('2512', -93, 0)], [row('2350', -600, -1000), row('2611', -400, 0)]]) {
      expect(openingDifferenceBooking(differences, finished)).toBe('finished_year')
    }
    expect(openingDifferenceBooking(LOAN_SPLIT, { ...finished, closedOn: { books: new Map([['2350', -1000]]), file: new Map([['2350', -600]]) } }))
      .toBe('finished_year')
    expect(openingDifferenceBooking([row('2091', -500, 0), row('2099', 0, -500)], finished)).toBe('result_transfer')
    expect(openingDifferenceBooking(LOAN_SPLIT, { ...finished, yearBeforeMissing: true })).toBe('missing_year')
  })

  it('refuses a year with its own IB verifikat, and one nothing is carried into', () => {
    expect(openingDifferenceBooking(LOAN_SPLIT, { ...YEAR, ownOpeningBalance: true })).toBe('own_opening_balance')
    expect(openingDifferenceBooking(LOAN_SPLIT, { ...YEAR, earlierBooks: false })).toBe('no_earlier_books')
  })
})

const REFUSED: Exclude<OpeningDifferenceBooking, 'offered'>[] = ['result_transfer', 'own_opening_balance', 'no_earlier_books', 'missing_year',
  'finished_year', 'unbalanced', 'last_year_differs', 'not_a_split', 'declared_accounts', 'already_moved', 'locked']
/** The verifikat that moved the difference already. */
const A7 = { voucher: 'A7', date: '2014-01-31' }

describe('openingDifferenceReason', () => {
  it('says for every reason why it cannot be booked and what to do, and nothing when it can', () => {
    expect(openingDifferenceReason({ booking: 'offered' }, '2014-01-01')).toBeNull()
    const reasons = REFUSED.map((booking) => openingDifferenceReason({ booking, movedBy: A7 }, '2014-01-01')!)
    expect(new Set(reasons).size).toBe(REFUSED.length)
    for (const reason of reasons) expect(reason).toMatch(/^Skillnaden mot filens ingående balans kan inte bokföras: [a-zåäö].*\.$/)
    expect(openingDifferenceReason({ booking: 'already_moved', movedBy: A7 }, '2014-01-01')).toContain('verifikation A7 den 2014-01-31')
    expect(openingDifferenceReason({ booking: 'locked' }, '2014-01-01')).toContain('låst den 2014-01-01')
    expect(openingDifferenceReason({ booking: 'finished_year' }, '2014-01-01'))
      .toMatch(/: ett räkenskapsår som är avslutat, eller tog slut för mer än 50 dagar sedan, lämnas som det är\.$/)
  })
})

describe('openingDifferenceOvertakenReason', () => {
  it.each([
    ['the year is a finished one by then', { finished: true }, 'ett räkenskapsår som är avslutat, eller tog slut för mer än 50 dagar sedan, lämnas som det är.'],
    ['a verifikat has moved it', { movedBy: A7 }, 'verifikation A7 den 2014-01-31 har flyttat saldo på minst ett av kontona sedan importen startade.'],
    ['last year has changed', {}, 'den har ändrats sedan importen startade.'],
  ] as const)('says what came in between and what to do: %s', (_what, overtaken, cause) => {
    expect(openingDifferenceOvertakenReason(overtaken))
      .toBe(`Skillnaden mot filens ingående balans är inte bokförd: ${cause} Ångra importen och läs in filen igen.`)
  })
})

describe('openingDifferenceRefusal', () => {
  const approved = LOAN_SPLIT.map(({ account, difference }) => ({ account, difference }))
  const refusal = (list: Array<{ account: string; difference: number }>, found: Parameters<typeof openingDifferenceRefusal>[1] = {
    differences: LOAN_SPLIT, booking: 'offered',
  }) => openingDifferenceRefusal(list, found, '2014-01-01')

  it('lets the list that was shown through, in any order', () => {
    expect(refusal(approved)).toBeNull()
    expect(refusal([...approved].reverse())).toBeNull()
  })

  it('stops any other list: an öre, an account or a row more or less', () => {
    const changed = /^Skillnaden mot filens ingående balans har ändrats sedan den visades\. .*Ingenting från filen är bokfört\.$/
    const [first, ...rest] = approved
    expect(refusal([{ ...first, difference: first.difference + 0.01 }, ...rest])).toMatch(changed)
    expect(refusal([{ ...first, account: '2351' }, ...rest])).toMatch(changed)
    expect(refusal(rest)).toMatch(changed)
    expect(refusal([...approved, { account: '2392', difference: 0 }])).toMatch(changed)
    // An account named twice is not two accounts.
    expect(refusal([first, first, rest[0]])).toMatch(changed)
    expect(refusal(approved, { differences: [] })).toMatch(changed)
  })

  it('stops on every reason but last year\'s result, which the import moves itself', () => {
    for (const booking of REFUSED.filter((reason) => reason !== 'result_transfer')) {
      expect(refusal(approved, { differences: LOAN_SPLIT, booking, movedBy: A7 }))
        .toBe(`${openingDifferenceReason({ booking, movedBy: A7 }, '2014-01-01')} Ingenting från filen är bokfört.`)
    }
    expect(refusal(approved, { differences: LOAN_SPLIT, booking: 'result_transfer' })).toBeNull()
    expect(refusal(approved.slice(1), { differences: LOAN_SPLIT, booking: 'result_transfer' })).toMatch(/har ändrats/)
  })

  it('ends with what is in the books then', () => {
    const stands = 'Importen som skulle ersättas står kvar.'
    expect(openingDifferenceRefusal(approved, { differences: LOAN_SPLIT, booking: 'finished_year' }, '2014-01-01', stands))
      .toMatch(/ lämnas som det är\. Importen som skulle ersättas står kvar\.$/)
    expect(openingDifferenceRefusal(approved, { differences: [] }, '2014-01-01', stands)).toMatch(/ välj på nytt\. Importen som skulle ersättas står kvar\.$/)
  })
})

describe('openingDifferenceEntry', () => {
  it('takes every account from the books\' balance to the file\'s, in balance, on the year\'s first day', () => {
    const entry = openingDifferenceEntry(LOAN_SPLIT, { fiscalPeriodId: 'p', start: '2014-01-01', voucherSeries: 'M', filename: '2014.se' })
    expect(entry).toMatchObject({ entry_date: '2014-01-01', source_type: 'import', voucher_series: 'M', fiscal_period_id: 'p',
      description: 'Ny uppdelning av saldon vid årsskiftet, enligt ingående balans i SIE-filen 2014.se' })
    expect(entry.lines).toEqual([
      { account_number: '2350', debit_amount: 400, credit_amount: 0 },
      { account_number: '2390', debit_amount: 0, credit_amount: 300 },
      { account_number: '2391', debit_amount: 0, credit_amount: 100 },
    ])
    expect(validateBalance(entry.lines).valid).toBe(true)
    for (const { account, books, file } of LOAN_SPLIT) {
      const line = entry.lines.find((l) => l.account_number === account)!
      expect(books + line.debit_amount - line.credit_amount).toBe(file)
    }
  })
})

describe('differencesAfterBooking', () => {
  it('leaves nothing when the verifikat covered every difference', () => {
    expect(differencesAfterBooking(LOAN_SPLIT, LOAN_SPLIT)).toEqual([])
  })

  it('keeps what the books came to differ by after the verifikat was prepared', () => {
    // 50 more on the loan and 50 more in the bank, booked in the year before meanwhile.
    const now = [row('1930', 0, 50), row('2350', -600, -1050), LOAN_SPLIT[1], LOAN_SPLIT[2]]
    expect(differencesAfterBooking(now, LOAN_SPLIT)).toEqual([
      { account: '1930', file: 0, books: 50, difference: 50 },
      { account: '2350', file: -600, books: -650, difference: -50 },
    ])
  })

  it('names an account the verifikat moved that no longer differed', () => {
    expect(differencesAfterBooking([], [row('2390', -300, 0)])).toEqual([
      { account: '2390', file: -300, books: -600, difference: -300 },
    ])
  })
})

describe('openingDifferenceNotice', () => {
  it('names the amount moved, the accounts, the verifikat and the date', () => {
    expect(openingDifferenceAmount(LOAN_SPLIT)).toBe(400)
    const { text, notice } = openingDifferenceNotice({ entryId: 'e', voucher: 'M1', date: '2014-01-01', accounts: 3, amount: 400 })
    expect(text).toMatch(/^Skillnaden mot filens ingående balans, 400,00\skr på 3 konton, är bokförd med verifikation M1 den 2014-01-01\./)
    expect(notice).toMatchObject({ code: 'sie_opening_difference_booked', severity: 'info', params: { count: 3, voucher: 'M1', date: '2014-01-01' } })
  })
})
