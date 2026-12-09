import { describe, it, expect } from 'vitest'
import { TAX_DEADLINE_CONFIGS, getRotRutBegaranLastDay } from '../deadline-config'

describe('rot_rut_begaran deadline covers grön teknik', () => {
  it('keeps its type (row identity) and names both kinds in title and description', () => {
    const config = TAX_DEADLINE_CONFIGS.find((c) => c.type === 'rot_rut_begaran')!
    expect(config.titleTemplate).toBe('Begäran om utbetalning ROT/RUT och grön teknik {periodLabel}')
    expect(config.description).toContain('grön teknik')
    expect(config.priority).toBe('critical')
  })
})

describe('getRotRutBegaranLastDay', () => {
  it('is 31 January after the payment year, or the next banking day after a weekend (lag 1930:173 2 §)', () => {
    expect(getRotRutBegaranLastDay(2024)).toBe('2025-01-31') // Friday
    expect(getRotRutBegaranLastDay(2025)).toBe('2026-02-02') // 31 Jan Saturday
    expect(getRotRutBegaranLastDay(2026)).toBe('2027-02-01') // 31 Jan Sunday
  })
})
