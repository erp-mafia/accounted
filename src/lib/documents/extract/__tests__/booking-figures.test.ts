import { describe, expect, it } from 'vitest'
import type { Box, ExtractedField, Payload } from '../fields'
import { figureField, figureForAccount, figureRegion, isBookingFigure, underlagFigures } from '../booking-figures'

function field(normalized: string | number | null, at: { page?: number | null; bbox?: Box | null } = {}): ExtractedField {
  return {
    value: normalized,
    normalized,
    page: at.page ?? null,
    quote: null,
    bbox: at.bbox ?? null,
    confidence: 1,
    method: 'consensus',
    readings: [],
  }
}

const BOX: Box = { x0: 400, y0: 700, x1: 480, y1: 712 }

const receipt: Payload = {
  merchant_name: field('Kaffebaren'),
  receipt_date: field('2026-11-02', { page: 1, bbox: { x0: 40, y0: 60, x1: 110, y1: 72 } }),
  total_amount: field(1250, { page: 1, bbox: BOX }),
  vat_amount: field(250, { page: 1, bbox: null }),
  currency: field('sek'),
}

describe('figureForAccount', () => {
  it('reads a VAT account as the VAT', () => {
    expect(figureForAccount('2640')).toBe('vat')
    expect(figureForAccount('2611')).toBe('vat')
  })

  it('reads a settlement account as the total', () => {
    expect(figureForAccount('1930')).toBe('total')
    expect(figureForAccount('2440')).toBe('total')
    expect(figureForAccount('1510')).toBe('total')
  })

  it('has no figure for a cost line, the VAT settlement or nothing', () => {
    expect(figureForAccount('5410')).toBeNull()
    expect(figureForAccount('2650')).toBeNull()
    expect(figureForAccount('')).toBeNull()
    expect(figureForAccount(null)).toBeNull()
  })
})

describe('isBookingFigure', () => {
  it('accepts the three figures only', () => {
    expect(isBookingFigure('total')).toBe(true)
    expect(isBookingFigure('date')).toBe(true)
    expect(isBookingFigure('net')).toBe(false)
    expect(isBookingFigure(null)).toBe(false)
  })
})

describe('figureField', () => {
  it('reads the date under the name the schema uses', () => {
    const invoice: Payload = { invoice_date: field('2026-10-30') }
    expect(figureField(invoice, 'date')?.normalized).toBe('2026-10-30')
    expect(figureField(receipt, 'date')?.normalized).toBe('2026-11-02')
  })

  it('skips a field without a value', () => {
    expect(figureField({ total_amount: field(null) }, 'total')).toBeNull()
    expect(figureField(null, 'total')).toBeNull()
  })
})

describe('figureRegion', () => {
  it('names the page and region a figure was read at', () => {
    expect(figureRegion(receipt, 'total')).toEqual({ page: 1, box: BOX })
  })

  it('has none without a figure, a position or a record', () => {
    expect(figureRegion(receipt, null)).toBeNull()
    expect(figureRegion(receipt, 'vat')).toBeNull()
    expect(figureRegion({ total_amount: field(1250, { page: null, bbox: BOX }) }, 'total')).toBeNull()
    expect(figureRegion(undefined, 'total')).toBeNull()
  })
})

describe('underlagFigures', () => {
  it('reads the total, VAT, date and currency', () => {
    expect(underlagFigures(receipt)).toEqual({ total: 1250, vat: 250, date: '2026-11-02', currency: 'SEK' })
  })

  it('leaves out what the record does not hold', () => {
    expect(underlagFigures({ total_amount: field(99) })).toEqual({ total: 99, vat: null, date: null, currency: null })
    expect(underlagFigures(null)).toEqual({ total: null, vat: null, date: null, currency: null })
  })

  it('ignores values of the wrong kind', () => {
    expect(underlagFigures({ total_amount: field('1250'), receipt_date: field('2 nov') })).toEqual({
      total: null,
      vat: null,
      date: null,
      currency: null,
    })
  })
})
