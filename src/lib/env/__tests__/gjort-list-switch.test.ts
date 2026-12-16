import { describe, expect, it } from 'vitest'
import { isGjortListEnabled } from '../gjort-list-switch'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

describe('isGjortListEnabled', () => {
  it('is off without a company', () => {
    expect(isGjortListEnabled(null, { ATT_GORA_LIST_COMPANY_IDS: '*' })).toBe(false)
    expect(isGjortListEnabled(undefined, { ATT_GORA_LIST_COMPANY_IDS: '*' })).toBe(false)
  })

  it('is off for everyone while the variable is unset or blank', () => {
    expect(isGjortListEnabled(A, {})).toBe(false)
    expect(isGjortListEnabled(A, { ATT_GORA_LIST_COMPANY_IDS: '  ' })).toBe(false)
  })

  it('is on for a listed company, whatever the case of its id', () => {
    const env = { ATT_GORA_LIST_COMPANY_IDS: ` ${A.toUpperCase()}, ` }
    expect(isGjortListEnabled(A, env)).toBe(true)
    expect(isGjortListEnabled(A.toUpperCase(), env)).toBe(true)
    expect(isGjortListEnabled(B, env)).toBe(false)
  })

  it('is on for every company with a star', () => {
    expect(isGjortListEnabled(B, { ATT_GORA_LIST_COMPANY_IDS: '*' })).toBe(true)
  })
})
