import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

/**
 * Issues #2211 / #2238: the direct provider connection used to fetch three
 * fiscal years as a silent cap (getAllowedFiscalYears in lib/sie-fetcher).
 * A first, broken year 2022/2023 simply never arrived and the user asked
 * whether they had done something wrong. The cap is a default selection
 * now: the preview step renders every source year as a picker, /sie-data
 * fetches the ticked years, and the result step names the rest.
 *
 * These tests lock the plumbing the wizard reads: GET /preview carries
 * `sourceYears` (with the default flag), GET /sie-data honours `years` and
 * carries `omittedYears`.
 */

vi.mock('../lib/migration-orchestrator', () => ({
  executeMigration: vi.fn(),
}))

vi.mock('../lib/provider-client', () => ({
  createConsent: vi.fn(),
  getConsent: vi.fn(),
  listConsents: vi.fn(),
  generateOtc: vi.fn(),
  consumeOAuthState: vi.fn(),
  getAuthUrl: vi.fn(),
  exchangeAuthToken: vi.fn(),
  submitProviderToken: vi.fn(),
  acceptConsent: vi.fn(),
  deleteConsent: vi.fn(),
  resolveConsent: vi.fn(),
  fetchCompanyInfoDirect: vi.fn(),
  fetchAccountingAccountsDirect: vi.fn().mockResolvedValue([]),
  ProviderTokenInvalidError: class ProviderTokenInvalidError extends Error {},
  ProviderCompanyMismatchError: class ProviderCompanyMismatchError extends Error {},
  ConsentNotFoundError: class ConsentNotFoundError extends Error {},
}))

vi.mock('../lib/sie-fetcher', () => ({
  providerSupportsSie: vi.fn().mockReturnValue(true),
  fetchProviderSieFiles: vi.fn(),
  getAllowedFiscalYears: vi.fn(),
  FiscalYearSelectionError: class FiscalYearSelectionError extends Error {
    constructor(public readonly unknownYears: number[]) {
      super(`unknown ${unknownYears.join(', ')}`)
    }
  },
  MAX_SELECTED_FISCAL_YEARS: 32,
}))

// The Fortnox asset preview would otherwise go to the network.
vi.mock('../lib/import-assets', () => ({
  fetchFortnoxAssetPreview: vi.fn().mockResolvedValue(null),
}))

