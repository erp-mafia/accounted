import { describe, it, expect } from 'vitest'
import { swedishToday, formatCurrency, formatFileSize, withTimeout } from '../utils'

describe('formatFileSize', () => {
  it.each([
    [0, '0\u00a0B'],
    [512, '512\u00a0B'],
    [1024, '1\u00a0kB'],
    [1536, '1,5\u00a0kB'],
    [12_400, '12,1\u00a0kB'],
    [5 * 1024 * 1024, '5\u00a0MB'],
    [2.25 * 1024 ** 3, '2,3\u00a0GB'],
    [3 * 1024 ** 4, '3\u00a0072\u00a0GB'],
  ])('shows %d bytes as %s', (bytes, shown) => {
    expect(formatFileSize(bytes)).toBe(shown)
  })

  it('writes English decimals and grouping in the English UI', () => {
    expect(formatFileSize(1536, 'en')).toBe('1.5\u00a0kB')
    expect(formatFileSize(3 * 1024 ** 4, 'en')).toBe('3,072\u00a0GB')
  })
})

describe('swedishToday', () => {
  it('formats the date as ISO yyyy-MM-dd with a Swedish weekday', () => {
    // 2026-01-01 is a Thursday → "torsdag". Noon UTC keeps us clear of any
    // midnight boundary so the assertion is timezone-stable.
    expect(swedishToday(new Date('2026-01-01T12:00:00Z'))).toBe('2026-01-01 (torsdag)')
  })

  it('reports the date in Europe/Stockholm, not UTC', () => {
    // 23:30 UTC on 2026-05-26 is already 01:30 on 2026-05-27 in Stockholm
    // (CEST, UTC+2). A naive UTC date would read the day before: the off-by-one
    // we explicitly format around for users near midnight.
    expect(swedishToday(new Date('2026-05-26T23:30:00Z'))).toBe('2026-05-27 (onsdag)')
  })

  it('omits clock time so the cached prompt prefix stays stable across a day', () => {
    const morning = swedishToday(new Date('2026-05-27T06:00:00Z'))
    const evening = swedishToday(new Date('2026-05-27T18:00:00Z'))
    expect(morning).toBe(evening)
    expect(morning).not.toMatch(/\d{2}:\d{2}/)
  })
})

describe('formatCurrency', () => {
  it('falls back to SEK for a NULL currency instead of throwing', () => {
    // transactions.currency is nullable and NULL is legacy for the 'SEK'
    // column default (migration 20260726100000), but the Transaction type
    // declares it required. Intl throws RangeError on `currency: null`, and
    // one such row used to blank the whole transactions list.
    expect(() => formatCurrency(1234.5, null)).not.toThrow()
    expect(formatCurrency(1234.5, null)).toBe(formatCurrency(1234.5, 'SEK'))
  })

  it('falls back to SEK for undefined and for an empty string', () => {
    expect(formatCurrency(10, undefined)).toBe(formatCurrency(10, 'SEK'))
    expect(formatCurrency(10, '')).toBe(formatCurrency(10, 'SEK'))
    expect(formatCurrency(10)).toBe(formatCurrency(10, 'SEK'))
  })

  it('still honours a real currency code', () => {
    expect(formatCurrency(10, 'EUR')).toContain('€')
  })

  // Intl separates groups and the symbol with U+00A0 and prints a minus as U+2212.
  const nbsp = (s: string) => s.replace(/ /g, ' ').replace(/^-/, '−')

  it('shows öre as two digits, never one: 174.5 is 174,50 kr', () => {
    expect(formatCurrency(174.5)).toBe(nbsp('174,50 kr'))
    expect(formatCurrency(1234.5)).toBe(nbsp('1 234,50 kr'))
    expect(formatCurrency(0.5)).toBe(nbsp('0,50 kr'))
    expect(formatCurrency(-174.5)).toBe(nbsp('-174,50 kr'))
    expect(formatCurrency(174.5, 'EUR')).toBe(nbsp('174,50 €'))
  })

  it('leaves whole amounts without decimals, also after rounding to öre', () => {
    expect(formatCurrency(1000)).toBe(nbsp('1 000 kr'))
    expect(formatCurrency(1000.004)).toBe(nbsp('1 000 kr'))
    expect(formatCurrency(1000, 'EUR')).toBe(nbsp('1 000 €'))
  })

  it('gives a caller that passes minimumFractionDigits exactly that', () => {
    expect(formatCurrency(1000, 'SEK', { minimumFractionDigits: 2 })).toBe(nbsp('1 000,00 kr'))
    expect(formatCurrency(174.5, 'SEK', { minimumFractionDigits: 0 })).toBe(nbsp('174,5 kr'))
  })

  it('lets a maximum below two pull the minimum down instead of throwing', () => {
    expect(formatCurrency(174.5, 'SEK', { maximumFractionDigits: 0 })).toBe(nbsp('175 kr'))
    expect(formatCurrency(174.25, 'SEK', { maximumFractionDigits: 1 })).toBe(nbsp('174,3 kr'))
  })

  it('degrades to the number plus the raw value for an invalid code instead of throwing', () => {
    // A webshop plugin wrote the HTML-encoded "kr" symbol into an order's
    // currency; Intl throws RangeError on it and took the Orders page down.
    expect(() => formatCurrency(1250, '&#107;&#114;')).not.toThrow()
    expect(formatCurrency(1250, '&#107;&#114;')).toBe(
      `${new Intl.NumberFormat('sv-SE').format(1250)} &#107;&#114;`,
    )
    expect(formatCurrency(10.5, 'KR', { minimumFractionDigits: 2 })).toBe(
      `${new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2 }).format(10.5)} KR`,
    )
  })
})

describe('withTimeout', () => {
  it('resolves with the promise value when it settles in time', async () => {
    const result = await withTimeout(Promise.resolve('ok'), 1000)
    expect(result).toBe('ok')
  })

  it('rejects when the promise exceeds the deadline', async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200))
    await expect(withTimeout(slow, 50)).rejects.toThrow('Timeout after 50ms')
  })

  it('rejects when the promise itself rejects', async () => {
    const failing = Promise.reject(new Error('boom'))
    await expect(withTimeout(failing, 1000)).rejects.toThrow('boom')
  })
})
