import { describe, expect, it } from 'vitest'
import { signerKnownFor, type PayableAccount, type PaymentsAvailability } from '../payments-client'

const account = (id: string, ownerSigns?: boolean): PayableAccount => ({
  id,
  name: null,
  ledger_account: '1930',
  iban: null,
  bank_name: null,
  payable: true,
  reason: null,
  ...(ownerSigns === undefined ? {} : { owner_signs: ownerSigns }),
})
const availability = (signerKnown: boolean, accounts: PayableAccount[]): Pick<PaymentsAvailability, 'signer_known' | 'accounts'> => ({ signer_known: signerKnown, accounts })

describe('whether a signing asks for a typed personnummer (signerKnownFor)', () => {
  it('asks nothing when the person has a number on file, whichever account pays', () => {
    expect(signerKnownFor(availability(true, [account('a')]), 'a')).toBe(true)
    expect(signerKnownFor(availability(true, []), null)).toBe(true)
  })

  it('asks nothing for an account the server names the owner of, and asks for every other', () => {
    const accounts = [account('owner-signs', true), account('corporate'), account('old-server')]
    expect(signerKnownFor(availability(false, accounts), 'owner-signs')).toBe(true)
    expect(signerKnownFor(availability(false, accounts), 'corporate')).toBe(false)
    expect(signerKnownFor(availability(false, accounts), 'old-server')).toBe(false)
  })

  it('asks when no account is chosen yet, or the account is not in the list', () => {
    const accounts = [account('owner-signs', true)]
    expect(signerKnownFor(availability(false, accounts), null)).toBe(false)
    expect(signerKnownFor(availability(false, accounts), undefined)).toBe(false)
    expect(signerKnownFor(availability(false, accounts), 'elsewhere')).toBe(false)
  })
})
