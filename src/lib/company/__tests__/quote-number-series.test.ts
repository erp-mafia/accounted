/**
 * The offert series for the settings check of a new next_quote_number: the
 * numbers already given decide where it stands, read by value like the
 * uniqueness trigger reads them.
 */
import { describe, it, expect } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { formatQuoteNumber, quoteSeriesNumberOf } from '../quote-number-format'
import { quoteSeriesBehindMessages, readHighestQuoteNumber } from '../quote-number-series'

describe('quoteSeriesNumberOf', () => {
  it('reads OF- numbers by value', () => {
    expect(quoteSeriesNumberOf('OF-001')).toBe(1)
    expect(quoteSeriesNumberOf('OF-7')).toBe(7)
    expect(quoteSeriesNumberOf('OF-1234')).toBe(1234)
  })

  it('leaves numbers outside the OF- series alone', () => {
    expect(quoteSeriesNumberOf('F-001')).toBeNull()
    expect(quoteSeriesNumberOf('OF-12A')).toBeNull()
    expect(quoteSeriesNumberOf('OF-')).toBeNull()
    expect(quoteSeriesNumberOf('OF-000')).toBeNull()
    expect(quoteSeriesNumberOf('')).toBeNull()
    expect(quoteSeriesNumberOf(null)).toBeNull()
  })

  it('reads back what formatQuoteNumber prints', () => {
    expect(quoteSeriesNumberOf(formatQuoteNumber(13))).toBe(13)
    expect(formatQuoteNumber(13)).toBe('OF-013')
  })
})

describe('readHighestQuoteNumber', () => {
  it('answers the highest value among the company OF- numbers', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'a', invoice_number: 'OF-009' },
        { id: 'b', invoice_number: 'OF-12' },
        { id: 'c', invoice_number: 'OF-010' },
        { id: 'd', invoice_number: 'OF-99X' },
      ],
    })

    await expect(readHighestQuoteNumber(supabase as never, 'company-1')).resolves.toBe(12)
    expect(findCall('invoices', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('invoices', 'like')).toEqual(['invoice_number', 'OF-%'])
  })

  it('answers null when the series has no number yet', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })

    await expect(readHighestQuoteNumber(supabase as never, 'company-1')).resolves.toBeNull()
  })

  it('throws when the read fails, so the settings check fails closed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '57014', message: 'statement timeout' } })

    await expect(readHighestQuoteNumber(supabase as never, 'company-1')).rejects.toThrow()
  })
})

describe('quoteSeriesBehindMessages', () => {
  it('names the highest number and the next one to set, in both languages', () => {
    const messages = quoteSeriesBehindMessages({ highest_number: 12, first_allowed: 13 })
    expect(messages.sv).toContain('upp till OF-012')
    expect(messages.sv).toContain('Nästa offertnummer på 13 eller högre')
    expect(messages.en).toContain('next_quote_number to 13 or higher')
  })
})
