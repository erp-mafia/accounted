import { describe, expect, it } from 'vitest'
import { chosenBankOptions } from '../use-bank-connect-flow'
import { openFlow } from '../connect-flow-reducer'
import type { OpenPaymentsBank } from '../open-payments-client'

const SEB_TILE = { bic: 'ESSESESS', name: 'SEB' }

function listed(overrides: Partial<OpenPaymentsBank> = {}): OpenPaymentsBank {
  return { bic: 'ESSESESS', name: 'SEB', logo_url: null, decoupled: true, redirect: false, ...overrides }
}

describe('chosenBankOptions: a bank tile opens Koppla banken', () => {
  it('as the list\'s own entry, marked chosen, so the flow opens at its BankID', () => {
    const options = chosenBankOptions(SEB_TILE, [listed({ bic: 'HANDSESS', name: 'Handelsbanken' }), listed()])
    expect(options).toEqual({ bank: { bic: 'ESSESESS', name: 'SEB', decoupled: true, redirect: false }, bankChosen: true })
    expect(openFlow('new', options).step).toBe('bankid')
  })

  it('keeps how the list says the bank signs: a bank that signs only on its own page', () => {
    const options = chosenBankOptions(SEB_TILE, [listed({ decoupled: false, redirect: true })])
    expect(options.bank).toMatchObject({ decoupled: false, redirect: true })
    expect(openFlow('new', options).step).toBe('bankid')
  })

  it('preselects without choosing when the list does not offer the bank, or is not known yet', () => {
    expect(chosenBankOptions(SEB_TILE, [listed({ bic: 'HANDSESS', name: 'Handelsbanken' })])).toEqual({ bank: SEB_TILE })
    expect(chosenBankOptions(SEB_TILE, null)).toEqual({ bank: SEB_TILE })
    expect(openFlow('new', chosenBankOptions(SEB_TILE, null)).step).toBe('bank')
  })

  it('preselects without choosing a bank the server says the company does not reach', () => {
    const options = chosenBankOptions(SEB_TILE, [listed({ reached: false })])
    expect(options).toEqual({ bank: SEB_TILE })
    expect(openFlow('new', options).step).toBe('bank')
  })
})
