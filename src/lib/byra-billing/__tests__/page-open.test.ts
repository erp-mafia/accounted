import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const mocks = vi.hoisted(() => ({
  possible: vi.fn(),
  configured: vi.fn(),
  subscription: vi.fn(),
  licence: vi.fn(),
}))
vi.mock('../config', () => ({
  byraPaymentsPossible: () => mocks.possible(),
  byraBillingConfigured: () => mocks.configured(),
}))
vi.mock('@/lib/stripe/team-subscription', () => ({ readTeamSubscription: (...a: unknown[]) => mocks.subscription(...a) }))
vi.mock('../load-access', () => ({
  readTeamLicence: (...a: unknown[]) => mocks.licence(...a),
  teamSubscriptionOpen: (row: { open?: boolean } | null) => row?.open === true,
}))

import { BYRA_BILLING_PATH, byraBillingHref, byraBillingPageHasContent, byraChoosesAccess, readByraBillingPageOpen } from '../page-open'

const service = {} as SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mocks.possible.mockReturnValue(true)
  mocks.configured.mockReturnValue(true)
  mocks.subscription.mockResolvedValue(null)
  mocks.licence.mockResolvedValue({ kind: 'test', endsAt: '2027-01-31' })
})

describe('byraBillingHref', () => {
  it('is the Betalning section in byrå scope', () => {
    expect(BYRA_BILLING_PATH).toBe('/settings/byra-billing')
    expect(byraBillingHref()).toBe('/settings/byra-billing?ctx=byra')
  })

  it('keeps the query it is given, the Stripe return included, and the scope once', () => {
    expect(byraBillingHref({ access: 'paid' })).toBe('/settings/byra-billing?ctx=byra&access=paid')
    expect(byraBillingHref({ ctx: 'other', access: 'paid' })).toBe('/settings/byra-billing?ctx=byra&access=paid')
  })
})

describe('byraBillingPageHasContent', () => {
  it('opens where the byrå chooses who pays for its clients', () => {
    expect(byraChoosesAccess({ kind: 'none' })).toBe(true)
    expect(byraBillingPageHasContent({ kind: 'none' }, false)).toBe(true)
  })

  it('stays shut under an agreement, unless the byrå still has a subscription of its own', () => {
    expect(byraChoosesAccess({ kind: 'agreement' })).toBe(false)
    expect(byraBillingPageHasContent({ kind: 'agreement' }, false)).toBe(false)
    expect(byraBillingPageHasContent({ kind: 'agreement' }, true)).toBe(true)
  })

  it('shows only a subscription the byrå has once the byrå price is taken away', () => {
    mocks.configured.mockReturnValue(false)
    expect(byraBillingPageHasContent({ kind: 'none' }, false)).toBe(false)
    expect(byraBillingPageHasContent(null, true)).toBe(true)
  })

  it('shows nothing where byrå payments are not possible', () => {
    mocks.possible.mockReturnValue(false)
    expect(byraBillingPageHasContent({ kind: 'none' }, true)).toBe(false)
  })
})

describe('readByraBillingPageOpen', () => {
  it('reads nothing where byrå payments are not possible', async () => {
    mocks.possible.mockReturnValue(false)
    expect(await readByraBillingPageOpen(service, 'team-1')).toBe(false)
    expect(mocks.subscription).not.toHaveBeenCalled()
  })

  it('is answered by an open subscription without reading the licence', async () => {
    mocks.subscription.mockResolvedValue({ open: true })
    expect(await readByraBillingPageOpen(service, 'team-1')).toBe(true)
    expect(mocks.subscription).toHaveBeenCalledWith(service, 'team-1')
    expect(mocks.licence).not.toHaveBeenCalled()
  })

  it('reads the licence where byrå billing is on', async () => {
    expect(await readByraBillingPageOpen(service, 'team-1')).toBe(true)
    mocks.licence.mockResolvedValue({ kind: 'agreement' })
    expect(await readByraBillingPageOpen(service, 'team-1')).toBe(false)
    expect(mocks.licence).toHaveBeenCalledWith(service, 'team-1')
  })

  it('is shut without the byrå price and without a subscription', async () => {
    mocks.configured.mockReturnValue(false)
    expect(await readByraBillingPageOpen(service, 'team-1')).toBe(false)
    expect(mocks.licence).not.toHaveBeenCalled()
  })

  it('throws when a read fails', async () => {
    mocks.subscription.mockRejectedValue(new Error('team_subscriptions read failed'))
    await expect(readByraBillingPageOpen(service, 'team-1')).rejects.toThrow('team_subscriptions read failed')
  })
})
