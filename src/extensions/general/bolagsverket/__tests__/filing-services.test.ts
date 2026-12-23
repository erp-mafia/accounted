import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { BolagsverketFilingServices } from '@/lib/bokslut/arsredovisning/bolagsverket-filing-types'

vi.mock('../lib/submission-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/submission-service')>()
  return {
    ...actual,
    submitArsredovisning: vi.fn(),
    checkArsredovisningFilable: vi.fn(),
    loadVersionSignatureEvidence: vi.fn(),
    checkFilingPreflight: vi.fn(),
  }
})

import { bolagsverketExtension } from '../index'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import {
  BolagsverketSubmissionError,
  checkArsredovisningFilable,
  checkFilingPreflight,
  loadVersionSignatureEvidence,
  submitArsredovisning,
} from '../lib/submission-service'

const services = bolagsverketExtension.services as unknown as BolagsverketFilingServices

const PERIOD = '123e4567-e89b-12d3-a456-426614174000'
const VERSION = '123e4567-e89b-12d3-a456-426614174001'
const PNR = '199001012385'

const body = {
  fiscal_period_id: PERIOD,
  annual_report_version_id: VERSION,
  avsandare_pnr: PNR,
  undertecknare: { pnr: PNR, fornamn: 'Anna', efternamn: 'Svensson', roll: 'Styrelseledamot', epost: 'anna@example.com' },
}

function client(role: string | null = 'owner', environment = 'test', settings: { data?: unknown; error?: unknown } = {}) {
  return createTableMockSupabase({
    company_settings: settings,
    company_members: { data: role ? { role } : null, error: null },
    extension_data: { data: { value: { environment } }, error: null },
  }).supabase
}

const VERSION_ROW = { id: VERSION, status: 'signed', version_number: 2 } as never
const SIGNATURES = [{ id: 'slot-1' }] as never

const ORIGINAL = {
  app: process.env.NEXT_PUBLIC_APP_URL,
  enabled: process.env.BOLAGSVERKET_FILING_ENABLED,
  env: process.env.BOLAGSVERKET_ENV,
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000'
  process.env.BOLAGSVERKET_FILING_ENABLED = 'true'
  delete process.env.BOLAGSVERKET_ENV
  vi.mocked(checkArsredovisningFilable).mockResolvedValue({ orgnr: '5560000000', versionRow: VERSION_ROW })
  vi.mocked(loadVersionSignatureEvidence).mockResolvedValue(SIGNATURES)
  vi.mocked(checkFilingPreflight).mockResolvedValue(undefined)
})

