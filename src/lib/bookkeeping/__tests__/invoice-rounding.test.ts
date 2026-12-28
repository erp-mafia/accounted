import { describe, expect, it } from 'vitest'
import { getAmountToPay, getDisplayTotal, hasOreToRound } from '@/lib/bookkeeping/invoice-rounding'

const inv = (total: number, currency: 'SEK' | 'EUR' = 'SEK') => ({ total, currency })
const co = (ore_rounding: boolean) => ({ ore_rounding })

describe('getDisplayTotal', () => {
  it('rounds SEK with rounding enabled and a non-integer total', () => {
    const r = getDisplayTotal(inv(1234.56), co(true))
    expect(r.applies).toBe(true)
    expect(r.displayed).toBe(1235)
    expect(r.roundingDelta).toBe(0.44)
  })

  it('rounds down when fractional part < 0.5', () => {
    const r = getDisplayTotal(inv(1234.4), co(true))
    expect(r.applies).toBe(true)
    expect(r.displayed).toBe(1234)
    expect(r.roundingDelta).toBe(-0.4)
  })

  it('rounds a credit note half krona away from zero, mirroring its invoice', () => {
    const invoice = getDisplayTotal(inv(18562.5), co(true))
    const credit = getDisplayTotal(inv(-18562.5), co(true))
    expect(invoice.displayed).toBe(18563)
    expect(credit.displayed).toBe(-18563)
    expect(credit.roundingDelta).toBe(-0.5)
    expect(credit.displayed).toBe(-invoice.displayed)
  })

  it('rounds other negative totals to the nearest krona', () => {
    expect(getDisplayTotal(inv(-1234.4), co(true)).displayed).toBe(-1234)
    expect(getDisplayTotal(inv(-1234.6), co(true)).displayed).toBe(-1235)
  })

  it('does not apply when setting is disabled', () => {
    const r = getDisplayTotal(inv(1234.56), co(false))
    expect(r.applies).toBe(false)
    expect(r.displayed).toBe(1234.56)
    expect(r.roundingDelta).toBe(0)
  })

  it('does not apply for non-SEK currencies', () => {
    const r = getDisplayTotal(inv(1234.56, 'EUR'), co(true))
    expect(r.applies).toBe(false)
    expect(r.displayed).toBe(1234.56)
  })

  it('does not apply when total is already an integer', () => {
    const r = getDisplayTotal(inv(1235), co(true))
    expect(r.applies).toBe(false)
    expect(r.displayed).toBe(1235)
    expect(r.roundingDelta).toBe(0)
  })

  it('treats missing company settings as default-on', () => {
    const r = getDisplayTotal(inv(99.99), null)
    expect(r.applies).toBe(true)
    expect(r.displayed).toBe(100)
  })

  it('per-invoice flag (true) wins over a disabled company setting', () => {
    const r = getDisplayTotal({ total: 99.99, currency: 'SEK', ore_rounding: true }, co(false))
    expect(r.applies).toBe(true)
    expect(r.displayed).toBe(100)
  })

  it('per-invoice flag (false) wins over an enabled company setting', () => {
    const r = getDisplayTotal({ total: 99.99, currency: 'SEK', ore_rounding: false }, co(true))
    expect(r.applies).toBe(false)
    expect(r.displayed).toBe(99.99)
  })

  it('null per-invoice flag falls back to the company setting', () => {
    const r = getDisplayTotal({ total: 99.99, currency: 'SEK', ore_rounding: null }, co(true))
    expect(r.applies).toBe(true)
    expect(r.displayed).toBe(100)
  })

  it('the partial credit note that takes the last of its invoice shows the rounding it takes back', () => {
    // 999,75 asked for as 1 000 and credited by 299,93: the last 699,82 reads
    // 700,07, not its own total to whole kronor, 700.
    const last = { total: -699.82, currency: 'SEK', ore_rounding: false, credited_ore_rounding: -0.25 }
    expect(getDisplayTotal(last, co(true))).toEqual({ displayed: -700.07, roundingDelta: -0.25, applies: true })
    // 1 000,40 asked for as 1 000 and credited by 300,40: the last 700 reads 699,60.
    expect(getDisplayTotal({ ...last, total: -700, credited_ore_rounding: '0.4' }, co(true)))
      .toEqual({ displayed: -699.6, roundingDelta: 0.4, applies: true })
    expect(getAmountToPay({ ...last, credited_invoice_id: 'inv-0' }, co(true)).toPay).toBe(-700.07)
  })

  it('any other partial credit note, and one whose invoice printed no rounding, shows its exact total', () => {
    for (const credited_ore_rounding of [null, undefined, 0]) {
      expect(getDisplayTotal({ total: -299.93, currency: 'SEK', ore_rounding: false, credited_ore_rounding }, co(true)))
        .toEqual({ displayed: -299.93, roundingDelta: 0, applies: false })
    }
  })

  it('null per-invoice flag with company-off resolves to off (supplier-invoice convention)', () => {
    const r = getDisplayTotal({ total: 99.99, currency: 'SEK', ore_rounding: null }, co(false))
    expect(r.applies).toBe(false)
    expect(r.displayed).toBe(99.99)
  })
})

