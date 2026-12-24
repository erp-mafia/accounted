import { describe, expect, it } from 'vitest'
import { cleanProviderPayload } from '../provider-text'

describe('cleanProviderPayload', () => {
  it('cleans strings at any depth and leaves other values alone', () => {
    const input = {
      invoiceNumber: 'INV\u0000-1',
      totalAmount: 105.12,
      paid: false,
      journalEntryRef: null,
      lineItems: [{ description: 'Abonnemang\u0000', quantity: 1 }],
      tags: ['a\u0002', 7],
    }

    expect(cleanProviderPayload(input)).toEqual({
      invoiceNumber: 'INV-1',
      totalAmount: 105.12,
      paid: false,
      journalEntryRef: null,
      lineItems: [{ description: 'Abonnemang', quantity: 1 }],
      tags: ['a', 7],
    })
  })

  it('does not mutate the parsed body it was given', () => {
    const input = { invoiceNumber: 'X\u0000' }
    cleanProviderPayload(input)
    expect(input.invoiceNumber).toBe('X\u0000')
  })

  it('passes scalars and undefined straight through', () => {
    expect(cleanProviderPayload(42)).toBe(42)
    expect(cleanProviderPayload(undefined)).toBeUndefined()
    expect(cleanProviderPayload('\u0000')).toBe('')
  })
})
