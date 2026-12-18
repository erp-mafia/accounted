/**
 * The Inkomstdeklaration 2-4 client: what it sends (Tjänstebeskrivning v1.04
 * avsnitt 4.1 and 5.6, RAML 1.0.3), and how it reads each of Skatteverket's
 * answers (avsnitt 5.7 and the Exempel tab of Utvecklarportalen). Every call
 * to Skatteverket is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const requestMock = vi.fn()
vi.mock('../lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api-client')>()),
  skvRequestWithAuth: (...args: unknown[]) => requestMock(...args),
}))

const storedScope = vi.fn()
vi.mock('../lib/token-store', () => ({
  getStoredScope: (...args: unknown[]) => storedScope(...args),
}))

import { SkatteverketAuthError } from '../lib/api-client'
import {
  getIncomeTaxStatuses,
  INCOME_TAX_SCOPE_MISSING_SV,
  INCOME_TAX_STATUS_ROLE_MISSING_SV,
  INCOME_TAX_UPLOAD_FORBIDDEN_SV,
  signingUrlOf,
  statusForYear,
  uploadIncomeTaxUnderlag,
  validationErrorsOf,
  type IncomeTaxUploadInput,
} from '../lib/income-tax-client'

const TEST_BASE = 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1'
const PROD_BASE = 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1'
const ID_PERS = '165560000000'
const AUTH = { mode: 'user', supabase: {}, userId: 'user-1', companyId: 'company-1' } as never
const ACTOR = { companyId: 'company-1', userId: 'user-1' }
const DEEP_LINK = 'https://www7.skatteverket.se/portal/foretag-inkomstdeklaration-granska-och-skicka-in'

function input(overrides: Partial<IncomeTaxUploadInput> = {}): IncomeTaxUploadInput {
  return {
    idPers: ID_PERS,
    raTom: '2026-12-31',
    filframstallare: {
      orgnr: ID_PERS,
      namn: 'Testbolaget AB',
      kontaktperson: 'Test Testsson',
      epost: 'test@example.se',
    },
    deklarationspaket: 'UEsDBAoAAAAAAA==',
    ...overrides,
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

beforeEach(() => {
  requestMock.mockReset()
  storedScope.mockReset()
  storedScope.mockResolvedValue('momsdeklaration inkforetag ska agd')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', TEST_BASE)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('uploadIncomeTaxUnderlag: the request', () => {
  it('posts exactly the schema keys to the year, the orgnr as an integer, with Accept and the software header', async () => {
    requestMock.mockResolvedValue(json({ url: DEEP_LINK, mottaget: 'e525c595-f2cd-4aec-a28c-2cd381c83d64' }))

    await uploadIncomeTaxUnderlag(AUTH, input({ filframstallare: { ...input().filframstallare, telefon: '0701234567' } }), ACTOR)

    const [auth, method, path, audit, body, options] = requestMock.mock.calls[0]
    expect(auth).toBe(AUTH)
    expect(method).toBe('POST')
    expect(path).toBe('/165560000000/perioder/2026-12-31/deklarationsunderlag')
    expect(audit).toMatchObject({ endpoint: 'income-tax/upload', agRegistreradId: ID_PERS, companyId: 'company-1', userId: 'user-1' })
    expect(body).toEqual({
      filframstallareOrgnr: 165560000000,
      filframstallareNamn: 'Testbolaget AB',
      filframstallareKontaktperson: 'Test Testsson',
      filframstallareEpost: 'test@example.se',
      filframstallareTelefon: '0701234567',
      deklarationspaket: 'UEsDBAoAAAAAAA==',
    })
    expect(typeof (body as { filframstallareOrgnr: unknown }).filframstallareOrgnr).toBe('number')
    expect(options).toMatchObject({ baseUrl: TEST_BASE, accept: 'application/json', timeoutMs: 50_000 })
    expect(options.clientSoftware).toMatch(/^Accounted\//)
  })

  it('leaves out an empty telefon, and waits 35 s against production', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', `${PROD_BASE}/`)
    requestMock.mockResolvedValue(json({ url: DEEP_LINK, mottaget: 'id' }))

    await uploadIncomeTaxUnderlag(AUTH, input({ filframstallare: { ...input().filframstallare, telefon: null } }), ACTOR)

    const [, , , , body, options] = requestMock.mock.calls[0]
    expect(Object.keys(body as object)).not.toContain('filframstallareTelefon')
    expect(options).toMatchObject({ baseUrl: PROD_BASE, timeoutMs: 35_000 })
  })

  it('refuses input the schema would refuse, without calling Skatteverket', async () => {
    await expect(uploadIncomeTaxUnderlag(AUTH, input({ idPers: '5560000000' }), ACTOR)).rejects.toThrow(/idPers/)
    await expect(uploadIncomeTaxUnderlag(AUTH, input({ raTom: '2026-12-32' }), ACTOR)).rejects.toThrow(/raTom/)
    await expect(
      uploadIncomeTaxUnderlag(AUTH, input({ filframstallare: { ...input().filframstallare, epost: 'not-an-address' } }), ACTOR),
    ).rejects.toThrow(/epost/)
    await expect(
      uploadIncomeTaxUnderlag(AUTH, input({ filframstallare: { ...input().filframstallare, telefon: '0701234567890123' } }), ACTOR),
    ).rejects.toThrow(/telefon/)
    await expect(uploadIncomeTaxUnderlag(AUTH, input({ deklarationspaket: 'not base64!' }), ACTOR)).rejects.toThrow(
      /deklarationspaket/,
    )
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('refuses a token Skatteverket granted without inkforetag before any call, without asking for a new consent', async () => {
    storedScope.mockResolvedValue('momsdeklaration ska agd agdredovisningperiod')

    const err = await uploadIncomeTaxUnderlag(AUTH, input(), ACTOR).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(SkatteverketAuthError)
    expect((err as SkatteverketAuthError).code).toBe('ACCESS_DENIED')
    expect((err as SkatteverketAuthError).detail).toBe('SCOPE_NOT_GRANTED')
    expect((err as SkatteverketAuthError).message).toBe(INCOME_TAX_SCOPE_MISSING_SV)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('lets the call decide when no scope was recorded', async () => {
    storedScope.mockResolvedValue(null)
    requestMock.mockResolvedValue(json({ url: DEEP_LINK, mottaget: 'id' }))

    await expect(uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)).resolves.toMatchObject({ kind: 'saved' })
  })

  it('hands a base URL that is no URL to the transport, whose https check refuses it', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'not a url')
    requestMock.mockResolvedValue(json({ url: DEEP_LINK, mottaget: 'id' }))

    await uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)

    expect(requestMock.mock.calls[0][5]).toMatchObject({ baseUrl: 'not a url', timeoutMs: 35_000 })
  })

  it('is a bug to call it while the API is off', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    await expect(uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)).rejects.toThrow(/is not set/)
    expect(requestMock).not.toHaveBeenCalled()
  })
})

describe('uploadIncomeTaxUnderlag: the answers', () => {
  it('200: saved, with the deep link trimmed as Skatteverket sends it with spaces', async () => {
    requestMock.mockResolvedValue(json({ url: ` ${DEEP_LINK} `, mottaget: 'e525c595-f2cd-4aec-a28c-2cd381c83d64' }))

    await expect(uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)).resolves.toEqual({
      kind: 'saved',
      mottaget: 'e525c595-f2cd-4aec-a28c-2cd381c83d64',
      signingUrl: DEEP_LINK,
    })
  })

  it('200 without an https link: saved, with no link to show', async () => {
    requestMock.mockResolvedValue(json({ url: 'javascript:alert(1)', mottaget: 'id' }))
    await expect(uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)).resolves.toEqual({ kind: 'saved', mottaget: 'id', signingUrl: null })
  })

  it('400 with findings as objects (Tjänstebeskrivning 5.7): refused, each detail listed', async () => {
    requestMock.mockResolvedValue(
      json(
        {
          errors: [
            { id: 'icc-test-ap2', detail: 'Identifier 5560000000 är inte deklarant 5128000402' },
            { id: 'icc-test-ap2', detail: 'Organisationsnummer 5560000000 matchar inte deklarant 5128000402' },
          ],
        },
        400,
      ),
    )

    const outcome = await uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)

    expect(outcome).toMatchObject({
      kind: 'refused',
      httpStatus: 400,
      errors: [
        'Identifier 5560000000 är inte deklarant 5128000402',
        'Organisationsnummer 5560000000 matchar inte deklarant 5128000402',
      ],
    })
    expect(outcome.kind === 'refused' && outcome.messageSv).toContain('inget är sparat hos Skatteverket')
  })

  it('400 with findings as strings (the Exempel tab): refused, the file path left out', async () => {
    requestMock.mockResolvedValue(
      json({ errors: ['xbrl_demo/reports/ink2.xbrl: Identifier 5128000402 är inte deklarant 5660250134'] }, 400),
    )

    await expect(uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)).resolves.toMatchObject({
      kind: 'refused',
      errors: ['Identifier 5128000402 är inte deklarant 5660250134'],
    })
  })

  it("400 with a message (No map named 'reports' found): our request was wrong, nothing saved", async () => {
    requestMock.mockResolvedValue(json({ message: "No map named 'reports' found" }, 400))

    const outcome = await uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)

    expect(outcome.kind).toBe('request_refused')
    expect(outcome.kind === 'request_refused' && outcome.messageSv).toContain('inget är sparat hos Skatteverket')
  })

  it.each([405, 406, 415])('%i: our request was wrong', async (status) => {
    requestMock.mockResolvedValue(json({ message: 'x' }, status))
    await expect(uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)).resolves.toMatchObject({
      kind: 'request_refused',
      httpStatus: status,
    })
  })

  it('404: no räkenskapsår ends on that day at Skatteverket', async () => {
    requestMock.mockResolvedValue(json({ message: 'Not found' }, 404))

    const outcome = await uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)

    expect(outcome.kind).toBe('not_found')
    expect(outcome.kind === 'not_found' && outcome.messageSv).toContain('2026-12-31')
  })

  it('503 for a period not open yet: the opening day from Retry-After', async () => {
    requestMock.mockResolvedValue(
      new Response('Service not available: Period 2026P4 har inte öppnat för inlämning. Försök igen 2027-01-07', {
        status: 503,
        headers: { 'Retry-After': '2027-01-07' },
      }),
    )

    const outcome = await uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)

    expect(outcome).toMatchObject({ kind: 'not_open', httpStatus: 503, opensOn: '2027-01-07' })
    expect(outcome.kind === 'not_open' && outcome.messageSv).toContain('Skatteverket tar emot från 2027-01-07')
  })

  it('503 for a period not open yet: the opening day from the text when no header names it', async () => {
    requestMock.mockResolvedValue(
      new Response('Service not available: Period 2026P4 har inte öppnat för inlämning. Försök igen 2027-01-07', {
        status: 503,
      }),
    )
    await expect(uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)).resolves.toMatchObject({
      kind: 'not_open',
      opensOn: '2027-01-07',
    })
  })

  it.each([500, 502, 503, 504])('%i: Skatteverket failing, whether it was saved is unknown and a retry replaces it', async (status) => {
    requestMock.mockResolvedValue(new Response('Service not available for request uri: /x', { status }))

    const outcome = await uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)

    expect(outcome).toMatchObject({ kind: 'skv_failing', httpStatus: status })
    expect(outcome.kind === 'skv_failing' && outcome.messageSv).toContain('oklart om underlaget hann sparas')
  })

  it("403 with no cause named: Accounted's fault, never the person's role", async () => {
    requestMock.mockRejectedValue(
      new SkatteverketAuthError('Åtkomst nekad av Skatteverket (403).', 'ACCESS_DENIED', 'FORBIDDEN_UNEXPLAINED'),
    )

    const err = await uploadIncomeTaxUnderlag(AUTH, input(), ACTOR).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(SkatteverketAuthError)
    expect((err as SkatteverketAuthError).code).toBe('ACCESS_DENIED')
    expect((err as SkatteverketAuthError).message).toBe(INCOME_TAX_UPLOAD_FORBIDDEN_SV)
  })

  it('other auth errors pass through as the transport worded them', async () => {
    const expired = new SkatteverketAuthError('Sessionen har gått ut. Logga in med BankID igen.', 'SESSION_EXPIRED')
    requestMock.mockRejectedValue(expired)
    await expect(uploadIncomeTaxUnderlag(AUTH, input(), ACTOR)).rejects.toBe(expired)
  })
})

describe('getIncomeTaxStatuses', () => {
  it('reads the list leniently: an empty statusDatum is null, an unreadable entry is skipped', async () => {
    requestMock.mockResolvedValue(
      json([
        { raTom: '2022-12-31', deklarationstyp: 'INK2', status: 'Slutlig skatt fastställd', statusDatum: '2023-05-31' },
        { raTom: '2024-12-31', deklarationstyp: 'INK2', status: 'Deklaration utskickad', statusDatum: '' },
        { raTom: '2023-12-31', deklarationstyp: 'INK2', status: 'Deklaration inlämnad' },
        { raTom: 'yesterday', deklarationstyp: 'INK2', status: 'Deklaration inlämnad' },
        { raTom: '2021-12-31', deklarationstyp: 'INK2' },
      ]),
    )

    const outcome = await getIncomeTaxStatuses(AUTH, ID_PERS, ACTOR)

    expect(outcome).toEqual({
      ok: true,
      statuses: [
        { raTom: '2022-12-31', deklarationstyp: 'INK2', status: 'Slutlig skatt fastställd', statusDatum: '2023-05-31' },
        { raTom: '2024-12-31', deklarationstyp: 'INK2', status: 'Deklaration utskickad', statusDatum: null },
        { raTom: '2023-12-31', deklarationstyp: 'INK2', status: 'Deklaration inlämnad', statusDatum: null },
      ],
    })
    const [, method, path, audit, body, options] = requestMock.mock.calls[0]
    expect(method).toBe('GET')
    expect(path).toBe('/165560000000/perioder')
    expect(audit).toMatchObject({ endpoint: 'income-tax/status', agRegistreradId: ID_PERS })
    expect(body).toBeUndefined()
    expect(options).toMatchObject({ baseUrl: TEST_BASE, accept: 'application/json', timeoutMs: 50_000 })
    expect(options.clientSoftware).toBeUndefined()
  })

  it('200 with an empty list: Skatteverket has no declaration for the company', async () => {
    requestMock.mockResolvedValue(json([]))
    await expect(getIncomeTaxStatuses(AUTH, ID_PERS, ACTOR)).resolves.toEqual({ ok: true, statuses: [] })
  })

  it('403 with no cause named: the person has no role, and the roles are named', async () => {
    const forbidden = new SkatteverketAuthError('Åtkomst nekad', 'ACCESS_DENIED', 'FORBIDDEN_UNEXPLAINED')
    forbidden.tokenRow = { userId: 'user-1' }
    requestMock.mockRejectedValue(forbidden)

    const err = await getIncomeTaxStatuses(AUTH, ID_PERS, ACTOR).catch((e: unknown) => e)

    expect((err as SkatteverketAuthError).code).toBe('BEHORIGHET_SAKNAS')
    expect((err as SkatteverketAuthError).message).toBe(INCOME_TAX_STATUS_ROLE_MISSING_SV)
    expect((err as SkatteverketAuthError).tokenRow).toEqual({ userId: 'user-1' })
  })

  it('5xx: Skatteverket failing', async () => {
    requestMock.mockResolvedValue(json({ message: 'Internal server error' }, 500))
    await expect(getIncomeTaxStatuses(AUTH, ID_PERS, ACTOR)).resolves.toMatchObject({
      ok: false,
      kind: 'skv_failing',
      httpStatus: 500,
    })
  })

  it('404 or 406: our request was wrong', async () => {
    requestMock.mockResolvedValue(json({ message: 'Not found' }, 404))
    await expect(getIncomeTaxStatuses(AUTH, ID_PERS, ACTOR)).resolves.toMatchObject({ ok: false, kind: 'request_refused' })
    requestMock.mockResolvedValue(json({ message: 'Not acceptable' }, 406))
    await expect(getIncomeTaxStatuses(AUTH, ID_PERS, ACTOR)).resolves.toMatchObject({ ok: false, kind: 'request_refused' })
  })

  it('a 200 that is not a list is not read as "no declarations"', async () => {
    requestMock.mockResolvedValue(json({ message: 'ok' }))
    await expect(getIncomeTaxStatuses(AUTH, ID_PERS, ACTOR)).resolves.toMatchObject({ ok: false, kind: 'skv_failing' })
  })

  it('refuses a token without inkforetag, and an identity that is not a legal person, before any call', async () => {
    storedScope.mockResolvedValue('momsdeklaration')
    await expect(getIncomeTaxStatuses(AUTH, ID_PERS, ACTOR)).rejects.toMatchObject({ code: 'ACCESS_DENIED' })
    await expect(getIncomeTaxStatuses(AUTH, '198406012388', ACTOR)).rejects.toThrow(/16NNNNNNNNNN/)
    expect(requestMock).not.toHaveBeenCalled()
  })
})

describe('helpers', () => {
  it('statusForYear finds the row by the year end', () => {
    const rows = [{ raTom: '2025-12-31', deklarationstyp: 'INK2', status: 'Deklaration inlämnad', statusDatum: null }]
    expect(statusForYear(rows, '2025-12-31')).toBe(rows[0])
    expect(statusForYear(rows, '2026-12-31')).toBeNull()
  })

  it('signingUrlOf takes only an https URL', () => {
    expect(signingUrlOf(` ${DEEP_LINK}\n`)).toBe(DEEP_LINK)
    expect(signingUrlOf('http://www7.skatteverket.se/x')).toBeNull()
    expect(signingUrlOf('https://')).toBeNull()
    expect(signingUrlOf(42)).toBeNull()
  })

  it('validationErrorsOf answers null for a body without an errors list', () => {
    expect(validationErrorsOf({ message: 'Bad request' })).toBeNull()
    expect(validationErrorsOf(null)).toBeNull()
  })
})
