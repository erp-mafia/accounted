/**
 * The AGI refusal for missing company data names only what is missing, in
 * plain Swedish and in English, on every door (missing-company-data.ts).
 */
import { describe, expect, it } from 'vitest'
import {
  AGI_COMPANY_DATA_MISSING,
  AGI_CONTACT_LIMITS,
  agiCompanyDataMessages,
  agiCompanyFieldColumn,
  agiCompanyFieldsOf,
  agiIncompleteDataMessages,
  agiMissingCompanyFields,
} from '@/lib/salary/agi/missing-company-data'

const CONTACT_PLACE_SV = 'Kontaktpersonen fylls i under Inställningar → Moms och skatt → Kontaktperson för skatteärenden.'
const CONTACT_PLACE_EN = 'The contact person is filled in under Settings → VAT and tax → Tax matters contact.'
const ORG_PLACE_SV = 'Organisationsnumret fylls i under Inställningar → Företagsuppgifter.'
const ORG_PLACE_EN = 'The organisation number is filled in under Settings → Company details.'

describe('agiCompanyDataMessages: one sentence per missing field, then where it is filled in', () => {
  it('names only the phone when only the phone is missing', () => {
    expect(agiCompanyDataMessages(['telefon'])).toEqual({
      message_sv: `Telefonnummer till kontaktpersonen saknas. ${CONTACT_PLACE_SV}`,
      message_en: `The contact person's phone number is missing. ${CONTACT_PLACE_EN}`,
    })
  })

  it('names only the e-mail when only the e-mail is missing', () => {
    expect(agiCompanyDataMessages(['e-post']).message_sv).toBe(`E-post till kontaktpersonen saknas. ${CONTACT_PLACE_SV}`)
  })

  it('names only the contact name when only the name is missing', () => {
    expect(agiCompanyDataMessages(['kontaktperson (namn)']).message_sv).toBe(
      `Namn på kontaktpersonen saknas. ${CONTACT_PLACE_SV}`,
    )
  })

  it('names only the organisation number, with its own place, when only it is missing', () => {
    expect(agiCompanyDataMessages(['organisationsnummer'])).toEqual({
      message_sv: `Organisationsnummer saknas. ${ORG_PLACE_SV}`,
      message_en: `The organisation number is missing. ${ORG_PLACE_EN}`,
    })
  })

  it('names two contact fields with one place sentence', () => {
    expect(agiCompanyDataMessages(['e-post', 'telefon']).message_sv).toBe(
      `Telefonnummer till kontaktpersonen saknas. E-post till kontaktpersonen saknas. ${CONTACT_PLACE_SV}`,
    )
  })

  it('names every field and both places when all four are missing, in a fixed order', () => {
    const { message_sv, message_en } = agiCompanyDataMessages(['e-post', 'telefon', 'kontaktperson (namn)', 'organisationsnummer'])
    expect(message_sv).toBe(
      'Organisationsnummer saknas. Namn på kontaktpersonen saknas. Telefonnummer till kontaktpersonen saknas. ' +
        `E-post till kontaktpersonen saknas. ${ORG_PLACE_SV} ${CONTACT_PLACE_SV}`,
    )
    expect(message_en).toBe(
      "The organisation number is missing. The contact person's name is missing. The contact person's phone number is missing. " +
        `The contact person's email address is missing. ${ORG_PLACE_EN} ${CONTACT_PLACE_EN}`,
    )
  })

  it('never names a field the refusal did not', () => {
    expect(agiCompanyDataMessages(['telefon']).message_sv).not.toMatch(/organisationsnummer|e-post|namn/i)
  })

  it('says what Skatteverket refuses in a field that has a value, with the limit the check applies', () => {
    const { message_sv, message_en } = agiCompanyDataMessages(['kontaktperson (namn)', 'telefon'], ['telefon'])
    expect(message_sv).toBe(
      'Namn på kontaktpersonen saknas. ' +
        `Telefonnumret till kontaktpersonen tas inte emot av Skatteverket: det får vara högst ${AGI_CONTACT_LIMITS.phone} tecken och inte innehålla < eller >. ` +
        CONTACT_PLACE_SV,
    )
    expect(message_en).toBe(
      "The contact person's name is missing. " +
        "Skatteverket does not accept the contact person's phone number: it may be at most 20 characters and may not contain < or >. " +
        CONTACT_PLACE_EN,
    )
  })

  it("keeps the schema's limits: Namn TEXT50, Telefon TEXT20, Epostadress EPOST 5 to 254", () => {
    expect(AGI_CONTACT_LIMITS).toEqual({ name: 50, phone: 20, emailMin: 5, emailMax: 254 })
  })

  it('words a refused e-mail and name with their own rules', () => {
    const { message_sv } = agiCompanyDataMessages(['kontaktperson (namn)', 'e-post'], ['kontaktperson (namn)', 'e-post'])
    expect(message_sv).toContain('Namnet på kontaktpersonen tas inte emot av Skatteverket: det får vara högst 50 tecken')
    expect(message_sv).toContain('E-postadressen till kontaktpersonen tas inte emot av Skatteverket: den får bara innehålla bokstäverna a-z (inte å, ä eller ö)')
  })

  it('words an invalid organisationsnummer as missing: its own refusal says what is wrong with it', () => {
    expect(agiCompanyDataMessages(['organisationsnummer'], ['organisationsnummer']).message_sv).toBe(
      `Organisationsnummer saknas. ${ORG_PLACE_SV}`,
    )
  })
})

