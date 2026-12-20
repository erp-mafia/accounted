import { describe, expect, it } from 'vitest'
import { domesticAccountPayeeName } from '../nordea-payee-name'

describe('domesticAccountPayeeName', () => {
  it('cuts a name at 35 characters for an account at Nordea, and never ends in a space', () => {
    expect(domesticAccountPayeeName('a'.repeat(37), 'NDEASESS')).toBe('a'.repeat(35))
    expect(domesticAccountPayeeName(`${'a'.repeat(34)} bcd`, 'NDEASESS')).toBe('a'.repeat(34))
  })

  it('leaves a name of 35 characters or fewer exactly as it is', () => {
    expect(domesticAccountPayeeName('a'.repeat(35), 'NDEASESS')).toBe('a'.repeat(35))
    expect(domesticAccountPayeeName('Åsa Öberg', 'NDEASESS')).toBe('Åsa Öberg')
  })

  it('counts a letter the bank gets as two letters as two, and an accent not at all', () => {
    // 34 letters and an æ are 36 at the bank.
    expect(domesticAccountPayeeName(`${'a'.repeat(34)}æ`, 'NDEASESS')).toBe('a'.repeat(34))
    expect(domesticAccountPayeeName(`${'a'.repeat(34)}ǽ`, 'NDEASESS')).toBe('a'.repeat(34))
    // Written with a combining mark, é is still one letter.
    const decomposed = 'é'.normalize('NFD').repeat(35)
    expect(domesticAccountPayeeName(decomposed, 'NDEASESS')).toBe(decomposed)
  })

  it('leaves the name alone for every other bank, and when the bank is not known', () => {
    const long = 'a'.repeat(50)
    expect(domesticAccountPayeeName(long, 'ESSESESS')).toBe(long)
    expect(domesticAccountPayeeName(long, null)).toBe(long)
  })
})
