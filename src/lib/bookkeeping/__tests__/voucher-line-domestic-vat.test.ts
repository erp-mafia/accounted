import { describe, it, expect } from 'vitest'
import {
  declaresPurchaseWithoutDomesticVat,
  domesticVatStates,
  pickDomesticVat,
  type DomesticVatLine,
} from '../voucher-line-domestic-vat'
import {
  groupVoucherLinesWithVatCodes,
  VOUCHER_LINE_VAT_RATES,
  type VoucherLineVatRate,
  type VoucherVatCodeRowLookup,
} from '../voucher-line-vat-code'
import { bankRowVatLines } from '../vat-entries'
import { treatmentForRate } from '../gross-split'
import { lineBalance } from '../line-balance'
import { rutorFromTotals } from '@/lib/reports/vat-declaration'

interface Line extends DomesticVatLine {
  line_description: string
  dimensions?: Record<string, string>
}

const noMomskod: VoucherVatCodeRowLookup = () => undefined

function line(account: string, debit: string, credit = '', rest: Partial<Line> = {}): Line {
  return { account_number: account, debit_amount: debit, credit_amount: credit, line_description: '', ...rest }
}

const blank = () => line('', '')
const pick = (lines: Line[], index: number, rate: VoucherLineVatRate | null, rowOf: VoucherVatCodeRowLookup | null = noMomskod) =>
  pickDomesticVat(lines, index, rate, rowOf, blank)
const stateOf = (lines: Line[], index: number, rowOf: VoucherVatCodeRowLookup | null = noMomskod) =>
  domesticVatStates(lines, rowOf).get(index)
const amounts = (lines: Line[]) =>
  lines.map((l) => [l.account_number, Number(l.debit_amount) || 0, Number(l.credit_amount) || 0])

/** A phone bill on a bank row with no moms in its proposal. */
const PHONE_BILL = [line('6200', '500'), line('1930', '', '500')]

