import { describe, it, expect } from 'vitest'
import { bankRowFacts } from '../match-facts'
import { makeTransaction } from '@/tests/helpers'

describe('bankRowFacts (what the bank row says about the other party)', () => {
  it('names the payee, the reference and the account the money went to', () => {
    const row = makeTransaction({
      description: 'BG 999-0003',
      merchant_name: 'Exempelrör AB',
      reference: ' 4711 ',
      counterparty_account: '999-0003',
    })
    expect(bankRowFacts(row)).toEqual({ counterparty: 'Exempelrör AB', reference: '4711', account: '999-0003' })
  })

  it('does not repeat a payee the bank text already holds', () => {
    const row = makeTransaction({ description: 'EXEMPELRÖR AB 4711', merchant_name: 'Exempelrör AB' })
    expect(bankRowFacts(row).counterparty).toBeNull()
  })

  it('falls back to the IBAN and leaves out what the bank did not say', () => {
    const row = makeTransaction({
      description: 'Betalning',
      merchant_name: '  ',
      reference: null,
      counterparty_account: null,
      counterparty_iban: 'SE4550000000058398257466',
    })
    expect(bankRowFacts(row)).toEqual({ counterparty: null, reference: null, account: 'SE4550000000058398257466' })
  })
})
