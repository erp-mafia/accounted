import { describe, expect, it } from 'vitest'
import { ink2sTaxComputation, type Ink2sComputationLine } from '../tax-computation'

function signedSum(lines: Ink2sComputationLine[]): number {
  return lines.reduce((sum, line) => sum + (line.sign === '-' ? -line.amount : line.amount), 0)
}

describe('ink2sTaxComputation', () => {
  it('lists the result and every adjustment that is not zero, adding up to 4.15', () => {
    const computation = ink2sTaxComputation({
      '7011': '20250101',
      '7012': '20251231',
      '7650': 100000,
      '7750': 0,
      '7651': 22000,
      '7652': 0,
      '7653': 5000,
      '7753': 0,
      '7754': 1000,
      '7654': 300,
      '7673': 0,
      '7666': 0,
      '7765': 0,
      '7763': 20000,
      '7671': 0,
      '7672': 0,
      '7670': 106300,
      '7770': 0,
    })

    expect(computation.lines.map((line) => [line.point, line.sign, line.amount])).toEqual([
      ['4.1', '', 100000],
      ['4.3a', '+', 22000],
      ['4.3c', '+', 5000],
      ['4.5c', '-', 1000],
      ['4.6a', '+', 300],
      ['4.14a', '-', 20000],
    ])
    expect(signedSum(computation.lines)).toBe(computation.surplus - computation.deficit)
    expect(computation).toMatchObject({ surplus: 106300, deficit: 0, bookedTax: 22000 })
  })

  it('starts from 4.2 in a loss year and adds up to the 4.16 underskott', () => {
    const computation = ink2sTaxComputation({
      '7650': 0,
      '7750': 50000,
      '7763': 15000,
      '7671': 5000,
      '7670': 0,
      '7770': 60000,
    })

    expect(computation.lines[0]).toEqual({ key: 'result', point: '4.2', label: 'Årets resultat (förlust)', sign: '', amount: -50000 })
    expect(computation.lines.map((line) => line.key)).toEqual(['result', 'deficit_brought', 'deficit_amount_block'])
    expect(signedSum(computation.lines)).toBe(-60000)
    expect(computation.deficit).toBe(60000)
  })

  it('keeps both 4.9 lines apart and reads a missing or non-number ruta as zero', () => {
    const computation = ink2sTaxComputation({ '7650': 1000, '7666': 400, '7765': 150, '7653': 'x', '7670': 1250 })

    expect(computation.lines.map((line) => [line.key, line.sign])).toEqual([
      ['result', ''],
      ['building_plus', '+'],
      ['building_minus', '-'],
    ])
    expect(signedSum(computation.lines)).toBe(1250)
    expect(computation.bookedTax).toBe(0)
  })

  it('takes the share sales into the sum: 4.7 a and 4.8 a minus, 4.7 b, e and 4.8 c plus, 4.7 f minus', () => {
    const computation = ink2sTaxComputation({
      '7650': 100_000,
      '7755': 30_000,
      '7656': 200_000,
      '7658': 30_000,
      '7757': 30_000,
      '7758': 5_000,
      '7660': 1_000,
      '7670': 266_000,
    })
    expect(computation.lines.map((line) => [line.point, line.sign, line.amount])).toEqual([
      ['4.1', '', 100_000],
      ['4.7a', '-', 30_000],
      ['4.7b', '+', 200_000],
      ['4.7e', '+', 30_000],
      ['4.7f', '-', 30_000],
      ['4.8a', '-', 5_000],
      ['4.8c', '+', 1_000],
    ])
    expect(signedSum(computation.lines)).toBe(computation.surplus)
  })
})

