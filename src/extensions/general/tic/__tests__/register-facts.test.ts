import { beforeEach, describe, expect, it, vi } from 'vitest'

const client = vi.hoisted(() => ({
  searchCompanyByOrgNumber: vi.fn(),
  getRepresentatives: vi.fn(),
  getCompanyStatus: vi.fn(),
  getBeneficialOwners: vi.fn(),
}))
vi.mock('../lib/tic-client', () => client)

import { fetchRegisterFactsOutcome, mapRegisterFacts } from '../lib/register-facts'
import { TICAPIError, type TICBeneficialOwnerNotificationRaw, type TICCompanyDocument } from '../lib/tic-types'

const NOW = '2026-12-17T12:00:00.000Z'
const PERSONNUMMER = '190001019802'

const doc = {
  companyId: 7,
  registrationNumber: '5560360793',
  names: [
    { nameOrIdentifier: 'Varumärket', companyNamingType: 'particularName' },
    { nameOrIdentifier: 'Exempel AB', companyNamingType: 'legalName' },
  ],
  legalEntityType: 'AB',
  registrationDate: 946684800,
  activityStatus: 'isActive',
  mostRecentPurpose: ' Konsultverksamhet ',
  mostRecentSignatory: { signatureDescription: 'Firman tecknas av styrelsen. Firman tecknas av 19000101-9802 ensam.' },
} as TICCompanyDocument

const owner = (first: string, extent: string | null = 'Mer än 75 %') =>
  ({ firstName: first, lastName: 'Ägare', extentDescription: extent, personalIdentityNumber: PERSONNUMMER }) as never

const named: TICBeneficialOwnerNotificationRaw = {
  notificationDate: '2020-03-02T00:00:00',
  fromDate: '2020-03-05T00:00:00',
  statusDescription: 'Det finns en eller flera verkliga huvudmän.',
  bolagsverket_BeneficialOwner: [owner('Anna')],
}

const answers = { people: [], statuses: [], notifications: [named] }

describe('mapRegisterFacts', () => {
  it('gives the company, its signatories and its beneficial owners by name', () => {
    const facts = mapRegisterFacts(doc, answers, '5560360793', NOW)
    expect(facts).toMatchObject({ name: 'Exempel AB', org_number: '5560360793', active: true, business: 'Konsultverksamhet' })
    expect(facts.beneficial_owners).toEqual({
      statement: 'Det finns en eller flera verkliga huvudmän.',
      registered_on: '2020-03-05',
      owners: [{ name: 'Anna Ägare', extent: 'Mer än 75 %' }],
    })
  })

  it('lets no personnummer through: not one beside a name, nor one written into a text', () => {
    const json = JSON.stringify(
      mapRegisterFacts(doc, { ...answers, people: [{ roleByPersonName: 'Bo Ledamot', positionDescription: 'Ledamot', roleByPersonalIdentityNumber: PERSONNUMMER }] }, '5560360793', NOW),
    )
    expect(json).not.toContain(PERSONNUMMER)
    expect(json).not.toContain('19000101-9802')
    expect(json).not.toMatch(/identity_?number/i)
    expect(json).toContain('Bo Ledamot')
  })

  it("never shows an earlier notification's owners as today's: the newest counts, also when it names nobody", () => {
    const none: TICBeneficialOwnerNotificationRaw = { notificationDate: '2025-01-10', statusDescription: 'Det finns ingen verklig huvudman.' }
    expect(mapRegisterFacts(doc, { ...answers, notifications: [named, none] }, '5560360793', NOW).beneficial_owners).toEqual({
      statement: 'Det finns ingen verklig huvudman.',
      registered_on: '2025-01-10',
      owners: [],
    })
    expect(mapRegisterFacts(doc, { ...answers, notifications: [] }, '5560360793', NOW).beneficial_owners).toEqual({ statement: null, registered_on: null, owners: [] })
  })

  it('lists each person once with the positions held now', () => {
    const facts = mapRegisterFacts(
      doc,
      {
        ...answers,
        people: [
          { roleByPersonName: 'Bo Ledamot', positionDescription: 'Ledamot' },
          { roleByPersonName: 'Bo Ledamot', positionDescription: 'Verkställande direktör', positionEnd: '2027-01-01' },
          { roleByPersonName: 'Cia Avgången', positionDescription: 'Ledamot', positionEnd: '2024-01-01' },
          { roleByCompanyName: 'Revisorn AB', positionDescription: 'Revisor' },
        ],
      },
      '5560360793',
      NOW,
    )
    expect(facts.people).toEqual([
      { name: 'Bo Ledamot', roles: ['Ledamot', 'Verkställande direktör'] },
      { name: 'Revisorn AB', roles: ['Revisor'] },
    ])
  })

  // A sole trader struck off at Bolagsverket who trades again: Lens keeps the
  // old firm name and business on the document, and both are former.
  it('gives no firm name or business for a sole trader struck off at Bolagsverket, also while it trades again', () => {
    const registered = {
      ...doc,
      registrationNumber: '1900010198020001',
      names: [{ nameOrIdentifier: 'Gamla Firman', companyNamingType: 'legalName' }],
      legalEntityType: 'Enskild näringsidkare',
      isCeased: false,
    } as TICCompanyDocument
    const factsOf = (d: TICCompanyDocument) => mapRegisterFacts(d, { ...answers, notifications: [] }, '0001019802', NOW)
    expect(factsOf({ ...registered, isCeased: true })).toMatchObject({ name: '', business: null, active: true })
    expect(factsOf(registered)).toMatchObject({ name: 'Gamla Firman', business: 'Konsultverksamhet' })
    // An aktiebolag struck off is the company itself ending: both stay its own.
    expect(factsOf({ ...doc, isCeased: true })).toMatchObject({ name: 'Exempel AB', business: 'Konsultverksamhet' })
  })

  it('remarks on what the register marks red or yellow, newest first, and on a company no longer active', () => {
    const facts = mapRegisterFacts(
      { ...doc, activityStatus: 'isNoLongerActive' },
      {
        ...answers,
        statuses: [
          { statusColor: 'green', companyStatusDescription: { name_SE: 'Är verksam' } },
          { statusColor: 'yellow', companyStatusDescription: { name_SE: 'Likvidation beslutad' }, statusDate: '2025-02-01T00:00:00' },
          { statusColor: 'red', companyStatusDescription: { name_SE: 'Konkurs inledd' }, statusDate: '2026-05-01' },
        ],
      },
      '5560360793',
      NOW,
    )
    expect(facts.active).toBe(false)
    expect(facts.remarks).toEqual([
      { text: 'Konkurs inledd', date: '2026-05-01' },
      { text: 'Likvidation beslutad', date: '2025-02-01' },
    ])
  })
})