describe('pickDomesticVat', () => {
  it('splits the amount paid into the cost and a 2641 row under it', () => {
    const lines = pick(PHONE_BILL, 0, 0.25)
    expect(amounts(lines)).toEqual([['6200', 400, 0], ['2641', 100, 0], ['1930', 0, 500]])
    expect(lines[1].line_description).toBe('Ingående moms 25%')
    expect(stateOf(lines, 0)).toEqual({ status: 'ready', rate: 0.25, vatIndex: 1 })
  })

  it.each([
    [0.25, 80, 20],
    [0.12, 89.29, 10.71],
    [0.06, 94.34, 5.66],
  ] as const)('takes the moms inside 100 kr at %s', (rate, net, vat) => {
    const lines = pick([line('5800', '100'), line('1930', '', '100')], 0, rate)
    expect(amounts(lines).slice(0, 2)).toEqual([['5800', net, 0], ['2641', vat, 0]])
  })

  it('balances and reads back its own rate on every öre amount, and gives the amount back', () => {
    for (const rate of VOUCHER_LINE_VAT_RATES) {
      for (let ore = 1000; ore < 1400; ore++) {
        const paid = String(ore / 100)
        const start = [line('6200', paid), line('1930', '', paid)]
        const split = pick(start, 0, rate)
        expect(lineBalance(split).balanced).toBe(true)
        expect(stateOf(split, 0)).toEqual({ status: 'ready', rate, vatIndex: 1 })
        expect(amounts(pick(split, 0, null))).toEqual(amounts(start))
      }
    }
  })

  it('books the moms a bank row categorised at the same rate books', () => {
    for (const rate of VOUCHER_LINE_VAT_RATES) {
      for (const reversal of [false, true]) {
        const paid = 1234.56
        const [expected] = bankRowVatLines({ treatment: treatmentForRate(rate), absSek: paid, nature: 'expense', reversal })
        const lines = pick([reversal ? line('6200', '', String(paid)) : line('6200', String(paid))], 0, rate)
        expect(amounts([lines[1]])).toEqual([[expected.account_number, expected.debit_amount, expected.credit_amount]])
      }
    }
  })

  it('is declared as ingående moms in ruta 48 and nowhere else', () => {
    const lines = pick(PHONE_BILL, 0, 0.25)
    const totals = new Map(amounts(lines).map(([account, debit, credit]) =>
      [account as string, { debit: debit as number, credit: credit as number }]))
    const rutor = rutorFromTotals(totals)
    expect(rutor.ruta48).toBe(100)
    const rest = Object.entries(rutor).filter(([box, value]) => box !== 'ruta48' && box !== 'ruta49' && value !== 0)
    expect(rest).toEqual([])
  })

  it('takes the moms back on the credit side of a refund', () => {
    const lines = pick([line('1930', '500'), line('6200', '', '500')], 1, 0.25)
    expect(amounts(lines)).toEqual([['1930', 500, 0], ['6200', 0, 400], ['2641', 0, 100]])
  })

  it('splits the same total again when the rate changes', () => {
    const at25 = pick(PHONE_BILL, 0, 0.25)
    expect(amounts(pick(at25, 0, 0.12))).toEqual([['6200', 446.43, 0], ['2641', 53.57, 0], ['1930', 0, 500]])
  })

  it('finds the moms of the only cost row above it or after the bank row, where a proposal puts it', () => {
    const above = [line('2641', '100'), line('6200', '400'), line('1930', '', '500')]
    expect(amounts(pick(above, 1, 0.12))).toEqual([['2641', 53.57, 0], ['6200', 446.43, 0], ['1930', 0, 500]])
    // Emptied, not taken out: the cost row stays where the cursor left it.
    expect(amounts(pick(above, 1, null))).toEqual([['', 0, 0], ['6200', 500, 0], ['1930', 0, 500]])

    const after = [line('6200', '400'), line('1930', '', '500'), line('2641', '100')]
    expect(amounts(pick(after, 0, null))).toEqual([['6200', 500, 0], ['1930', 0, 500]])
  })

  it('keeps the moms row\'s dimensions and typed text when the rate changes, and renames its own text', () => {
    const own = pick(PHONE_BILL, 0, 0.25)
    expect(pick(own, 0, 0.12)[1].line_description).toBe('Ingående moms 12%')
    const refund = [line('6200', '', '400'), line('2641', '', '100', { line_description: 'Återföring ingående moms 25%' })]
    expect(pick(refund, 0, 0.12)[1].line_description).toBe('Återföring ingående moms 12%')
    const typed = own.map((l, i) => (i === 1 ? { ...l, line_description: 'Moms telefon', dimensions: { '1': 'KS01' } } : l))
    expect(pick(typed, 0, 0.12)[1]).toMatchObject({ line_description: 'Moms telefon', dimensions: { '1': 'KS01' } })
  })

  it('keeps the moms the user corrected to the underlag when the same rate is picked again', () => {
    const corrected = [line('6200', '400.01'), line('2641', '99.99'), line('1930', '', '500')]
    expect(stateOf(corrected, 0)).toMatchObject({ status: 'ready', rate: 0.25 })
    expect(pick(corrected, 0, 0.25)).toBe(corrected)
  })

  it('takes corrected moms back when it can be no other row\'s', () => {
    const corrected = [line('6200', '400.03'), line('2641', '99.97'), line('1930', '', '500')]
    expect(amounts(pick(corrected, 0, null))).toEqual([['6200', 500, 0], ['1930', 0, 500]])
  })

  it('clears a reverse-charge code, whose lines would declare the purchase again', () => {
    const start = [line('6200', '500', '', { vat_code: { kind: 'eu_services', rate: 0.25 } }), line('1930', '', '500')]
    const lines = pick(start, 0, 0.25)
    expect(lines[0].vat_code).toBeUndefined()
    expect(groupVoucherLinesWithVatCodes(lines, noMomskod).flatMap((group) => group.generated)).toEqual([])
  })

  it('keeps what else the cost row carries, and makes the moms row as the form makes a row', () => {
    const start = [line('6200', '500', '', { line_description: 'Telefon', dimensions: { '1': 'KS01' } }), line('1930', '', '500')]
    const lines = pickDomesticVat(start, 0, 0.25, noMomskod, () => line('', '', '', { dimensions: { '6': 'P001' } }))
    expect(lines[0]).toMatchObject({ line_description: 'Telefon', dimensions: { '1': 'KS01' } })
    expect(lines[1].dimensions).toEqual({ '6': 'P001' })
    expect(start[0].debit_amount).toBe('500')
  })

  it('changes nothing on an amount too small to hold an öre of moms', () => {
    const start = [line('6200', '0.02'), line('1930', '', '0.02')]
    expect(pick(start, 0, 0.06)).toBe(start)
  })

  it('splits two cost rows on one receipt, each with its own rate', () => {
    const first = pick([line('5800', '106'), line('6200', '125'), line('1930', '', '231')], 0, 0.06)
    const both = pick(first, 2, 0.25)
    expect(amounts(both)).toEqual([
      ['5800', 100, 0], ['2641', 6, 0], ['6200', 100, 0], ['2641', 25, 0], ['1930', 0, 231],
    ])
    expect(stateOf(both, 0)).toMatchObject({ rate: 0.06, vatIndex: 1 })
    expect(stateOf(both, 2)).toMatchObject({ rate: 0.25, vatIndex: 3 })
  })
})

