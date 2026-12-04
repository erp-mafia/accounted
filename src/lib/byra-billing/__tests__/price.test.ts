import { beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'
import {
  byraPriceFromStripe,
  byraPriceIsFlat,
  byraTotalOre,
  byraUnitOreAt,
  loadByraPrice,
  resetByraPriceCache,
  type ByraPrice,
} from '../price'

function stripePrice(fields: Partial<Stripe.Price>): Stripe.Price {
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

const tier = (up_to: number | null, unit_amount: number | null, flat_amount: number | null = null) =>
  ({ up_to, unit_amount, flat_amount }) as unknown as Stripe.Price.Tier

describe('byraPriceFromStripe', () => {
  it('reads a flat price per company', () => {
    expect(byraPriceFromStripe(stripePrice({}))).toEqual({ currency: 'sek', interval: 'month', scheme: { kind: 'per_unit', unitOre: 19900 } })
  })

  it('reads volume and graduated tiers', () => {
    const price = byraPriceFromStripe(
      stripePrice({ billing_scheme: 'tiered', tiers_mode: 'volume', unit_amount: null, tiers: [tier(10, 19900), tier(null, 14900)] }),
    )
    expect(price?.scheme).toEqual({
      kind: 'tiered',
      mode: 'volume',
      tiers: [
        { upTo: 10, unitOre: 19900, flatOre: 0 },
        { upTo: null, unitOre: 14900, flatOre: 0 },
      ],
    })
  })

  it('refuses a price billed every few months, or on a divided quantity, rather than show it monthly per company', () => {
    expect(byraPriceFromStripe(stripePrice({ recurring: { interval: 'month', interval_count: 3, usage_type: 'licensed' } as Stripe.Price.Recurring }))).toBeNull()
    expect(byraPriceFromStripe(stripePrice({ transform_quantity: { divide_by: 5, round: 'up' } }))).toBeNull()
  })

  it('refuses tiers priced only in fractions of an öre rather than read them as free', () => {
    const fractional = { up_to: null, unit_amount: null, unit_amount_decimal: '19900.5', flat_amount: null, flat_amount_decimal: null } as unknown as Stripe.Price.Tier
    expect(byraPriceFromStripe(stripePrice({ billing_scheme: 'tiered', tiers_mode: 'volume', unit_amount: null, tiers: [fractional] }))).toBeNull()
  })

  it('refuses what it cannot show exactly: another currency, metered, no interval, fractional öre', () => {
    expect(byraPriceFromStripe(stripePrice({ currency: 'eur' }))).toBeNull()
    expect(byraPriceFromStripe(stripePrice({ recurring: { interval: 'month', usage_type: 'metered' } as Stripe.Price.Recurring }))).toBeNull()
    expect(byraPriceFromStripe(stripePrice({ recurring: null }))).toBeNull()
    expect(byraPriceFromStripe(stripePrice({ recurring: { interval: 'week', usage_type: 'licensed' } as Stripe.Price.Recurring }))).toBeNull()
    expect(byraPriceFromStripe(stripePrice({ unit_amount: null }))).toBeNull()
  })
})

describe('byraTotalOre', () => {
  const flat: ByraPrice = { currency: 'sek', interval: 'month', scheme: { kind: 'per_unit', unitOre: 19900 } }
  const volume: ByraPrice = {
    currency: 'sek',
    interval: 'month',
    scheme: { kind: 'tiered', mode: 'volume', tiers: [{ upTo: 10, unitOre: 19900, flatOre: 0 }, { upTo: null, unitOre: 14900, flatOre: 0 }] },
  }
  const graduated: ByraPrice = {
    currency: 'sek',
    interval: 'month',
    scheme: { kind: 'tiered', mode: 'graduated', tiers: [{ upTo: 2, unitOre: 20000, flatOre: 5000 }, { upTo: null, unitOre: 10000, flatOre: 0 }] },
  }

  it('multiplies a flat price', () => {
    expect(byraTotalOre(flat, 2)).toBe(39800)
    expect(byraUnitOreAt(flat, 7)).toBe(19900)
    expect(byraPriceIsFlat(flat)).toBe(true)
  })

  it('prices every company at the tier the count falls in, by volume', () => {
    expect(byraTotalOre(volume, 10)).toBe(199000)
    expect(byraTotalOre(volume, 11)).toBe(163900)
    expect(byraUnitOreAt(volume, 11)).toBe(14900)
    expect(byraPriceIsFlat(volume)).toBe(false)
  })

  it('adds the tiers up, flat amounts included, when graduated', () => {
    // Two at 200 kr plus the tier's 50 kr, then one at 100 kr.
    expect(byraTotalOre(graduated, 3)).toBe(20000 * 2 + 5000 + 10000)
    expect(byraTotalOre(graduated, 1)).toBe(20000 + 5000)
  })

  it('costs nothing without companies', () => {
    expect(byraTotalOre(flat, 0)).toBe(0)
    expect(byraTotalOre(volume, 0)).toBe(0)
  })
})

describe('loadByraPrice', () => {
  beforeEach(() => resetByraPriceCache())

  it('asks Stripe once for ten minutes, with the tiers', async () => {
    const retrieve = vi.fn().mockResolvedValue(stripePrice({}))
    const stripe = { prices: { retrieve } } as unknown as Stripe
    await loadByraPrice(stripe, 'price_byra', 0)
    await loadByraPrice(stripe, 'price_byra', 9 * 60 * 1000)
    expect(retrieve).toHaveBeenCalledTimes(1)
    expect(retrieve).toHaveBeenCalledWith('price_byra', { expand: ['tiers'] })
    await loadByraPrice(stripe, 'price_byra', 11 * 60 * 1000)
    expect(retrieve).toHaveBeenCalledTimes(2)
  })

  it('answers null on a Stripe failure and keeps no failure', async () => {
    const retrieve = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(stripePrice({}))
    const stripe = { prices: { retrieve } } as unknown as Stripe
    expect(await loadByraPrice(stripe, 'price_byra', 0)).toBeNull()
    expect(await loadByraPrice(stripe, 'price_byra', 1000)).not.toBeNull()
  })
})