describe('agiIncompleteDataMessages: the refusal worded from its details', () => {
  it('words missing company data field by field', () => {
    const details = { missing_fields: ['telefon'], message: 'gammal text', reason: AGI_COMPANY_DATA_MISSING }
    expect(agiIncompleteDataMessages(details)).toEqual(agiCompanyDataMessages(['telefon']))
  })

  it('words a value Skatteverket refuses from invalid_fields, on every door', () => {
    const details = {
      missing_fields: ['telefon', 'e-post'],
      invalid_fields: ['e-post', 7],
      message: 'gammal text',
      reason: AGI_COMPANY_DATA_MISSING,
    }
    expect(agiIncompleteDataMessages(details)).toEqual(agiCompanyDataMessages(['telefon', 'e-post'], ['e-post']))
    expect(agiIncompleteDataMessages(details)?.message_sv).toMatch(/^Telefonnummer till kontaktpersonen saknas\. E-postadressen till kontaktpersonen tas inte emot/)
  })

  it("passes any other refusal's own sentence through in both languages", () => {
    const message = 'Ogiltigt organisationsnummer: numret passar inte företagsformen.'
    // The same key as a missing number, but no company-data reason: the
    // number is there and does not fit the legal form.
    expect(agiIncompleteDataMessages({ missing_fields: ['organisationsnummer'], message })).toEqual({
      message_sv: message,
      message_en: message,
    })
  })

  it('answers null when the details name nothing', () => {
    expect(agiIncompleteDataMessages(undefined)).toBeNull()
    expect(agiIncompleteDataMessages({ missing_fields: [] })).toBeNull()
    expect(agiIncompleteDataMessages('telefon')).toBeNull()
  })
})

describe('agiMissingCompanyFields: what the AGI step asks for in place', () => {
  const details = { missing_fields: ['e-post', 'telefon'], message: 'x', reason: AGI_COMPANY_DATA_MISSING }

  it('reads the dashboard envelope', () => {
    expect(agiMissingCompanyFields({ error: { code: 'AGI_INCOMPLETE_DATA', message: 'x', details } })).toEqual([
      'telefon',
      'e-post',
    ])
  })

  it("reads the Skatteverket routes' flat answer", () => {
    expect(agiMissingCompanyFields({ error: 'x', code: 'AGI_INCOMPLETE_DATA', details })).toEqual(['telefon', 'e-post'])
  })

  it('asks for nothing on another code, another AGI refusal, or no body', () => {
    expect(agiMissingCompanyFields({ error: { code: 'AGI_PERIOD_CONFLICT', details } })).toEqual([])
    expect(
      agiMissingCompanyFields({ error: { code: 'AGI_INCOMPLETE_DATA', details: { missing_fields: ['line_items'], message: 'x' } } }),
    ).toEqual([])
    expect(agiMissingCompanyFields(null)).toEqual([])
  })

  it('drops a key that is not company data', () => {
    expect(agiCompanyFieldsOf({ reason: AGI_COMPANY_DATA_MISSING, missing_fields: ['telefon', 'line_items'] })).toEqual(['telefon'])
  })
})

describe('agiCompanyFieldColumn: the kontaktperson is saved as the tax contact', () => {
  it('maps each field to the settings column the AGI reads first', () => {
    expect(agiCompanyFieldColumn('organisationsnummer')).toBe('org_number')
    expect(agiCompanyFieldColumn('kontaktperson (namn)')).toBe('tax_contact_name')
    expect(agiCompanyFieldColumn('telefon')).toBe('tax_contact_phone')
    expect(agiCompanyFieldColumn('e-post')).toBe('tax_contact_email')
  })
})
