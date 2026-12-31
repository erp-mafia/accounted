import { describe, expect, it } from 'vitest'
import { repaidAccounts, repaymentSummary } from '../repayment-underlag'
import type { StatementAccount } from '../statement'

const line = (account_number: string, debit_amount: number, credit_amount: number) => ({ account_number, debit_amount, credit_amount }) as never
const owner = ['2893', '2821']

describe('repaidAccounts', () => {
  it('names the owner account a bank booking debits', () => {
    expect(repaidAccounts({ source_type: 'bank_transaction', lines: [line('2821', 100, 0), line('1930', 0, 100)] }, owner)).toEqual(['2821'])
  })

  it('says nothing for money going onto the debt, or for a booking that is not a bank row', () => {
    expect(repaidAccounts({ source_type: 'bank_transaction', lines: [line('2893', 0, 100), line('1930', 100, 0)] }, owner)).toEqual([])
    expect(repaidAccounts({ source_type: 'manual', lines: [line('2821', 100, 0)] }, owner)).toEqual([])
  })
})

describe('repaymentSummary', () => {
  it('states what was owed before the verifikat and what is left after it', () => {
    const account: StatementAccount = {
      account: '2821',
      name: 'Löneskulder',
      opening: 0,
      closing: 300,
      rows: [
        { date: '2026-12-01', voucher: 'A1', text: '', increase: 500, decrease: 0, balance: 500 },
        { date: '2026-12-30', voucher: 'A2', text: '', increase: 0, decrease: 200, balance: 300 },
      ],
    }
    expect(repaymentSummary([account], 'A2', '2026-12-30')).toEqual([{ account: '2821', name: 'Löneskulder', before: 500, paid: 200, left: 300 }])
  })
})
