import { describe, it, expect } from 'vitest'
import { CSV_DATA_ENTITIES, OPENING_BALANCE_YEAR_PARAM, openingBalancesHref, parseCsvDataEntity, registerImportHref } from '../register-import-link'

describe('register import deep link', () => {
  it('opens the CSV/Excel wizard on the register it was built for', () => {
    expect(registerImportHref('customers')).toBe('/import?mode=csv_data&entity=customers')
    expect(registerImportHref('suppliers')).toBe('/import?mode=csv_data&entity=suppliers')
    expect(registerImportHref('articles')).toBe('/import?mode=csv_data&entity=articles')
  })

  it('round-trips: the import page reads back what a list page built', () => {
    for (const entity of ['customers', 'suppliers', 'articles'] as const) {
      const params = new URL(registerImportHref(entity), 'https://example.test').searchParams
      expect(params.get('mode')).toBe('csv_data')
      expect(parseCsvDataEntity(params.get('entity'))).toBe(entity)
    }
  })

  it('opens the opening balances on a year of the caller\'s', () => {
    const params = new URL(openingBalancesHref('2026-07-01'), 'https://example.test').searchParams
    expect([params.get('mode'), parseCsvDataEntity(params.get('entity')), params.get(OPENING_BALANCE_YEAR_PARAM)])
      .toEqual(['csv_data', 'opening_balance', '2026-07-01'])
    // No year known: the guide picks one.
    expect(openingBalancesHref(null)).toBe('/import?mode=csv_data&entity=opening_balance')
  })

  it('accepts every wizard tab, including opening balances', () => {
    for (const entity of CSV_DATA_ENTITIES) {
      expect(parseCsvDataEntity(entity)).toBe(entity)
    }
  })

  it('returns null for a missing or unknown value', () => {
    expect(parseCsvDataEntity(null)).toBeNull()
    expect(parseCsvDataEntity(undefined)).toBeNull()
    expect(parseCsvDataEntity('')).toBeNull()
    expect(parseCsvDataEntity('invoices')).toBeNull()
    expect(parseCsvDataEntity('Customers')).toBeNull()
  })
})
