/**
 * Tests for the registry-exposed read service fetchVatDeclarationStatus
 * (issue #1663): the SKATTEVERKET_ENABLED gate, the #1673 company-scoped
 * read-auth model, 404 → null semantics for inlamnat/beslutat, and the
 * structured error mapping the v1 route depends on.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockSkvRequestWithAuth = vi.fn()
vi.mock('../lib/api-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, skvRequestWithAuth: (...a: unknown[]) => mockSkvRequestWithAuth(...a) }
})

const mockResolveReadAuth = vi.fn()
vi.mock('../lib/resolve-auth', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, resolveReadAuth: (...a: unknown[]) => mockResolveReadAuth(...a) }
})

const mockResolveRedovisare = vi.fn()
vi.mock('../lib/declaration-prep', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, resolveRedovisare: (...a: unknown[]) => mockResolveRedovisare(...a) }
})

const mockResolvePeriodDates = vi.fn()
vi.mock('@/lib/reports/vat-declaration', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, resolvePeriodDates: (...a: unknown[]) => mockResolvePeriodDates(...a) }
})

const mockWriteAudit = vi.fn()
vi.mock('../lib/audit', () => ({
  writeSkatteverketAudit: (...a: unknown[]) => mockWriteAudit(...a),
}))

const mockRecordVatFilingConfirmed = vi.fn()
const mockVatFilingOnRecord = vi.fn()
const mockSettingsGet = vi.fn()
const mockSettingsSet = vi.fn()
vi.mock('@/lib/vat/filing-record-store', () => ({
  recordVatFilingConfirmed: (...a: unknown[]) => mockRecordVatFilingConfirmed(...a),
  vatFilingOnRecord: (...a: unknown[]) => mockVatFilingOnRecord(...a),
}))

// A beslut read is kept for the helårsmoms placement, with the service role.
const mockRecordVatDecision = vi.fn()
vi.mock('@/lib/reports/vat-skatteverket-decisions', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, recordVatDecision: (...a: unknown[]) => mockRecordVatDecision(...a) }
})
const SERVICE_CLIENT = { service: true }
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => SERVICE_CLIENT }))

vi.mock('@/lib/extensions/context-factory', () => ({
  createExtensionContext: () => ({
    supabase: {},
    companyId: 'company-1',
    userId: 'user-1',
    settings: {
      get: (...a: unknown[]) => mockSettingsGet(...a),
      set: (...a: unknown[]) => mockSettingsSet(...a),
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  }),
}))

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchVatDeclarationStatus } from '../lib/declaration-status'
import { SkatteverketAuthError, asSkvUnavailable } from '../lib/api-client'
import { codedRefusal } from '@/lib/errors/refusal'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { NO_ANSWER } from './skv-no-answer-fixture'
import { RAML_INLAMNAT_GET, inlamnadUppgift } from '@/tests/fixtures/skatteverket-momsdeklaration'

const supabase = {} as SupabaseClient
const USER_AUTH = { mode: 'user', supabase, userId: 'user-2', companyId: 'company-1' }

function skvJson(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

let prevEnv: string | undefined
beforeEach(() => {
  vi.clearAllMocks()
  prevEnv = process.env.SKATTEVERKET_ENABLED
  process.env.SKATTEVERKET_ENABLED = 'true'
  mockResolveRedovisare.mockResolvedValue('165560000167')
  mockResolveReadAuth.mockResolvedValue({
    ok: true,
    auth: USER_AUTH,
    source: 'user',
    tokenUserId: 'user-2',
  })
  mockRecordVatFilingConfirmed.mockResolvedValue({ record: {}, created: true, changed: true })
  mockRecordVatDecision.mockResolvedValue(undefined)
  mockSettingsGet.mockResolvedValue(null)
})
afterEach(() => {
  if (prevEnv === undefined) delete process.env.SKATTEVERKET_ENABLED
  else process.env.SKATTEVERKET_ENABLED = prevEnv
})

describe('fetchVatDeclarationStatus', () => {
  it('flag off → EXTENSION_DISABLED, zero SKV calls', async () => {
    delete process.env.SKATTEVERKET_ENABLED
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })
    expect(result).toMatchObject({ ok: false, code: 'EXTENSION_DISABLED', http_status: 503 })
    expect(mockSkvRequestWithAuth).not.toHaveBeenCalled()
  })

  it('missing org number → VALIDATION_ERROR 400', async () => {
    mockResolveRedovisare.mockRejectedValue(
      new Error('Organisationsnummer saknas i företagsinställningar'),
    )
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', http_status: 400 })
    expect(mockSkvRequestWithAuth).not.toHaveBeenCalled()
  })

  it('missing org number, as the real resolver refuses it → still VALIDATION_ERROR 400, in Swedish, saying where it is filled in', async () => {
    const actual = await vi.importActual<typeof import('../lib/declaration-prep')>('../lib/declaration-prep')
    mockResolveRedovisare.mockImplementation(actual.resolveRedovisare)
    const { supabase: noNumber, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { org_number: null, entity_type: 'aktiebolag' } }) // company_settings
    enqueue({ data: { org_number: null, entity_type: 'aktiebolag' } }) // companies

    const result = await fetchVatDeclarationStatus(noNumber as never, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })

    expect(result).toEqual({
      ok: false,
      code: 'VALIDATION_ERROR',
      http_status: 400,
      error: 'Organisationsnummer saknas. Organisationsnumret fylls i under Inställningar → Företagsuppgifter.',
    })
    expect(mockSkvRequestWithAuth).not.toHaveBeenCalled()
  })

  it('no company token → SKATTEVERKET_NOT_CONNECTED 401', async () => {
    mockResolveReadAuth.mockResolvedValue({ ok: false, reason: 'no_token' })
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })
    expect(result).toMatchObject({
      ok: false, code: 'SKATTEVERKET_NOT_CONNECTED', http_status: 401,
    })
    expect(mockSkvRequestWithAuth).not.toHaveBeenCalled()
  })

  it('needs_reconsent → SKATTEVERKET_NOT_CONNECTED with reconnect message', async () => {
    mockResolveReadAuth.mockResolvedValue({ ok: false, reason: 'needs_reconsent' })
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })
    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_NOT_CONNECTED' })
    expect((result as { error: string }).error).toContain('förnyas')
  })

  it('happy path both: inlamnat + beslutat via the company-resolved auth (#1673)', async () => {
    mockSkvRequestWithAuth
      .mockResolvedValueOnce(skvJson(200, { skatt: 12500 }))
      .mockResolvedValueOnce(skvJson(200, { beslut: 'FASTSTALLT' }))

    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'quarterly', year: 2026, period: 1,
    })

    expect(result).toEqual({
      ok: true,
      redovisare: '165560000167',
      redovisningsperiod: '202603',
      submitted: { skatt: 12500 },
      decided: { beslut: 'FASTSTALLT' },
    })
    // The resolved (possibly another member's) auth is what hits SKV: the
    // caller's own uid is only a preference inside resolveReadAuth.
    expect(mockResolveReadAuth).toHaveBeenCalledWith(supabase, 'company-1', {
      requires: 'moms_ombud', userId: 'user-1',
    })
    // One audited transport call per SKV view, recorded against the caller
    // (not the token owner): 404 is a normal answer, and a 2xx must be JSON.
    const audit = (endpoint: string) => ({
      endpoint,
      companyId: 'company-1',
      userId: 'user-1',
      agRegistreradId: '165560000167',
      redovisningsperiod: '202603',
      okStatuses: [404],
      expectJson: true,
    })
    expect(mockSkvRequestWithAuth.mock.calls[0]).toEqual([
      USER_AUTH, 'GET', '/inlamnat/165560000167/202603', audit('inlamnat'),
    ])
    expect(mockSkvRequestWithAuth.mock.calls[1]).toEqual([
      USER_AUTH, 'GET', '/beslutat/165560000167/202603', audit('beslutat'),
    ])
    // The transport writes the rows; the service writes none of its own.
    expect(mockWriteAudit).not.toHaveBeenCalled()
  })

  it('404 from SKV means nothing on file: null sections (audited ok via okStatuses)', async () => {
    mockSkvRequestWithAuth
      .mockResolvedValueOnce(skvJson(404, {}))
      .mockResolvedValueOnce(skvJson(404, {}))
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 7,
    })
    expect(result).toEqual({
      ok: true,
      redovisare: '165560000167',
      redovisningsperiod: '202607',
      submitted: null,
      decided: null,
    })
    expect(mockSkvRequestWithAuth.mock.calls[0][3]).toMatchObject({ okStatuses: [404] })
  })

  it("state='submitted' only calls inlamnat and leaves decided null", async () => {
    mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, { skatt: 1 }))
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3, state: 'submitted',
    })
    expect(result).toMatchObject({ ok: true, submitted: { skatt: 1 }, decided: null })
    expect(mockSkvRequestWithAuth).toHaveBeenCalledTimes(1)
    expect(mockSkvRequestWithAuth.mock.calls[0][2]).toBe('/inlamnat/165560000167/202603')
  })

  it("state='decided' only calls beslutat and leaves submitted null", async () => {
    mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, { beslut: 'X' }))
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3, state: 'decided',
    })
    expect(result).toMatchObject({ ok: true, submitted: null, decided: { beslut: 'X' } })
    expect(mockSkvRequestWithAuth).toHaveBeenCalledTimes(1)
    expect(mockSkvRequestWithAuth.mock.calls[0][2]).toBe('/beslutat/165560000167/202603')
  })

  // The beslut is what shows which periods Skatteverket decided on their own:
  // a helårsmoms period after a switch from kvartalsmoms starts after them
  // (lib/reports/vat-skatteverket-decisions.ts).
  describe('keeps the beslut it read', () => {
    it('keeps a beslut for its period, with the service role, and never the declaration as filed', async () => {
      const beslut = { beslutadTidpunkt: '2026-05-02T10:00:00Z', momsuppgift: { summaMoms: -400 } }
      mockSkvRequestWithAuth
        .mockResolvedValueOnce(skvJson(200, RAML_INLAMNAT_GET))
        .mockResolvedValueOnce(skvJson(200, beslut))

      const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'quarterly', year: 2026, period: 1,
      })

      expect(result).toMatchObject({ ok: true, decided: beslut })
      expect(mockRecordVatDecision).toHaveBeenCalledTimes(1)
      expect(mockRecordVatDecision).toHaveBeenCalledWith(SERVICE_CLIENT, 'company-1', '202603', beslut)
    })

    it('keeps nothing when Skatteverket has no beslut for the period', async () => {
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(404, {}))

      const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'quarterly', year: 2026, period: 1, state: 'decided',
      })

      expect(result).toMatchObject({ ok: true, decided: null })
      expect(mockRecordVatDecision).not.toHaveBeenCalled()
    })

    it("answers with Skatteverket's beslut when keeping it fails", async () => {
      mockRecordVatDecision.mockRejectedValue(new Error('vat_skatteverket_decisions write failed: boom'))
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, { momsuppgift: { summaMoms: 12 } }))

      const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 3, state: 'decided',
      })

      expect(result).toMatchObject({ ok: true, decided: { momsuppgift: { summaMoms: 12 } } })
    })
  })

  it('yearly resolves the fiscal-year end month (broken räkenskapsår)', async () => {
    mockResolvePeriodDates.mockResolvedValue({ start: '2025-07-01', end: '2026-06-30' })
    mockSkvRequestWithAuth.mockResolvedValue(skvJson(404, {}))
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'yearly', year: 2026, period: 1,
    })
    expect(result).toMatchObject({ ok: true, redovisningsperiod: '202606' })
  })

  // Declared from another program before the company came here.
  describe('a filed year the books have nothing on', () => {
    const NO_YEAR = codedRefusal('VAT_REPORT_FISCAL_YEAR_NOT_FOUND', 'No räkenskapsår ends in 2023')
    const ask = (state?: 'submitted' | 'decided') =>
      fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', { periodType: 'yearly', year: 2023, period: 1, ...(state ? { state } : {}) })
    beforeEach(() => {
      mockResolvePeriodDates.mockRejectedValue(NO_YEAR)
      mockVatFilingOnRecord.mockResolvedValue({ period_end: '2023-12-31' })
    })

    it('is asked about by the year end on record', async () => {
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, { skatt: 12500 })).mockResolvedValueOnce(skvJson(404, {}))
      await expect(ask()).resolves.toMatchObject({ ok: true, redovisningsperiod: '202312', submitted: { skatt: 12500 }, decided: null })
      expect(mockSkvRequestWithAuth.mock.calls.map((c) => c[2])).toEqual(['/inlamnat/165560000167/202312', '/beslutat/165560000167/202312'])
    })

    // The record goes by today's räkenskapsår, so the year may have ended in
    // another month: "nothing on file" would be said of a year that is filed.
    it.each([undefined, 'submitted', 'decided'] as const)('stays refused when Skatteverket has nothing under that month (state %s)', async (state) => {
      mockSkvRequestWithAuth.mockResolvedValue(skvJson(404, {}))
      await expect(ask(state)).rejects.toBe(NO_YEAR)
    })
  })

  it('upstream non-404 error → SKATTEVERKET_API_ERROR 502', async () => {
    mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(500, { fel: 'internt' }))
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })
    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_API_ERROR', http_status: 502 })
    expect((result as { error: string }).error).toContain('500')
    // The upstream body is logged server-side only, never forwarded to the
    // API consumer (it can leak Skatteverket system details).
    expect((result as { error: string }).error).not.toContain('internt')
  })

  it('2xx with an unparseable body → SKATTEVERKET_API_ERROR 502 (audited skv_error via expectJson)', async () => {
    mockSkvRequestWithAuth.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input')
      },
      text: async () => '',
    })
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })
    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_API_ERROR', http_status: 502 })
    expect(mockSkvRequestWithAuth.mock.calls[0][3]).toMatchObject({ expectJson: true })
  })

  // What the transport throws when its 15 seconds run out, or when the call
  // reaches nobody. Thrown on, it reached an agent as UNKNOWN_ERROR and the
  // v1 route as a 500 (12 MCP calls on 2026-11-05).
  it.each(NO_ANSWER)('no answer from Skatteverket (%s) → SKATTEVERKET_UNAVAILABLE 503, retryable, in Swedish', async (_label, platform) => {
    mockSkvRequestWithAuth.mockRejectedValue(asSkvUnavailable(platform()))
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })
    expect(result).toEqual({
      ok: false,
      code: 'SKATTEVERKET_UNAVAILABLE',
      http_status: 503,
      error: 'Skatteverket svarade inte i tid. Försök igen om en stund.',
    })
    // The v1 envelope carries the code; retryable is the registry's.
    expect(getErrorEntry('SKATTEVERKET_UNAVAILABLE')?.retryable).toBe(true)
  })

  it('any other failure is still thrown for the route wrapper', async () => {
    mockSkvRequestWithAuth.mockRejectedValue(new Error('Unexpected token < in JSON'))
    await expect(
      fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', { periodType: 'monthly', year: 2026, period: 3 }),
    ).rejects.toThrow('Unexpected token < in JSON')
  })

  it('SkatteverketAuthError → structured code via skvAuthCodeToStructured', async () => {
    mockSkvRequestWithAuth.mockRejectedValueOnce(
      new SkatteverketAuthError('Behörighet saknas', 'BEHORIGHET_SAKNAS'),
    )
    const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
      periodType: 'monthly', year: 2026, period: 3,
    })
    expect(result).toMatchObject({
      ok: false, code: 'SKATTEVERKET_ACCESS_DENIED', http_status: 403,
    })
  })

  // The filing is read first. A refused beslut read used to throw it away.
  describe('the beslut read fails after the filing was read (state both)', () => {
    const both = () =>
      fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', { periodType: 'monthly', year: 2026, period: 3 })
    const throttled = () => new SkatteverketAuthError('Försök igen om en stund.', 'RATE_LIMITED')

    it.each<[string, () => void, string]>([
      ['throttled', () => mockSkvRequestWithAuth.mockRejectedValueOnce(throttled()), 'SKATTEVERKET_RATE_LIMITED'],
      ['no answer', () => mockSkvRequestWithAuth.mockRejectedValueOnce(asSkvUnavailable(NO_ANSWER[0][1]())), 'SKATTEVERKET_UNAVAILABLE'],
      ['an error answer', () => mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(500, {})), 'SKATTEVERKET_API_ERROR'],
    ])('answers the filing and says the beslut is missing: %s', async (_label, fail, code) => {
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, RAML_INLAMNAT_GET))
      fail()

      const result = await both()

      expect(result).toEqual({
        ok: true,
        redovisare: '165560000167',
        redovisningsperiod: '202603',
        submitted: RAML_INLAMNAT_GET,
        decided: null,
        decidedUnread: { code, error: expect.any(String) },
      })
    })

    it('fails whole when nothing was filed: both parts empty would say Skatteverket has nothing on the period', async () => {
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(404, {})).mockRejectedValueOnce(throttled())
      expect(await both()).toMatchObject({ ok: false, code: 'SKATTEVERKET_RATE_LIMITED', http_status: 429 })
    })

    it('fails whole when the filing itself could not be read, and never asks for the beslut', async () => {
      mockSkvRequestWithAuth.mockRejectedValueOnce(throttled())
      expect(await both()).toMatchObject({ ok: false, code: 'SKATTEVERKET_RATE_LIMITED' })
      expect(mockSkvRequestWithAuth).toHaveBeenCalledTimes(1)
    })

    it('an unknown error is still thrown', async () => {
      mockSkvRequestWithAuth
        .mockResolvedValueOnce(skvJson(200, RAML_INLAMNAT_GET))
        .mockRejectedValueOnce(new Error('Unexpected token < in JSON'))
      await expect(both()).rejects.toThrow('Unexpected token < in JSON')
    })
  })

  // crm#1607: an agent signed with BankID, read the kvittens through this
  // service, and the filing record (Moms page step 4, list_vat_filings) still
  // waited for the two-hourly kvittens cron.
  describe('records a locked submission Skatteverket now has on file (crm#1607)', () => {
    const locked = (extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        status: 'draft_locked',
        redovisare: '165560000167',
        redovisningsperiod: '202610',
        periodType: 'monthly',
        year: 2026,
        period: 10,
        signeringsLank: 'https://skatteverket.se/sign',
        ...extra,
      })

    it('a submitted declaration confirms the period at once, not on the next cron run', async () => {
      mockSettingsGet.mockResolvedValue(locked({ lockedAt: '2026-11-02T09:00:00.000Z', kvittenserAtLock: [] }))
      const filed = [inlamnadUppgift('K-1', '2026-11-02T11:55:43', '202610')]
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, filed))
      const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10, state: 'submitted',
      })
      expect(result).toMatchObject({ ok: true, submitted: filed })
      expect(mockSettingsGet).toHaveBeenCalledWith('submission_202610')
      expect(mockRecordVatFilingConfirmed).toHaveBeenCalledTimes(1)
      // With Skatteverket's kvittensnummer and filing time (Swedish time
      // without a zone in the RAML example's format).
      expect(mockRecordVatFilingConfirmed).toHaveBeenCalledWith(
        supabase,
        'company-1',
        { periodType: 'monthly', year: 2026, period: 10 },
        { reference: 'K-1', filedAt: '2026-11-02T10:55:43.000Z' },
      )
    })

    // A locked ändringsdeklaration over a period already on file: the period
    // is filed (that is what the record says), but the correction is not
    // signed yet. The stored state is never touched here, so its signing
    // link stays on the Moms page; flipping it to 'signed' and the kvittens
    // email stay with the cron.
    it('never writes the stored state: a locked correction keeps its signing link', async () => {
      mockSettingsGet.mockResolvedValue(locked({ lockedAt: '2026-11-20T09:00:00.000Z', kvittenserAtLock: ['K-original'] }))
      mockSkvRequestWithAuth
        .mockResolvedValueOnce(skvJson(200, [inlamnadUppgift('K-original', '2026-11-12T08:00:00Z', '202610')]))
        .mockResolvedValueOnce(skvJson(200, { beslut: 'FASTSTALLT' }))
      await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10,
      })
      // The period is filed by the filing the correction corrects.
      expect(mockRecordVatFilingConfirmed).toHaveBeenCalledTimes(1)
      expect(mockRecordVatFilingConfirmed.mock.calls[0][3]).toEqual({
        reference: 'K-original',
        filedAt: '2026-11-12T08:00:00.000Z',
      })
      expect(mockSettingsSet).not.toHaveBeenCalled()
    })

    // The MCP status tool reads the answer as the Moms panel reads
    // /declaration/submitted: the list with the lock beside it.
    it('answers with the lock, so its reader can tell the correction from the filing it corrects', async () => {
      mockSettingsGet.mockResolvedValue(locked({ lockedAt: '2026-11-20T09:00:00.000Z', kvittenserAtLock: ['K-original'] }))
      const filed = [inlamnadUppgift('K-original', '2026-11-12T08:00:00Z', '202610')]
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, filed))
      const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10, state: 'submitted',
      })
      expect(result).toEqual({
        ok: true,
        redovisare: '165560000167',
        redovisningsperiod: '202610',
        submitted: filed,
        decided: null,
        lock: { lockedAt: '2026-11-20T09:00:00.000Z', kvittenserAtLock: ['K-original'] },
      })
    })

    it('answers with no lock when the app has none for the period', async () => {
      mockSettingsGet.mockResolvedValue(null)
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, RAML_INLAMNAT_GET))
      const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10, state: 'submitted',
      })
      expect(result).toMatchObject({ ok: true, submitted: RAML_INLAMNAT_GET })
      expect(result).not.toHaveProperty('lock')
    })

    it('a beslut alone also confirms it', async () => {
      mockSettingsGet.mockResolvedValue(locked())
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, { beslut: 'X' }))
      await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10, state: 'decided',
      })
      expect(mockRecordVatFilingConfirmed).toHaveBeenCalledTimes(1)
    })

    it('the cadence is the one filed, not the one asked: quarterly 1 shares 202603 with monthly 3', async () => {
      mockSettingsGet.mockResolvedValue(
        locked({ redovisningsperiod: '202603', periodType: 'monthly', period: 3 }),
      )
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, [inlamnadUppgift('K-3', '2026-04-10T08:00:00Z', '202603')]))
      await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'quarterly', year: 2026, period: 1, state: 'submitted',
      })
      expect(mockSettingsGet).toHaveBeenCalledWith('submission_202603')
      expect(mockRecordVatFilingConfirmed).toHaveBeenCalledWith(
        supabase,
        'company-1',
        { periodType: 'monthly', year: 2026, period: 3 },
        { reference: 'K-3', filedAt: '2026-04-10T08:00:00.000Z' },
      )
    })

    it('yearly is recorded as period 1, as the cron does', async () => {
      mockResolvePeriodDates.mockResolvedValue({ start: '2025-07-01', end: '2026-06-30' })
      mockSettingsGet.mockResolvedValue(
        locked({ redovisningsperiod: '202606', periodType: 'yearly', period: 6 }),
      )
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, [inlamnadUppgift('K-6', '2026-08-20T08:00:00Z', '202606')]))
      await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'yearly', year: 2026, period: 1, state: 'submitted',
      })
      expect(mockRecordVatFilingConfirmed).toHaveBeenCalledWith(
        supabase,
        'company-1',
        { periodType: 'yearly', year: 2026, period: 1 },
        { reference: 'K-6', filedAt: '2026-08-20T08:00:00.000Z' },
      )
    })

    it.each([
      ['no stored state (filed outside the app)', null],
      ['a draft not yet locked', JSON.stringify({ status: 'draft_saved', periodType: 'monthly', year: 2026, period: 10 })],
      ['an already signed state', JSON.stringify({ status: 'signed', periodType: 'monthly', year: 2026, period: 10 })],
      ['a locked state from the older routes, without picker params', JSON.stringify({ status: 'draft_locked' })],
    ])('%s records nothing', async (_label, stored) => {
      mockSettingsGet.mockResolvedValue(stored)
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, RAML_INLAMNAT_GET))
      await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10, state: 'submitted',
      })
      expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
    })

    it('nothing on file at Skatteverket records nothing', async () => {
      mockSettingsGet.mockResolvedValue(locked())
      mockSkvRequestWithAuth
        .mockResolvedValueOnce(skvJson(404, {}))
        .mockResolvedValueOnce(skvJson(404, {}))
      await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10,
      })
      expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
    })

    it('an upstream failure records nothing', async () => {
      mockSettingsGet.mockResolvedValue(locked())
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(500, {}))
      await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10,
      })
      expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
    })

    it('a failed record write never fails the status answer', async () => {
      mockSettingsGet.mockResolvedValue(locked())
      mockRecordVatFilingConfirmed.mockRejectedValueOnce(new Error('db down'))
      mockSkvRequestWithAuth.mockResolvedValueOnce(skvJson(200, { skatt: 1 }))
      const result = await fetchVatDeclarationStatus(supabase, 'user-1', 'company-1', {
        periodType: 'monthly', year: 2026, period: 10, state: 'submitted',
      })
      expect(result).toMatchObject({ ok: true, submitted: { skatt: 1 } })
    })
  })
})
