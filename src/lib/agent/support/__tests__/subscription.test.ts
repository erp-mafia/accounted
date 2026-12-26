import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const getCompanyEntitlements = vi.fn()
vi.mock('@/lib/entitlements/has-capability', () => ({
  getCompanyEntitlements: (...args: unknown[]) => getCompanyEntitlements(...args),
}))

import { loadSubscriptionLines, MANAGE_SUBSCRIPTION_LABEL, START_SUBSCRIPTION_LABEL, subscriptionLines } from '../subscription'

type Facts = Parameters<typeof subscriptionLines>[0]
const facts = (over: Partial<Facts> = {}): Facts => ({
  coverage: null,
  entitlementState: 'trial',
  trialEndsAt: '2027-01-15T10:00:00.000Z',
  trialExpiredAt: null,
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('subscriptionLines', () => {
  it('says to a company on trial that the card is entered when the subscription starts, not under Hantera abonnemang', () => {
    expect(subscriptionLines(facts())).toBe(
      [
        'Abonnemanget:',
        '- Företaget är på provperiod till 2027-01-15 och har inte startat något abonnemang.',
        '- Knappen "Hantera abonnemang" (i den engelska appen "Manage subscription") visas inte för det här företaget, fast sidtexterna nämner den. Hänvisa inte dit, inte heller för att lägga in eller byta kort.',
        '- Kortet läggs in när abonnemanget startas, inte före: på sidan [Abonnemang](/settings/billing), med knappen som börjar med "Starta abonnemanget" (i den engelska appen "Start the subscription").',
        '- När den första dragningen sker står vid knappen. Startas inget abonnemang dras inget, och företaget fortsätter gratis när provperioden är slut.',
      ].join('\n'),
    )
  })

  it('says the same without the trial terms once the trial or the subscription has ended', () => {
    const expired = subscriptionLines(facts({ entitlementState: 'trial_expired', trialEndsAt: null, trialExpiredAt: '2026-12-01T10:00:00.000Z' }))
    expect(expired).toContain('Företagets provperiod är slut')
    expect(expired).toContain('Kortet läggs in när abonnemanget startas')
    expect(expired).not.toContain('den första dragningen')
    const lapsed = subscriptionLines(facts({ entitlementState: 'lapsed_subscription', trialEndsAt: null }))
    expect(lapsed).toContain('Företagets abonnemang är avslutat')
    expect(lapsed).toContain('Kortet läggs in när abonnemanget startas')
  })

  it('offers a company covered by an agreement or its byrå neither button', () => {
    for (const kind of ['team', 'agreement'] as const) {
      const lines = subscriptionLines(facts({ coverage: { kind, coveredUntil: null }, entitlementState: 'paid', trialEndsAt: null }))
      expect(lines).toContain('"Hantera abonnemang"')
      expect(lines).toContain('visas inte för det här företaget')
      expect(lines).not.toContain('Starta abonnemanget')
    }
  })

  it('says nothing to a company with a subscription, or when nothing says where the company stands', () => {
    expect(subscriptionLines(facts({ coverage: { kind: 'subscription', coveredUntil: null }, entitlementState: 'paid', trialEndsAt: null }))).toBeNull()
    expect(subscriptionLines(facts({ entitlementState: 'none', trialEndsAt: null }))).toBeNull()
  })

  it('names the buttons as the page labels them', () => {
    expect(sv.settings_billing.manage_cta).toBe(MANAGE_SUBSCRIPTION_LABEL.sv)
    expect(en.settings_billing.manage_cta).toBe(MANAGE_SUBSCRIPTION_LABEL.en)
    for (const key of ['cta_start_deferred', 'cta_start_now'] as const) {
      expect(sv.settings_billing[key].startsWith(START_SUBSCRIPTION_LABEL.sv)).toBe(true)
      expect(en.settings_billing[key].startsWith(START_SUBSCRIPTION_LABEL.en)).toBe(true)
    }
  })
})

describe('loadSubscriptionLines', () => {
  const supabase = {} as SupabaseClient

  it("reads the company's own standing", async () => {
    getCompanyEntitlements.mockResolvedValue(facts())
    expect(await loadSubscriptionLines(supabase, 'company-1')).toContain('på provperiod till 2027-01-15')
    expect(getCompanyEntitlements).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('leaves the answer without the lines when it cannot be read', async () => {
    getCompanyEntitlements.mockRejectedValue(new Error('no answer'))
    expect(await loadSubscriptionLines(supabase, 'company-1')).toBeNull()
  })
})
