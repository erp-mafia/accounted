/**
 * The upload service: the INK2 built inside the SIE read lease, sent on the
 * caller's own token with the company as filframställare, the package archived
 * when it may have reached Skatteverket, and every attempt recorded.
 * Skatteverket, the documents service and track H1's builders are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const leaseMock = vi.fn()
vi.mock('@/lib/import/sie-period-read', () => ({
  withSIEPeriodRead: (...args: unknown[]) => leaseMock(...args),
}))

const generateMock = vi.fn()
vi.mock('@/lib/reports/ink2/ink2-engine', () => ({
  generateINK2Declaration: (...args: unknown[]) => generateMock(...args),
}))

const generateInk3Mock = vi.fn()
vi.mock('@/lib/reports/ink3/ink3-engine', () => ({
  generateInk3Underlag: (...args: unknown[]) => generateInk3Mock(...args),
}))

const buildXbrlMock = vi.fn()
const buildInk3XbrlMock = vi.fn()
const packageMock = vi.fn()
vi.mock('@/lib/reports/income-tax-xbrl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/income-tax-xbrl')>()),
  buildInk2Xbrl: (...args: unknown[]) => buildXbrlMock(...args),
  buildInk3Xbrl: (...args: unknown[]) => buildInk3XbrlMock(...args),
  buildIncomeTaxPackage: (...args: unknown[]) => packageMock(...args),
}))

const uploadDocumentMock = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: (...args: unknown[]) => uploadDocumentMock(...args),
}))

const sendMock = vi.fn()
vi.mock('../lib/income-tax-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-client')>()),
  uploadIncomeTaxUnderlag: (...args: unknown[]) => sendMock(...args),
}))

const recordMock = vi.fn()
vi.mock('../lib/income-tax-submissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-submissions')>()),
  recordIncomeTaxSubmission: (...args: unknown[]) => recordMock(...args),
}))

import { SkatteverketUnavailableError } from '../lib/api-client'
import {
  buildIncomeTaxUnderlag,
  incomeTaxUploadUnansweredSv,
  uploadIncomeTaxReturn,
  xbrlSha256,
} from '../lib/income-tax-upload'

/** The declaration the mocked INK2 engine answers: one warning, and a result not in eget kapital. */
const DECLARATION = {
  companyInfo: { companyName: 'Testbolaget AB', postalCode: '111 22', city: 'Stockholm' },
  resultNotInEquity: 18_000.4,
  warnings: ['Konto 1110 visar byggnader eller mark.'],
  fiscalYear: { isClosed: false },
}

