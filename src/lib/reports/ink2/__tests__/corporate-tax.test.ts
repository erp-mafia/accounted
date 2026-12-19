import { describe, expect, it } from 'vitest'
import { roundOre } from '@/lib/money'
import { BOLAGSSKATT_RATE, bolagsskattOn, isBolagsskattOn } from '../corporate-tax'

describe('bolagsskattOn', () => {
  it('drops the öre of the tax (SFF 22 kap. 1 §)', () => {
    // 90 460 × 0.206 = 18 634.76
    expect(bolagsskattOn(90_460)).toBe(18_634)
    // 100 990 × 0.206 = 20 803.94
    expect(bolagsskattOn(100_990)).toBe(20_803)
  })

  it('takes the base down to a whole 10 kr first (IL 1 kap. 7 §)', () => {
    expect(bolagsskattOn(90_469.99)).toBe(18_634)
  })

  it('is exact when the tax has no öre', () => {
    expect(bolagsskattOn(500_000)).toBe(103_000)
  })

  it('applies the rate as it is set, to the öre (a rate in finer steps than per mille fails here)', () => {
    expect(bolagsskattOn(10_000)).toBe(roundOre(10_000 * BOLAGSSKATT_RATE))
  })

  it('is 0 on a loss or a zero result', () => {
    expect(bolagsskattOn(-50_000)).toBe(0)
    expect(bolagsskattOn(0)).toBe(0)
  })

  it('takes as booked the tax with its öre dropped, or the nearest krona the bokslut booked before', () => {
    expect(isBolagsskattOn(18_634, 90_460)).toBe(true)
    expect(isBolagsskattOn(18_635, 90_460)).toBe(true)
    expect(isBolagsskattOn(18_636, 90_460)).toBe(false)
    expect(isBolagsskattOn(18_633, 90_460)).toBe(false)
    // Öre below 50: the two roundings agree, and 1 kr above is a tax on another base.
    expect(isBolagsskattOn(20_600, 100_000)).toBe(true)
    expect(isBolagsskattOn(20_601, 100_000)).toBe(false)
  })

  it('never rounds up: the tax is the 20.6 % with only its öre dropped, on every whole-ten base', () => {
    for (let base = 0; base <= 1_000_000; base += 10) {
      const tax = bolagsskattOn(base)
      const exactInOre = base * 206 / 10 // integer: the base is a whole ten
      expect(Number.isInteger(tax)).toBe(true)
      expect(tax * 100).toBeLessThanOrEqual(exactInOre)
      expect(exactInOre - tax * 100).toBeLessThan(100)
    }
  })
})
