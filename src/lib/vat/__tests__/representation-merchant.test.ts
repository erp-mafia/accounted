import { describe, expect, it } from 'vitest'
import { isRepresentationMerchant, REPRESENTATION_MERCHANT_CATEGORIES } from '../representation-merchant'

describe('representation merchant categories', () => {
  it('are a restaurant, a café and a hotel, and nothing else the reading names', () => {
    expect([...REPRESENTATION_MERCHANT_CATEGORIES]).toEqual(['restaurant', 'cafe', 'hotel'])
    for (const category of ['restaurant', 'cafe', 'hotel']) expect(isRepresentationMerchant(category)).toBe(true)
    for (const category of ['taxi', 'parking', 'fuel', 'grocery', 'other', null, undefined]) expect(isRepresentationMerchant(category)).toBe(false)
  })
})
