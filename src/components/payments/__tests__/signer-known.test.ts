import { describe, expect, it } from 'vitest'
import { asksForPersonalNumber, refusalAsksForNumber } from '../payment-order-status'
import { ownerMustSignFor, signerKnownFor, type PayableAccount, type PaymentsAvailability } from '../payments-client'

const account = (id: string, marks: Partial<Pick<PayableAccount, 'owner_must_sign' | 'owner_signs'>> = {}): PayableAccount => ({
  id,
  name: null,
  ledger_account: '1930',
  iban: null,
  bank_name: null,
  payable: true,
  reason: null,
  ...marks,
})
const availability = (signerKnown: boolean, accounts: PayableAccount[]): Pick<PaymentsAvailability, 'signer_known' | 'accounts'> => ({ signer_known: signerKnown, accounts })

describe('whether a signing asks for a typed personnummer (signerKnownFor)', () => {
  it('asks nothing when the person has a number on file, for an account nobody but the owner signs', () => {
    expect(signerKnownFor(availability(true, [account('a')]), 'a')).toBe(true)
    expect(signerKnownFor(availability(true, []), null)).toBe(true)
  })

  it('asks nothing where the server is sure of the owner\'s number', () => {
    expect(signerKnownFor(availability(false, [account('owner', { owner_must_sign: true, owner_signs: true })]), 'owner')).toBe(true)
  })

  it('asks for the owner\'s number where only the owner signs and the server is not sure of it, a number on file or not', () => {
    const accounts = [account('owner', { owner_must_sign: true })]
    expect(signerKnownFor(availability(false, accounts), 'owner')).toBe(false)
    expect(signerKnownFor(availability(true, accounts), 'owner')).toBe(false)
  })

  it('asks for every other account without a number on file, and when no account is chosen', () => {
    const accounts = [account('owner', { owner_must_sign: true, owner_signs: true }), account('corporate')]
    expect(signerKnownFor(availability(false, accounts), 'corporate')).toBe(false)
    expect(signerKnownFor(availability(false, accounts), null)).toBe(false)
    expect(signerKnownFor(availability(false, accounts), 'elsewhere')).toBe(false)
  })
})

describe('whether the signing says whose BankID it takes (ownerMustSignFor)', () => {
  it('says so for an account only the owner signs, asked for a number or not, and for no other', () => {
    const accounts = [account('asks', { owner_must_sign: true }), account('named', { owner_must_sign: true, owner_signs: true }), account('corporate')]
    expect(ownerMustSignFor(availability(false, accounts), 'asks')).toBe(true)
    expect(ownerMustSignFor(availability(false, accounts), 'named')).toBe(true)
    expect(ownerMustSignFor(availability(false, accounts), 'corporate')).toBe(false)
    expect(ownerMustSignFor(availability(false, accounts), null)).toBe(false)
  })
})

describe('the personnummer field never ends in a dead end (asksForPersonalNumber)', () => {
  it('is shown when no number is known, and for another signatory', () => {
    expect(asksForPersonalNumber({ signerKnown: false, secondSignature: false, numberRequired: false })).toBe(true)
    expect(asksForPersonalNumber({ signerKnown: true, secondSignature: true, numberRequired: false })).toBe(true)
    expect(asksForPersonalNumber({ signerKnown: true, secondSignature: false, numberRequired: false })).toBe(false)
  })

  it('is shown once a start was refused for a number the flow did not ask for: a corporate order on an account now private', () => {
    expect(refusalAsksForNumber('PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED')).toBe(true)
    expect(asksForPersonalNumber({ signerKnown: true, secondSignature: false, numberRequired: refusalAsksForNumber('PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED') })).toBe(true)
  })

  it('is not shown for another refusal', () => {
    for (const code of ['PAYMENT_SIGNER_NOT_ACCOUNT_HOLDER', 'PAYMENT_PRIVATE_ACCOUNT_OWNER_UNKNOWN', 'PAYMENT_COMPANY_VERIFICATION_REQUIRED', null]) {
      expect(refusalAsksForNumber(code)).toBe(false)
    }
  })
})
