/**
 * Where a company's own invoice series stands (migration 20261012161600): the
 * invoices decide, and a series already past the counter is a refusal that
 * names the number the company sets, never a guess.
 */
import { describe, it, expect, vi } from 'vitest'
import {
  formatSeriesNumber,
  invoiceSeriesBehindMessages,
  readInvoiceSeries,
  seriesNumberOf,
} from '../invoice-number-series'

describe('seriesNumberOf', () => {
  it('reads bare digits and digits after the company prefix', () => {
    expect(seriesNumberOf('70', null)).toBe(70)
    expect(seriesNumberOf('0070', '')).toBe(70)
    expect(seriesNumberOf('F-0123', 'F-')).toBe(123)
  })

  it('under a prefixed series counts only prefixed numbers', () => {
    // generate_invoice_number writes the prefix: bare digits are another series.
    expect(seriesNumberOf('123', 'F-')).toBeNull()
    expect(seriesNumberOf('535883', 'A')).toBeNull()
    expect(seriesNumberOf('A535', 'A')).toBe(535)
  })

  it('leaves numbers outside the series alone', () => {
    expect(seriesNumberOf('KR-1042', '')).toBeNull()
    expect(seriesNumberOf('2025-001', null)).toBeNull()
    expect(seriesNumberOf('PF-004', 'F-')).toBeNull()
    expect(seriesNumberOf('F-12A', 'F-')).toBeNull()
    expect(seriesNumberOf('', null)).toBeNull()
    expect(seriesNumberOf(null, null)).toBeNull()
    expect(seriesNumberOf('0', null)).toBeNull()
    // Past what the integer counter can hold.
    expect(seriesNumberOf('99999999999', null)).toBeNull()
  })
})

describe('formatSeriesNumber', () => {
  it('prints a value the way generate_invoice_number does', () => {
    expect(formatSeriesNumber('', 7)).toBe('007')
    expect(formatSeriesNumber('F-', 668)).toBe('F-668')
    expect(formatSeriesNumber('PF-', 1)).toBe('PF-001')
    expect(formatSeriesNumber('', 114647)).toBe('114647')
  })

  it("pads to the series' width: none for a series written without zeros, more for a wider one", () => {
    expect(formatSeriesNumber('', 25, 2)).toBe('25')
    expect(formatSeriesNumber('', 9, 1)).toBe('9')
    expect(formatSeriesNumber('F-', 25, 4)).toBe('F-0025')
    expect(formatSeriesNumber('', 1000, 3)).toBe('1000')
  })
})

describe('invoiceSeriesBehindMessages', () => {
  it('names the highest number and the next one to set, in both languages', () => {
    const messages = invoiceSeriesBehindMessages({ prefix: '', highest_number: 668, first_allowed: 669 })
    expect(messages.sv).toContain('upp till 668')
    expect(messages.sv).toContain('Nästa fakturanummer på 669 eller högre')
    expect(messages.sv).toContain('Inställningar > Fakturor')
    expect(messages.en).toContain('next_invoice_number to 669 or higher')
  })

  it('prints the highest number with the series prefix', () => {
    const messages = invoiceSeriesBehindMessages({ prefix: 'F-', highest_number: 42, first_allowed: 43 })
    expect(messages.sv).toContain('upp till F-042')
  })

  it('prints the highest number the way its series writes it', () => {
    const messages = invoiceSeriesBehindMessages({ prefix: '', highest_number: 24, first_allowed: 25, width: 2 })
    expect(messages.sv).toContain('upp till 24 i nummerserien')
    expect(messages.en).toContain('numbers up to 24.')
  })
})

describe('readInvoiceSeries', () => {
  it('asks invoice_number_series_status for the stored setting by default', async () => {
    const state = {
      prefix: '',
      next_invoice_number: 667,
      next_number: '669',
      highest_number: 668,
      behind: false,
      first_allowed: 669,
    }
    const rpc = vi.fn().mockResolvedValue({ data: state, error: null })

    await expect(readInvoiceSeries({ rpc } as never, 'company-1')).resolves.toEqual(state)
    expect(rpc).toHaveBeenCalledWith('invoice_number_series_status', {
      p_company_id: 'company-1',
      p_document_type: 'invoice',
      p_prefix: null,
      p_next_number: null,
    })
  })

  it('passes a proposed prefix and next number through for the settings check', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null })

    await expect(readInvoiceSeries({ rpc } as never, 'company-1', { prefix: '', nextNumber: 669 })).resolves.toBeNull()
    expect(rpc).toHaveBeenCalledWith('invoice_number_series_status', {
      p_company_id: 'company-1',
      p_document_type: 'invoice',
      p_prefix: '',
      p_next_number: 669,
    })
  })

  it('throws the database error so a check fails closed', async () => {
    const error = { code: '42501', message: 'unauthorized' }
    const rpc = vi.fn().mockResolvedValue({ data: null, error })

    await expect(readInvoiceSeries({ rpc } as never, 'company-1')).rejects.toBe(error)
  })
})
