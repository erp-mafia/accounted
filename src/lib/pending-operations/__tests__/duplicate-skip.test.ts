/** Which proposals book without the check for double booking when they are approved (duplicate-skip.ts). */
import { describe, expect, it } from 'vitest'
import type { PendingOperation } from '@/types'
import { skipsDuplicateCheck } from '../duplicate-skip'

const op = (operation_type: PendingOperation['operation_type'], params: Record<string, unknown>) => ({ operation_type, params })

describe('skipsDuplicateCheck', () => {
  it.each([
    ['a bank transaction booked past the warning', op('categorize_transaction', { allow_duplicate: true })],
    ['a customer payment matched past it', op('match_transaction_invoice', { force: true, expected_journal_entry_id: 'je-1' })],
    ['a payout of utlägg said to be another payment', op('record_expense_payout', { force: true, expected_duplicate_journal_entry_id: 'je-1' })],
    ['skattekonto rows where the word covers some of them', op('book_skattekonto_rows', { allow_duplicate_ids: ['row-1'] })],
    ['a supplier payment beside one of the same amount and date', op('mark_supplier_invoice_paid', { expected_journal_entry_id: 'je-1' })],
  ])('says yes for %s', (_label, operation) => {
    expect(skipsDuplicateCheck(operation)).toBe(true)
  })

  it.each([
    ['one that stores the answer no', op('categorize_transaction', { allow_duplicate: false })],
    ['skattekonto rows with none of them named', op('book_skattekonto_rows', { allow_duplicate_ids: [] })],
    ['one without params', op('create_customer', {})],
    // Its force accepts the difference that is left, not a duplicate.
    ['a reconciliation signed past a difference', op('reconciliation_signoff', { force: true })],
  ])('says no for %s', (_label, operation) => {
    expect(skipsDuplicateCheck(operation)).toBe(false)
  })
})
