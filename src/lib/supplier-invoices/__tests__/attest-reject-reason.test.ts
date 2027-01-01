import { describe, expect, it } from 'vitest'
import { ATTEST_COMMENT_MAX } from '../attest-policy'
import { rejectionComment, type AttestRejectReason } from '../attest-reject-reason'

const label = (reason: AttestRejectReason) => ({ wrong_account: 'Fel konto', wrong_amount: 'Fel belopp', not_ordered: 'Inte beställd', other: 'Annat' })[reason]

describe('rejectionComment', () => {
  it('waits for a reason, whatever the note says', () => {
    expect(rejectionComment({ reason: null, note: 'ska vara 5410' }, label)).toBeNull()
  })

  it('says the reason, and the note after it', () => {
    expect(rejectionComment({ reason: 'wrong_account', note: '' }, label)).toBe('Fel konto')
    expect(rejectionComment({ reason: 'wrong_account', note: ' ska vara 5410 ' }, label)).toBe('Fel konto: ska vara 5410')
  })

  it('lets the note stand alone under Annat', () => {
    expect(rejectionComment({ reason: 'other', note: 'dubblett' }, label)).toBe('dubblett')
    expect(rejectionComment({ reason: 'other', note: '  ' }, label)).toBe('Annat')
  })

  it('stays within what the decision takes', () => {
    expect(rejectionComment({ reason: 'wrong_amount', note: 'x'.repeat(2000) }, label)).toHaveLength(ATTEST_COMMENT_MAX)
  })
})
