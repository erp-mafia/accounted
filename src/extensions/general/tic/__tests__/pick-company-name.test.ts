import { describe, it, expect } from 'vitest'
import { pickCompanyName } from '../lib/lookup'
import type { TICCompanyDocument } from '../lib/tic-types'

const ab = (names: TICCompanyDocument['names']) => ({ names, registrationNumber: '5560360793', legalEntityType: 'Aktiebolag', isCeased: false })

// Lens v2 lists names newest-decided first and types the firma as
// `legalName`; a särskilt företagsnamn is `particularName`. PH#80: an AB
// that registered a särskilt företagsnamn after its firma was created under
// the brand name because the picker fell back to index 0.
describe('pickCompanyName', () => {
  it('prefers the legal name over a newer särskilt företagsnamn', () => {
    expect(
      pickCompanyName(ab([
        { nameOrIdentifier: 'Newest Brand', companyNamingType: 'particularName' },
        { nameOrIdentifier: 'Older Brand', companyNamingType: 'particularName' },
        { nameOrIdentifier: 'Firma AB', companyNamingType: 'legalName' },
      ])),
    ).toBe('Firma AB')
  })

  it('accepts the v1 `name` type when no legalName entry exists', () => {
    expect(
      pickCompanyName(ab([
        { nameOrIdentifier: 'Brand', companyNamingType: 'particularName' },
        { nameOrIdentifier: 'Firma AB', companyNamingType: 'name' },
      ])),
    ).toBe('Firma AB')
  })

  it('skips particular names before falling back to the first entry', () => {
    expect(
      pickCompanyName(ab([
        { nameOrIdentifier: 'Brand', companyNamingType: 'particularName' },
        { nameOrIdentifier: 'Something Else', companyNamingType: 'registeredName' },
      ])),
    ).toBe('Something Else')
    expect(
      pickCompanyName(ab([{ nameOrIdentifier: 'Only Brand', companyNamingType: 'particularName' }])),
    ).toBe('Only Brand')
  })

  it('returns an empty string for an empty list', () => {
    expect(pickCompanyName(ab([]))).toBe('')
  })

  // A sole trader whose firm name Bolagsverket struck off years ago and who
  // trades again: Lens keeps the old firm name on the document, next to an
  // active state at SCB. That name belongs to the registration that ended.
  it('gives a sole trader struck off at Bolagsverket no registered name, also while it trades again', () => {
    const struckOff = {
      names: [{ nameOrIdentifier: 'Gamla Firman', companyNamingType: 'legalName' }],
      registrationNumber: '1900010198020001',
      legalEntityType: 'Enskild näringsidkare',
      isCeased: true,
    }
    const tradingAgain = { ...struckOff, activityStatus: 'isActive' }
    expect(pickCompanyName(tradingAgain)).toBe('')
    expect(pickCompanyName(struckOff)).toBe('')
    expect(pickCompanyName({ ...struckOff, isCeased: false })).toBe('Gamla Firman')
  })

  it('keeps the name of any other form that is struck off: the company itself ended', () => {
    expect(pickCompanyName({ ...ab([{ nameOrIdentifier: 'Avförda AB', companyNamingType: 'legalName' }]), isCeased: true })).toBe('Avförda AB')
  })
})
