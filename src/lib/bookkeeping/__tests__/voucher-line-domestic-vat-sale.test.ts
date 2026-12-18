import { describe, it, expect } from 'vitest'
import {
  domesticVatAfterAccountChange,
  domesticVatBeforeAccountChange,
  domesticVatKind,
  domesticVatStates,
  pickDomesticVat,
  saleVatRateOfAccount,
  type DomesticVatLine,
} from '../voucher-line-domestic-vat'
import {
  VOUCHER_LINE_VAT_RATES,
  type VoucherLineVatRate,
  type VoucherVatCodeAccountRow,
  type VoucherVatCodeRowLookup,
} from '../voucher-line-vat-code'
import { bankRowVatLines } from '../vat-entries'
import { treatmentForRate } from '../gross-split'
import { lineBalance } from '../line-balance'
import { rutorFromTotals } from '@/lib/reports/vat-declaration'

/**
 * Utgående moms on a sale row of the verifikat form: the same menu and split
 * as a purchase's ingående moms (voucher-line-domestic-vat.test.ts), on the
 * account of the rate.
 */

interface Line extends DomesticVatLine {
  line_description: string
}

function line(account: string, debit: string, credit = '', rest: Partial<Line> = {}): Line {
  return { account_number: account, debit_amount: debit, credit_amount: credit, line_description: '', ...rest }
}

/** A chart as a company has it: 3001 named by BAS, 3922 set to 6 % by the company, 3911 never classified. */
const CHART: Record<string, VoucherVatCodeAccountRow> = {
  '3001': { account_name: 'Försäljning inom Sverige, 25 % moms', default_vat_treatment: 'standard_25', default_vat_rate: 0.25 },
  '3002': { account_name: 'Försäljning inom Sverige, 12 % moms', default_vat_treatment: 'reduced_12', default_vat_rate: 0.12 },
  '3041': { account_name: 'Försäljning tjänster inom Sverige, 25 % moms', default_vat_treatment: null, default_vat_rate: null },
  '3922': { account_name: 'Licensintäkter och royalties', default_vat_treatment: 'reduced_6', default_vat_rate: 0.06 },
  '3911': { account_name: 'Hyresintäkter', default_vat_treatment: null, default_vat_rate: null },
  '3305': { account_name: 'Försäljning tjänster till land utanför EU', default_vat_treatment: 'export_services', default_vat_rate: 0 },
  '3004': { account_name: 'Försäljning inom Sverige, momsfri', default_vat_treatment: 'exempt', default_vat_rate: 0 },
  '3045': { account_name: 'Försäljning OSS', default_vat_treatment: 'oss', default_vat_rate: null },
  '3740': { account_name: 'Öres- och kronutjämning', default_vat_treatment: null, default_vat_rate: null },
}
const rowOf: VoucherVatCodeRowLookup = (account) => CHART[account]

const blank = () => line('', '')
const pick = (lines: Line[], index: number, rate: VoucherLineVatRate | null) =>
  pickDomesticVat(lines, index, rate, rowOf, blank)
const stateOf = (lines: Line[], index: number) => domesticVatStates(lines, rowOf).get(index)
const amounts = (lines: Line[]) =>
  lines.map((l) => [l.account_number, Number(l.debit_amount) || 0, Number(l.credit_amount) || 0])

/** Money in on a bank row, booked by hand: the bank leg and the counter row for the same amount. */
const PAID_IN = [line('1930', '1250'), line('3001', '', '1250')]

/** The form's account change: what goes back first, the new account, then the account's own rate. */
function chooseAccount(lines: Line[], index: number, account: string, lookup: VoucherVatCodeRowLookup | null = rowOf): Line[] {
  const before = [...domesticVatBeforeAccountChange(lines, index, account, lookup, blank)]
  before[index] = { ...before[index], account_number: account }
  return domesticVatAfterAccountChange(before, index, lookup, blank)
}

