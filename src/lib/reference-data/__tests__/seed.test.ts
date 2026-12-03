import { describe, it, expect } from 'vitest'
import { unstable_serialize } from 'swr'
import { buildReferenceFallback } from '../seed'
import { refKeys, USER_UI_STATE_KEY } from '../keys'
import type { CompanySettings, FiscalPeriod, UserUiState } from '@/types'
import type { CashAccountWithBank } from '@/lib/cash-accounts/labels'

const periods = [{ id: 'p1' }] as unknown as FiscalPeriod[]
const cash = [{ id: 'a1' }] as unknown as CashAccountWithBank[]
const settings = { company_id: 'c1', company_name: 'Bolaget AB' } as unknown as CompanySettings

describe('buildReferenceFallback', () => {
  it('keys the seed exactly as the hooks key their cache entries', () => {
    const fallback = buildReferenceFallback('c1', { fiscalPeriods: periods, cashAccounts: cash, settings })
    expect(Object.keys(fallback).sort()).toEqual(
      [
        unstable_serialize(refKeys.fiscalPeriods('c1')),
        unstable_serialize(refKeys.cashAccounts('c1')),
        unstable_serialize(refKeys.companySettings('c1')),
      ].sort(),
    )
    expect(fallback[unstable_serialize(refKeys.fiscalPeriods('c1'))]).toBe(periods)
    expect(fallback[unstable_serialize(refKeys.cashAccounts('c1'))]).toBe(cash)
    expect(fallback[unstable_serialize(refKeys.companySettings('c1'))]).toBe(settings)
  })

  it('seeds a null settings row (no row yet) but omits settings when not fetched', () => {
    const withNull = buildReferenceFallback('c1', { fiscalPeriods: [], cashAccounts: [], settings: null })
    expect(withNull[unstable_serialize(refKeys.companySettings('c1'))]).toBeNull()

    const notFetched = buildReferenceFallback('c1', { fiscalPeriods: [], cashAccounts: [] })
    expect(unstable_serialize(refKeys.companySettings('c1')) in notFetched).toBe(false)
  })

  it('leaves out a list whose read failed, so the browser reads it instead of taking "none" as the answer', () => {
    const fallback = buildReferenceFallback('c1', { cashAccounts: cash, settings })
    expect(unstable_serialize(refKeys.fiscalPeriods('c1')) in fallback).toBe(false)
    expect(fallback[unstable_serialize(refKeys.cashAccounts('c1'))]).toBe(cash)

    const noCash = buildReferenceFallback('c1', { fiscalPeriods: [] })
    expect(fallback[unstable_serialize(refKeys.fiscalPeriods('c1'))]).toBeUndefined()
    expect(noCash[unstable_serialize(refKeys.fiscalPeriods('c1'))]).toEqual([])
    expect(unstable_serialize(refKeys.cashAccounts('c1')) in noCash).toBe(false)
  })

  it("seeds the person's ui_state, and omits it when it was not read", () => {
    const uiState = { create_mode: { bookkeeping: 'manual' } } as unknown as UserUiState
    const fallback = buildReferenceFallback('c1', { uiState })
    expect(fallback[unstable_serialize(USER_UI_STATE_KEY)]).toBe(uiState)

    const notRead = buildReferenceFallback('c1', { settings })
    expect(unstable_serialize(USER_UI_STATE_KEY) in notRead).toBe(false)
  })

  it('seeds nothing without an active company', () => {
    expect(buildReferenceFallback(null, { fiscalPeriods: periods, cashAccounts: cash, settings })).toEqual({})
  })
})