describe('getAmountToPay', () => {
  it('equals the rounded display total when there is no deduction', () => {
    const r = getAmountToPay(inv(1234.56), co(true))
    expect(r.toPay).toBe(1235)
    expect(r.deductionApplies).toBe(false)
    expect(r.rounding.applies).toBe(true)
    expect(r.rounding.roundingDelta).toBe(0.44)
  })

  it('applies no deduction to a credit note, linked or imported without a link', () => {
    expect(getAmountToPay({ ...inv(-1000), credited_invoice_id: 'inv-0', deduction_total: 300 }, co(true)).deductionApplies).toBe(false)
    expect(getAmountToPay({ ...inv(-1000), deduction_total: 300 }, co(true)).deductionApplies).toBe(false)
  })

  it('subtracts the ROT/RUT deduction from the ROUNDED total', () => {
    const r = getAmountToPay({ ...inv(1234.56), deduction_total: 500 }, co(true))
    expect(r.deductionApplies).toBe(true)
    expect(r.toPay).toBe(735)
  })

  it('subtracts the deduction from the raw total when rounding is off', () => {
    const r = getAmountToPay({ ...inv(1234.56), deduction_total: 500 }, co(false))
    expect(r.rounding.applies).toBe(false)
    expect(r.toPay).toBe(734.56)
  })

  it('keeps öre precision in the deduction subtraction', () => {
    // 1235 - 166.67 must not pick up float noise.
    const r = getAmountToPay({ ...inv(1234.56), deduction_total: 166.67 }, co(true))
    expect(r.toPay).toBe(1068.33)
  })

  it('ignores the deduction on credit notes (fakturamodellen does not apply)', () => {
    const r = getAmountToPay(
      { ...inv(-1234.56), deduction_total: 500, credited_invoice_id: 'inv-1' },
      co(true),
    )
    expect(r.deductionApplies).toBe(false)
    expect(r.toPay).toBe(-1235)
  })

  it('does not round non-SEK invoices but still applies the deduction', () => {
    const r = getAmountToPay({ ...inv(1234.56, 'EUR'), deduction_total: 100 }, co(true))
    expect(r.rounding.applies).toBe(false)
    expect(r.toPay).toBe(1134.56)
  })
})

describe('hasOreToRound', () => {
  it('a kronor total with öre, of an invoice or a credit note, and a numeric string', () => {
    expect(hasOreToRound({ currency: 'SEK', total: 999.75 })).toBe(true)
    expect(hasOreToRound({ currency: null, total: -999.75 })).toBe(true)
    expect(hasOreToRound({ currency: 'sek', total: '1000.40' })).toBe(true)
  })

  it('a credit note of whole kronor that takes the öre of its invoice back', () => {
    expect(hasOreToRound({ currency: 'SEK', total: -700, credited_ore_rounding: 0.4 })).toBe(true)
    expect(hasOreToRound({ currency: 'SEK', total: -700, credited_ore_rounding: null })).toBe(false)
  })

  it('not a whole-krona total, a foreign currency or a row without its total', () => {
    expect(hasOreToRound({ currency: 'SEK', total: 1000 })).toBe(false)
    expect(hasOreToRound({ currency: 'SEK', total: 1000.001 })).toBe(false)
    expect(hasOreToRound({ currency: 'EUR', total: 999.75 })).toBe(false)
    expect(hasOreToRound({ currency: 'SEK', total: null })).toBe(false)
    expect(hasOreToRound({ currency: 'SEK' })).toBe(false)
  })
})
