import { describe, expect, it } from 'vitest'
import {
  canChoosePayer,
  clientAccessState,
  hasFullAccess,
  teamLicenceFrom,
  type CompanyAccessFacts,
  type TeamLicence,
} from '../access-state'

const NOW = Date.parse('2026-12-03T12:00:00Z')
const TEST: TeamLicence = { kind: 'test', endsAt: '2026-12-31T22:59:59.000Z' }
const NONE: TeamLicence = { kind: 'none' }
const NOTHING: CompanyAccessFacts = { payer: null, requestedAt: null, ownSubscriptionPays: false, ownAgreement: false, byraGrantLive: false }
const LIVE = { grantsAccess: true, firstChargeAt: null }

describe('teamLicenceFrom', () => {
  it('reads dated manual grants as a test ending with the earliest of them', () => {
    expect(
      teamLicenceFrom(
        [
          { capability_key: 'bank_sync', expires_at: '2027-01-15T00:00:00.000Z' },
          { capability_key: 'ai', expires_at: '2026-12-31T22:59:59.000Z' },
        ],
        NOW,
      ),
    ).toEqual({ kind: 'test', endsAt: '2026-12-31T22:59:59.000Z' })
  })

  it('reads any open-ended grant as an agreement', () => {
    expect(
      teamLicenceFrom(
        [
          { capability_key: 'ai', expires_at: '2026-12-31T22:59:59.000Z' },
          { capability_key: 'bank_sync', expires_at: null },
        ],
        NOW,
      ),
    ).toEqual({ kind: 'agreement' })
  })

  it('leaves out seat grants and grants that have ended', () => {
    expect(
      teamLicenceFrom(
        [
          // The seat grant every byrå team is given is no licence.
          { capability_key: 'multi_user', expires_at: null },
          { capability_key: 'ai', expires_at: '2026-11-30T00:00:00.000Z' },
        ],
        NOW,
      ),
    ).toEqual({ kind: 'none' })
    expect(teamLicenceFrom([], NOW)).toEqual({ kind: 'none' })
  })
})

describe('clientAccessState', () => {
  it('offers the choice while the test runs and nothing is chosen', () => {
    expect(clientAccessState(TEST, null, NOTHING)).toEqual({ kind: 'test', endsAt: TEST.kind === 'test' ? TEST.endsAt : '' })
  })

  it('is the free plan after the test with nothing chosen', () => {
    expect(clientAccessState(NONE, null, NOTHING)).toEqual({ kind: 'free' })
  })

  it('names the byrå as payer while the company holds the byrå grant, with the first charge during the test', () => {
    const byra = { ...NOTHING, payer: 'byra' as const, byraGrantLive: true }
    expect(clientAccessState(NONE, LIVE, byra)).toEqual({ kind: 'byra', from: null })
    expect(clientAccessState(TEST, { grantsAccess: true, firstChargeAt: '2026-12-31T22:59:59.000Z' }, byra)).toEqual({
      kind: 'byra',
      from: '2026-12-31T22:59:59.000Z',
    })
  })

  it('does not call a company paid for without the byrå grant that gives the access', () => {
    const byra = { ...NOTHING, payer: 'byra' as const }
    expect(clientAccessState(NONE, { grantsAccess: false, firstChargeAt: null }, byra)).toEqual({ kind: 'free' })
    expect(clientAccessState(NONE, null, byra)).toEqual({ kind: 'free' })
    // A grant write that failed: the mirror says paying, the company holds nothing yet.
    expect(clientAccessState(NONE, LIVE, byra)).toEqual({ kind: 'free' })
  })

  it('lets the company own subscription win over any choice', () => {
    for (const payer of [null, 'byra', 'company'] as const) {
      expect(clientAccessState(TEST, LIVE, { ...NOTHING, payer, ownSubscriptionPays: true })).toEqual({ kind: 'company' })
    }
  })

  it('waits for the company after an ask, during the test and after it', () => {
    const asked = { ...NOTHING, payer: 'company' as const, requestedAt: '2026-12-02T10:00:00.000Z' }
    expect(clientAccessState(TEST, null, asked)).toEqual({ kind: 'requested', requestedAt: '2026-12-02T10:00:00.000Z' })
    expect(clientAccessState(NONE, null, asked)).toEqual({ kind: 'requested', requestedAt: '2026-12-02T10:00:00.000Z' })
  })

  it('has nothing to choose under an open-ended byrå agreement or an agreement of the company, during the test too', () => {
    expect(clientAccessState({ kind: 'agreement' }, null, NOTHING)).toEqual({ kind: 'agreement' })
    expect(clientAccessState(NONE, null, { ...NOTHING, ownAgreement: true })).toEqual({ kind: 'agreement' })
    expect(clientAccessState(TEST, null, { ...NOTHING, ownAgreement: true })).toEqual({ kind: 'agreement' })
    // An agreement given after an ask covers the company: the ask no longer matters.
    expect(clientAccessState(NONE, null, { ...NOTHING, payer: 'company', ownAgreement: true })).toEqual({ kind: 'agreement' })
  })
})

describe('hasFullAccess and canChoosePayer', () => {
  it('counts an ask as full access only while the byrå licence holds', () => {
    const requested = { kind: 'requested' as const, requestedAt: null }
    expect(hasFullAccess(requested, TEST)).toBe(true)
    expect(hasFullAccess(requested, NONE)).toBe(false)
    expect(hasFullAccess({ kind: 'free' }, TEST)).toBe(false)
    expect(hasFullAccess({ kind: 'byra', from: null }, NONE)).toBe(true)
  })

  it('opens the choice only where nothing is paid yet', () => {
    expect(canChoosePayer({ kind: 'test', endsAt: '' })).toBe(true)
    expect(canChoosePayer({ kind: 'free' })).toBe(true)
    expect(canChoosePayer({ kind: 'requested', requestedAt: null })).toBe(true)
    expect(canChoosePayer({ kind: 'byra', from: null })).toBe(false)
    expect(canChoosePayer({ kind: 'company' })).toBe(false)
    expect(canChoosePayer({ kind: 'agreement' })).toBe(false)
  })
})
