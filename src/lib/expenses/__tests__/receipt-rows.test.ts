import { describe, it, expect } from 'vitest'
import { claimExpenseAccount, receiptCostSplit } from '../receipt-rows'

// Food at 6 % and household goods at 25 %: 100,00 + 6,00 and 80,00 + 20,00, 206,00 in all.
const MIXED = [
  { vat_rate: 0.06, net: 100 },
  { vat_rate: 0.25, net: 80 },
]

describe('receiptCostSplit: the claim cost rows from the receipt rows per sats', () => {
  it('puts each sats on the account picked for it', () => {
    const accounts: Record<number, string> = { 0.06: '7690', 0.25: '5460' }
    expect(receiptCostSplit(MIXED, (rate) => accounts[rate], { amount: 206, vat: 26 })).toEqual({
      rates: [
        { vat_rate: 0.06, account: '7690', amount: 100 },
        { vat_rate: 0.25, account: '5460', amount: 80 },
      ],
      rows: [
        { account: '7690', amount: 100 },
        { account: '5460', amount: 80 },
      ],
    })
  })

  it('books satser on the same account in one row: with one account it is the single cost row', () => {
    expect(receiptCostSplit(MIXED, () => '5410', { amount: 206, vat: 26 }).rows).toEqual([
      { account: '5410', amount: 180 },
    ])
  })

  it('puts the öresavrundning on the largest row, and shows it beside the sats that carries it', () => {
    const rates = [
      { vat_rate: 0.25, net: 80 },
      { vat_rate: 0.06, net: 18.7 },
    ]
    const split = receiptCostSplit(rates, (rate) => (rate === 0.25 ? '5410' : '5460'), { amount: 120, vat: 21.12 })
    expect(split.rates).toEqual([
      { vat_rate: 0.25, account: '5410', amount: 80.18 },
      { vat_rate: 0.06, account: '5460', amount: 18.7 },
    ])
    expect(split.rows).toEqual([
      { account: '5410', amount: 80.18 },
      { account: '5460', amount: 18.7 },
    ])
  })

  it('puts the öresavrundning on the largest row as booked, after satser on one account are summed', () => {
    // 60 at 6 % and 60 at 12 % on 5410 (120), 80 at 25 % on 5460: moms 30,80, 230,80 paid as 231.
    const rates = [
      { vat_rate: 0.06, net: 60 },
      { vat_rate: 0.12, net: 60 },
      { vat_rate: 0.25, net: 80 },
    ]
    const split = receiptCostSplit(rates, (rate) => (rate === 0.25 ? '5460' : '5410'), { amount: 231, vat: 30.8 })
    expect(split.rows).toEqual([
      { account: '5410', amount: 120.2 },
      { account: '5460', amount: 80 },
    ])
    expect(split.rates.map((rate) => rate.amount)).toEqual([60.2, 60, 80])
  })

  it('puts a 0 % part (dricks) with the öresavrundning on the largest row as booked', () => {
    // 60 at 6 % and 60 at 12 % on 5410 (120), 80 at 25 % on 5460, moms 30,80, and 30,00 dricks: 260,80.
    const rates = [
      { vat_rate: 0.06, net: 60 },
      { vat_rate: 0.12, net: 60 },
      { vat_rate: 0.25, net: 80 },
    ]
    const split = receiptCostSplit(rates, (rate) => (rate === 0.25 ? '5460' : '5410'), { amount: 260.8, vat: 30.8 })
    expect(split.rows).toEqual([
      { account: '5410', amount: 150 },
      { account: '5460', amount: 80 },
    ])
    expect(split.rates.map((rate) => rate.amount)).toEqual([90, 60, 80])
  })

  it('books a negative sats as a credit on its account, or nets it on a shared one', () => {
    const rates = [
      { vat_rate: 0.25, net: 100 },
      { vat_rate: 0.12, net: -10 },
    ]
    expect(receiptCostSplit(rates, (rate) => (rate === 0.12 ? '5990' : '5410'), { amount: 113.8, vat: 23.8 }).rows).toEqual([
      { account: '5410', amount: 100 },
      { account: '5990', amount: -10 },
    ])
    expect(receiptCostSplit(rates, () => '5410', { amount: 113.8, vat: 23.8 }).rows).toEqual([
      { account: '5410', amount: 90 },
    ])
  })

  it('leaves out a row that nets to zero', () => {
    const rates = [
      { vat_rate: 0.25, net: 50 },
      { vat_rate: 0.12, net: -50 },
      { vat_rate: 0.06, net: 10 },
    ]
    expect(
      receiptCostSplit(rates, (rate) => (rate === 0.06 ? '7690' : '5410'), { amount: 20.1, vat: 10.1 }).rows,
    ).toEqual([{ account: '7690', amount: 10 }])
  })
})

describe('claimExpenseAccount: the account a claim is stored under', () => {
  it('is the single cost row of the generated rows', () => {
    const rows = [
      { account: '5410', debit: '180.00', credit: '' },
      { account: '2641', debit: '26.00', credit: '' },
    ]
    expect(claimExpenseAccount(rows, '5410')).toBe('5410')
  })

  it('is the largest cost row of rows split per sats or edited by hand', () => {
    const rows = [
      { account: '5460', debit: '100.00', credit: '' },
      { account: '5410', debit: '80.00', credit: '' },
      { account: '2641', debit: '26.00', credit: '' },
    ]
    expect(claimExpenseAccount(rows, '5410')).toBe('5460')
  })

  it("is the largest of a template's rows, not the default account no row books", () => {
    const rows = [
      { account: '6071', debit: 300, credit: 0 },
      { account: '6072', debit: 200, credit: 0 },
      { account: '2641', debit: 36, credit: 0 },
    ]
    expect(claimExpenseAccount(rows, '5410')).toBe('6071')
  })

  it('leaves out the moms legs and a reverse-charge basis pair', () => {
    // Omvänd skattskyldighet on 1 000,00: 2645/2614 and the basis pair 4535/4598 beside the cost.
    const rows = [
      { account: '6540', debit: '1000.00', credit: '' },
      { account: '2645', debit: '250.00', credit: '' },
      { account: '2614', debit: '', credit: '250.00' },
      { account: '4535', debit: '1000.00', credit: '' },
      { account: '4598', debit: '', credit: '1000.00' },
    ]
    expect(claimExpenseAccount(rows, '5410')).toBe('6540')
  })

  it('falls back when no row is a cost account with a debit', () => {
    expect(claimExpenseAccount([{ account: '1220', debit: '900.00', credit: '' }], '5410')).toBe('5410')
    expect(claimExpenseAccount([{ account: '5990', debit: '', credit: '2.00' }], '5410')).toBe('5410')
    expect(claimExpenseAccount([], '5410')).toBe('5410')
  })
})
