/** What an edit leaves of an invoice's own VAT statement, and what a document made from it takes over. */
import { describe, expect, it } from 'vitest'
import { carriedRegistration, editedVatOverride, NO_VAT_STATEMENT, statesOwnVat, type InvoiceVatOverride } from '../invoice-vat-override'

const dutch: InvoiceVatOverride = { vat_treatment: 'reverse_charge', delivery_country: 'DE', vat_registration_id: 'nl' }

describe('editedVatOverride', () => {
  it('keeps the draft when the edit says nothing, and starts from nothing on a new invoice', () => {
    expect(editedVatOverride({}, dutch)).toEqual(dutch)
    expect(editedVatOverride({}, null)).toEqual(NO_VAT_STATEMENT)
  })

  it('the treatment and the country are replaced together, and the registration stays', () => {
    expect(editedVatOverride({ vat_treatment: 'standard' }, dutch)).toEqual({ vat_treatment: 'standard', delivery_country: null, vat_registration_id: 'nl' })
    expect(editedVatOverride({ delivery_country: 'NO' }, dutch)).toEqual({ vat_treatment: null, delivery_country: 'NO', vat_registration_id: 'nl' })
  })

  it('another registration, or none, drops a pair that was not sent again: the same words are another sale there', () => {
    expect(editedVatOverride({ vat_registration_id: 'fr' }, dutch)).toEqual({ ...NO_VAT_STATEMENT, vat_registration_id: 'fr' })
    expect(editedVatOverride({ vat_registration_id: null }, dutch)).toEqual(NO_VAT_STATEMENT)
    expect(editedVatOverride({ vat_registration_id: 'fr', vat_treatment: 'standard' }, dutch)).toEqual({
      vat_treatment: 'standard',
      delivery_country: null,
      vat_registration_id: 'fr',
    })
  })

  it('the same registration sent again changes nothing', () => {
    expect(editedVatOverride({ vat_registration_id: 'nl' }, dutch)).toEqual(dutch)
  })
})

describe('statesOwnVat', () => {
  it('is any of the three', () => {
    expect(statesOwnVat(NO_VAT_STATEMENT)).toBe(false)
    expect(statesOwnVat({ ...NO_VAT_STATEMENT, vat_treatment: 'standard' })).toBe(true)
    expect(statesOwnVat({ ...NO_VAT_STATEMENT, delivery_country: 'NO' })).toBe(true)
    expect(statesOwnVat({ ...NO_VAT_STATEMENT, vat_registration_id: 'nl' })).toBe(true)
  })
})

describe('carriedRegistration', () => {
  it('names the columns only when the source has a registration', () => {
    expect(carriedRegistration({ vat_registration_id: 'nl', seller_vat_number: 'NL123456789B13' })).toEqual({
      vat_registration_id: 'nl',
      seller_vat_number: 'NL123456789B13',
    })
    expect(carriedRegistration({})).toEqual({})
    expect(carriedRegistration({ vat_registration_id: null, seller_vat_number: null })).toEqual({})
  })
})