describe('fetchRegisterFactsOutcome', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    client.searchCompanyByOrgNumber.mockResolvedValue(doc)
    client.getBeneficialOwners.mockResolvedValue([named])
    client.getRepresentatives.mockResolvedValue({ representatives: [] })
    client.getCompanyStatus.mockResolvedValue([])
  })

  it('charges every call to the kyc budget', async () => {
    const out = await fetchRegisterFactsOutcome('5560360793', { purpose: 'kyc' })
    expect(out.status).toBe('found')
    const ctx = { purpose: 'kyc' }
    expect(client.searchCompanyByOrgNumber).toHaveBeenCalledWith('5560360793', ctx)
    for (const call of [client.getBeneficialOwners, client.getRepresentatives, client.getCompanyStatus]) expect(call).toHaveBeenCalledWith(7, ctx)
  })

  it('leaves a part that failed null, which is not an empty list', async () => {
    client.getRepresentatives.mockRejectedValue(new TICAPIError('down', 500))
    const out = await fetchRegisterFactsOutcome('5560360793')
    expect(out).toMatchObject({ status: 'found', facts: { people: null, remarks: [] } })
  })

  it('answers unavailable without the beneficial owners, and spends nothing more', async () => {
    client.getBeneficialOwners.mockRejectedValue(new TICAPIError('budget', 429, 'RATE_LIMIT_EXCEEDED'))
    await expect(fetchRegisterFactsOutcome('5560360793')).resolves.toEqual({ status: 'unavailable', reason: 'rate_limited' })
    expect(client.getRepresentatives).not.toHaveBeenCalled()
    expect(client.getCompanyStatus).not.toHaveBeenCalled()
  })

  // Lens keeps the former innehavare open-ended on such a firm.
  it('does not ask for the board of a sole trader struck off at Bolagsverket: nobody is registered there now', async () => {
    client.searchCompanyByOrgNumber.mockResolvedValue({ ...doc, legalEntityType: 'Enskild näringsidkare', isCeased: true, activityStatus: 'isActive' })
    client.getRepresentatives.mockResolvedValue({ representatives: [{ roleByPersonName: 'Tidigare Efternamn, Förnamn', positionType: 'IN', positionDescription: 'INNEHAVARE' }] })
    const out = await fetchRegisterFactsOutcome('0001019802')
    expect(out).toMatchObject({ status: 'found', facts: { name: '', people: [] } })
    expect(client.getRepresentatives).not.toHaveBeenCalled()
  })

  it('answers not_found for a number the register does not know', async () => {
    client.searchCompanyByOrgNumber.mockResolvedValue(null)
    await expect(fetchRegisterFactsOutcome('5590009999')).resolves.toEqual({ status: 'not_found' })
  })
})
