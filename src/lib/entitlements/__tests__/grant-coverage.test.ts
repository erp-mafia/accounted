import { describe, expect, it } from 'vitest'
import { coveredByAgreement, grantCoverage, isLiveGrant, latestTrialExpiryOf, trialEndsAtOf } from '../grant-coverage'

const NOW = Date.parse('2026-11-28T12:00:00Z')

describe('grantCoverage', () => {
  it('reads the seeded trial as covering nothing, whatever key or team it carries', () => {
    expect(grantCoverage({ capability_key: 'ai', source: 'trial', team_id: null })).toBe('trial')
    expect(grantCoverage({ capability_key: 'multi_user', source: 'trial', team_id: 't1' })).toBe('trial')
  })

  it('reads a multi_user grant as a seat, never as the paid product', () => {
    for (const source of ['manual', 'comp', 'stripe']) expect(grantCoverage({ capability_key: 'multi_user', source, team_id: null })).toBe('seat')
  })

  it('reads a Stripe grant as the subscription and a team grant as the byrå\'s', () => {
    expect(grantCoverage({ capability_key: 'ai', source: 'stripe', team_id: null })).toBe('subscription')
    expect(grantCoverage({ capability_key: 'ai', source: 'manual', team_id: 't1' })).toBe('team')
  })

  it('reads a byrå grant on the company as the byrå\'s, never as an agreement of its own', () => {
    expect(grantCoverage({ capability_key: 'ai', source: 'byra', team_id: null })).toBe('team')
    expect(coveredByAgreement([{ capability_key: 'ai', source: 'byra', team_id: null, expires_at: null }], NOW)).toBe(false)
  })

  it('reads any other company grant given by hand as an agreement', () => {
    for (const source of ['manual', 'comp', 'connector']) expect(grantCoverage({ capability_key: 'ai', source, team_id: null })).toBe('agreement')
    expect(grantCoverage({ capability_key: 'ai', source: 'comp' })).toBe('agreement')
  })
})

describe('isLiveGrant', () => {
  it('holds an open-ended grant and one ending later, not one that ended', () => {
    expect(isLiveGrant({ expires_at: null }, NOW)).toBe(true)
    expect(isLiveGrant({ expires_at: '2026-12-01T00:00:00Z' }, NOW)).toBe(true)
    expect(isLiveGrant({ expires_at: '2026-11-28T12:00:00Z' }, NOW)).toBe(false)
  })
})

describe('coveredByAgreement', () => {
  it('needs a live agreement grant: trials, seats, Stripe, team and ended grants do not count', () => {
    const rows = [
      { capability_key: 'ai', source: 'trial', team_id: null, expires_at: '2026-12-28T00:00:00Z' },
      { capability_key: 'multi_user', source: 'comp', team_id: null, expires_at: null },
      { capability_key: 'ai', source: 'stripe', team_id: null, expires_at: null },
      { capability_key: 'ai', source: 'manual', team_id: 't1', expires_at: null },
      { capability_key: 'ai', source: 'manual', team_id: null, expires_at: '2026-10-01T00:00:00Z' },
    ]
    expect(coveredByAgreement(rows, NOW)).toBe(false)
    expect(coveredByAgreement([...rows, { capability_key: 'email_send', source: 'comp', team_id: null, expires_at: null }], NOW)).toBe(true)
  })
})

describe('trialEndsAtOf', () => {
  const trial = (expires_at: string, capability_key = 'ai') => ({ capability_key, source: 'trial', team_id: null, expires_at })

  it('answers the latest trial expiry while the trial is all that covers the company', () => {
    expect(trialEndsAtOf([trial('2026-12-05T00:00:00Z'), trial('2026-12-08T00:00:00Z', 'bank_sync')], NOW)).toBe('2026-12-08T00:00:00Z')
  })

  it('answers null once the trial has ended, while latestTrialExpiryOf still says when', () => {
    const rows = [trial('2026-11-20T00:00:00Z'), trial('2026-11-28T12:00:00Z', 'bank_sync')]
    expect(trialEndsAtOf(rows, NOW)).toBeNull()
    expect(latestTrialExpiryOf(rows)).toBe('2026-11-28T12:00:00Z')
    expect(trialEndsAtOf([], NOW)).toBeNull()
  })

  it('answers null while a subscription, an agreement or a byrå team grant covers the company', () => {
    for (const cover of [
      { capability_key: 'ai', source: 'stripe', team_id: null, expires_at: null },
      { capability_key: 'ai', source: 'comp', team_id: null, expires_at: '2027-01-01T00:00:00Z' },
      { capability_key: 'ai', source: 'manual', team_id: 't1', expires_at: null },
    ]) {
      expect(trialEndsAtOf([trial('2026-12-08T00:00:00Z'), cover], NOW)).toBeNull()
    }
  })

  it('keeps the trial date beside a seat or a cover that has ended', () => {
    const rows = [
      trial('2026-12-08T00:00:00Z'),
      { capability_key: 'multi_user', source: 'manual', team_id: null, expires_at: null },
      { capability_key: 'ai', source: 'stripe', team_id: null, expires_at: '2026-11-01T00:00:00Z' },
    ]
    expect(trialEndsAtOf(rows, NOW)).toBe('2026-12-08T00:00:00Z')
  })
})