afterEach(() => {
  for (const [key, value] of [
    ['NEXT_PUBLIC_APP_URL', ORIGINAL.app],
    ['BOLAGSVERKET_FILING_ENABLED', ORIGINAL.enabled],
    ['BOLAGSVERKET_ENV', ORIGINAL.env],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('bolagsverket services: the MCP door reaches the route\'s own filing path', () => {
  it('are on the extension for core to find through the registry', () => {
    expect(typeof services.previewArsredovisningFiling).toBe('function')
    expect(typeof services.fileArsredovisning).toBe('function')
  })

  it('preview: refused while the filing release is closed, before anything is read', async () => {
    process.env.BOLAGSVERKET_FILING_ENABLED = 'false'
    const supabase = client()
    const result = await services.previewArsredovisningFiling(supabase, 'user-1', 'company-1', {
      fiscal_period_id: PERIOD,
      annual_report_version_id: VERSION,
    })
    expect(result).toMatchObject({ ok: false, code: 'BOLAGSVERKET_NOT_RELEASED', http_status: 503 })
    expect(checkArsredovisningFilable).not.toHaveBeenCalled()
  })

  it('preview: a viewer may not file', async () => {
    const result = await services.previewArsredovisningFiling(client('viewer'), 'user-1', 'company-1', {
      fiscal_period_id: PERIOD,
      annual_report_version_id: VERSION,
    })
    expect(result).toMatchObject({ ok: false, code: 'BOLAGSVERKET_FORBIDDEN', http_status: 403 })
  })

  it('preview: runs the filing\'s own local checks and answers the environment, never the filing', async () => {
    const result = await services.previewArsredovisningFiling(client('member', 'test'), 'user-1', 'company-1', {
      fiscal_period_id: PERIOD,
      annual_report_version_id: VERSION,
    })
    expect(result).toEqual({ ok: true, data: { environment: 'test' } })
    const params = { companyId: 'company-1', fiscalPeriodId: PERIOD, annualReportVersionId: VERSION }
    expect(checkArsredovisningFilable).toHaveBeenCalledWith(expect.anything(), params)
    expect(loadVersionSignatureEvidence).toHaveBeenCalledWith(expect.anything(), params)
    // The checks before filing, on the document as it would be sent.
    expect(checkFilingPreflight).toHaveBeenCalledWith(expect.anything(), params, VERSION_ROW, SIGNATURES)
    expect(submitArsredovisning).not.toHaveBeenCalled()
  })

  it('preview: a stämma recorded wrong is refused at staging, worded by its cause, never as a new lock', async () => {
    const issues = [{ code: '1178', severity: 'error', message: 'Datum för årsstämman får inte vara senare än dagens datum.' }]
    vi.mocked(checkFilingPreflight).mockRejectedValue(
      new BolagsverketSubmissionError('BOLAGSVERKET_AGM_NOT_RECORDED', 'agm', { issues }),
    )
    const result = await services.previewArsredovisningFiling(client(), 'user-1', 'company-1', {
      fiscal_period_id: PERIOD,
      annual_report_version_id: VERSION,
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'BOLAGSVERKET_AGM_NOT_RECORDED',
      http_status: 409,
      error: getErrorEntry('BOLAGSVERKET_AGM_NOT_RECORDED')!.message_sv,
      details: { issues },
    })
    expect((result as { error: string }).error).not.toMatch(/lås en ny version|skriv under/i)
    expect(submitArsredovisning).not.toHaveBeenCalled()
  })

  it('preview: a check that refuses answers its code and the registry sentence', async () => {
    vi.mocked(checkArsredovisningFilable).mockRejectedValue(
      new BolagsverketSubmissionError('BOLAGSVERKET_VERSION_NOT_SIGNED', 'not signed', { status: 'ready_for_signature' }),
    )
    const result = await services.previewArsredovisningFiling(client(), 'user-1', 'company-1', {
      fiscal_period_id: PERIOD,
      annual_report_version_id: VERSION,
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'BOLAGSVERKET_VERSION_NOT_SIGNED',
      http_status: 409,
      details: { status: 'ready_for_signature' },
    })
  })

  it.each([
    ['a sandbox company', { data: { is_sandbox: true } }, { code: 'SANDBOX_BLOCKED', http_status: 403, error: getErrorEntry('SANDBOX_BLOCKED')!.message_sv }],
    ['a company whose flag cannot be read', { error: { message: 'connection lost' } }, { http_status: 500 }],
  ])('%s: nothing is staged and nothing is filed', async (_who, settings, answer) => {
    const supabase = client('owner', 'test', settings)
    const refused = { ok: false, ...answer }
    expect(
      await services.previewArsredovisningFiling(supabase, 'user-1', 'company-1', { fiscal_period_id: PERIOD, annual_report_version_id: VERSION }),
    ).toMatchObject(refused)
    expect(await services.fileArsredovisning(supabase, 'user-1', 'company-1', body)).toMatchObject(refused)
    expect(submitArsredovisning).not.toHaveBeenCalled()
  })

  it('file: validates the body as the route does', async () => {
    const result = await services.fileArsredovisning(client(), 'user-1', 'company-1', {
      ...body,
      avsandare_pnr: '198001019870',
    })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(submitArsredovisning).not.toHaveBeenCalled()
  })

  it('file: submits through submitArsredovisning and leaves out the idnummer', async () => {
    vi.mocked(submitArsredovisning).mockResolvedValue({
      outcome: 'uploaded',
      submissionId: 'sub-1',
      handlingTyp: 'arsredovisning_komplett',
      idnummer: 'secret-correlation-id',
      sha256: 'abc',
      url: 'https://bolagsverket.example/eget-utrymme',
      utfall: [],
    })
    const result = await services.fileArsredovisning(client('member'), 'user-1', 'company-1', {
      ...body,
      kvittens_epost: ['kvitto@example.com'],
    })
    expect(result).toEqual({
      ok: true,
      data: {
        outcome: 'uploaded',
        submissionId: 'sub-1',
        handlingTyp: 'arsredovisning_komplett',
        sha256: 'abc',
        url: 'https://bolagsverket.example/eget-utrymme',
        utfall: [],
      },
    })
    expect(submitArsredovisning).toHaveBeenCalledWith(
      expect.objectContaining({ appUrl: 'http://localhost:3000' }),
      expect.objectContaining({
        companyId: 'company-1',
        userId: 'user-1',
        fiscalPeriodId: PERIOD,
        annualReportVersionId: VERSION,
        avsandarePnr: PNR,
        undertecknare: body.undertecknare,
        kvittensEpost: ['kvitto@example.com'],
      }),
    )
  })

  it('file: a missing install URL is refused before Bolagsverket is called', async () => {
    delete process.env.NEXT_PUBLIC_APP_URL
    const result = await services.fileArsredovisning(client(), 'user-1', 'company-1', body)
    expect(result).toMatchObject({ ok: false, code: 'BOLAGSVERKET_CONFIG_MISSING', http_status: 503 })
    expect(submitArsredovisning).not.toHaveBeenCalled()
  })
})
