import { describe, expect, it } from 'vitest'
import { accountReasonOf, costAccountsOf as read, EARLIER_INVOICES_READ } from '../account-reason'

const line = (account_number: string, debit: number, credit = 0) => ({ account_number, debit_amount: debit, credit_amount: credit })

const costAccountsOf = (...args: Parameters<typeof read>) => read(...args).accounts

describe('costAccountsOf', () => {
  it('says what it read them off', () => {
    const rows = [{ account_number: '5410', line_total: 100 }]
    expect(read(rows).from).toBe('rows')
    expect(read(rows, [line('5410', 100)]).from).toBe('rows')
    expect(read(rows, [line('6540', 100)]).from).toBe('verifikat')
  })

  it('sums the rows per account, the largest first', () => {
    expect(
      costAccountsOf([
        { account_number: '6110', line_total: 100 },
        { account_number: '5410', line_total: '250.10' },
        { account_number: '5410', line_total: 50.2 },
      ]),
    ).toEqual([
      { account: '5410', amount: 300.3 },
      { account: '6110', amount: 100 },
    ])
  })

  it('leaves out a row without an account and öresavrundningen', () => {
    expect(costAccountsOf([{ account_number: null, line_total: 10 }, { account_number: '3740', line_total: 0.4 }, { account_number: '5410', line_total: 5 }])).toEqual([
      { account: '5410', amount: 5 },
    ])
  })

  it('keeps the rows while the verifikat holds their accounts', () => {
    const rows = [{ account_number: '5410', line_total: 100 }]
    expect(costAccountsOf(rows, [line('5410', 1000), line('2641', 250), line('2440', 0, 1250)])).toEqual([{ account: '5410', amount: 100 }])
  })

  it('keeps the cost account of a periodiserad row, which the verifikat holds on the balance account', () => {
    const rows = [{ account_number: '5010', line_total: 300, accrual_balance_account: '1710' }]
    expect(costAccountsOf(rows, [line('1710', 300), line('2641', 75), line('2440', 0, 375)])).toEqual([{ account: '5010', amount: 300 }])
  })

  it('reads the verifikat when it was corrected to another account', () => {
    const rows = [{ account_number: '5410', line_total: 100 }]
    expect(costAccountsOf(rows, [line('6540', 100), line('2641', 25), line('3740', 0.3), line('2440', 0, 125.3)])).toEqual([{ account: '6540', amount: 100 }])
  })

  it('does not take omvänd moms basis lines for the cost', () => {
    const posted = [line('6540', 100), line('4535', 100), line('4598', 0, 100), line('2645', 25), line('2614', 0, 25), line('2440', 0, 100)]
    expect(costAccountsOf([], posted)).toEqual([{ account: '6540', amount: 100 }])
  })

  it('says nothing when neither the rows nor a verifikat name an account', () => {
    expect(costAccountsOf([{ account_number: null, line_total: 100 }])).toEqual([])
  })
})

describe('accountReasonOf', () => {
  it.each([
    ['the supplier’s first', '5410', [], { kind: 'first' }],
    ['as the earlier ones', '5410', ['5410', '5410'], { kind: 'same', count: 2 }],
    ['counts back to the first that differs', '5410', ['5410', '5410', '6110', '5410'], { kind: 'same', count: 2 }],
    ['another account than last time', '6110', ['5410', '6110'], { kind: 'differs', usual: '5410' }],
    ['no account', null, ['5410'], null],
  ] as const)('%s', (_name, account, earlier, expected) => {
    expect(accountReasonOf(account, earlier)).toEqual(expected)
  })

  it('never counts further back than it reads', () => {
    expect(accountReasonOf('5410', Array.from({ length: 20 }, () => '5410'))).toEqual({ kind: 'same', count: EARLIER_INVOICES_READ })
  })
})
