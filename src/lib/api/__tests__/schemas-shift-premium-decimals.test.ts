/**
 * OB and övertid rules keep their amounts with two decimals. A value typed
 * with two decimals is accepted whatever its binary representation: 2.3 * 100
 * is 229.99999999999997 in floating point, and an exact comparison refused it
 * with "Max två decimaler". A third decimal is still refused.
 */
import { describe, expect, it } from 'vitest'
import { CreateShiftPremiumRuleSchema, UpdateShiftPremiumRuleSchema } from '@/lib/api/schemas'

const base = {
  name: 'OB kväll',
  day_of_week: [1, 2, 3, 4, 5],
  start_time: '18:00',
  end_time: '22:00',
  valid_from: '2026-01-01',
  item_type: 'ob_weekday_evening',
}

// Each of these fails `Math.round(v * 100) === v * 100`.
const TWO_DECIMAL_VALUES = [0.29, 0.57, 1.13, 2.3, 4.35, 17.17, 64.1]

describe('shift premium amounts with two decimals', () => {
  it.each(TWO_DECIMAL_VALUES)('accepts %s as a percent of the hourly wage', (value) => {
    const parsed = CreateShiftPremiumRuleSchema.safeParse({
      ...base,
      amount_form: 'percent_of_hourly',
      premium_percent: value,
    })
    expect(parsed.success).toBe(true)
  })

  it.each(TWO_DECIMAL_VALUES)('accepts %s kr per hour', (value) => {
    const parsed = CreateShiftPremiumRuleSchema.safeParse({
      ...base,
      amount_form: 'sek_per_hour',
      sek_per_hour: value,
    })
    expect(parsed.success).toBe(true)
  })

  it('accepts a monthly divisor with two decimals', () => {
    const parsed = CreateShiftPremiumRuleSchema.safeParse({
      ...base,
      amount_form: 'monthly_divisor',
      monthly_divisor: 64.1,
    })
    expect(parsed.success).toBe(true)
  })

  it('accepts a two-decimal amount in an update', () => {
    expect(UpdateShiftPremiumRuleSchema.safeParse({ sek_per_hour: 17.17 }).success).toBe(true)
  })

  it('still refuses a third decimal', () => {
    const parsed = CreateShiftPremiumRuleSchema.safeParse({
      ...base,
      amount_form: 'sek_per_hour',
      sek_per_hour: 17.175,
    })
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => i.message)).toContain('Max två decimaler')
    }
  })
})