vi.mock('../lib/mapping-targets', () => ({
  buildMappingTargets: vi.fn().mockResolvedValue([]),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

// Pass-through: one test below says which fiscal year a completed import holds.
vi.mock('@/lib/import/sie-import', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/import/sie-import')>()
  return { ...actual, findOverlappingPeriodImports: vi.fn(actual.findOverlappingPeriodImports) }
})

import { arcimMigrationExtension } from '../index'
import { getConsent, resolveConsent, fetchCompanyInfoDirect } from '../lib/provider-client'
import {
  fetchProviderSieFiles,
  getAllowedFiscalYears,
  FiscalYearSelectionError,
  MAX_SELECTED_FISCAL_YEARS,
} from '../lib/sie-fetcher'
import { findOverlappingPeriodImports } from '@/lib/import/sie-import'

type RouteHandler = (request: Request, ctx?: ExtensionContext) => Promise<Response>

function handler(path: string): RouteHandler {
  return (arcimMigrationExtension.apiRoutes ?? []).find((r) => r.method === 'GET' && r.path === path)!
    .handler as RouteHandler
}

const CY = new Date().getFullYear()

// One fiscal year inside the window, enough SIE for the parser and the
// validator (#SIETYP + #RAR) so /sie-data reaches its response.
const SIE_IN_WINDOW = [
  '#FLAGGA 0',
  '#SIETYP 4',
  '#FNAMN "Bolaget AB"',
  `#RAR 0 ${CY}0101 ${CY}1231`,
  '#KONTO 1930 "Företagskonto"',
  '',
].join('\n')

const BROKEN_FIRST_YEAR = {
  year: CY - 4,
  fromDate: `${CY - 4}-09-01`,
  toDate: `${CY - 3}-12-31`,
  inDefaultSelection: false,
}
const CURRENT_YEAR = { year: CY, fromDate: `${CY}-01-01`, toDate: `${CY}-12-31`, inDefaultSelection: true }
const SOURCE_YEARS = [BROKEN_FIRST_YEAR, CURRENT_YEAR]
const OMITTED = [BROKEN_FIRST_YEAR]

function buildCtx(): ExtensionContext {
  const { supabase, mockResult } = createMockSupabase()
  // Every query in these routes reads lists or counts: none, everywhere.
  mockResult({ data: [], count: 0 })
  ;(supabase as unknown as { auth: unknown }).auth = {
    getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }),
  }
  return { supabase, companyId: 'company-1', userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as ExtensionContext
}

function request(path: string, consentId = 'consent-1') {
  return createMockRequest(`http://localhost/api/extensions/ext/arcim-migration${path}`, {
    searchParams: { consentId },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(getConsent as Mock).mockResolvedValue({ id: 'consent-1', status: 1, provider: 'fortnox' })
  ;(resolveConsent as Mock).mockResolvedValue({
    consent: { provider: 'fortnox' },
    accessToken: 'tok',
    providerCompanyId: undefined,
  })
  ;(fetchCompanyInfoDirect as Mock).mockResolvedValue(null)
  ;(getAllowedFiscalYears as Mock).mockReturnValue(new Set([CY - 2, CY - 1, CY]))
  ;(fetchProviderSieFiles as Mock).mockResolvedValue({
    files: [{ fiscalYear: CY, rawContent: SIE_IN_WINDOW }],
    sourceYears: SOURCE_YEARS,
    failedYears: [],
    omittedYears: OMITTED,
  })
})

describe('GET /preview: every source year, with the default selection marked (#2211)', () => {

  it('answers 400 VALIDATION_ERROR without a consentId, before touching the provider', async () => {
    const res = await handler('/preview')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/preview'),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(fetchProviderSieFiles).not.toHaveBeenCalled()
  })

  it('carries every source year with its bounds and default flag, on the default selection', async () => {
    const res = await handler('/preview')(request('/preview'), buildCtx())
    const { status, body } = await parseJsonResponse<{
      sieAvailable: boolean
      sieStats: { fiscalYears: number[] }
      sourceYears: typeof SOURCE_YEARS
    }>(res)

    expect(status).toBe(200)
    expect(body.sieAvailable).toBe(true)
    expect(body.sieStats.fiscalYears).toEqual([CY])
    // The bounds as the provider reports them: a broken year is named as
    // "2022-09-01 till 2023-12-31", not as a wrong calendar year, and it is
    // unticked by default rather than absent.
    expect(body.sourceYears).toEqual(SOURCE_YEARS)
    // The preview never sends a selection: it reads the default years only,
    // and stops at the byte limit instead of refusing (the picker stays usable).
    expect((fetchProviderSieFiles as Mock).mock.calls[0][3]).toEqual({ stopAtByteLimit: true, skipYears: [] })
  })

  it('counts the read years together and names exactly them (crm#1037)', async () => {
    const yearWithSale = (year: number, salesAccount: string) => [
      '#FLAGGA 0',
      '#SIETYP 4',
      '#FNAMN "Bolaget AB"',
      `#RAR 0 ${year}0101 ${year}1231`,
      '#KONTO 1930 "Företagskonto"',
      `#KONTO ${salesAccount} "Försäljning"`,
      `#VER A 1 ${year}0115 "Sale"`, '{', '#TRANS 1930 {} 100.00', `#TRANS ${salesAccount} {} -100.00`, '}',
      '',
    ].join('\n')
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [
        { fiscalYear: CY - 1, rawContent: yearWithSale(CY - 1, '3010') },
        { fiscalYear: CY, rawContent: yearWithSale(CY, '3011') },
      ],
      sourceYears: [
        BROKEN_FIRST_YEAR,
        { year: CY - 1, fromDate: `${CY - 1}-01-01`, toDate: `${CY - 1}-12-31`, inDefaultSelection: true },
        CURRENT_YEAR,
      ],
      failedYears: [],
      omittedYears: [BROKEN_FIRST_YEAR],
    })

    const res = await handler('/preview')(request('/preview'), buildCtx())
    const { status, body } = await parseJsonResponse<{
      sieStats: { accountCount: number; transactionCount: number; fiscalYears: number[] }
    }>(res)

    expect(status).toBe(200)
    // 1930, 3010 and 3011 across both charts; one sale a year. The older
    // source year is not read, so it is neither counted nor named: the wizard
    // shows these counts only while exactly CY-1 and CY are ticked.
    expect(body.sieStats).toEqual({ accountCount: 3, transactionCount: 2, fiscalYears: [CY - 1, CY] })
  })

  it('leaves a default year whose export failed out of the years it names, as it is out of the counts (crm#1037)', async () => {
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [{ fiscalYear: CY, rawContent: SIE_IN_WINDOW }],
      sourceYears: [
        { year: CY - 1, fromDate: `${CY - 1}-01-01`, toDate: `${CY - 1}-12-31`, inDefaultSelection: true },
        CURRENT_YEAR,
      ],
      failedYears: [{ year: CY - 1, error: 'Provider returned an empty SIE export' }],
      omittedYears: [],
    })

    const res = await handler('/preview')(request('/preview'), buildCtx())
    const { status, body } = await parseJsonResponse<{
      sieAvailable: boolean
      sieStats: { fiscalYears: number[] }
    }>(res)

    expect(status).toBe(200)
    expect(body.sieAvailable).toBe(true)
    // Before crm#1037 this named the attempted years (CY-1 and CY) while the
    // counts held CY alone, so a default selection of both got CY's counts.
    expect(body.sieStats.fiscalYears).toEqual([CY])
  })

  it('hands the picker the same cap /sie-data enforces', async () => {
    const res = await handler('/preview')(request('/preview'), buildCtx())
    const { body } = await parseJsonResponse<{ maxSelectedYears: number }>(res)

    expect(body.maxSelectedYears).toBe(32)
  })

  it('still lists the source years when nothing inside the default selection came back', async () => {
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [],
      sourceYears: [BROKEN_FIRST_YEAR],
      failedYears: [],
      omittedYears: [BROKEN_FIRST_YEAR],
    })

    const res = await handler('/preview')(request('/preview'), buildCtx())
    const { status, body } = await parseJsonResponse<{ sieAvailable: boolean; sourceYears: unknown[] }>(res)

    expect(status).toBe(200)
    expect(body.sieAvailable).toBe(false)
    expect(body.sourceYears).toEqual([BROKEN_FIRST_YEAR])
  })
})

