import { describe, expect, it } from 'vitest'
import { HISTORY_ACCOUNT_MIN_CONFIDENCE, historyExpenseAccount } from '../history-expense-account'

const match = (debit: string, credit: string, confidence = 0.9) => ({
  confidence,
  template: { debit_account: debit, credit_account: credit },
})

describe('historyExpenseAccount', () => {
  it('takes the cost account of an expense-shaped rule at or above the form confidence', () => {
    expect(HISTORY_ACCOUNT_MIN_CONFIDENCE).toBe(0.5)
    expect(historyExpenseAccount(match('6540', '1930', 0.5))).toBe('6540')
    expect(historyExpenseAccount(match('4010', '1930'))).toBe('4010')
    // Settled on a company card's liability account.
    expect(historyExpenseAccount(match('5611', '2890'))).toBe('5611')
  })

  it('takes nothing from a weak match, a missing one or a rule that is not a cost settled on a bank or a card', () => {
    expect(historyExpenseAccount(null)).toBeNull()
    expect(historyExpenseAccount(undefined)).toBeNull()
    expect(historyExpenseAccount(match('6540', '1930', 0.49))).toBeNull()
    expect(historyExpenseAccount({ template: { debit_account: '6540', credit_account: '1930' } })).toBeNull()
    expect(historyExpenseAccount(match('2013', '1930'))).toBeNull()
    expect(historyExpenseAccount(match('1630', '1930'))).toBeNull()
    expect(historyExpenseAccount(match('6540', '2440'))).toBeNull()
    expect(historyExpenseAccount(match('6540', '2893'))).toBeNull()
  })
})