describe('which rows take utgående moms', () => {
  it('is a sale the momsdeklaration puts in ruta 05, by its momskod, its number or its name', () => {
    expect(domesticVatKind('3001', CHART['3001'])).toBe('sale')
    expect(domesticVatKind('3922', CHART['3922'])).toBe('sale')
    // No momskod: the declaration reads 3001 by number and 3041 by the rate its name states.
    expect(domesticVatKind('3001', undefined)).toBe('sale')
    expect(domesticVatKind('3041', CHART['3041'])).toBe('sale')
  })

  it('is no sale declared outside ruta 05, nor one the declaration cannot place', () => {
    for (const account of ['3305', '3004', '3045', '3911', '3740', '3922']) {
      const row = account === '3922' ? undefined : CHART[account]
      expect(domesticVatKind(account, row)).toBeNull()
    }
    // Rutor 06 and 08 book their moms on 2612-2632 and 2613-2633, not here.
    expect(domesticVatKind('3401', undefined)).toBeNull()
    expect(domesticVatKind('3913', undefined)).toBeNull()
  })

  it('names the rate the declaration counts the account at', () => {
    expect(saleVatRateOfAccount('3001', CHART['3001'])).toBe(0.25)
    expect(saleVatRateOfAccount('3002', CHART['3002'])).toBe(0.12)
    expect(saleVatRateOfAccount('3922', CHART['3922'])).toBe(0.06)
    expect(saleVatRateOfAccount('3041', CHART['3041'])).toBe(0.25)
    // A momssats set on the account wins over its momskod's.
    expect(saleVatRateOfAccount('3001', { default_vat_treatment: 'standard_25', default_vat_rate: 0.12 })).toBe(0.12)
    // 3001 without a chart row is read in ruta 05 by number, with no rate of its own.
    expect(saleVatRateOfAccount('3001', undefined)).toBeNull()
    for (const account of ['3305', '3004', '3911', '6200', '1930']) expect(saleVatRateOfAccount(account, CHART[account])).toBeNull()
  })
})

describe('pickDomesticVat on a sale row', () => {
  it('splits what was received into the sale and a row of utgående moms under it', () => {
    const lines = pick(PAID_IN, 1, 0.25)
    expect(amounts(lines)).toEqual([['1930', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]])
    expect(lines[2].line_description).toBe('Utgående moms 25%')
    expect(stateOf(lines, 1)).toEqual({ status: 'ready', rate: 0.25, vatIndex: 2 })
  })

  it.each([
    [0.25, '2611', 80, 20],
    [0.12, '2621', 89.29, 10.71],
    [0.06, '2631', 94.34, 5.66],
  ] as const)('takes the moms inside 100 kr at %s onto %s', (rate, account, net, vat) => {
    const lines = pick([line('1930', '100'), line('3001', '', '100')], 1, rate)
    expect(amounts(lines)).toEqual([['1930', 100, 0], ['3001', 0, net], [account, 0, vat]])
  })

  it('balances and reads back its own rate on every öre amount, and gives the amount back', () => {
    for (const rate of VOUCHER_LINE_VAT_RATES) {
      for (let ore = 1000; ore < 1400; ore++) {
        const received = String(ore / 100)
        const start = [line('1930', received), line('3001', '', received)]
        const split = pick(start, 1, rate)
        expect(lineBalance(split).balanced).toBe(true)
        expect(stateOf(split, 1)).toEqual({ status: 'ready', rate, vatIndex: 2 })
        expect(amounts(pick(split, 1, null))).toEqual(amounts(start))
      }
    }
  })

  it('books the moms a bank row categorised as the same sale books, and takes it back on a refund', () => {
    for (const rate of VOUCHER_LINE_VAT_RATES) {
      for (const reversal of [false, true]) {
        const received = 1234.56
        const [expected] = bankRowVatLines({ treatment: treatmentForRate(rate), absSek: received, nature: 'income', reversal })
        const row = reversal ? line('3001', String(received)) : line('3001', '', String(received))
        const lines = pick([row], 0, rate)
        expect(amounts([lines[1]])).toEqual([[expected.account_number, expected.debit_amount, expected.credit_amount]])
      }
    }
  })

  it('is declared as a sale in ruta 05 and its moms in ruta 10, and nowhere else', () => {
    const lines = pick(PAID_IN, 1, 0.25)
    const totals = new Map(amounts(lines).map(([account, debit, credit]) =>
      [account as string, { debit: debit as number, credit: credit as number }]))
    const rutor = rutorFromTotals(totals)
    expect(rutor.ruta05).toBe(1000)
    expect(rutor.ruta10).toBe(250)
    const rest = Object.entries(rutor).filter(([box, value]) => !['ruta05', 'ruta10', 'ruta49'].includes(box) && value !== 0)
    expect(rest).toEqual([])
  })

  it('splits the same total again on another rate, and moves the moms to that rate\'s account', () => {
    const at25 = pick(PAID_IN, 1, 0.25)
    const at12 = pick(at25, 1, 0.12)
    expect(amounts(at12)).toEqual([['1930', 1250, 0], ['3001', 0, 1116.07], ['2621', 0, 133.93]])
    expect(at12[2].line_description).toBe('Utgående moms 12%')
    expect(stateOf(at12, 1)).toEqual({ status: 'ready', rate: 0.12, vatIndex: 2 })
  })

  it('reads moms a proposal put after the bank row, also corrected to the underlag', () => {
    const proposal = [line('3001', '', '1000.02'), line('1930', '1250'), line('2611', '', '249.98')]
    expect(stateOf(proposal, 0)).toEqual({ status: 'ready', rate: 0.25, vatIndex: 2 })
    expect(pick(proposal, 0, 0.25)).toBe(proposal)
  })

  it('offers no second moms beside utgående moms no sale row explains', () => {
    // Two sales and one moms row; a 2610 row from an older chart; the moms of another rate's account.
    const sum = [line('1930', '2500'), line('3001', '', '1000'), line('3041', '', '1000'), line('2611', '', '500')]
    const older = [line('1930', '1250'), line('3001', '', '1000'), line('2610', '', '250')]
    for (const lines of [sum, older]) {
      expect(stateOf(lines, 1)).toEqual({ status: 'vat_elsewhere' })
      expect(pick(lines, 1, 0.25)).toBe(lines)
    }
    const wrongRate = [line('1930', '1250'), line('3001', '', '1000'), line('2621', '', '250')]
    expect(stateOf(wrongRate, 1)).toEqual({ status: 'vat_elsewhere' })
  })

  it('keeps a purchase\'s moms and a sale\'s apart on one verifikat', () => {
    // A sale of 1 250 kr and a fee of 125 kr on the same payout.
    const payout = [line('1930', '1125'), line('6570', '125'), line('3001', '', '1250')]
    const both = pick(pick(payout, 1, 0.25), 3, 0.25)
    expect(amounts(both)).toEqual([
      ['1930', 1125, 0], ['6570', 100, 0], ['2641', 25, 0], ['3001', 0, 1000], ['2611', 0, 250],
    ])
    expect(stateOf(both, 1)).toMatchObject({ rate: 0.25, vatIndex: 2 })
    expect(stateOf(both, 3)).toMatchObject({ rate: 0.25, vatIndex: 4 })
  })

  it('offers nothing to a company without VAT registration', () => {
    expect(domesticVatStates(PAID_IN, null).size).toBe(0)
    expect(pickDomesticVat(PAID_IN, 1, 0.25, null, blank)).toBe(PAID_IN)
  })
})

