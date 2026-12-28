import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../lib/tic-client', () => ({
  searchCompanyByOrgNumber: vi.fn(),
  getCompanyDocuments: vi.fn(),
  getFiscalYears: vi.fn(),
  getPayrolls: vi.fn(),
  getRepresentatives: vi.fn(),
  getCompanyStatus: vi.fn(),
  getBeneficialOwners: vi.fn(),
}))

import { ticExtension } from '../index'
import {
  searchCompanyByOrgNumber,
  getCompanyDocuments,
  getFiscalYears,
  getPayrolls,
  getRepresentatives,
  getCompanyStatus,
  getBeneficialOwners,
} from '../lib/tic-client'
import type { TICCompanyDocument } from '../lib/tic-types'

const mockSearch = vi.mocked(searchCompanyByOrgNumber)
const mockDocuments = vi.mocked(getCompanyDocuments)
const mockFiscalYears = vi.mocked(getFiscalYears)
const mockPayrolls = vi.mocked(getPayrolls)
const mockRepresentatives = vi.mocked(getRepresentatives)
const mockStatus = vi.mocked(getCompanyStatus)
const mockBeneficialOwners = vi.mocked(getBeneficialOwners)

const fetchProfile = ticExtension.services!.fetchCompanyProfile

// The search doc now carries everything we used to pull from dedicated v2
// endpoints: sniCodes, bankAccounts, emailAddresses, phoneNumbers,
// mostRecentSignatory: at the top level. The profile reads those directly.
const mockDoc: TICCompanyDocument = {
  companyId: 42,
  registrationNumber: '5560360793',
  names: [
    { nameOrIdentifier: 'Brand Name', companyNamingType: 'particularName' },
    { nameOrIdentifier: 'Test AB', companyNamingType: 'legalName' },
  ],
  legalEntityType: 'AB',
  // 2000-01-01 in Unix seconds (TIC's native unit; the profile converts to ms)
  registrationDate: 946684800,
  mostRecentPurpose: 'Software development',
  mostRecentRegisteredAddress: {
    streetAddress: 'Storgatan 1',
    postalCode: '111 22',
    city: 'Stockholm',
  },
  isRegisteredForFTax: true,
  isRegisteredForVAT: true,
  isRegisteredForPayroll: false,
  isCeased: false,
  activityStatus: 'isActive',
  cSector: { categoryCode: 1, categoryCodeDescription: 'Privat sektor' },
  cNbrEmployeesInterval: { categoryCode: 3, categoryCodeDescription: '10-49' },
  cTurnoverInterval: { categoryCode: 5, categoryCodeDescription: '10-50 MSEK' },
  mostRecentFinancialSummary: {
    periodStart: 1672531200000,
    periodEnd: 1704067200000,
    isAudited: true,
    rs_NetSalesK: 15000,
    rs_OperatingProfitOrLossK: 2500,
    bs_TotalAssetsK: 8000,
    fn_NumberOfEmployees: 12,
    km_OperatingMargin: 16.7,
    km_NetProfitMargin: 12.3,
    km_EquityAssetsRatio: 45.2,
  },
  sniCodes: [
    { rank: 1, sni_2007Code: '62010', sni_2007Name: 'Dataprogrammering', sni_2007Section: 'J' },
  ],
  bankAccounts: [{ accountNumber: '1234567', bankAccountType: 'bankgiro' }],
  emailAddresses: [{ emailAddress: 'info@test.se', emailAddressType: 'general' }],
  phoneNumbers: [{ phoneNumberFormatted: '08-1234567' }],
  mostRecentSignatory: {
    signatureDescription: 'Firman tecknas av styrelsen.',
    firstSeenAt: 1700000000,
  },
}