describe('domesticVatStates', () => {
  it('offers nothing before the row has an amount', () => {
    expect(stateOf([line('6200', ''), line('', '')], 0)).toEqual({ status: 'no_amount' })
  })

  it('offers no second deduction beside moms no cost row explains', () => {
    // One moms row for two costs, a 2640 from an older chart, a reverse charge typed by hand.
    const sum = [line('5800', '400'), line('6200', '200'), line('2641', '150'), line('1930', '', '750')]
    const older = [line('6200', '400'), line('2640', '100'), line('1930', '', '500')]
    const reverse = [line('6540', '500'), line('1930', '', '500'), line('2645', '125'), line('2614', '', '125')]
    for (const lines of [sum, older, reverse]) {
      expect(stateOf(lines, 0)).toEqual({ status: 'vat_elsewhere' })
      expect(pick(lines, 0, 0.25)).toBe(lines)
    }
  })

  it('never ties a moms row to another cost row than its own, however close the amounts are', () => {
    // 100 is 25 % of 400, and within a krona of 6 % of 1650, the row above it.
    const near = [line('6200', '400'), line('6310', '1650'), line('2641', '100'), line('1930', '', '2150')]
    // 37 is the moms of both costs: 12 % of 300 is 36.
    const shared = [line('5800', '100'), line('5410', '300'), line('2641', '37'), line('1930', '', '437')]
    // 120 is 25 % of 480 and 12 % of 1000.
    const both = [line('6200', '480'), line('6310', '1000'), line('2641', '120'), line('1930', '', '1600')]
    // The first row was split at 400 and then changed to 900; 100 is still 25 % of the last one.
    const edited = [line('5800', '900'), line('2641', '100'), line('6200', '400'), line('1930', '', '1400')]
    for (const [lines, costRows] of [[near, [0, 1]], [shared, [0, 1]], [both, [0, 1]], [edited, [0, 2]]] as const) {
      for (const index of costRows) {
        expect(stateOf(lines, index)).toEqual({ status: 'vat_elsewhere' })
        for (const rate of [...VOUCHER_LINE_VAT_RATES, null]) expect(pick(lines, index, rate)).toBe(lines)
      }
    }
  })

  it('leaves out a row that states its amount in another currency', () => {
    const lines = [line('6200', '880', '', { amount_in_currency: 80 }), line('1930', '', '880')]
    expect(stateOf(lines, 0)).toBeUndefined()
    const vatInEuro = [line('6200', '880'), line('2641', '220', '', { amount_in_currency: 20 }), line('1930', '', '1100')]
    expect(stateOf(vatInEuro, 0)).toEqual({ status: 'vat_elsewhere' })
  })

  it('asks for the old moms row to go once the cost was changed after the split', () => {
    const lines = pick(PHONE_BILL, 0, 0.25)
    const changed = lines.map((l, i) => (i === 0 ? { ...l, debit_amount: '600' } : l))
    expect(stateOf(changed, 0)).toEqual({ status: 'vat_elsewhere' })
    expect(amounts(pick(changed.filter((_, i) => i !== 1), 0, 0.25)).slice(0, 2))
      .toEqual([['6200', 480, 0], ['2641', 120, 0]])
  })

  it('does not guess between two cost rows the same moms row fits', () => {
    const lines = [line('5800', '400'), line('6200', '400'), line('1930', '', '900'), line('2641', '100')]
    expect(stateOf(lines, 0)).toEqual({ status: 'vat_elsewhere' })
    expect(stateOf(lines, 1)).toEqual({ status: 'vat_elsewhere' })
  })

  it('never reads moms on the other side as the row\'s own', () => {
    const lines = [line('6200', '400'), line('2641', '', '100'), line('1930', '', '300')]
    expect(stateOf(lines, 0)).toEqual({ status: 'vat_elsewhere' })
  })

  it('leaves out every row that is no ordinary cost account and no sale in ruta 05', () => {
    // 4531 reports its own ruta 22; 6230 here by the company's own momskod; 3305 is export, ruta 40.
    const rowOf: VoucherVatCodeRowLookup = (account) =>
      account === '6230' ? { default_vat_treatment: 'reverse_charge_eu_services', default_vat_rate: 0.25 } : undefined
    const lines = [line('4531', '500'), line('6230', '500'), line('4598', '500'), line('1930', '', '1500'), line('3305', '', '5')]
    expect(domesticVatStates(lines, rowOf).size).toBe(0)
    expect(pick(lines, 0, 0.25, rowOf)).toBe(lines)
  })

  it('offers nothing while the chart is not known', () => {
    expect(domesticVatStates(PHONE_BILL, null).size).toBe(0)
    expect(pick(PHONE_BILL, 0, 0.25, null)).toBe(PHONE_BILL)
  })
})

describe('declaresPurchaseWithoutDomesticVat', () => {
  it('names the accounts a row takes its moms back on, and no others', () => {
    const rowOf: VoucherVatCodeRowLookup = (account) =>
      account === '6230' ? { default_vat_treatment: 'reverse_charge_eu_services', default_vat_rate: 0.25 } : undefined
    // Own ruta 20-24 by number and by momskod, import ruta 50, trepartshandel ruta 37.
    for (const account of ['4531', '6230', '4545', '4512']) {
      expect(declaresPurchaseWithoutDomesticVat(account, rowOf)).toBe(true)
    }
    // Another cost account, an asset and a class 7 cost keep the moms that was split out.
    for (const account of ['6200', '1250', '7610']) {
      expect(declaresPurchaseWithoutDomesticVat(account, rowOf)).toBe(false)
    }
  })
})
