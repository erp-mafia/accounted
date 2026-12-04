import { describe, it, expect } from 'vitest'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { sumOre } from '@/lib/money'
import { primaryCostAccount, receiptCostRows } from '../receipt-rows'

/** The verifikat the expenses page posts: the cost rows, 2641 with the moms, the claim on the liability. */
function verifikat(costRows: ReturnType<typeof receiptCostRows>, vat: number, amount: number) {
  return [
    ...costRows.map((row) => ({
      account_number: row.account,
      debit_amount: row.amount > 0 ? row.amount : 0,
      credit_amount: row.amount < 0 ? -row.amount : 0,
    })),
    ...(vat > 0 ? [{ account_number: '2641', debit_amount: vat, credit_amount: 0 }] : []),
    { account_number: '2893', debit_amount: 0, credit_amount: amount },
  ]
}

// Food at 6 % and household goods at 25 %: 100,00 + 6,00 and 80,00 + 20,00, 206,00 in all.
const MIXED = [
  { vat_rate: 0.06, net: 100 },
  { vat_rate: 0.25, net: 80 },
]

describe('receiptCostRows: the claim cost rows from the receipt rows per sats', () => {
  it('puts each sats on the account picked for it, and the verifikat balances', () => {
    const accounts: Record<number, string> = { 0.06: '7690', 0.25: '5460' }
    const cost = receiptCostRows(MIXED, (rate) => accounts[rate], { amount: 206, vat: 26 })
    expect(cost).toEqual([
      { account: '7690', amount: 100 },
      { account: '5460', amount: 80 },
    ])
    expect(lineBalance(verifikat(cost, 26, 206)).difference).toBe(0)
  })

  it('books satser on the same account in one row: with one account it is the single cost row', () => {
    expect(receiptCostRows(MIXED, () => '5410', { amount: 206, vat: 26 })).toEqual([{ account: '5410', amount: 180 }])
  })

  it('puts the öresavrundning on the largest row, so the rows come to Belopp less Moms to the öre', () => {
    const rates = [
      { vat_rate: 0.25, net: 80 },
      { vat_rate: 0.06, net: 18.7 },
    ]
    const cost = receiptCostRows(rates, (rate) => (rate === 0.25 ? '5410' : '5460'), { amount: 120, vat: 21.12 })
    expect(cost).toEqual([
      { account: '5410', amount: 80.18 },
      { account: '5460', amount: 18.7 },
    ])
    expect(sumOre(cost.map((row) => row.amount))).toBe(98.88)
    expect(lineBalance(verifikat(cost, 21.12, 120)).difference).toBe(0)
  })

  it('puts the öresavrundning on the largest row as booked, after satser on one account are summed', () => {
    // 60 at 6 % and 60 at 12 % on 5410 (120), 80 at 25 % on 5460: moms 30,80, 230,80 paid as 231.
    const rates = [
      { vat_rate: 0.06, net: 60 },
      { vat_rate: 0.12, net: 60 },
      { vat_rate: 0.25, net: 80 },
    ]
    const cost = receiptCostRows(rates, (rate) => (rate === 0.25 ? '5460' : '5410'), { amount: 231, vat: 30.8 })
    expect(cost).toEqual([
      { account: '5410', amount: 120.2 },
      { account: '5460', amount: 80 },
    ])
    expect(lineBalance(verifikat(cost, 30.8, 231)).difference).toBe(0)
  })

  it('books a negative sats as a credit on its account, or nets it on a shared one', () => {
    const rates = [
      { vat_rate: 0.06, net: 100 },
      { vat_rate: 0, net: -2 },
    ]
    const apart = receiptCostRows(rates, (rate) => (rate === 0 ? '5990' : '7690'), { amount: 104, vat: 6 })
    expect(apart).toEqual([
      { account: '7690', amount: 100 },
      { account: '5990', amount: -2 },
    ])
    expect(lineBalance(verifikat(apart, 6, 104)).difference).toBe(0)
    expect(receiptCostRows(rates, () => '7690', { amount: 104, vat: 6 })).toEqual([{ account: '7690', amount: 98 }])
  })

  it('leaves out a row that nets to zero', () => {
    const rates = [
      { vat_rate: 0.25, net: 50 },
      { vat_rate: 0, net: -50 },
      { vat_rate: 0.06, net: 10 },
    ]
    expect(receiptCostRows(rates, (rate) => (rate === 0.06 ? '7690' : '5410'), { amount: 23.1, vat: 13.1 })).toEqual([
      { account: '7690', amount: 10 },
    ])
  })
})

describe('primaryCostAccount: the account the claim is stored under', () => {
  it('is the largest cost row in classes 4-8', () => {
    expect(
      primaryCostAccount(
        [
          { account: '5460', amount: 80 },
          { account: '7690', amount: 100 },
        ],
        '5410',
      ),
    ).toBe('7690')
  })

  it('falls back when no row is a result account with a debit', () => {
    expect(primaryCostAccount([{ account: '1220', amount: 900 }], '5410')).toBe('5410')
    expect(primaryCostAccount([{ account: '5990', amount: -2 }], '5410')).toBe('5410')
    expect(primaryCostAccount([], '5410')).toBe('5410')
  })
})