describe('GET /sie-data: the ticked years are fetched, the rest are named (#2211, #2238)', () => {
  it('answers 400 without a consentId', async () => {
    const res = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data'),
      buildCtx(),
    )

    expect(res.status).toBe(400)
  })

  it('answers 400 VALIDATION_ERROR on a malformed years selection, before touching the provider', async () => {
    const res = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: `${CY},abc` },
      }),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(fetchProviderSieFiles).not.toHaveBeenCalled()
  })

  it('falls back to the default selection without a years param and returns omittedYears', async () => {
    const res = await handler('/sie-data')(request('/sie-data'), buildCtx())
    const { status, body } = await parseJsonResponse<{
      fileStatuses: { fiscalYear: number }[]
      failedYears: unknown[]
      omittedYears: typeof OMITTED
    }>(res)

    expect(status).toBe(200)
    expect((fetchProviderSieFiles as Mock).mock.calls[0][3]).toBeUndefined()
    expect(body.fileStatuses.map((f) => f.fiscalYear)).toEqual([CY])
    expect(body.failedYears).toEqual([])
    expect(body.omittedYears).toEqual(OMITTED)
  })

  it('passes the ticked years to the fetcher, deduplicated and oldest first', async () => {
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [
        { fiscalYear: CY - 4, rawContent: SIE_IN_WINDOW.replace(`#RAR 0 ${CY}0101 ${CY}1231`, `#RAR 0 ${CY - 4}0901 ${CY - 3}1231`) },
        { fiscalYear: CY, rawContent: SIE_IN_WINDOW },
      ],
      sourceYears: SOURCE_YEARS,
      failedYears: [],
      omittedYears: [],
    })

    const res = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: `${CY},${CY - 4},${CY}` },
      }),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{
      fileStatuses: { fiscalYear: number }[]
      omittedYears: unknown[]
    }>(res)

    expect(status).toBe(200)
    expect((fetchProviderSieFiles as Mock).mock.calls[0][3]).toEqual({ years: [CY - 4, CY] })
    expect(body.fileStatuses.map((f) => f.fiscalYear)).toEqual([CY - 4, CY])
    expect(body.omittedYears).toEqual([])
  })

  it('accepts a selection at the cap and rejects one over it before any provider call', async () => {
    const atCap = Array.from({ length: MAX_SELECTED_FISCAL_YEARS }, (_, i) => CY - i)
    const overCap = [...atCap, CY - MAX_SELECTED_FISCAL_YEARS]

    const ok = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: atCap.join(',') },
      }),
      buildCtx(),
    )
    expect(ok.status).toBe(200)
    expect((fetchProviderSieFiles as Mock).mock.calls[0][3]).toEqual({
      years: [...atCap].sort((a, b) => a - b),
    })

    vi.clearAllMocks()
    const rejected = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: overCap.join(',') },
      }),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(rejected)

    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.message).toContain(String(MAX_SELECTED_FISCAL_YEARS))
    // Refused before the consent is even resolved: no provider work at all.
    expect(fetchProviderSieFiles).not.toHaveBeenCalled()
    expect(resolveConsent).not.toHaveBeenCalled()
  })

  it('rejects a ticked year the source does not have, as the fetcher reports it before any export', async () => {
    ;(fetchProviderSieFiles as Mock).mockRejectedValue(new FiscalYearSelectionError([CY - 7]))

    const res = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: `${CY},${CY - 7}` },
      }),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.message).toContain(String(CY - 7))
  })

  // The years are there, the provider refused their exports: "no fiscal years
  // found" sent the person looking for years that exist.
  it.each([
    ['PROVIDER_AUTH_EXPIRED', 401],
    ['PROVIDER_RESOURCE_FORBIDDEN', 403],
    ['PROVIDER_RATE_LIMITED', 429],
    ['PROVIDER_SIE_FETCH_FAILED', 502],
  ])('answers with the reason (%s) when every ticked year failed at the provider, never that there are none', async (code, expectedStatus) => {
    const failedYears = [
      { year: CY - 1, error: 'Fortnox API error', code },
      { year: CY, error: 'Fortnox API error: 503', code: 'PROVIDER_UPSTREAM_ERROR' },
    ]
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({ files: [], sourceYears: SOURCE_YEARS, failedYears, omittedYears: [] })

    const res = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: `${CY - 1},${CY}` },
      }),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: unknown } }>(res)

    expect(status).toBe(expectedStatus)
    expect(body.error.code).toBe(code)
    expect(body.error.message).not.toContain('räkenskapsår')
    expect(body.error.details).toEqual({ failedYears })
  })

  it('ends the answer with the sentence the provider refused every ticked year with', async () => {
    const refused = { code: 'PROVIDER_RESOURCE_FORBIDDEN', reason: 'permission', providerMessage: 'Saknar rättighet för att använda verifikationer.' }
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [], sourceYears: SOURCE_YEARS, failedYears: [{ year: CY, error: 'Fortnox API error: 400', ...refused }], omittedYears: [],
    })

    const res = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: `${CY}` },
      }),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{ error: { message: string } }>(res)

    expect(status).toBe(403)
    expect(body.error.message).toMatch(/"Saknar rättighet för att använda verifikationer\."$/)
  })

  it('names the selection in PROVIDER_SIE_NO_YEARS when none of the ticked years exist at the source', async () => {
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [],
      sourceYears: SOURCE_YEARS,
      failedYears: [],
      omittedYears: SOURCE_YEARS,
    })

    const res = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: `${CY - 7}` },
      }),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(res)

    expect(status).toBe(404)
    expect(body.error.code).toBe('PROVIDER_SIE_NO_YEARS')
    expect(body.error.message).toContain(String(CY - 7))
  })
})

