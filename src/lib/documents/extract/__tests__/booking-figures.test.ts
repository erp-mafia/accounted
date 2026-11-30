import { describe, expect, it } from 'vitest'
import type { Box, ExtractedField, Payload } from '../fields'
import type { InboxDocumentKind } from '@/lib/documents/inbox-kind'
import type { DocumentReading, ReadingField } from '@/lib/documents/reading/types'
import { checkFigures, figureField, figureForAccount, figureRegion, isBookingFigure, readingFigures, underlagFigures } from '../booking-figures'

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

function reading(fields: DocumentReading['fields']): DocumentReading {
  return { document_id: 'doc-1', inbox_item_id: null, fields, door: { intake_source: null, sender: null, received_at: null }, notes: [] }
}

function read<T>(value: T): ReadingField<T> {
  return { value, source: 'vision', evidence: 'trolig' }
}
const kind = (value: InboxDocumentKind) => read(value)

describe('readingFigures', () => {
  it('reads the amount due, the VAT of the breakdown, the date and the currency', () => {
    const figures = readingFigures(
      reading({
        document_type: kind('receipt'),
        amount_due_for_payment: read(1250),
        vat_breakdown: read([
          { vat_category_rate: 25, vat_category_taxable_amount: 800, vat_category_tax_amount: 200 },
          { vat_category_rate: 12, vat_category_taxable_amount: 446.43, vat_category_tax_amount: 53.57 },
        ]),
        invoice_issue_date: read('2026-03-02'),
        invoice_currency_code: read('sek'),
      }),
    )
    expect(figures).toEqual({
      total: 1250,
      vat: 253.57,
      date: '2026-03-02',
      currency: 'SEK',
      paymentWindow: { start: '2026-02-25', end: '2026-03-12' },
    })
  })

  it('gives an invoice the days from its date to its due date, with their margins', () => {
    const figures = readingFigures(
      reading({
        document_type: kind('supplier_invoice'),
        amount_due_for_payment: read(5000),
        invoice_issue_date: read('2026-03-02'),
        payment_due_date: read('2026-04-01'),
      }),
    )
    expect(figures.paymentWindow).toEqual({ start: '2026-02-25', end: '2026-04-06' })
  })

  it('has no window without a date, or for a document that is not paid from the bank', () => {
    expect(readingFigures(reading({ document_type: kind('receipt'), amount_due_for_payment: read(99) })).paymentWindow).toBeNull()
    expect(
      readingFigures(reading({ document_type: kind('other'), amount_due_for_payment: read(99), invoice_issue_date: read('2026-03-02') })).paymentWindow,
    ).toBeNull()
  })

  it('has no VAT for an empty breakdown, and nothing for an unread document', () => {
    expect(readingFigures(reading({ vat_breakdown: read([]) })).vat).toBeNull()
    expect(readingFigures(reading({}))).toEqual({ total: null, vat: null, date: null, currency: null, paymentWindow: null })
  })
})

describe('checkFigures', () => {
  const record = { total: 1300, vat: 260, date: '2026-03-01', currency: 'SEK' }

  it('takes the reading where the two disagree', () => {
    const fromReading = { total: 1250, vat: 250, date: '2026-03-02', currency: 'SEK', paymentWindow: { start: '2026-02-25', end: '2026-03-12' } }
    expect(checkFigures(fromReading, record)).toEqual(fromReading)
  })

  it('fills what the reading lacks from the record, never its window', () => {
    expect(checkFigures({ total: 1250, vat: null, date: null, currency: null, paymentWindow: null }, record)).toEqual({
      total: 1250,
      vat: 260,
      date: '2026-03-01',
      currency: 'SEK',
      paymentWindow: null,
    })
  })

  it('is the record alone while the reading is not there', () => {
    expect(checkFigures(null, record)).toBe(record)
  })
})
