import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { byraClientPrice } from '../client-price'
import { resetByraPriceCache } from '../price'

const mock = createQueuedMockSupabase()
const { enqueue, reset } = mock
const supabase = mock.supabase as unknown as SupabaseClient
const pricesRetrieve = vi.fn()
const stripe = () => ({ prices: { retrieve: pricesRetrieve } }) as unknown as Stripe

function stripePrice(fields: Partial<Stripe.Price> = {}): Stripe.Price {
  return {
    id: 'price_byra',
    currency: 'sek',
    billing_scheme: 'per_unit',
    unit_amount: 19900,
    recurring: { interval: 'month', usage_type: 'licensed' },
    tiers: undefined,
    tiers_mode: null,
    ...fields,
  } as unknown as Stripe.Price
}

function byraClient() {
  enqueue({ data: { team_id: 'team-1' } })
  enqueue({ data: { kind: 'byra' } })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  resetByraPriceCache()
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x')
  vi.stubEnv('STRIPE_PRICE_BYRA_COMPANY', 'price_byra')
  pricesRetrieve.mockResolvedValue(stripePrice())
})
afterEach(() => vi.unstubAllEnvs())

describe('byraClientPrice', () => {
  it("sells a byrå's client the byrå price for one company", async () => {
    byraClient()
    await expect(byraClientPrice(supabase, stripe, 'company-1')).resolves.toEqual({ priceId: 'price_byra', plan: 'monthly', amountExVat: 199 })
    expect(pricesRetrieve).toHaveBeenCalledWith('price_byra', { expand: ['tiers'] })
  })

  it("names a yearly byrå price's plan yearly", async () => {
    pricesRetrieve.mockResolvedValue(stripePrice({ unit_amount: 199000, recurring: { interval: 'year', usage_type: 'licensed' } as Stripe.Price.Recurring }))
    byraClient()
    await expect(byraClientPrice(supabase, stripe, 'company-1')).resolves.toEqual({ priceId: 'price_byra', plan: 'yearly', amountExVat: 1990 })
  })

  it('prices tiers at one company', async () => {
    pricesRetrieve.mockResolvedValue(
      stripePrice({
        billing_scheme: 'tiered',
        tiers_mode: 'volume',
        unit_amount: null,
        tiers: [{ up_to: 10, unit_amount: 19900, flat_amount: null }, { up_to: null, unit_amount: 14900, flat_amount: null }] as unknown as Stripe.Price.Tier[],
      }),
    )
    byraClient()
    await expect(byraClientPrice(supabase, stripe, 'company-1')).resolves.toMatchObject({ amountExVat: 199 })
  })

  it('leaves a company outside a byrå on the list prices, without asking Stripe', async () => {
    enqueue({ data: { team_id: 'team-1' } })
    enqueue({ data: { kind: 'personal' } })
    await expect(byraClientPrice(supabase, stripe, 'company-1')).resolves.toBe('list')

    enqueue({ data: { team_id: null } })
    await expect(byraClientPrice(supabase, stripe, 'company-1')).resolves.toBe('list')
    expect(pricesRetrieve).not.toHaveBeenCalled()
  })

  it('reads nothing where byrå billing is off, even for a byrå client', async () => {
    vi.stubEnv('STRIPE_PRICE_BYRA_COMPANY', '')
    byraClient()
    await expect(byraClientPrice(supabase, stripe, 'company-1')).resolves.toBe('list')
    reset()
    vi.stubEnv('STRIPE_PRICE_BYRA_COMPANY', 'price_byra')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    byraClient()
    await expect(byraClientPrice(supabase, stripe, 'company-1')).resolves.toBe('list')
    expect(mock.calls).toEqual([])
    expect(pricesRetrieve).not.toHaveBeenCalled()
  })

  it('sells nothing on a guess when Stripe cannot give the price', async () => {
    pricesRetrieve.mockRejectedValue(new Error('stripe unavailable'))
    byraClient()
    await expect(byraClientPrice(supabase, stripe, 'company-1')).resolves.toBe('unreadable')
  })

  it('throws on a failed read rather than fall back to the list price', async () => {
    enqueue({ data: null, error: { message: 'timeout' } })
    await expect(byraClientPrice(supabase, stripe, 'company-1')).rejects.toThrow('companies read failed')

    enqueue({ data: { team_id: 'team-1' } })
    enqueue({ data: null, error: { message: 'timeout' } })
    await expect(byraClientPrice(supabase, stripe, 'company-1')).rejects.toThrow('teams read failed')
  })
})
