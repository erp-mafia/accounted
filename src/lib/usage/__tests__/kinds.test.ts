import { describe, expect, it } from 'vitest'
import { BANK_PAYMENTS_INCLUDED_PER_MONTH } from '@/lib/payments/usage'
import { billedUsageKinds, formatOre, includedThisMonth, isPricedKind, priceDependsOnCompany, unitPriceOreFor, usageLine, USAGE_GATED_KINDS, USAGE_KINDS, USAGE_PRICES } from '../kinds'

describe('usageLine', () => {
  it('includes as many bank payments as the payments cap does', () => {
    expect(USAGE_PRICES.bank_payment.includedPerMonth).toBe(BANK_PAYMENTS_INCLUDED_PER_MONTH)
  })

  it('bills the units above what the month includes, in whole öre', () => {
    expect(usageLine('bank_payment', 14)).toEqual({
      kind: 'bank_payment',
      used: 14,
      included: 10,
      billable: 4,
      unit_price_ore: 200,
      amount_ore: 800,
    })
  })

  it('bills nothing within the included amount', () => {
    expect(usageLine('peppol_send', 10)).toMatchObject({ billable: 0, amount_ore: 0 })
  })

  it('takes a company override of the included amount (a bank payments allowance with packs)', () => {
    expect(usageLine('bank_payment', 120, 110)).toMatchObject({ included: 110, billable: 10, amount_ore: 2000 })
  })

  it('bills every Kivra send: a month includes none', () => {
    expect(usageLine('kivra_send', 40)).toEqual({
      kind: 'kivra_send',
      used: 40,
      included: 0,
      billable: 40,
      unit_price_ore: 300,
      amount_ore: 12000,
    })
  })

  it('bills the signed documents above the company\'s first three in all, not three a month', () => {
    expect(USAGE_PRICES.signing).toMatchObject({ includedPerMonth: null, includedOnce: 3 })
    expect(usageLine('signing', 3)).toMatchObject({ included: 3, billable: 0, amount_ore: 0 })
    expect(usageLine('signing', 5)).toMatchObject({ included: 3, billable: 2, unit_price_ore: 1000, amount_ore: 2000 })
    // Two in earlier months leave one for this month; three or more leave none.
    expect(usageLine('signing', 3, includedThisMonth('signing', 2))).toMatchObject({ included: 1, billable: 2, amount_ore: 2000 })
    expect(usageLine('signing', 1, includedThisMonth('signing', 7))).toMatchObject({ included: 0, billable: 1, amount_ore: 1000 })
  })

  it('gives every other kind its month\'s amount whatever earlier months used', () => {
    expect(includedThisMonth('peppol_send', 50)).toBe(10)
    expect(includedThisMonth('billo_send', 50)).toBeNull()
  })

  it('never bills an included kind', () => {
    expect(usageLine('billo_send', 40)).toMatchObject({ billable: 0, unit_price_ore: 0, amount_ore: 0 })
  })

  it('has no limit on documents read by AI: always included, never billed', () => {
    expect(USAGE_PRICES.ai_document).toEqual({ includedPerMonth: null, unitPriceOre: 0 })
    expect(usageLine('ai_document', 400)).toMatchObject({ included: null, billable: 0, unit_price_ore: 0, amount_ore: 0 })
  })
})

describe('unitPriceOreFor', () => {
  it('prices a Peppol send at 2 kr where Peppol is the add-on and 1 kr where it is part of the plan', () => {
    expect(unitPriceOreFor('peppol_send', { peppolInPlan: false })).toBe(200)
    expect(unitPriceOreFor('peppol_send', { peppolInPlan: true })).toBe(100)
    expect(usageLine('peppol_send', 12, null, unitPriceOreFor('peppol_send', { peppolInPlan: true }))).toMatchObject({ billable: 2, amount_ore: 200 })
    expect(usageLine('peppol_send', 12)).toMatchObject({ billable: 2, amount_ore: 400 })
  })

  it('gives every other kind one price, whatever the company\'s Peppol', () => {
    for (const kind of USAGE_KINDS.filter((k) => k !== 'peppol_send')) {
      expect(priceDependsOnCompany(kind)).toBe(false)
      expect(unitPriceOreFor(kind, { peppolInPlan: true })).toBe(USAGE_PRICES[kind].unitPriceOre)
    }
  })
})

describe('USAGE_GATED_KINDS', () => {
  it('stops every priced kind at the included amount until someone accepts: nothing is charged that nobody was asked about', () => {
    const priced = USAGE_KINDS.filter(isPricedKind)
    expect(priced.filter((kind) => !USAGE_GATED_KINDS.has(kind))).toEqual([])
  })
})

describe('billedUsageKinds', () => {
  it('bills nothing when unset or empty', () => {
    expect(billedUsageKinds({})).toEqual(new Set())
    expect(billedUsageKinds({ USAGE_BILLING_KINDS: '  ' })).toEqual(new Set())
  })

  it('takes listed kinds and ignores unknown and included ones', () => {
    expect(billedUsageKinds({ USAGE_BILLING_KINDS: 'peppol_send, kivra_send, nonsense,billo_send' })).toEqual(new Set(['peppol_send', 'kivra_send']))
  })

  it('takes every priced kind for *', () => {
    const all = billedUsageKinds({ USAGE_BILLING_KINDS: '*' })
    expect(all).toEqual(new Set(['bank_payment', 'peppol_send', 'kivra_send', 'signing', 'bank_account', 'peppol_addon']))
    for (const kind of all) expect(isPricedKind(kind)).toBe(true)
  })
})

describe('formatOre', () => {
  it('writes kronor and öre with a comma', () => {
    expect(formatOre(200)).toBe('2,00 kr')
    expect(formatOre(1250)).toBe('12,50 kr')
    expect(formatOre(5)).toBe('0,05 kr')
  })
})
