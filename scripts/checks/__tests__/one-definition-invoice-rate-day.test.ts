import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/invoice-rate-day.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('invoice-rate-day', () => {
  it.each([
    'const rateDate = input.delivery_date || input.invoice_date',
    'const rateData = await fetchExchangeRate(currency, new Date(input.delivery_date ?? invoiceDate), supabase)',
    "return `${request.currency}|${request.delivery_date || request.invoice_date || ''}`",
    'const day = deliveryDate ?? invoice.invoice_date',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const rateDate = invoiceRateDay(invoice)',
    'delivery_date: input.delivery_date ?? null,',
    // The day of a supplier invoice's booking, not a rate of ours.
    'if (!invoice.delivery_date || !acquisition) return invoice.invoice_date',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
