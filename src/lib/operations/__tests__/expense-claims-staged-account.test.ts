/**
 * A staged utlägg is approved on the account its preview showed: the account
 * follows the person's latest claim, and another one may be approved first.
 */
import { describe, expect, it } from 'vitest'
import { planStagedOperation } from '../stage'
import { expenseClaimsCreate } from '../expense-claims'

const stage = expenseClaimsCreate.mcp!.stage!
const input = { description: 'USB-hubb', expense_date: '2026-09-01', expense_account: '5410', amount: 500, vat_amount: 100, currency: 'SEK', claimant_name: 'Kim Berg' }

describe('expense-claims.create staged', () => {
  it('keeps the account of the preview when none was named', () => {
    const plan = planStagedOperation(stage, input, { liability_account: '2893' })
    expect(plan.params).toEqual({ ...input, liability_account: '2893' })
    // What the approval parses again.
    expect(expenseClaimsCreate.input.parse(plan.params)).toMatchObject({ liability_account: '2893' })
  })

  it('keeps the account that was named', () => {
    const named = { ...input, liability_account: '2894' }
    expect(planStagedOperation(stage, named, { liability_account: '2894' }).params).toEqual(named)
  })
})
