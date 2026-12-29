/**
 * Numbers in a SIE file that the writer of the journal entries refuses. It
 * meets them at the voucher's own chunk of 200, so the chunks before it were
 * already booked when the import stopped. Each is settled before the first
 * verifikat instead, and the preview says what happens.
 */
import { describe, expect, it } from 'vitest'
import { parseSIEFile, validateSIEFile } from '../sie-parser'
import { prepareSIEVouchers, seriesNumberedInOrder } from '../sie-import'
import { validateSIEAccountingAmounts } from '../sie-jobs'

const ver = (series: string, number: number, rows: Array<[account: string, amount: string]> = [['1930', '100.00'], ['3001', '-100.00']]) =>
  [`#VER ${series} ${number} 20260201 "Verifikat ${number}"`, '{', ...rows.map(([account, amount]) => `#TRANS ${account} {} ${amount}`), '}']
const read = (...vouchers: string[][]) => {
  const parsed = parseSIEFile(['#FLAGGA 0', '#SIETYP 4', '#FNAMN "Testbolaget"', '#RAR 0 20260101 20261231',
    '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"', ...vouchers.flat()].join('\n'))
  const { preparedEntries, skippedDetails } = prepareSIEVouchers(parsed, new Map([['1930', '1930'], ['3001', '3001']]), 'A', 'import-1',
    { startOrdinal: 0, accountIds: new Map(), numberedInOrder: new Set(seriesNumberedInOrder(parsed.vouchers)) })
  return {
    booked: preparedEntries.map((e) => [e.sourceId, e.sourceNumber, e.numberGap?.count ?? 0]),
    skipped: skippedDetails.map((s) => [s.voucherId, s.reason]),
    gaps: preparedEntries.flatMap((e) => e.numberGap?.explanation ?? []),
    jumpWarnings: validateSIEFile(parsed).warnings.filter((w) => w.includes('hoppar från')),
  }
}

const ZERO: Array<[account: string, amount: string]> = [['1930', '0.00'], ['3001', '0.00']]

