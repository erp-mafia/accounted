import { describe, expect, it } from 'vitest'
import { bookedDuplicateOf } from '../booked-duplicate-answer'

describe('bookedDuplicateOf', () => {
  const candidate = { journal_entry_id: 'je-1', voucher_label: 'A1' }

  it('reads the verifikat the answer names', () => {
    expect(bookedDuplicateOf({ error: { code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', details: { candidate } } })).toBe(candidate)
  })

  it.each([
    [null],
    [{ data: {} }],
    [{ error: { code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' } }],
    [{ error: { code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH', details: { candidate } } }],
  ])('is null for %j', (answer) => {
    expect(bookedDuplicateOf(answer)).toBeNull()
  })
})
