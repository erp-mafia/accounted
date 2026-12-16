import { describe, expect, it, vi } from 'vitest'

// The pure rules only: the reads behind readCompanyConnections are not reached.
vi.mock('@/lib/bank-feed/door', () => ({ openBankFeedDoor: vi.fn() }))
vi.mock('@/lib/digital-mailboxes/connect', () => ({ loadCompanyIdentity: vi.fn(), receivingGate: vi.fn() }))
vi.mock('@/lib/digital-mailboxes/connections', () => ({ getConnection: vi.fn() }))
vi.mock('@/lib/digital-mailboxes/providers', () => ({ getDigitalMailboxProviders: vi.fn(), isDigitalMailboxEnabled: vi.fn() }))
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: vi.fn() }))
vi.mock('@/lib/skatteverket/enabled', () => ({ isSkatteverketEnabled: vi.fn() }))
vi.mock('@/lib/skatteverket/ombud-access', () => ({ getSkatteverketOmbudAppointment: vi.fn(), isSkatteverketOmbudEnabled: vi.fn() }))

import { defaultSteps, isClientLinkStep, linkFinished, orderSteps, stepState, type CompanyConnections } from '../steps'

const NOTHING: CompanyConnections = { bank: 'open', skatteverket: 'open', kivra: 'open' }
const ALL: CompanyConnections = { bank: 'connected', skatteverket: 'appointed', kivra: 'active' }

describe('orderSteps', () => {
  it('puts the steps in page order, each once, and drops what is not a step', () => {
    expect(orderSteps(['kivra', 'bank', 'kyc', 'bank', 'nonsense'])).toEqual(['kyc', 'bank', 'kivra'])
    expect(isClientLinkStep('skatteverket')).toBe(true)
    expect(isClientLinkStep('kundkannedom')).toBe(false)
  })
})

const NONE = { answered: false, skatteverketConfirmed: false }
const ANSWERED = { answered: true, skatteverketConfirmed: false }

describe('stepState', () => {
  it('reads each connection as done, open, waiting or unavailable', () => {
    expect(stepState('bank', ALL, NONE)).toBe('done')
    expect(stepState('bank', NOTHING, NONE)).toBe('open')
    expect(stepState('bank', { ...NOTHING, bank: 'unavailable' }, NONE)).toBe('unavailable')
    expect(stepState('kivra', { ...NOTHING, kivra: 'waiting' }, NONE)).toBe('waiting')
    expect(stepState('kyc', NOTHING, ANSWERED)).toBe('done')
    expect(stepState('kyc', NOTHING, NONE)).toBe('open')
  })

  it('keeps Skatteverket open while the register only waits, until the person said on the link that they signed', () => {
    const waiting = { ...NOTHING, skatteverket: 'waiting' as const }
    expect(stepState('skatteverket', waiting, NONE)).toBe('open')
    expect(stepState('skatteverket', waiting, { answered: false, skatteverketConfirmed: true })).toBe('waiting')
    expect(stepState('skatteverket', ALL, NONE)).toBe('done')
  })
})

describe('linkFinished', () => {
  it('is finished when every step is done', () => {
    expect(linkFinished(['kyc', 'bank', 'skatteverket', 'kivra'], ALL, ANSWERED)).toBe(true)
  })

  it('never finishes on a minted Skatteverket link alone; the person\'s word on the link counts while the register catches up', () => {
    const waiting = { ...ALL, skatteverket: 'waiting' as const }
    expect(linkFinished(['skatteverket'], waiting, ANSWERED)).toBe(false)
    expect(linkFinished(['skatteverket'], waiting, { answered: true, skatteverketConfirmed: true })).toBe(true)
  })

  it('counts Kivra waiting on its activation as not done', () => {
    expect(linkFinished(['kivra'], { ...ALL, kivra: 'waiting' }, ANSWERED)).toBe(false)
  })

  it('does not wait on a step that cannot be offered here', () => {
    expect(linkFinished(['bank', 'kivra'], { ...ALL, kivra: 'unavailable' }, NONE)).toBe(true)
  })

  it('waits on an unanswered question', () => {
    expect(linkFinished(['kyc', 'bank'], ALL, NONE)).toBe(false)
  })
})

describe('defaultSteps', () => {
  const ADMIN = { hasKycRecord: false, senderAdmin: true }

  it('asks for every missing connection that can be offered, and the question without a kundkännedom record', () => {
    expect(defaultSteps(NOTHING, ADMIN)).toEqual(['kyc', 'bank', 'skatteverket', 'kivra'])
    expect(defaultSteps(NOTHING, { ...ADMIN, hasKycRecord: true })).toEqual(['bank', 'skatteverket', 'kivra'])
  })

  it('keeps asking for Skatteverket and Kivra while they wait, leaves out what is connected or unavailable', () => {
    expect(defaultSteps({ bank: 'connected', skatteverket: 'waiting', kivra: 'waiting' }, { ...ADMIN, hasKycRecord: true })).toEqual(['skatteverket', 'kivra'])
    expect(defaultSteps({ bank: 'unavailable', skatteverket: 'appointed', kivra: 'unavailable' }, { ...ADMIN, hasKycRecord: true })).toEqual([])
  })

  it('leaves the bank and Kivra out for a sender who is no owner or admin of the company', () => {
    expect(defaultSteps(NOTHING, { hasKycRecord: false, senderAdmin: false })).toEqual(['kyc', 'skatteverket'])
  })
})