describe('choosing a sale account', () => {
  it('books the account\'s own rate on a bank row paid in: 6 % on 3922 for royalties', () => {
    const start = [line('1930', '1060'), line('', '', '1060')]
    const lines = chooseAccount(start, 1, '3922')
    expect(amounts(lines)).toEqual([['1930', 1060, 0], ['3922', 0, 1000], ['2631', 0, 60]])
    expect(lines[2].line_description).toBe('Utgående moms 6%')
  })

  it('books the rate a 30x1 account\'s name states', () => {
    expect(amounts(chooseAccount([line('1930', '1250'), line('', '', '1250')], 1, '3041')))
      .toEqual([['1930', 1250, 0], ['3041', 0, 1000], ['2611', 0, 250]])
  })

  it('leaves the row alone without an amount, without a rate of its own, or without VAT registration', () => {
    const noAmount = [line('1930', '1250'), line('', '', '')]
    expect(amounts(chooseAccount(noAmount, 1, '3001'))).toEqual([['1930', 1250, 0], ['3001', 0, 0]])
    const start = [line('1930', '1250'), line('', '', '1250')]
    for (const account of ['3911', '3305', '3740']) {
      expect(amounts(chooseAccount(start, 1, account))).toEqual([['1930', 1250, 0], [account, 0, 1250]])
    }
    expect(amounts(chooseAccount(start, 1, '3001', null))).toEqual([['1930', 1250, 0], ['3001', 0, 1250]])
  })

  it('keeps moms the row already has: an invoice\'s or a proposal\'s, or one picked by hand', () => {
    const invoice = [line('1510', '1250'), line('3001', '', '1000'), line('2611', '', '250')]
    expect(chooseAccount(invoice, 1, '3041')).toEqual([invoice[0], { ...invoice[1], account_number: '3041' }, invoice[2]])
    // Also on an account of another rate: the invoice said 25 %.
    expect(amounts(chooseAccount(invoice, 1, '3002'))).toEqual(amounts(invoice).map((row, i) => (i === 1 ? ['3002', 0, 1000] : row)))
    // 25 % picked by hand on 3922, whose own rate is 6 %, stays when the account is chosen again, or another.
    const byHand = pick(chooseAccount([line('1930', '1250'), line('', '', '1250')], 1, '3922'), 1, 0.25)
    expect(byHand[1].vat_by_account).toBeUndefined()
    for (const account of ['3922', '3002']) {
      expect(amounts(chooseAccount(byHand, 1, account))).toEqual([['1930', 1250, 0], [account, 0, 1000], ['2611', 0, 250]])
    }
  })

  it('moves moms it split by the account\'s rate to the next account\'s rate', () => {
    const at25 = chooseAccount([line('1930', '1120'), line('', '', '1120')], 1, '3001')
    expect(amounts(at25)).toEqual([['1930', 1120, 0], ['3001', 0, 896], ['2611', 0, 224]])
    expect(at25[1].vat_by_account).toBe(true)
    const at12 = chooseAccount(at25, 1, '3002')
    expect(amounts(at12)).toEqual([['1930', 1120, 0], ['3002', 0, 1000], ['2621', 0, 120]])
    expect(at12[1].vat_by_account).toBe(true)
    // An account of the same rate, or one with none of its own, keeps it.
    expect(amounts(chooseAccount(at25, 1, '3041'))).toEqual([['1930', 1120, 0], ['3041', 0, 896], ['2611', 0, 224]])
    const noRate = (account: string) => (account === '3001' ? undefined : rowOf(account))
    expect(amounts(chooseAccount(at25, 1, '3001', noRate))).toEqual(amounts(at25))
  })

  it('splits only a row that is all of its side for what the bank row holds', () => {
    // A net typed before its moms row, and a second sale on the same payment.
    const net = [line('1930', '1250'), line('', '', '1000')]
    expect(amounts(chooseAccount(net, 1, '3001'))).toEqual([['1930', 1250, 0], ['3001', 0, 1000]])
    const second = [line('1930', '2250'), line('3001', '', '1000'), line('', '', '1250')]
    expect(amounts(chooseAccount(second, 2, '3002'))).toEqual([['1930', 2250, 0], ['3001', 0, 1000], ['3002', 0, 1250]])
    // A refund of the sale is split the same way, on the debit side.
    expect(amounts(chooseAccount([line('', '1060'), line('1930', '', '1060')], 0, '3922')))
      .toEqual([['3922', 1000, 0], ['2631', 60, 0], ['1930', 0, 1060]])
  })

  it('splits only against money or a claim, never against a result or moms account', () => {
    // A kundfordran holds the gross as a bank row does.
    expect(amounts(chooseAccount([line('1510', '1060'), line('', '', '1060')], 1, '3922')))
      .toEqual([['1510', 1060, 0], ['3922', 0, 1000], ['2631', 0, 60]])
    // A reclassification from another sales account, a cost or a moms account moves a net: no moms is made up.
    for (const other of ['3001', '3004', '6570', '2611']) {
      expect(amounts(chooseAccount([line(other, '1000'), line('3004', '', '1000')], 1, '3002')))
        .toEqual([[other, 1000, 0], ['3002', 0, 1000]])
    }
  })

  it('takes the moms back when the sale moves to an account that declares it outside ruta 05', () => {
    const split = pick(PAID_IN, 1, 0.25)
    for (const account of ['3305', '3004', '3045']) {
      expect(amounts(chooseAccount(split, 1, account))).toEqual([['1930', 1250, 0], [account, 0, 1250]])
    }
  })

  it('takes it back on an account the declaration cannot place, and on any outside class 3', () => {
    // Utgående moms there would be declared without its sale, or on money that is no sale (a customer paying 1510).
    const split = pick(PAID_IN, 1, 0.25)
    for (const account of ['3911', '3740', '1510', '1220', '8310']) {
      expect(amounts(chooseAccount(split, 1, account))).toEqual([['1930', 1250, 0], [account, 0, 1250]])
    }
  })

  it('takes a purchase\'s moms back when the row turns into a sale, and a sale\'s when it turns into a purchase', () => {
    const purchase = pickDomesticVat([line('1930', '1250'), line('6200', '', '1250')], 1, 0.25, rowOf, blank)
    expect(amounts(purchase)).toEqual([['1930', 1250, 0], ['6200', 0, 1000], ['2641', 0, 250]])
    expect(amounts(chooseAccount(purchase, 1, '3922'))).toEqual([['1930', 1250, 0], ['3922', 0, 1179.25], ['2631', 0, 70.75]])

    const sale = pick(PAID_IN, 1, 0.25)
    expect(amounts(chooseAccount(sale, 1, '6200'))).toEqual([['1930', 1250, 0], ['6200', 0, 1250]])
  })

  it('takes a purchase\'s moms back on any sales account, also one declared outside ruta 05', () => {
    // 2641 under an export sale would deduct ingående moms on a sale (ruta 48).
    const purchase = pickDomesticVat([line('6200', '1250'), line('1930', '', '1250')], 0, 0.25, rowOf, blank)
    expect(amounts(purchase)).toEqual([['6200', 1000, 0], ['2641', 250, 0], ['1930', 0, 1250]])
    for (const account of ['3305', '3004', '3045', '3911', '3740']) {
      expect(amounts(chooseAccount(purchase, 0, account))).toEqual([[account, 1250, 0], ['1930', 0, 1250]])
    }
  })
})
