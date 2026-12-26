import { describe, it, expect } from 'vitest'
import {
  inclVatReadout,
  parseInclVatPrice,
  syncInclVatEntry,
  unitPriceFromInclVat,
} from '@/lib/invoices/editor/price-incl-vat'

// The VAT inside a VAT-inclusive amount and the net beside it are the one
// gross split (lib/bookkeeping/gross-split.ts, splitGrossVat); the rates are
// ML 2023:200 9 kap. (.claude/skills/swedish-vat/SKILL.md, VAT rates).
describe('unitPriceFromInclVat', () => {
  it('takes the VAT out at the row rate, to the öre', () => {
    expect(unitPriceFromInclVat(125, 25)).toBe(100)
    expect(unitPriceFromInclVat(500, 25)).toBe(400)
    expect(unitPriceFromInclVat(112, 12)).toBe(100)
    expect(unitPriceFromInclVat(106, 6)).toBe(100)
    expect(unitPriceFromInclVat(99.99, 25)).toBe(79.99)
  })

  it('keeps the price on a 0 % row', () => {
    expect(unitPriceFromInclVat(1234.56, 0)).toBe(1234.56)
  })

  it('splits a 12 % half öre as the booking paths do: VAT first, the net what is left', () => {
    // 1,26 kr at 12 %: 0,135 kr of VAT, rounded up to 0,14 kr.
    expect(unitPriceFromInclVat(1.26, 12)).toBe(1.12)
  })

  it('mirrors a negative price, a discount row', () => {
    expect(unitPriceFromInclVat(-125, 25)).toBe(-100)
  })
})

describe('parseInclVatPrice', () => {
  it('reads a number and nothing else', () => {
    expect(parseInclVatPrice('125')).toBe(125)
    expect(parseInclVatPrice(' 99.5 ')).toBe(99.5)
    expect(parseInclVatPrice('99,50')).toBe(99.5)
    expect(parseInclVatPrice('1 250,50')).toBe(1250.5)
    expect(parseInclVatPrice('99.')).toBe(99)
    expect(parseInclVatPrice('')).toBeNull()
    expect(parseInclVatPrice('   ')).toBeNull()
    expect(parseInclVatPrice('abc')).toBeNull()
    expect(parseInclVatPrice('1,2,3')).toBeNull()
  })
})

describe('inclVatReadout', () => {
  it('gives the à-pris and the row including VAT', () => {
    expect(inclVatReadout({ priceInclVat: 500, quantity: 4, vatRatePercent: 25 })).toEqual({
      unitPriceExclVat: 400,
      lineTotalInclVat: 2000,
      typedLineTotal: 2000,
      roundedLineTotal: 2000,
      differs: false,
    })
  })

  it('says so when the à-pris to the öre moves the row off what was typed', () => {
    // 3 × 99,99: the à-pris 79,99 gives 239,97 + 59,99 VAT = 299,96.
    const readout = inclVatReadout({ priceInclVat: 99.99, quantity: 3, vatRatePercent: 25 })
    expect(readout.unitPriceExclVat).toBe(79.99)
    expect(readout.typedLineTotal).toBe(299.97)
    expect(readout.roundedLineTotal).toBe(299.96)
    expect(readout.lineTotalInclVat).toBe(299.96)
    expect(readout.differs).toBe(true)
  })

  it('catches a 12 % half öre on a single unit', () => {
    const readout = inclVatReadout({ priceInclVat: 1.26, quantity: 1, vatRatePercent: 12 })
    expect(readout.roundedLineTotal).toBe(1.25)
    expect(readout.differs).toBe(true)
  })

  it('never differs on a 0 % row', () => {
    const readout = inclVatReadout({ priceInclVat: 99.99, quantity: 3, vatRatePercent: 0 })
    expect(readout).toMatchObject({ unitPriceExclVat: 99.99, lineTotalInclVat: 299.97, differs: false })
  })

  it('charges the rabatt in the row total, and judges the rounding before it', () => {
    const readout = inclVatReadout({ priceInclVat: 1250, quantity: 2, vatRatePercent: 25, discountPercent: 10 })
    expect(readout.unitPriceExclVat).toBe(1000)
    // 2 000 less 10 % = 1 800, plus 450 VAT.
    expect(readout.lineTotalInclVat).toBe(2250)
    expect(readout.differs).toBe(false)
  })

  it('reads a quantity that is not a number as none', () => {
    expect(inclVatReadout({ priceInclVat: 125, quantity: Number.NaN, vatRatePercent: 25 })).toMatchObject({
      unitPriceExclVat: 100,
      lineTotalInclVat: 0,
      differs: false,
    })
  })
})

describe('syncInclVatEntry', () => {
  it('leaves a row that carries the typed price', () => {
    expect(syncInclVatEntry({ text: '125', rate: 25 }, { unitPrice: 100, vatRatePercent: 25 })).toBeNull()
  })

  it('leaves an empty field alone', () => {
    expect(syncInclVatEntry({ text: '', rate: 25 }, { unitPrice: 80, vatRatePercent: 12 })).toBeNull()
  })

  it('computes the à-pris again when the row rate moves', () => {
    expect(syncInclVatEntry({ text: '112', rate: 25 }, { unitPrice: 89.6, vatRatePercent: 12 })).toEqual({
      kind: 'set',
      unitPrice: 100,
      rate: 12,
    })
    expect(syncInclVatEntry({ text: '125', rate: 25 }, { unitPrice: 100, vatRatePercent: 0 })).toEqual({
      kind: 'set',
      unitPrice: 125,
      rate: 0,
    })
  })

  it('drops the typed price when an article brings its own price and another rate', () => {
    // 125 typed at 25 % (à-pris 100), then an article at 300 kr and 12 %.
    expect(syncInclVatEntry({ text: '125', rate: 25 }, { unitPrice: 300, vatRatePercent: 12 })).toEqual({ kind: 'drop' })
    // A row whose à-pris was emptied has no price to compute either.
    expect(syncInclVatEntry({ text: '125', rate: 25 }, { unitPrice: Number.NaN, vatRatePercent: 12 })).toEqual({ kind: 'drop' })
  })

  it('drops the typed price once the à-pris is changed some other way', () => {
    expect(syncInclVatEntry({ text: '125', rate: 25 }, { unitPrice: 90, vatRatePercent: 25 })).toEqual({ kind: 'drop' })
  })
})
