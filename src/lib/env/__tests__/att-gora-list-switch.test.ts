import { describe, expect, it } from 'vitest'
import { isAttGoraListEnabled, isDecisionInboxEnabled } from '../att-gora-list-switch'
import { isInflowSorterEnabled } from '../inflow-sorter-switch'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

describe('isDecisionInboxEnabled', () => {
  it('needs the switch and the booking screen, for the company', () => {
    expect(isDecisionInboxEnabled(A, { ATT_GORA_LIST_COMPANY_IDS: A, BOOKING_SCREEN_COMPANY_IDS: '*' })).toBe(true)
    expect(isDecisionInboxEnabled(A, { ATT_GORA_LIST_COMPANY_IDS: A })).toBe(false)
    expect(isDecisionInboxEnabled(A, { BOOKING_SCREEN_COMPANY_IDS: '*' })).toBe(false)
    expect(isDecisionInboxEnabled(B, { ATT_GORA_LIST_COMPANY_IDS: A, BOOKING_SCREEN_COMPANY_IDS: '*' })).toBe(false)
  })

  it('is off without a company and while the variables are unset', () => {
    expect(isDecisionInboxEnabled(null, { ATT_GORA_LIST_COMPANY_IDS: '*', BOOKING_SCREEN_COMPANY_IDS: '*' })).toBe(false)
    expect(isDecisionInboxEnabled(A, {})).toBe(false)
  })

  it('leaves the switch itself as it was: it names the company whatever the booking screen says', () => {
    expect(isAttGoraListEnabled(A, { ATT_GORA_LIST_COMPANY_IDS: A })).toBe(true)
  })

  it('is what the inflow sorter rides on, with its own key', () => {
    const on = { ATT_GORA_LIST_COMPANY_IDS: A, BOOKING_SCREEN_COMPANY_IDS: A, INFLOW_SORTER_COMPANY_IDS: A }
    expect(isInflowSorterEnabled(A, on)).toBe(true)
    expect(isInflowSorterEnabled(A, { ...on, BOOKING_SCREEN_COMPANY_IDS: '' })).toBe(false)
  })
})