const CTX = { supabase: { from: vi.fn() } as never, companyId: 'company-1', userId: 'user-1' }
const YEAR = { fiscalPeriodId: 'fp-1', raTom: '2025-12-31', form: 'INK2' as const, idPers: '165560000000' }
const XBRL = '<xbrli:xbrl/>'
const PACKAGE_BASE64 = Buffer.from('PK zip bytes').toString('base64')
const CONTACT = { namn: 'Testbolaget AB', kontaktperson: 'Test Testsson', epost: 'test@example.se' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1')
  leaseMock.mockImplementation(async (_supabase: unknown, _companyId: string, _purpose: string, read: () => unknown) => read())
  generateMock.mockResolvedValue(DECLARATION)
  buildXbrlMock.mockReturnValue(XBRL)
  packageMock.mockResolvedValue({ base64: PACKAGE_BASE64, byteLength: 12 })
  uploadDocumentMock.mockResolvedValue({ id: 'doc-1' })
  sendMock.mockResolvedValue({ kind: 'saved', mottaget: 'e525c595', signingUrl: 'https://www7.skatteverket.se/x' })
  recordMock.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('buildIncomeTaxUnderlag', () => {
  it('builds the INK2 from the books inside the SIE read lease, with what the send step checks', async () => {
    await expect(buildIncomeTaxUnderlag(CTX, YEAR)).resolves.toEqual({
      xbrl: XBRL,
      companyName: 'Testbolaget AB',
      check: { warnings: ['Konto 1110 visar byggnader eller mark.'], resultNotInEquity: 18_000.4, isClosed: false },
    })
    expect(leaseMock).toHaveBeenCalledWith(CTX.supabase, 'company-1', 'report_export', expect.any(Function))
    expect(generateMock).toHaveBeenCalledWith(CTX.supabase, 'company-1', 'fp-1')
  })

  it("builds an INK3 from the förening's INK3 underlag, inside the same lease", async () => {
    const underlag = {
      companyInfo: { companyName: 'Testföreningen', orgNumber: null },
      blanketter: ['INK3SUF'],
      warnings: ['En varning.'],
      resultNotInEquity: 500,
      fiscalYear: { isClosed: true },
    }
    generateInk3Mock.mockResolvedValue(underlag)
    buildInk3XbrlMock.mockReturnValue('<ink3/>')

    await expect(buildIncomeTaxUnderlag(CTX, { ...YEAR, form: 'INK3' })).resolves.toEqual({
      xbrl: '<ink3/>',
      companyName: 'Testföreningen',
      check: { warnings: ['En varning.'], resultNotInEquity: 0, isClosed: true },
    })
    expect(leaseMock).toHaveBeenCalledWith(CTX.supabase, 'company-1', 'report_export', expect.any(Function))
    expect(generateInk3Mock).toHaveBeenCalledWith(CTX.supabase, 'company-1', 'fp-1')
    expect(buildInk3XbrlMock).toHaveBeenCalledWith(underlag)
    expect(generateMock).not.toHaveBeenCalled()
  })
})

describe('uploadIncomeTaxReturn', () => {
  it("sends the package on the caller's own token with the company as filframställare, archives it and records the attempt", async () => {
    const result = await uploadIncomeTaxReturn(CTX, YEAR, { xbrl: XBRL }, CONTACT)

    expect(result).toEqual({ kind: 'saved', mottaget: 'e525c595', signingUrl: 'https://www7.skatteverket.se/x' })
    expect(packageMock).toHaveBeenCalledWith({ form: 'INK2', xbrl: XBRL })
    expect(sendMock).toHaveBeenCalledWith(
      { mode: 'user', supabase: CTX.supabase, userId: 'user-1', companyId: 'company-1' },
      {
        idPers: '165560000000',
        raTom: '2025-12-31',
        filframstallare: { ...CONTACT, orgnr: '165560000000' },
        deklarationspaket: PACKAGE_BASE64,
      },
      { companyId: 'company-1', userId: 'user-1' },
    )
    const [, , , file, metadata] = uploadDocumentMock.mock.calls[0]
    expect(file).toMatchObject({ name: 'INK2_2025-12-31_till_Skatteverket.zip', type: 'application/zip' })
    expect(Buffer.from(file.buffer).toString()).toBe('PK zip bytes')
    expect(metadata).toEqual({ upload_source: 'system', extractionOwner: 'none' })
    expect(recordMock).toHaveBeenCalledWith(CTX.supabase, {
      companyId: 'company-1',
      fiscalPeriodId: 'fp-1',
      form: 'INK2',
      raTom: '2025-12-31',
      taxonomyVersion: '2024-09-12',
      environment: 'test',
      result,
      xbrlSha256: xbrlSha256(XBRL),
      documentId: 'doc-1',
      userId: 'user-1',
    })
  })

  it("records the service the API's own base URL names, whatever the moms API's says", async () => {
    vi.stubEnv('SKATTEVERKET_API_BASE_URL', 'https://api.test.skatteverket.se/momsdeklaration/v1')
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1')

    await uploadIncomeTaxReturn(CTX, YEAR, { xbrl: XBRL }, CONTACT)

    expect(recordMock).toHaveBeenCalledWith(CTX.supabase, expect.objectContaining({ environment: 'production' }))
  })

  it('archives nothing when Skatteverket refused the underlag: nothing was kept there', async () => {
    sendMock.mockResolvedValue({ kind: 'refused', httpStatus: 400, messageSv: 'x', errors: ['fel'] })

    await uploadIncomeTaxReturn(CTX, YEAR, { xbrl: XBRL }, CONTACT)

    expect(uploadDocumentMock).not.toHaveBeenCalled()
    expect(recordMock).toHaveBeenCalledWith(CTX.supabase, expect.objectContaining({ documentId: null }))
  })

  it('takes no answer as unknown, archives the package and records it', async () => {
    sendMock.mockRejectedValue(new SkatteverketUnavailableError(new Error('timeout')))

    const result = await uploadIncomeTaxReturn(CTX, YEAR, { xbrl: XBRL }, CONTACT)

    expect(result).toEqual({ kind: 'unknown', messageSv: incomeTaxUploadUnansweredSv() })
    expect(result.kind === 'unknown' && result.messageSv).toContain('oklart om underlaget hann sparas')
    expect(uploadDocumentMock).toHaveBeenCalledTimes(1)
    expect(recordMock).toHaveBeenCalledWith(CTX.supabase, expect.objectContaining({ result, documentId: 'doc-1' }))
  })

  it('still records the attempt when the archive fails, and lets any other failure through unrecorded', async () => {
    uploadDocumentMock.mockRejectedValue(new Error('storage down'))
    await uploadIncomeTaxReturn(CTX, YEAR, { xbrl: XBRL }, CONTACT)
    expect(recordMock).toHaveBeenCalledWith(CTX.supabase, expect.objectContaining({ documentId: null }))

    recordMock.mockClear()
    sendMock.mockRejectedValue(new Error('a bug'))
    await expect(uploadIncomeTaxReturn(CTX, YEAR, { xbrl: XBRL }, CONTACT)).rejects.toThrow('a bug')
    expect(recordMock).not.toHaveBeenCalled()
  })
})

describe('xbrlSha256', () => {
  it('is the hex sha256 of the instance', () => {
    expect(xbrlSha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})