function mockKeptSupplementary() {
  mockBeneficialOwners.mockResolvedValue([])
  mockDocuments.mockResolvedValue([
    {
      id: 'FRF_abc123',
      type: 'annualReport',
      financialReportMetadata: {
        arrivalDate: '2024-06-15',
        registrationDate: '2024-07-01',
        periodStart: '2023-01-01',
        periodEnd: '2023-12-31',
        isInterimReport: false,
        isConsolidatedAccounts: false,
        auditor: 'Jane Auditor',
        auditorFullName: 'Jane Auditor (FAR)',
        auditCompanyName: 'Big Audit AB',
      },
    },
    {
      id: 'FRF_xyz999',
      type: 'minutes',
      financialReportMetadata: {},
    },
  ])
  mockFiscalYears.mockResolvedValue([
    {
      startMonthDay: '01-01',
      endMonthDay: '12-31',
      startEndDescription: 'Jan-Dec',
      lastUpdatedAtUtc: '2024-06-01T00:00:00Z',
    },
    {
      startMonthDay: '07-01',
      endMonthDay: '06-30',
      startEndDescription: 'Jul-Jun',
      lastUpdatedAtUtc: '2020-01-01T00:00:00Z',
    },
  ])
  mockPayrolls.mockResolvedValue({
    payroll2: [
      {
        companyPayroll2Id: 1,
        periodStart: '2023-01-01',
        periodEnd: '2023-12-31',
        numberOfEmployees: 12,
        sumPayrollTax: 250_000,
        calculatedPersonnelCosts: 6_000_000,
        personnelCostsInAnnualReport: 5_950_000,
        deviation: 0.008,
        numberOfLateFeesForPeriod: 0,
      },
    ],
    payrolls: [],
  })
  mockRepresentatives.mockResolvedValue({
    representativeInformation: [
      {
        companyRepresentativeInformationId: 1,
        numberOfBoardMembers: 3,
        numberOfDeputyBoardMembers: 1,
        hasVacancy: false,
        lastUpdatedAtUtc: '2024-06-01T00:00:00Z',
      },
    ],
    representatives: [
      {
        companyPersonId: 100,
        positionType: 'ceo',
        positionDescription: 'Verkställande direktör',
        positionStart: '2022-01-01T00:00:00Z',
        positionEnd: null,
        roleByPersonName: 'Anna Andersson',
      },
      {
        companyPersonId: 101,
        positionType: 'boardMember',
        positionDescription: 'Styrelseledamot',
        positionStart: '2020-06-01T00:00:00Z',
        positionEnd: '2021-12-31T00:00:00Z',
        roleByPersonName: 'Old Member',
      },
    ],
  })
  mockStatus.mockResolvedValue([
    {
      companyStatusId: 1,
      companyStatusType: 'isActive',
      companyStatusDescription: { code: 'isActive', name_SE: 'Aktivt', isCeased: false },
      statusDate: '2023-01-01T00:00:00Z',
      statusColor: 'green',
    },
  ])
}