describe('GET /sie-data: previousImport per fetched file, on the entry that carries its path', () => {
  // The books act's provider step skips a file whose status carries
  // previousImport (lib/onboarding-books/provider-years). Without the field
  // it imports every file again, and a retry dies on the year already in.
  afterEach(() => {
    ;(findOverlappingPeriodImports as Mock).mockReset()
  })

  it('marks the year a completed import holds, at the index of its own file', async () => {
    const previousYear = SIE_IN_WINDOW.replace(`#RAR 0 ${CY}0101 ${CY}1231`, `#RAR 0 ${CY - 1}0101 ${CY - 1}1231`)
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [
        { fiscalYear: CY - 1, rawContent: previousYear },
        { fiscalYear: CY, rawContent: SIE_IN_WINDOW },
      ],
      sourceYears: SOURCE_YEARS,
      failedYears: [],
      omittedYears: [],
    })
    ;(findOverlappingPeriodImports as Mock).mockImplementation(async (_supabase: unknown, _company: string, start: string) =>
      start.startsWith(String(CY - 1))
        ? [{ id: 'import-1', imported_at: `${CY}-01-15T10:00:00Z`, fiscal_year_start: `${CY - 1}-01-01`, fiscal_year_end: `${CY - 1}-12-31` }]
        : [])

    const res = await handler('/sie-data')(
      createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
        searchParams: { consentId: 'consent-1', years: `${CY - 1},${CY}` },
      }),
      buildCtx(),
    )
    const { status, body } = await parseJsonResponse<{
      fileStatuses: { fiscalYear: number; storagePath: string; previousImport: { id: string } | null }[]
    }>(res)

    expect(status).toBe(200)
    expect(body).not.toHaveProperty('rawContent')
    expect(body.fileStatuses.map((f) => f.fiscalYear)).toEqual([CY - 1, CY])
    expect(body.fileStatuses.map((f) => f.storagePath)).toEqual([
      expect.stringMatching(/^company-1\/sie-intake\/[a-f0-9-]{36}\.se$/),
      expect.stringMatching(/^company-1\/sie-intake\/[a-f0-9-]{36}\.se$/),
    ])
    expect(body.fileStatuses[0].storagePath).not.toBe(body.fileStatuses[1].storagePath)
    expect(body.fileStatuses[0].previousImport).toMatchObject({ id: 'import-1' })
    expect(body.fileStatuses[1].previousImport).toBeNull()
  })
})
