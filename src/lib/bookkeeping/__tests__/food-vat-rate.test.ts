import { describe, expect, it } from 'vitest'
import { foodVatRate } from '../food-vat-rate'

describe('foodVatRate', () => {
  it.each([
    ['2026-03-31', 0.12],
    ['2026-04-01', 0.06],
    ['2026-12-09', 0.06],
    ['2027-12-31', 0.06],
    ['2028-01-01', 0.12],
    ['2026-04-01T08:30:00Z', 0.06],
  ])('livsmedel sold on %s carries %s', (date, rate) => {
    expect(foodVatRate(date)).toBe(rate)
  })
})
