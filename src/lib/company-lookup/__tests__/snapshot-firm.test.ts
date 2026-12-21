import { describe, it, expect } from 'vitest'
import { firmInForce } from '../snapshot-firm'
import { isRegisteredFirmLapsed } from '../registered-firm'

// A stored profile snapshot of a sole trader whose firm name Bolagsverket
// struck off years ago and who trades again, shaped as production holds it
// (names and dates made up): the old firm name, and the innehavare
// registered with it, under the owner's name at the time and open-ended.
const innehavare = {
  name: 'Tidigare Efternamn, Förnamn',
  positionType: 'IN',
  positionDescription: 'INNEHAVARE',
  positionStart: '2016-04-05T00:00:00',
  positionEnd: null,
}
const restartedSoleTrader = {
  companyName: 'Gamla Firman',
  legalEntityType: 'Enskild näringsidkare',
  activityStatus: 'isActive',
  registration: { fTax: true, vat: true, payroll: false },
  statuses: [
    { code: 'isActive', isCeased: false, statusDate: '2026-10-01T00:00:00' },
    { code: 'isNoLongerActive', isCeased: false, statusDate: '2025-10-01T00:00:00' },
    { code: 'deregistered', isCeased: true, statusDate: '2016-04-05T00:00:00' },
  ],
  representatives: [innehavare],
}

describe('firmInForce', () => {
  it('shows a sole trader struck off at Bolagsverket neither the former firm name nor the former innehavare', () => {
    expect(firmInForce(restartedSoleTrader)).toEqual({ name: null, representatives: [] })
  })

  it('reads the strike-off from what each snapshot shape kept', () => {
    const noStatuses = { ...restartedSoleTrader, statuses: [] }
    expect(firmInForce({ ...noStatuses, activityStatus: 'ceased' }).name).toBeNull()
    // Written from the signup lookup: no statuses, its own isCeased.
    expect(firmInForce({ companyName: 'Gamla Firman', legalEntityType: 'Enskild näringsidkare', isCeased: true }).name).toBeNull()
    expect(firmInForce({ ...noStatuses, activityStatus: 'isActive' })).toEqual({ name: 'Gamla Firman', representatives: [innehavare] })
  })

  it('keeps the name and the people of a sole trader whose registration stands', () => {
    const registered = { ...restartedSoleTrader, statuses: restartedSoleTrader.statuses.filter((s) => !s.isCeased) }
    expect(firmInForce(registered)).toEqual({ name: 'Gamla Firman', representatives: [innehavare] })
  })

  // Signup stored the very same for a sole trader whose registration had ended
  // and who traded again, before the lookup left that name out: nothing in it
  // tells the two apart, and hiding the name would hide it for every one.
  it('keeps the name in a signup snapshot that says nothing of a strike-off', () => {
    const signup = { companyName: 'Registrerade Firman', legalEntityType: 'Enskild näringsidkare', isCeased: false }
    expect(firmInForce(signup).name).toBe('Registrerade Firman')
  })

  it('keeps the name and the people of an aktiebolag that is struck off: the company itself ended', () => {
    const ab = { ...restartedSoleTrader, companyName: 'Avförda AB', legalEntityType: 'Aktiebolag', activityStatus: 'ceased' }
    expect(firmInForce(ab)).toEqual({ name: 'Avförda AB', representatives: [innehavare] })
  })

  it('answers no name for a blank one, and survives a snapshot that is not the shape it expects', () => {
    expect(firmInForce({ companyName: '  ', legalEntityType: 'Aktiebolag' })).toEqual({ name: null, representatives: [] })
    expect(firmInForce(null)).toEqual({ name: null, representatives: [] })
    expect(firmInForce({ legalEntityType: 7, statuses: 'x', representatives: 'y', companyName: 3 } as never)).toEqual({ name: null, representatives: [] })
    expect(firmInForce({ ...restartedSoleTrader, statuses: [null, { isCeased: true }] }).name).toBeNull()
  })
})

describe('isRegisteredFirmLapsed', () => {
  const firm = (legalEntityType: string | null, registrationNumber: string | null = null) => ({ legalEntityType, registrationNumber })

  it('holds only for a sole trader, and only once struck off', () => {
    expect(isRegisteredFirmLapsed(firm('Enskild näringsidkare'), true)).toBe(true)
    expect(isRegisteredFirmLapsed(firm('EF'), true)).toBe(true)
    expect(isRegisteredFirmLapsed(firm('Enskild näringsidkare'), false)).toBe(false)
    expect(isRegisteredFirmLapsed(firm('Aktiebolag'), true)).toBe(false)
    expect(isRegisteredFirmLapsed(firm('Ekonomisk förening'), true)).toBe(false)
    // Strict match: an enskild stiftelse is not a sole trader.
    expect(isRegisteredFirmLapsed(firm('Enskild stiftelse'), true)).toBe(false)
    expect(isRegisteredFirmLapsed(firm(null), true)).toBe(false)
  })

  it('knows a sole trader by its person-shaped registration number when the form is spelled another way', () => {
    expect(isRegisteredFirmLapsed(firm('Enskild firma (övrig)', '1900010198020001'), true)).toBe(true)
    expect(isRegisteredFirmLapsed(firm(null, '5560360793'), true)).toBe(false)
  })
})
