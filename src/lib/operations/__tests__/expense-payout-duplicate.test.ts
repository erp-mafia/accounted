/**
 * What the two payout tools say about a transfer that looks booked: the
 * refusal an agent reads, and the note the approver reads on a proposal that
 * goes past it.
 */
import { describe, expect, it } from 'vitest'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import { ALL_OPERATIONS } from '../registry'

const ENTRY = '00000000-0000-4000-8000-000000000031'
const candidate: BookedDuplicateCandidate = {
  transaction_id: null, journal_entry_id: ENTRY, voucher_label: 'A153', entry_date: '2026-11-14', description: 'Utbetalning', amount: -1500,
  currency: null, amount_in_currency: null, amount_verified: true, unverified_reason: null, account_number: '1930',
}

describe.each([
  ['expense-claims.record-payout', {}],
  ['transactions.match-expense-payout', { transaction_id: '00000000-0000-4000-8000-000000000021' }],
])('%s', (operationId, row) => {
  const stage = ALL_OPERATIONS.find((op) => op.id === operationId)!.mcp!.stage!
  const input = { claim_ids: ['00000000-0000-4000-8000-000000000041'], ...row } as never

  it('names the verifikat, the call that links the claims to it, and the word past it', () => {
    const refusal = stage.refusal!({ code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', details: { candidate } }, input) as Error & { code: string }
    expect(refusal.code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect(refusal.message).toContain('A153')
    expect(refusal.message).toContain(`gnubok_link_expense_payout (journal_entry_id ${ENTRY})`)
    expect(refusal.message).toContain(`expected_duplicate_journal_entry_id ${ENTRY}`)
    // Only a payout with a bank row has one to settle.
    expect(refusal.message.includes('gnubok_ignore_transaction')).toBe('transaction_id' in row)
    expect(refusal.message.includes('ignore the row once the user agrees that it is a copy')).toBe('transaction_id' in row)
  })

  it('sends a key that cannot link the claims to the user', () => {
    const refusal = stage.refusal!({ code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', details: { candidate } }, input, ['transactions:write'])!
    expect(refusal.message).not.toContain('gnubok_link_expense_payout')
    expect(refusal.message).toContain('ask the user to link the claims')
  })

  it('leaves every other refusal to its own text', () => {
    expect(stage.refusal!({ code: 'PERIOD_LOCKED' }, input)).toBeUndefined()
  })

  it('puts the verifikat a proposal goes past on the approval card, in words', () => {
    const preview = { total_sek: 1500, skipped_duplicate_check: { found: [candidate], unread: false } }
    expect(stage.extras!(input, preview)).toEqual({ complianceNote: expect.stringContaining('verifikat A153 (2026-11-14)') })
    expect(stage.preview!(input, preview)).toEqual({ total_sek: 1500 })
    expect(stage.extras!(input, { total_sek: 1500 })).toEqual({})
  })

  it('says of an older verifikat what it has repaid, not that it is on the bank account the same day', () => {
    const older: BookedDuplicateCandidate = { ...candidate, amount: 1500, account_number: null, repaid_debt: true }
    const { complianceNote } = stage.extras!(input, { skipped_duplicate_check: { found: [older], unread: false } }) as { complianceNote: string }
    expect(complianceNote.replace(/\s/g, ' ')).toContain('verifikat A153 (2026-11-14) har redan betalat tillbaka exakt samma belopp, 1 500')
  })
})
