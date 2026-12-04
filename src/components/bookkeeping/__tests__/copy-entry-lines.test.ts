import { describe, it, expect } from 'vitest'
import { copyEntryLines } from '../copy-entry-lines'

const line = (over: Partial<Parameters<typeof copyEntryLines>[0][number]>) => ({
  account_number: '5410',
  debit_amount: 0,
  credit_amount: 0,
  line_description: null,
  sort_order: 0,
  ...over,
})

describe('copyEntryLines (Kopiera verifikat)', () => {
  it('carries each line\'s kostnadsställe and projekt into the copy', () => {
    const lines = copyEntryLines([
      line({ account_number: '5410', debit_amount: 800, sort_order: 0, dimensions: { '1': 'KS01', '6': 'P001' } }),
      line({ account_number: '2640', debit_amount: 200, sort_order: 1, dimensions: { '1': 'KS01' } }),
      line({ account_number: '1930', credit_amount: 1000, sort_order: 2 }),
    ])

    expect(lines.map((l) => l.dimensions)).toEqual([
      { '1': 'KS01', '6': 'P001' },
      { '1': 'KS01' },
      undefined,
    ])
  })

  it('gives the copy its own map, so editing it never touches the source', () => {
    const source = { '1': 'KS01' }
    const [copied] = copyEntryLines([line({ debit_amount: 100, dimensions: source })])

    expect(copied.dimensions).toEqual(source)
    expect(copied.dimensions).not.toBe(source)
  })

  it('leaves an empty map off the line', () => {
    const [copied] = copyEntryLines([line({ debit_amount: 100, dimensions: {} })])
    expect(copied).not.toHaveProperty('dimensions')
  })

  it('keeps the posted order, the amounts and the line text', () => {
    const lines = copyEntryLines([
      line({ account_number: '1930', credit_amount: 1000.5, sort_order: 1 }),
      line({ account_number: '5410', debit_amount: 1000.5, sort_order: 0, line_description: 'Licens' }),
    ])

    expect(lines).toEqual([
      { account_number: '5410', debit_amount: '1000.50', credit_amount: '', line_description: 'Licens' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000.50', line_description: '' },
    ])
  })
})
