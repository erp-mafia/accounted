import { describe, expect, it } from 'vitest'
import { ink3FieldsAwaitingInput } from '../presentation'
import type { Ink3Field } from '../types'

const field = (overrides: Partial<Ink3Field>): Ink3Field => ({
  code: '7011',
  blankett: 'INK3S',
  ruta: '1.1',
  label: 'Överskott',
  column: null,
  sign: null,
  datatyp: 'Numeriskt_B',
  value: null,
  computed: null,
  source: 'books',
  overridable: true,
  needsInput: false,
  needsInputReason: null,
  accounts: [],
  ...overrides,
})

describe('ink3FieldsAwaitingInput', () => {
  it('is the rutor that wait for an amount, in a bilaga the förening files', () => {
    const waiting = field({ code: '7011', needsInput: true })
    const notFiled = field({ code: '7210', blankett: 'INK3R', needsInput: true })
    const given = field({ code: '7012' })
    expect(ink3FieldsAwaitingInput([waiting, notFiled, given], ['INK3S'])).toEqual([waiting])
    expect(ink3FieldsAwaitingInput([waiting, notFiled, given], ['INK3R', 'INK3S'])).toEqual([waiting, notFiled])
  })
})
