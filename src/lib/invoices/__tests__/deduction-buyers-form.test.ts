import { describe, expect, it } from 'vitest'
import { DeductionBuyersSchema } from '@/lib/api/schemas'
import { DEDUCTION_BUYER_ERRORS } from '../deduction-buyers'
import {
  EMPTY_BUYER_ROW,
  buyerFormRows,
  buyerFormState,
  buyersPayload,
  isSharing,
  removeBuyer,
  startSharing,
  type BuyerFormRow,
} from '../deduction-buyers-form'

const A = '19900101-2385'
const B = '199604102393'
const rot = [{ deduction_type: 'rot', work_type: 'BYGG', line_total: 10000, vat_amount: 2500, deduction_amount: 3750 }]
const row = (overrides: Partial<BuyerFormRow> = {}): BuyerFormRow => ({ ...EMPTY_BUYER_ROW, ...overrides })
const both = [row({ name: 'Kim', personnummer: A }), row({ name: 'Alex', personnummer: B })]
const options = { customer: { name: 'Kim', hasNumber: false }, kronor: true }

describe('rows from a stored list', () => {
  const stored = [
    { id: 'b1', name: 'Kim', share_bp: 3333 },
    { id: 'b2', name: 'Alex', share_bp: 6667 },
  ]

  it('shows shares as typed in Swedish and never a number', () => {
    expect(buyerFormRows(stored)).toEqual([
      { id: 'b1', name: 'Kim', personnummer: '', share: '33,33' },
      { id: 'b2', name: 'Alex', personnummer: '', share: '66,67' },
    ])
    expect(buyerFormRows(null)).toEqual([])
  })

  it('drops the ids on a copy, whose stored numbers are not its own', () => {
    expect(buyerFormRows(stored, { copy: true }).every((buyer) => !('id' in buyer))).toBe(true)
  })
})

describe('starting and stopping to share', () => {
  it('makes what is filled in the first buyer, and one left gives the number back', () => {
    const rows = startSharing([], { name: 'Kim', personnummer: A })
    expect(rows).toEqual([row({ name: 'Kim', personnummer: A }), row()])
    expect(isSharing(rows)).toBe(true)
    expect(removeBuyer(rows, 1)).toEqual({ rows: [row({ name: 'Kim' })], personnummer: A })
    expect(removeBuyer([...both, row()], 2)).toEqual({ rows: both, personnummer: null })
  })
})

describe('buyerFormState', () => {
  it("states each buyer's kronor", () => {
    expect(buyerFormState(both, rot, options)).toEqual({ complete: true, problem: null, amounts: [1875, 1875], capWarnings: [] })
    const uneven = [{ ...both[0], share: '60' }, { ...both[1], share: '40,0' }]
    expect(buyerFormState(uneven, rot, options).amounts).toEqual([2250, 1500])
  })

  it('is incomplete, not wrong, while fields are empty', () => {
    const state = buyerFormState([both[0], row()], rot, options)
    expect(state).toMatchObject({ complete: false, problem: null, amounts: [1875, 1875] })
    const saved = [row({ name: 'Kim' }), row({ id: 'b2', name: 'Alex' })]
    expect(buyerFormState(saved, rot, { ...options, customer: { name: 'Kim', hasNumber: true } }).complete).toBe(true)
    expect(buyerFormState(saved, rot, options).complete).toBe(false)
  })

  it("asks for the number of a first buyer who is not the customer, whose card has the customer's", () => {
    const rows = [row({ name: 'Anna' }), both[1]]
    expect(buyerFormState(rows, rot, { ...options, customer: { name: 'Carl', hasNumber: true } }).complete).toBe(false)
  })

  it('reads a share with its percent sign', () => {
    const rows = [{ ...both[0], share: '60 %' }, { ...both[1], share: '40%' }]
    expect(buyerFormState(rows, rot, options)).toMatchObject({ problem: null, amounts: [2250, 1500] })
    expect(buyersPayload(rows, '')?.map((buyer) => buyer.share_percent)).toEqual([60, 40])
  })

  it.each([
    ['shares on one only', [{ ...both[0], share: '50' }, both[1]], DEDUCTION_BUYER_ERRORS.sharesPartial],
    ['a share that is no number', [{ ...both[0], share: '5o' }, { ...both[1], share: '50' }], DEDUCTION_BUYER_ERRORS.shareInvalid],
    ['shares with three decimals', [{ ...both[0], share: '33,333' }, { ...both[1], share: '66,667' }], DEDUCTION_BUYER_ERRORS.shareInvalid],
    ['shares that are not 100', [{ ...both[0], share: '70' }, { ...both[1], share: '40' }], DEDUCTION_BUYER_ERRORS.sharesSum],
    ['a share of 0', [{ ...both[0], share: '0' }, { ...both[1], share: '100' }], DEDUCTION_BUYER_ERRORS.shareInvalid],
    ['the same number twice', [both[0], { ...both[1], personnummer: '9001012385' }], DEDUCTION_BUYER_ERRORS.personnummerRepeated],
    ['a wrong check digit', [both[0], { ...both[1], personnummer: '199604102390' }], DEDUCTION_BUYER_ERRORS.personnummerInvalid('Alex')],
  ])('names %s', (_what, rows, problem) => {
    expect(buyerFormState(rows, rot, options).problem).toBe(problem)
  })

  it('does not call a number wrong while it is being typed', () => {
    expect(buyerFormState([both[0], { ...both[1], personnummer: '199604' }], rot, options).problem).toBeNull()
  })

  it('refuses another currency than kronor', () => {
    expect(buyerFormState(both, rot, { ...options, kronor: false }).problem).toBe(DEDUCTION_BUYER_ERRORS.currency)
  })
})

describe('buyersPayload', () => {
  it('sends what was typed, and nothing for what was not', () => {
    expect(buyersPayload([{ ...both[0], share: '33,33' }, row({ id: 'b2', name: ' Alex ', share: '66,67' })], '')).toEqual([
      { name: 'Kim', personnummer: A, share_percent: 33.33 },
      { id: 'b2', name: 'Alex', share_percent: 66.67 },
    ])
  })

  it('is left out when the one personnummer field speaks for the invoice', () => {
    expect(buyersPayload([], '')).toBeUndefined()
    expect(buyersPayload(undefined, A)).toBeUndefined()
    expect(buyersPayload([row({ id: 'b1', name: 'Kim' })], A)).toBeUndefined()
  })

  it('sends shares it cannot read as a share the server refuses, never as none: that would be equal parts', () => {
    const rows = [{ ...both[0], share: '33,333' }, { ...both[1], share: '66,667' }]
    const sent = JSON.parse(JSON.stringify(buyersPayload(rows, '')))
    expect(sent.map((buyer: { share_percent: unknown }) => buyer.share_percent)).toEqual([0, 0])
    expect(DeductionBuyersSchema.safeParse(sent).success).toBe(false)
  })

  it('sends the one buyer left as a list of one, which takes the sharing off', () => {
    expect(buyersPayload([row({ id: 'b1', name: 'Kim' })], '')).toEqual([{ id: 'b1' }])
    // Nobody stored: the customer's number, as with the one field left empty.
    expect(DeductionBuyersSchema.parse(buyersPayload([row({ name: 'Kim' })], ''))).toEqual([{}])
  })
})
