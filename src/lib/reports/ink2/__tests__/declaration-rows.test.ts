import { describe, expect, it } from 'vitest'
import type { Ink2ConfirmedFigure } from '../confirmed-figures'
import { ink2OtherRows, ink2ResultRows } from '../types'

describe('ink2ResultRows (INK2 1.1 and 1.2)', () => {
  it('carries both 1.1 and 1.2 in a year with a koncernbidragsspärr', () => {
    expect(ink2ResultRows({ '7104': 150_000, '7114': 950_000 }).map((r) => [r.field, r.amount])).toEqual([
      ['7104', 150_000],
      ['7114', 950_000],
    ])
  })

  it('shows one of them otherwise, and 1.2 at zero for a zero result', () => {
    expect(ink2ResultRows({ '7104': 406_000, '7114': 0 }).map((r) => r.field)).toEqual(['7104'])
    expect(ink2ResultRows({ '7104': 0, '7114': 0 })).toEqual([{ field: '7114', code: '1.2', label: 'Underskott av näringsverksamhet', amount: 0 }])
  })
})

describe('ink2OtherRows (beside the tax computation)', () => {
  const figure = (overrides: Partial<Ink2ConfirmedFigure>): Ink2ConfirmedFigure => ({
    code: '8022',
    blankett: 'INK2S',
    ruta: '4.21',
    label: 'Pensionskostnader',
    guidance: '',
    proposal: 12_000,
    accounts: [],
    assets: [],
    withoutPlan: [],
    confirmed: null,
    ...overrides,
  })

  it('lists 1.4 and 1.5 with an amount, then the confirmed figures the file carries', () => {
    const rows = ink2OtherRows({
      ink2: { '7132': 80_000, '7133': 0 },
      confirmedFigures: [
        figure({ confirmed: 12_000 }),
        figure({ code: '8020', ruta: '4.17', label: 'Värdeminskning', confirmed: 0 }),
        figure({ code: '1581', blankett: 'INK2', ruta: '1.16', label: 'Gåva', confirmed: null }),
      ],
    })
    expect(rows.map((row) => [row.code, row.amount])).toEqual([
      ['1.4', 80_000],
      ['4.21', 12_000],
    ])
  })
})
