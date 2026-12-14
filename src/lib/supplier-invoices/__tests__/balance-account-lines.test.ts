import { describe, expect, it } from 'vitest'
import { isBasUnusualPurchaseAccount } from '@/lib/bookkeeping/result-account-ranges'
import { balanceAccountLineWarning } from '../balance-account-lines'

describe('isBasUnusualPurchaseAccount', () => {
  it('flags receivables, cash and bank, equity and liabilities', () => {
    for (const account of ['1510', '1630', '1810', '1930', '2013', '2440', '2641', '2710', '2893']) {
      expect(isBasUnusualPurchaseAccount(account), account).toBe(true)
    }
  })

  it('leaves costs, assets bought, prepaid and accrued costs alone', () => {
    for (const account of ['4010', '5410', '6110', '7632', '8410', '1220', '1250', '1460', '1790', '2990', '3740']) {
      expect(isBasUnusualPurchaseAccount(account), account).toBe(false)
    }
  })
})

describe('balanceAccountLineWarning', () => {
  it('says nothing for an invoice of cost lines', () => {
    expect(balanceAccountLineWarning([{ account_number: '5410' }, { account_number: '6540' }])).toBeNull()
  })

  it('names the one balance sheet account a line is on', () => {
    const warning = balanceAccountLineWarning([{ account_number: '5410' }, { account_number: '2893' }])
    expect(warning?.code).toBe('SI_LINE_ON_BALANCE_ACCOUNT')
    expect(warning?.message_sv).toContain('konto 2893, ett balanskonto')
    expect(warning?.message_en).toContain('account 2893, a balance sheet account')
  })

  it('names each such account once, in order', () => {
    const warning = balanceAccountLineWarning([
      { account_number: '2893' },
      { account_number: '1930' },
      { account_number: '2893' },
      { account_number: '2440' },
    ])
    expect(warning?.message_sv).toContain('konto 1930, 2440 och 2893, balanskonton')
    expect(warning?.message_en).toContain('account 1930, 2440 and 2893, balance sheet accounts')
  })

  it('skips a line without an account', () => {
    expect(balanceAccountLineWarning([{ account_number: null }, { account_number: '' }, {}])).toBeNull()
  })
})