describe('TIC company profile (fetchCompanyProfile service)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('carries the SNI 2025 codes when the document also lists the old SNI 2007 ones', async () => {
    mockSearch.mockResolvedValue({
      ...mockDoc,
      sniCodes: [
        { rank: 1, sni_2007Code: '62010', sni_2007Name: 'Dataprogrammering', sni_2007Section: 'J' },
        { rank: 2, sni_2025Code: '85510', sni_2025Name: 'Sport- och fritidsutbildning', sni_2025Section: 'Q' },
        { rank: 1, sni_2025Code: '62100', sni_2025Name: 'Dataprogrammering', sni_2025Section: 'K' },
      ],
    })
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')
    expect(data.sniCodes).toEqual([
      { code: '62100', name: 'Dataprogrammering' },
      { code: '85510', name: 'Sport- och fritidsutbildning' },
    ])
  })

  it('returns full profile on happy path', async () => {
    mockSearch.mockResolvedValue(mockDoc)
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')
    expect(data.companyId).toBe(42)
    expect(data.orgNumber).toBe('5560360793')
    expect(data.companyName).toBe('Test AB')
    expect(data.legalEntityType).toBe('AB')
    // Converted from the doc's Unix seconds to a millisecond epoch.
    expect(data.registrationDate).toBe(946684800000)
    expect(data.activityStatus).toBe('isActive')
    expect(data.purpose).toBe('Software development')
    expect(data.address).toEqual({
      street: 'Storgatan 1',
      postalCode: '111 22',
      city: 'Stockholm',
    })
    expect(data.registration).toEqual({ fTax: true, vat: true, payroll: false })
    expect(data.sector).toEqual({ code: 1, description: 'Privat sektor' })
    expect(data.employeeRange).toBe('10-49')
    expect(data.turnoverRange).toBe('10-50 MSEK')
    expect(data.email).toBe('info@test.se')
    expect(data.phone).toBe('08-1234567')
    expect(data.sniCodes).toEqual([{ code: '62010', name: 'Dataprogrammering' }])
    expect(data.bankAccounts).toEqual([
      { type: 'bankgiro', accountNumber: '1234567', bic: null },
    ])
    // Every detail call answered.
    expect(data.incompleteSections).toEqual([])
    expect(data.fetchedAt).toBeDefined()
  })

  it('answers null when TIC has no such company', async () => {
    mockSearch.mockResolvedValue(null)
    expect(await fetchProfile('000000-0000')).toBeNull()
  })

  it('maps activityStatus to "ceased" when isCeased is true', async () => {
    mockSearch.mockResolvedValue({ ...mockDoc, isCeased: true, activityStatus: 'isNoLongerActive' })
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')
    expect(data.activityStatus).toBe('ceased')
  })

  it('keeps the register\'s own state for a company that is inactive but not struck off', async () => {
    mockSearch.mockResolvedValue({ ...mockDoc, isCeased: false, activityStatus: 'isNoLongerActive' })
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')
    expect(data.activityStatus).toBe('isNoLongerActive')
  })

  it('keeps activityStatus when a stale isCeased disagrees with an active firm', async () => {
    mockSearch.mockResolvedValue({ ...mockDoc, isCeased: true, activityStatus: 'isActive' })
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')
    expect(data.activityStatus).toBe('isActive')
  })

  // A sole trader whose firm name Bolagsverket struck off years ago and who
  // trades again (SCB "Är verksam", F-skatt and moms). Lens keeps the old
  // firm name and business and the innehavare registered with them, under the
  // owner's name at the time and with no end date: all belong to the
  // registration that ended, and the Bolagsuppgifter panel showed them as the
  // firm's today.
  const soleTraderDoc = {
    ...mockDoc,
    registrationNumber: '1900010198020001',
    names: [{ nameOrIdentifier: 'Gamla Firman', companyNamingType: 'legalName' }],
    legalEntityType: 'Enskild näringsidkare',
    mostRecentPurpose: 'Handel med begagnade cyklar',
    activityStatus: 'isActive',
  }
  const soleTraderBoard = {
    representatives: [
      { positionType: 'IN', positionDescription: 'INNEHAVARE', positionStart: '2016-04-05T00:00:00', positionEnd: null, roleByPersonName: 'Tidigare Efternamn, Förnamn' },
    ],
  }

  it('gives a sole trader struck off at Bolagsverket neither the former firm name, business nor innehavare', async () => {
    mockSearch.mockResolvedValue({ ...soleTraderDoc, isCeased: true })
    mockKeptSupplementary()
    mockRepresentatives.mockResolvedValue(soleTraderBoard)

    const data = await fetchProfile('000101-9802')

    expect(data.companyName).toBe('')
    expect(data.purpose).toBeNull()
    expect(data.representatives).toEqual([])
    // What is the firm's own today stays: its SNI codes and its registrations.
    expect(data.sniCodes).toHaveLength(1)
    expect(data.registration).toEqual({ fTax: true, vat: true, payroll: false })
    expect(data.activityStatus).toBe('isActive')
    // Known without asking: not paid for, and not a section to fill in later
    // from an older snapshot that still holds the former innehavare.
    expect(mockRepresentatives).not.toHaveBeenCalled()
    expect(data.incompleteSections).toEqual([])
  })

  it('keeps the name, the business and the people of a sole trader whose registration stands', async () => {
    mockSearch.mockResolvedValue({ ...soleTraderDoc, isCeased: false })
    mockKeptSupplementary()
    mockRepresentatives.mockResolvedValue(soleTraderBoard)

    const data = await fetchProfile('000101-9802')
    expect(data.companyName).toBe('Gamla Firman')
    expect(data.purpose).toBe('Handel med begagnade cyklar')
    expect(data.representatives).toHaveLength(1)
  })

  it('keeps the name, the business and the people of an aktiebolag that is struck off: the company itself ended', async () => {
    mockSearch.mockResolvedValue({ ...mockDoc, isCeased: true, activityStatus: 'isNoLongerActive' })
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')
    expect(data.companyName).toBe('Test AB')
    expect(data.purpose).toBe('Software development')
    expect(data.representatives.map((r: { name: string | null }) => r.name)).toEqual(['Anna Andersson'])
  })

  it('includes financial summary from company document', async () => {
    mockSearch.mockResolvedValue(mockDoc)
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')

    expect(data.financials).toEqual({
      periodStart: 1672531200000,
      periodEnd: 1704067200000,
      netSalesK: 15000,
      operatingProfitK: 2500,
      totalAssetsK: 8000,
      numberOfEmployees: 12,
      operatingMargin: 16.7,
      netProfitMargin: 12.3,
      equityAssetsRatio: 45.2,
    })
  })

  it('maps v2 documents (annualReport only) to financial-report summaries', async () => {
    mockSearch.mockResolvedValue(mockDoc)
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')

    expect(data.financialReports).toHaveLength(1)
    expect(data.financialReportsComplete).toBe(true)
    expect(data.financialReports[0]).toMatchObject({
      title: 'Årsredovisning',
      periodStart: '2023-01-01',
      periodEnd: '2023-12-31',
      arrivalDate: '2024-06-15',
      isInterimReport: false,
      isAudited: true,
    })
  })

  // The closed-year reopen gate reads a report without dates by its place.
  it('keeps the order of the annual reports, also of one without dates', async () => {
    mockSearch.mockResolvedValue(mockDoc)
    mockKeptSupplementary()
    mockDocuments.mockResolvedValue([
      { id: 'FRF_4', type: 'annualReport' },
      { id: 'FRF_3', type: 'annualReport', financialReportMetadata: { periodEnd: '2024-12-31' } },
      { id: 'FRF_m', type: 'minutes' },
      { id: 'FRF_2', type: 'annualReport', financialReportMetadata: {} },
      { id: 'FRF_1', type: 'annualReport', financialReportMetadata: { periodEnd: '2022-12-31' } },
    ])

    const data = await fetchProfile('556036-0793')
    expect(data.financialReports.map((r: { periodEnd?: string }) => r.periodEnd ?? null)).toEqual([
      null, '2024-12-31', null, '2022-12-31',
    ])
  })

  it('handles missing financial summary gracefully', async () => {
    const docWithoutFinancials = { ...mockDoc, mostRecentFinancialSummary: undefined }
    mockSearch.mockResolvedValue(docWithoutFinancials)
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')

    expect(data.financials).toBeNull()
  })

  it('degrades gracefully when remaining Phase 2 calls fail', async () => {
    // Doc still provides bankAccounts/sniCodes/email/phone/purpose/signatory:
    // only the kept Phase 2 endpoints can now fail.
    mockSearch.mockResolvedValue(mockDoc)
    mockDocuments.mockRejectedValue(new Error('timeout'))
    mockFiscalYears.mockRejectedValue(new Error('timeout'))
    mockPayrolls.mockRejectedValue(new Error('timeout'))
    mockRepresentatives.mockRejectedValue(new Error('timeout'))
    mockStatus.mockRejectedValue(new Error('timeout'))
    mockBeneficialOwners.mockRejectedValue(new Error('timeout'))

    const data = await fetchProfile('556036-0793')
    expect(data.companyName).toBe('Test AB')
    // These come from the search doc, so they survive Phase 2 failures
    expect(data.bankAccounts).toHaveLength(1)
    expect(data.sniCodes).toHaveLength(1)
    expect(data.email).toBe('info@test.se')
    expect(data.phone).toBe('08-1234567')
    expect(data.purpose).toBe('Software development')
    expect(data.signatory).toEqual([{ description: 'Firman tecknas av styrelsen.' }])
    // These come from Phase 2, so they degrade to empty
    expect(data.financialReports).toEqual([])
    // ...and the empty report list says it is not the full answer.
    expect(data.financialReportsComplete).toBe(false)
    expect(data.fiscalYear).toBeNull()
    expect(data.fiscalYearHistory).toEqual([])
    expect(data.board).toBeNull()
    expect(data.representatives).toEqual([])
    expect(data.payrolls).toEqual([])
    expect(data.statuses).toEqual([])
    // ...and the profile names every key that is empty because a call failed.
    expect(data.incompleteSections).toEqual([
      'financialReports',
      'financialReportsComplete',
      'fiscalYear',
      'fiscalYearHistory',
      'payrolls',
      'board',
      'representatives',
      'statuses',
      'beneficialOwners',
    ])
  })

  // A sole trader's org number is the owner's personnummer.
  it('logs its failed calls with the number of a company, never with a person\'s', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockSearch.mockResolvedValue(mockDoc)
    mockKeptSupplementary()
    mockStatus.mockRejectedValue(new Error('timeout'))

    await fetchProfile('556036-0793')
    expect(JSON.stringify(warn.mock.calls)).toContain('5560360793')

    warn.mockClear()
    await fetchProfile('900101-2385')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/900101|2385/)
    warn.mockRestore()
  })

  it('lists only the sections whose call failed', async () => {
    // What a spent budget looks like: the search document comes from the
    // shared cache, a detail call is refused with the rate-limit error.
    mockSearch.mockResolvedValue(mockDoc)
    mockKeptSupplementary()
    mockRepresentatives.mockRejectedValue(new Error('TIC call budget exhausted (total)'))
    mockStatus.mockRejectedValue(new Error('TIC call budget exhausted (total)'))

    const data = await fetchProfile('556036-0793')

    expect(data.incompleteSections).toEqual(['board', 'representatives', 'statuses'])
    expect(data.fiscalYear).not.toBeNull()
  })

  it('exposes fiscal year, payroll history, signatory, board, representatives and status', async () => {
    mockSearch.mockResolvedValue(mockDoc)
    mockKeptSupplementary()

    const data = await fetchProfile('556036-0793')

    expect(data.fiscalYear).toEqual({
      startMonthDay: '01-01',
      endMonthDay: '12-31',
      description: 'Jan-Dec',
    })
    expect(data.fiscalYearHistory).toHaveLength(2)
    expect(data.fiscalYearHistory[0]).toMatchObject({ startMonthDay: '01-01', endMonthDay: '12-31' })

    expect(data.signatory).toEqual([{ description: 'Firman tecknas av styrelsen.' }])

    expect(data.board).toMatchObject({
      numberOfBoardMembers: 3,
      numberOfDeputyBoardMembers: 1,
      hasVacancy: false,
    })

    expect(data.representatives).toHaveLength(1)
    expect(data.representatives[0]).toMatchObject({
      name: 'Anna Andersson',
      positionType: 'ceo',
      positionDescription: 'Verkställande direktör',
    })

    expect(data.payrolls).toHaveLength(1)
    expect(data.payrolls[0]).toMatchObject({
      numberOfEmployees: 12,
      sumPayrollTax: 250_000,
      deviation: 0.008,
    })

    expect(data.statuses).toEqual([
      {
        code: 'isActive',
        description: 'Aktivt',
        color: 'green',
        statusDate: '2023-01-01T00:00:00Z',
        isCeased: false,
      },
    ])
  })

  it('sets financials to null when no optional fields present', async () => {
    const minimalDoc: TICCompanyDocument = {
      companyId: 99,
      registrationNumber: '1234567890',
      names: [{ nameOrIdentifier: 'Minimal AB', companyNamingType: 'name' }],
      legalEntityType: 'AB',
      registrationDate: 0,
    }
    mockSearch.mockResolvedValue(minimalDoc)
    mockDocuments.mockResolvedValue(null)
    mockFiscalYears.mockResolvedValue(null)
    mockPayrolls.mockResolvedValue(null)
    mockRepresentatives.mockResolvedValue(null)
    mockStatus.mockResolvedValue(null)
    mockBeneficialOwners.mockResolvedValue(null)

    const data = await fetchProfile('1234567890')

    expect(data.companyName).toBe('Minimal AB')
    expect(data.activityStatus).toBeNull()
    expect(data.address).toBeNull()
    expect(data.registration).toEqual({ fTax: false, vat: false, payroll: false })
    expect(data.sector).toBeNull()
    expect(data.employeeRange).toBeNull()
    expect(data.turnoverRange).toBeNull()
    expect(data.financials).toBeNull()
    expect(data.financialReports).toEqual([])
    expect(data.fiscalYear).toBeNull()
    expect(data.fiscalYearHistory).toEqual([])
    expect(data.signatory).toEqual([])
    expect(data.board).toBeNull()
    expect(data.representatives).toEqual([])
    expect(data.payrolls).toEqual([])
    expect(data.statuses).toEqual([])
    // Calls that answered "nothing" are complete answers, not failures.
    expect(data.incompleteSections).toEqual([])
  })
})