describe('a jump in the numbers of a series', () => {
  it('of more than 99 999 is not held empty, and the preview names it', () => {
    const { booked, jumpWarnings } = read(ver('A', 1), ver('A', 3), ver('A', 100_004), ver('A', 100_006), ver('B', 1), ver('B', 3))
    // Every other hold stays, in the same series too, and every voucher keeps its source number.
    expect(booked).toEqual([
      ['A1', 1, 0], ['A3', 3, 1], ['A100004', 100_004, 0], ['A100006', 100_006, 1], ['B1', 1, 0], ['B3', 3, 1],
    ])
    expect(jumpWarnings).toEqual([expect.stringContaining(
      'Verifikationsnumren i serie A hoppar från 3 till 100004. Så många nummer kan inte hållas tomma: ' +
      'A100004 får nästa lediga nummer i serien, som numreras vidare därifrån.',
    )])
  })

  it('of exactly 99 999 is held, as the writer takes it', () => {
    const { booked, jumpWarnings } = read(ver('A', 1), ver('A', 100_001))
    expect(booked).toEqual([['A1', 1, 0], ['A100001', 100_001, 99_999]])
    expect(jumpWarnings).toEqual([])
  })

  it('counts past a voucher without amounts, whose number is held too', () => {
    const { booked, jumpWarnings } = read(ver('A', 1), ver('A', 60_000, ZERO), ver('A', 120_000))
    expect(booked).toEqual([['A1', 1, 0], ['A120000', 120_000, 0]])
    expect(jumpWarnings).toEqual([expect.stringContaining('i serie A hoppar från 1 till 120000')])
  })

  it.each<[string, Array<[account: string, amount: string]>, number[]]>([
    ['with one row', [['1930', '100.00']], [0, 0]],
    ['that does not balance', [['1930', '100.00'], ['3001', '-50.00']], [0, 0]],
    ['that rounds to one öre and is booked', [['1930', '0.004'], ['3001', '-0.005']], [0, 59_998, 59_999]],
  ])('counts past a voucher %s as the import does', (_label, rows, holds) => {
    const { booked, jumpWarnings } = read(ver('A', 1), ver('A', 60_000, rows), ver('A', 120_000))
    expect(booked.map((entry) => entry[2])).toEqual(holds)
    expect(jumpWarnings).toHaveLength(holds.length === 2 ? 1 : 0)
  })

  it('counts from the first number of the series when nothing before it is booked', () => {
    const { booked, jumpWarnings } = read(ver('A', 1, ZERO), ver('A', 100_002))
    expect(booked).toEqual([['A100002', 100_002, 0]])
    expect(jumpWarnings).toEqual([expect.stringContaining('i serie A hoppar från 1 till 100002. Så många nummer kan inte hållas tomma: A100002 får nästa lediga nummer i serien')])
    const held = read(ver('A', 1, ZERO), ver('A', 100_000))
    expect([held.booked, held.jumpWarnings]).toEqual([[['A100000', 100_000, 99_999]], []])
  })

  it('is counted when there are more than the preview names', () => {
    const { jumpWarnings } = read(...Array.from({ length: 13 }, (_, i) => ver('A', 1 + i * 200_000)))
    expect(jumpWarnings).toHaveLength(10)
    const parsed = parseSIEFile(['#RAR 0 20260101 20261231', ...Array.from({ length: 13 }, (_, i) => ver('A', 1 + i * 200_000)).flat()].join('\n'))
    expect(validateSIEFile(parsed).warnings).toContainEqual(expect.stringContaining('på 2 ställen till (12 totalt)'))
  })

  it('is not named when nothing is booked after it, or in a series out of order, which holds no missing number', () => {
    const trailing = read(ver('A', 1), ver('A', 5), ver('A', 200_000, ZERO))
    expect(trailing.booked).toEqual([['A1', 1, 0], ['A5', 5, 3]])
    const disordered = read(ver('A', 1), ver('A', 200_000), ver('A', 2))
    expect(disordered.booked).toEqual([['A1', 1, 0], ['A200000', 200_000, 0], ['A2', 2, 0]])
    expect([...trailing.jumpWarnings, ...disordered.jumpWarnings]).toEqual([])
  })
})

describe('an amount too large to hold every öre', () => {
  it('refuses the file, naming the row', () => {
    const content = (amount: string) => ['#FLAGGA 0', '#SIETYP 4', '#RAR 0 20260101 20261231', '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"',
      ...ver('A', 1, [['1930', amount], ['3001', `-${amount}`]])].join('\n')
    const mapped = new Map([['1930', '1930'], ['3001', '3001']])
    const check = (amount: string) => () => validateSIEAccountingAmounts(parseSIEFile(content(amount)), mapped, { importTransactions: true, importOpeningBalances: true })
    expect(check('900000000000000.00')).toThrow(/Rad 8: Beloppet i #TRANS är för stort för att bokföras på öret/)
    expect(check('1e307')).toThrow('för stort')
    expect(check('1099511627776.00')).toThrow('för stort')
    expect(check('1099511627775.99')).not.toThrow()
  })
})

describe('a voucher whose rows all round to 0 öre', () => {
  it('is left out like one without amounts, and its number is held', () => {
    const { booked, skipped, gaps } = read(ver('A', 1), ver('A', 2, [['1930', '0.004'], ['3001', '-0.004']]), ver('A', 3))
    expect(skipped).toEqual([['A2', 'zero_lines']])
    expect(booked).toEqual([['A1', 1, 0], ['A3', 3, 1]])
    expect(gaps).toEqual([expect.stringContaining('A2 (saknar rader med belopp)')])
  })

  it('is left out the same way when it has one row', () => {
    expect(read(ver('A', 1), ver('A', 2, [['1930', '0.004']])).skipped).toEqual([['A2', 'zero_lines']])
  })

  it('is booked when a row reaches one öre', () => {
    const { booked, skipped } = read(ver('A', 1, [['1930', '0.004'], ['1930', '0.01'], ['3001', '-0.01']]))
    expect([booked, skipped]).toEqual([[['A1', 1, 0]], []])
  })
})
