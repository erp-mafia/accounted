import { describe, it, expect } from 'vitest'
import {
  ACCOUNT_MERGE_LINK_TTL_HOURS,
  accountMergeLinkExpiry,
  accountMergeRefusalCode,
  generateAccountMergeToken,
  hashAccountMergeToken,
  mergeRefusalWord,
} from '../account-merge'
import { hasErrorEntry } from '@/lib/errors/structured-errors'

describe('account merge link', () => {
  it('makes a fresh token and stores only its hash', () => {
    const a = generateAccountMergeToken()
    const b = generateAccountMergeToken()
    expect(a.token).not.toBe(b.token)
    expect(a.hash).toBe(hashAccountMergeToken(a.token))
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('expires after the hours the mail states', () => {
    const now = Date.UTC(2026, 11, 23, 10, 0, 0)
    expect(accountMergeLinkExpiry(now).getTime() - now).toBe(ACCOUNT_MERGE_LINK_TTL_HOURS * 60 * 60 * 1000)
  })
})

describe('account merge refusals', () => {
  const words = [
    'no_account',
    'same_account',
    'account_closed',
    'other_has_second_factor',
    'other_has_bankid',
    'other_sponsors_service_account',
    'too_soon',
    'not_found',
    'used',
    'expired',
    'wrong_account',
    'merged',
  ]

  it('gives every word the database answers a registered code', () => {
    for (const word of words) {
      const code = accountMergeRefusalCode(word)
      expect(code, word).not.toBeNull()
      expect(hasErrorEntry(code!), `${word} -> ${code}`).toBe(true)
    }
  })

  it('gives no code to a word the database does not answer with', () => {
    expect(accountMergeRefusalCode('ready')).toBeNull()
    expect(accountMergeRefusalCode('toString')).toBeNull()
    expect(accountMergeRefusalCode(undefined)).toBeNull()
  })

  it('reads a refusal only from the DETAIL the merge function raises', () => {
    expect(mergeRefusalWord({ details: 'expired' })).toBe('expired')
    // A missing grant also answers 42501, without a refusal word: a failure.
    expect(mergeRefusalWord({ details: null })).toBeNull()
    expect(mergeRefusalWord({ details: 'Key (id)=(x) is not present' })).toBeNull()
    expect(mergeRefusalWord(null)).toBeNull()
  })
})
