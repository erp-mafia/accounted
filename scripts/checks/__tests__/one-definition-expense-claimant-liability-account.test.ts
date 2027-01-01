/**
 * The guard on the account a person is owed on for an utlägg catches the rule
 * written by hand, and leaves the reads of a claim that only look alike.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/expense-claimant-liability-account.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('expense-claimant-liability-account', () => {
  it.each([
    // As it stood on the Utlägg page.
    "const liabilityAccount = claimant === OWNER_VALUE ? ownerLiability : '2820'",
    "const account = employeeId ? '2820' : '2893'",
    "const liability = isOwner ? ownerSettlementAccount(form, 'contribution') : '2820'",
    "const liability = employeeId ? '2820' : ownerSettlementAccount(form, 'contribution')",
    ".select('employee_id, claimant_name, liability_account, created_at')",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "const formAccount = resolveExpenseLiabilityAccount(form, employeeId ? 'employee' : 'owner')",
    "const withdrawal = ownerSettlementAccount(form, 'withdrawal')",
    "const tips = toStaff ? '2820' : '3990'",
    "const account = paysOut ? '1930' : '2820'",
    ".select('id, status, employee_id, claimant_name, liability_account, amount_sek')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
