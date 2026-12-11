/**
 * Integration tests for the v1 reports + imports surface (Phase 5 PR-3).
 *
 * Most report routes are thin wrappers over `lib/reports/*` generators:
 * the lib functions have their own unit tests, so these specs focus on
 * the route-layer contract: auth / scope, period_id validation, the
 * shared `loadPeriodFromQuery` helper, and the safeGenerate error path.
 *
 * Imports are tested for multipart parsing + operation-id response shape;
 * the actual SIE / bank-file lib behavior is covered elsewhere.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
// The shared wrapper's lease boundary has separate real and unit coverage.
vi.mock('@/lib/import/sie-period-read',()=>({withSIEExternalReport:(_s:unknown,_c:unknown,_op:unknown,read:()=>Promise<unknown>)=>read()}))

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `reports route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
    )
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})

vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

const mocks = vi.hoisted(() => ({
  generateBalanceSheet: vi.fn(),
  generateTrialBalance: vi.fn(),
  generateIncomeStatement: vi.fn(),
  generateSIEExport: vi.fn(),
  calculateVatDeclaration: vi.fn(),
}))

vi.mock('@/lib/reports/balance-sheet', () => ({
  generateBalanceSheet: mocks.generateBalanceSheet,
}))
vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: mocks.generateTrialBalance,
}))
vi.mock('@/lib/reports/income-statement', () => ({
  generateIncomeStatement: mocks.generateIncomeStatement,
}))
vi.mock('@/lib/reports/sie-export', () => ({
  generateSIEExport: mocks.generateSIEExport,
}))
vi.mock('@/lib/reports/vat-declaration', () => ({
  calculateVatDeclaration: mocks.calculateVatDeclaration,
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET as balanceSheet } from '../balance-sheet/route'
import { GET as trialBalance } from '../trial-balance/route'
import { GET as incomeStatement } from '../income-statement/route'
import { GET as sieExport } from '../sie-export/route'
import { GET as vatDeclaration } from '../vat-declaration/route'
import { createTableMockSupabase } from '@/tests/helpers'
import { codedRefusal } from '@/lib/errors/refusal'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function makeReq(url: string): Request {
  return new Request(url, {
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
  })
}

function companyParams(companyId: string) {
  return { params: Promise.resolve({ companyId }) }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['reports:read'],
    mode: 'live',
  })
})

describe('GET /reports/trial-balance', () => {
  it('returns 400 VALIDATION_ERROR when period_id is missing', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await trialBalance(
      makeReq(`https://x.test/api/v1/companies/${COMPANY_ID}/reports/trial-balance`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.field).toBe('period_id')
    expect(mocks.generateTrialBalance).not.toHaveBeenCalled()
  })

  it('returns 400 VALIDATION_ERROR when period_id is not a UUID', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await trialBalance(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/trial-balance?period_id=not-a-uuid`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    expect(mocks.generateTrialBalance).not.toHaveBeenCalled()
  })

  it('returns 404 NOT_FOUND when the period belongs to another company', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: { data: null, error: null },
      }).supabase,
    )

    const res = await trialBalance(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/trial-balance?period_id=${PERIOD_ID}`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(404)
    expect(mocks.generateTrialBalance).not.toHaveBeenCalled()
  })

  it('returns the trial-balance from the generator on the happy path', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
      }).supabase,
    )
    mocks.generateTrialBalance.mockResolvedValue({
      rows: [],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })

    const res = await trialBalance(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/trial-balance?period_id=${PERIOD_ID}`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.isBalanced).toBe(true)
    expect(mocks.generateTrialBalance).toHaveBeenCalledOnce()
  })

  it('surfaces REPORT_GENERATION_FAILED when the lib throws', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
      }).supabase,
    )
    mocks.generateTrialBalance.mockRejectedValue(new Error('lib crash'))

    const res = await trialBalance(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/trial-balance?period_id=${PERIOD_ID}`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error.code).toBe('REPORT_GENERATION_FAILED')
  })

  it('rejects keys without reports:read scope', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'wrong scope',
      scopes: ['invoices:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)

    const res = await trialBalance(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/trial-balance?period_id=${PERIOD_ID}`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(403)
  })
})

describe('GET /reports/balance-sheet', () => {
  it('enriches the generator result with period dates', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
      }).supabase,
    )
    mocks.generateBalanceSheet.mockResolvedValue({ sections: [], totals: {} })

    const res = await balanceSheet(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/balance-sheet?period_id=${PERIOD_ID}`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.period).toEqual({ start: '2026-01-01', end: '2026-12-31' })
  })

  it('maps as_of to the generator toDate and echoes the effective window', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
      }).supabase,
    )
    mocks.generateBalanceSheet.mockResolvedValue({ sections: [], totals: {} })

    const res = await balanceSheet(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/balance-sheet?period_id=${PERIOD_ID}&as_of=2026-07-31`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    expect(mocks.generateBalanceSheet).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      PERIOD_ID,
      { fromDate: undefined, toDate: '2026-07-31' },
    )
    const body = await res.json()
    expect(body.data.period).toEqual({ start: '2026-01-01', end: '2026-07-31' })
  })

  it('rejects from_date as an unknown parameter (a balance sheet is a position, not a flow)', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
      }).supabase,
    )

    const res = await balanceSheet(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/balance-sheet?period_id=${PERIOD_ID}&from_date=2026-07-01`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.unknown_params).toEqual(['from_date'])
    expect(mocks.generateBalanceSheet).not.toHaveBeenCalled()
  })

  it('returns 400 VALIDATION_ERROR when both as_of and to_date are passed', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
      }).supabase,
    )

    const res = await balanceSheet(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/balance-sheet?period_id=${PERIOD_ID}&as_of=2026-07-31&to_date=2026-06-30`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(mocks.generateBalanceSheet).not.toHaveBeenCalled()
  })
})

describe('GET /reports/income-statement', () => {
  it('enriches the generator result with period dates', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
      }).supabase,
    )
    mocks.generateIncomeStatement.mockResolvedValue({ sections: [], grossMargin: 0, netResult: 0 })

    const res = await incomeStatement(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/income-statement?period_id=${PERIOD_ID}`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.period).toEqual({ start: '2026-01-01', end: '2026-12-31' })
  })

  function mockPeriodClient() {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
      }).supabase,
    )
  }

  it('passes from_date/to_date to the generator and echoes the effective range', async () => {
    mockPeriodClient()
    mocks.generateIncomeStatement.mockResolvedValue({ sections: [], grossMargin: 0, netResult: 0 })

    const res = await incomeStatement(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/income-statement?period_id=${PERIOD_ID}&from_date=2026-01-01&to_date=2026-07-31`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    expect(mocks.generateIncomeStatement).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      PERIOD_ID,
      { fromDate: '2026-01-01', toDate: '2026-07-31' },
    )
    const body = await res.json()
    expect(body.data.period).toEqual({ start: '2026-01-01', end: '2026-07-31' })
  })

  it('returns 400 VALIDATION_ERROR for a malformed from_date', async () => {
    mockPeriodClient()

    const res = await incomeStatement(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/income-statement?period_id=${PERIOD_ID}&from_date=07%2F31%2F2026`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(mocks.generateIncomeStatement).not.toHaveBeenCalled()
  })

  it('returns 400 VALIDATION_ERROR when the range is outside the fiscal period', async () => {
    mockPeriodClient()

    const res = await incomeStatement(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/income-statement?period_id=${PERIOD_ID}&to_date=2027-01-31`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(mocks.generateIncomeStatement).not.toHaveBeenCalled()
  })

  it('returns 400 VALIDATION_ERROR when from_date is after to_date', async () => {
    mockPeriodClient()

    const res = await incomeStatement(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/income-statement?period_id=${PERIOD_ID}&from_date=2026-08-01&to_date=2026-07-01`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(mocks.generateIncomeStatement).not.toHaveBeenCalled()
  })

  it('returns 400 VALIDATION_ERROR for an empty from_date value', async () => {
    mockPeriodClient()

    const res = await incomeStatement(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/income-statement?period_id=${PERIOD_ID}&from_date=`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(mocks.generateIncomeStatement).not.toHaveBeenCalled()
  })

  it('tolerates the wrapper-level dry_run parameter', async () => {
    mockPeriodClient()
    mocks.generateIncomeStatement.mockResolvedValue({ sections: [], grossMargin: 0, netResult: 0 })

    const res = await incomeStatement(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/income-statement?period_id=${PERIOD_ID}&dry_run=true`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
  })

  it('rejects unknown query parameters instead of silently ignoring them', async () => {
    mockPeriodClient()

    const res = await incomeStatement(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/income-statement?period_id=${PERIOD_ID}&fromdate=2026-01-01`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.unknown_params).toEqual(['fromdate'])
    expect(mocks.generateIncomeStatement).not.toHaveBeenCalled()
  })
})

describe('GET /reports/sie-export', () => {
  it('returns the SIE content with text/plain Content-Type + attachment Content-Disposition', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: {
            id: PERIOD_ID,
            period_start: '2026-01-01',
            period_end: '2026-12-31',
            is_closed: false,
            locked_at: null,
          },
          error: null,
        },
        company_settings: {
          data: { company_name: 'Test AB', org_number: '5566778899' },
          error: null,
        },
      }).supabase,
    )
    mocks.generateSIEExport.mockResolvedValue('#FLAGGA 0\n#PROGRAM Accounted\n')

    const res = await sieExport(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/sie-export?period_id=${PERIOD_ID}`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toMatch(/text\/plain/)
    expect(res.headers.get('Content-Disposition')).toMatch(/attachment.*\.se/)
    const body = await res.text()
    expect(body).toContain('#FLAGGA')
    expect(mocks.generateSIEExport).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      expect.objectContaining({ selection: null }),
    )
  })

  const exportWith = (query: string) => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        fiscal_periods: {
          data: { id: PERIOD_ID, period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null },
          error: null,
        },
        company_settings: { data: { company_name: 'Test AB', org_number: '5566778899' }, error: null },
      }).supabase,
    )
    mocks.generateSIEExport.mockResolvedValue('#FLAGGA 0\n')
    return sieExport(
      makeReq(`https://x.test/api/v1/companies/${COMPANY_ID}/reports/sie-export?period_id=${PERIOD_ID}&${query}`),
      companyParams(COMPANY_ID),
    )
  }

  it('exports the chosen dates and series as a .si file', async () => {
    const res = await exportWith('from_date=2026-03-01&to_date=2026-03-31&voucher_series=B,C')

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Ignored-Query-Params')).toBeNull()
    expect(res.headers.get('Content-Disposition')).toContain('export_2026-03-01_2026-03-31_B-C.si')
    expect(mocks.generateSIEExport).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      expect.objectContaining({
        selection: { from_date: '2026-03-01', to_date: '2026-03-31', voucher_series: ['B', 'C'] },
      }),
    )
  })

  it.each([
    'from_date=2025-12-31',
    'to_date=2027-01-01',
    'from_date=2026-04-01&to_date=2026-03-31',
    'voucher_series=',
    'voucher_series=B;C',
  ])('returns 400 VALIDATION_ERROR for %s', async (query) => {
    const res = await exportWith(query)

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(mocks.generateSIEExport).not.toHaveBeenCalled()
  })
})

describe('GET /reports/vat-declaration', () => {
  it('rejects missing required period_type/year/period', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await vatDeclaration(
      makeReq(`https://x.test/api/v1/companies/${COMPANY_ID}/reports/vat-declaration`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(mocks.calculateVatDeclaration).not.toHaveBeenCalled()
  })

  it('rejects out-of-range period_type', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await vatDeclaration(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/vat-declaration?period_type=biennial&year=2026&period=1`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
  })

  it('passes through to calculateVatDeclaration on the happy path', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )
    mocks.calculateVatDeclaration.mockResolvedValue({ rutor: { ruta49: 0 } })

    const res = await vatDeclaration(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/vat-declaration?period_type=monthly&year=2026&period=4`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.rutor.ruta49).toBe(0)
    expect(mocks.calculateVatDeclaration).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      'monthly',
      2026,
      4,
    )
  })

  it('answers a yearly year no räkenskapsår ends in with its own code, not a 500', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )
    // As resolvePeriodDates throws it (lib/reports/vat-declaration.ts).
    mocks.calculateVatDeclaration.mockRejectedValue(
      codedRefusal(
        'VAT_REPORT_FISCAL_YEAR_NOT_FOUND',
        "No räkenskapsår ends in 2025, so there is no helårsmoms period 2025. The company's räkenskapsår: 2025-07-17..2026-12-31 (year 2026).",
        { description: "Pass year = the year one of the company's räkenskapsår ends.", tool: 'gnubok_list_fiscal_periods' },
      ),
    )

    const res = await vatDeclaration(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/vat-declaration?period_type=yearly&year=2025&period=1`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('VAT_REPORT_FISCAL_YEAR_NOT_FOUND')
    expect(body.error.message_en).toContain('2025-07-17..2026-12-31 (year 2026)')
    expect(body.error.message).toContain('räkenskapsår')
    expect(body.error.recovery_hint).toContain('Pass year')
  })

  it('still answers REPORT_GENERATION_FAILED when the lib crashes', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )
    mocks.calculateVatDeclaration.mockRejectedValue(new Error('lib crash'))

    const res = await vatDeclaration(
      makeReq(
        `https://x.test/api/v1/companies/${COMPANY_ID}/reports/vat-declaration?period_type=yearly&year=2025&period=1`,
      ),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(500)
    expect((await res.json()).error.code).toBe('REPORT_GENERATION_FAILED')
  })
})
