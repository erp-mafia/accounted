import { describe, expect, it } from 'vitest'
import { suggestCategory } from '../expense-warnings'

describe('suggestCategory: a hotel is travel, a "hotell" nobody sleeps at is not', () => {
  it.each(['SCANDIC HOTEL KRONAN', 'STADSHOTELLET', 'CLARIONHOTEL', 'HOTELL SKEPPET 12', 'KURHOTELLET'])('%s is travel', (text) => {
    expect(suggestCategory(text)).toBe('expense_travel')
  })

  it.each([
    ['WEBBHOTELL NORR AB', 'expense_software'],
    ['WEBHOTEL.EXAMPLE', 'expense_software'],
    ['KONTORSHOTELL VASASTAN AB', 'expense_office'],
    ['DÄCKHOTELL SÖDER', null],
  ])('%s is %s', (text, category) => {
    expect(suggestCategory(text)).toBe(category)
  })

  it('still reads the trip beside it', () => {
    expect(suggestCategory('KONTORSHOTELL OCH TAXI')).toBe('expense_travel')
  })
})
