/**
 * The webshop taxed-country guard catches a sync storing a billing field as
 * the order's country, and leaves the definition's callers and the billing
 * address fields.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/webshop-taxed-country.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('webshop-taxed-country', () => {
  it.each([
    '      customer_country: order.billing?.country?.toUpperCase() || null,',
    '      customer_country: isoCountryOf(order.billingAddress),',
    '      customer_country: billingCountry,',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    '      customer_country: orderCountryOf(order),',
    '      customer_address_country: addressCountry(order.billing?.country),',
    '      customer_country: purchase.country ?? null,',
    '        customer_country: country,',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
