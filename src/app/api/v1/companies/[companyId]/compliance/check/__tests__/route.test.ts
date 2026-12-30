/**
 * Integration tests for GET /api/v1/companies/:companyId/compliance/check.
 *
 * Focus: the voucher_gaps runner must check EVERY voucher series registered
 * for the period (BFNAR 2013:2 kap 8 §: the verifikationsnummerserie must be
 * unbroken per series, and a gap must be documented). Checking only series
 * 'A' reports "clean" books that are not clean.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

// vat_close runs the MCP close check's computation; its own tests live with
// it (lib/reports/vat-close-check.ts, the mcp-server vat-close-check suites).
const { mockComputeVatCloseCheck } = vi.hoisted(() => ({ mockComputeVatCloseCheck: vi.fn() }))
vi.mock('@/lib/reports/vat-close-check', () => ({ computeVatCloseCheck: mockComputeVatCloseCheck }))

// year_end_readiness composes these two, each covered where it lives.
const { mockReadiness, mockFirstYearStart } = vi.hoisted(() => ({ mockReadiness: vi.fn(), mockFirstYearStart: vi.fn() }))
vi.mock('@/lib/core/bookkeeping/year-end-service', () => ({ validateYearEndReadiness: mockReadiness }))
vi.mock('@/lib/company/first-year-start', () => ({ firstYearStartWarnings: mockFirstYearStart }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { codedRefusal } from '@/lib/errors/refusal'
import { GET as complianceCheck } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

type MockResult = { data?: unknown; error?: unknown }
type Gap = { gap_start: number; gap_end: number }

/** Per-table result queues + a `detect_voucher_gaps` stub keyed by p_series. */
function makeSupabase(opts: {
  tables?: Record<string, MockResult>
  gapsBySeries?: Record<string, Gap[]>
  rpcError?: unknown
}) {
  const tables = opts.tables ?? {}
  const buildChain = (table: string): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve(tables[table] ?? { data: null, error: null })
        }
        return (..._args: unknown[]) => buildChain(table)
      },
    }
    return new Proxy({}, handler)
  }
  const rpc = vi.fn(async (_name: string, args: Record<string, unknown>) => {
    if (opts.rpcError) return { data: null, error: opts.rpcError }
    const series = args.p_series as string
    return { data: opts.gapsBySeries?.[series] ?? [], error: null }
  })
  return { from: vi.fn((table: string) => buildChain(table)), rpc }
}

const MEMBERSHIP: MockResult = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const PERIOD: MockResult = { data: { id: PERIOD_ID }, error: null }

function makeRequest(query: string, opts: { auth?: boolean } = {}): Request {
  return new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/compliance/check${query}`, {
    method: 'GET',
    headers: opts.auth === false ? {} : { Authorization: 'Bearer test-fixture-not-a-real-key' },
  })
}

function call(request: Request) {
  return complianceCheck(request, { params: Promise.resolve({ companyId: COMPANY_ID }) })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    scopes: ['compliance:read'],
    mode: 'live',
  })
})

describe('GET /api/v1/companies/:companyId/compliance/check', () => {
  it('returns 401 without a bearer token', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({}))
    const res = await call(makeRequest(`?type=voucher_gaps&fiscal_period_id=${PERIOD_ID}`, { auth: false }))
    expect(res.status).toBe(401)
  })

  it('returns 400 for an unsupported check type', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({ tables: { company_members: MEMBERSHIP } }))
    const res = await call(makeRequest('?type=not_a_check'))
    expect(res.status).toBe(400)
  })

  it('returns 400 when voucher_gaps is called without fiscal_period_id', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({ tables: { company_members: MEMBERSHIP } }))
    const res = await call(makeRequest('?type=voucher_gaps'))
    expect(res.status).toBe(400)
  })

  it('returns 404 when the caller is not a member of the company', async () => {
    mockServiceClient.mockReturnValue(
      makeSupabase({ tables: { company_members: { data: null, error: null } } }),
    )
    const res = await call(makeRequest(`?type=voucher_gaps&fiscal_period_id=${PERIOD_ID}`))
    expect(res.status).toBe(404)
  })

  it('gives year_end_readiness the first-year start as a warning, never a blocker', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({ tables: { company_members: MEMBERSHIP, fiscal_periods: PERIOD } }))
    mockReadiness.mockResolvedValue({
      ready: true, blockers: [], errors: [], warnings: ['en annan varning'], draftCount: 0,
      voucherGaps: [], unexplainedGaps: [], sequenceMismatches: [], trialBalanceBalanced: true,
    })
    mockFirstYearStart.mockResolvedValue(['fel startdatum'])

    const res = await call(makeRequest(`?type=year_end_readiness&fiscal_period_id=${PERIOD_ID}`))

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.ready).toBe(true)
    expect(body.data.findings).toEqual([
      { severity: 'warning', code: 'YEAR_END_WARNING', message: 'en annan varning' },
      { severity: 'warning', code: 'YEAR_END_WARNING', message: 'fel startdatum' },
    ])
    expect(mockFirstYearStart).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, PERIOD_ID)
  })

  it('reports clean when every series is continuous', async () => {
    mockServiceClient.mockReturnValue(
      makeSupabase({
        tables: {
          company_members: MEMBERSHIP,
          fiscal_periods: PERIOD,
          voucher_sequences: { data: [{ voucher_series: 'A' }, { voucher_series: 'F' }], error: null },
        },
        gapsBySeries: {},
      }),
    )
    const res = await call(makeRequest(`?type=voucher_gaps&fiscal_period_id=${PERIOD_ID}`))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.ready).toBe(true)
    expect(body.data.findings).toHaveLength(0)
    expect(body.data.details.total_gaps).toBe(0)
    expect(body.data.details.series_checked).toEqual(['A', 'F'])
  })

  it('reports a gap that sits in a non-A series (series F: 33 → 37)', async () => {
    const supabase = makeSupabase({
      tables: {
        company_members: MEMBERSHIP,
        fiscal_periods: PERIOD,
        voucher_sequences: { data: [{ voucher_series: 'A' }, { voucher_series: 'F' }], error: null },
        voucher_gap_explanations: { data: [], error: null },
      },
      gapsBySeries: { F: [{ gap_start: 34, gap_end: 36 }] },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await call(makeRequest(`?type=voucher_gaps&fiscal_period_id=${PERIOD_ID}`))
    expect(res.status).toBe(200)
    const body = await res.json()

    // Every registered series is checked, not only the RPC's 'A' default.
    const seriesArgs = supabase.rpc.mock.calls.map((c) => (c[1] as { p_series: string }).p_series)
    expect(seriesArgs).toEqual(['A', 'F'])

    expect(body.data.ready).toBe(false)
    expect(body.data.findings).toHaveLength(1)
    const finding = body.data.findings[0]
    expect(finding.severity).toBe('blocker')
    expect(finding.code).toBe('VOUCHER_GAP_UNEXPLAINED')
    // The RPC returns only (gap_start, gap_end): the series must still be real.
    expect(finding.message).toContain('Series F')
    expect(finding.message).not.toContain('undefined')
    expect(finding.details).toMatchObject({
      voucher_series: 'F',
      gap_start: 34,
      gap_end: 36,
      has_explanation: false,
    })
    expect(body.data.details.unexplained_count).toBe(1)
  })

  it('downgrades a gap to info only when voucher_gap_explanations documents it', async () => {
    mockServiceClient.mockReturnValue(
      makeSupabase({
        tables: {
          company_members: MEMBERSHIP,
          fiscal_periods: PERIOD,
          voucher_sequences: { data: [{ voucher_series: 'F' }], error: null },
          voucher_gap_explanations: {
            data: [{ voucher_series: 'F', gap_start: 34, gap_end: 36 }],
            error: null,
          },
        },
        gapsBySeries: { F: [{ gap_start: 34, gap_end: 36 }] },
      }),
    )
    const res = await call(makeRequest(`?type=voucher_gaps&fiscal_period_id=${PERIOD_ID}`))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.ready).toBe(true)
    expect(body.data.findings[0].severity).toBe('info')
    expect(body.data.findings[0].code).toBe('VOUCHER_GAP_EXPLAINED')
    expect(body.data.findings[0].details.voucher_series).toBe('F')
  })

  it('falls back to series A when the period has no voucher_sequences rows', async () => {
    const supabase = makeSupabase({
      tables: {
        company_members: MEMBERSHIP,
        fiscal_periods: PERIOD,
        voucher_sequences: { data: [], error: null },
      },
      gapsBySeries: {},
    })
    mockServiceClient.mockReturnValue(supabase)
    const res = await call(makeRequest(`?type=voucher_gaps&fiscal_period_id=${PERIOD_ID}`))
    expect(res.status).toBe(200)
    expect(supabase.rpc.mock.calls.map((c) => (c[1] as { p_series: string }).p_series)).toEqual(['A'])
  })

  it('surfaces a failing detection instead of reporting "no gaps"', async () => {
    mockServiceClient.mockReturnValue(
      makeSupabase({
        tables: {
          company_members: MEMBERSHIP,
          fiscal_periods: PERIOD,
          voucher_sequences: { data: [{ voucher_series: 'F' }], error: null },
        },
        rpcError: { message: 'boom', code: 'XX000' },
      }),
    )
    const res = await call(makeRequest(`?type=voucher_gaps&fiscal_period_id=${PERIOD_ID}`))
    expect(res.status).toBeGreaterThanOrEqual(400)
    const body = await res.json()
    expect(body.data).toBeUndefined()
  })

  it('returns 400 when fiscal_period_id belongs to another company', async () => {
    mockServiceClient.mockReturnValue(
      makeSupabase({
        tables: { company_members: MEMBERSHIP, fiscal_periods: { data: null, error: null } },
      }),
    )
    const res = await call(makeRequest(`?type=voucher_gaps&fiscal_period_id=${PERIOD_ID}`))
    expect(res.status).toBe(400)
  })
})

describe('GET /api/v1/companies/:companyId/compliance/check?type=vat_close', () => {
  const closeCheck = {
    period: { type: 'quarterly', year: 2026, period: 3, start: '2026-07-01', end: '2026-09-30', source: 'fiscal_year' },
    period_label: 'Q3 2026',
    rutor: { ruta05: 100000, ruta10: 25000, ruta48: 4000, ruta49: 21000 },
    payment: { net_due: 21000, direction: 'pay', deadline: '2026-11-12', deadline_label: '12 november 2026', moms_period: 'quarterly' },
    blockers: [
      { kind: 'uncategorized_transactions', severity: 'high', count: 3, message: '3 okategoriserade transaktioner', hint: 'gnubok_categorize_transaction' },
      { kind: 'missing_high_value_receipts', severity: 'medium', count: 1, message: '1 underlag saknas', hint: 'ladda upp' },
    ],
    declaration_checks: [{ code: 'FK004', status: 'WARNING', message: 'Kontrollera ruta 30', rutor: ['30'] }],
    sanity: {
      anomalies: [
        { kind: 'rate_share_shift', rate: '25', current: 100, previous: 20, delta_pct: 80, current_base: 100000, previous_base: 20000, message: 'Andelen av försäljningen med 25 % moms steg' },
      ],
      ratios: {
        rate_shares: { current: { '25': 100, '12': 0, '6': 0 }, previous: { '25': 20, '12': 80, '6': 0 } },
        output_vat_ratio_25: 25,
        output_vat_ratio_12: 0,
        output_vat_ratio_6: 0,
        previous_period_compared: true,
      },
    },
    ready_to_close: false,
    summary: 'Momsperioden kan inte stängas ännu.',
  }

  it('runs the close check for the period and answers it in the shared envelope', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({ tables: { company_members: MEMBERSHIP } }))
    mockComputeVatCloseCheck.mockResolvedValue(closeCheck)

    const res = await call(makeRequest('?type=vat_close&period_type=quarterly&year=2026&period=3'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Record<string, unknown> }

    expect(mockComputeVatCloseCheck).toHaveBeenCalledWith(
      { period_type: 'quarterly', year: 2026, period: 3 },
      COMPANY_ID,
      expect.anything(),
    )
    expect(body.data).toMatchObject({
      type: 'vat_close',
      ready: false,
      summary: 'Momsperioden kan inte stängas ännu.',
      params: { type: 'vat_close', period_type: 'quarterly', year: '2026', period: '3' },
      details: { period_label: 'Q3 2026', payment: { net_due: 21000, direction: 'pay' }, rutor: { ruta49: 21000 } },
    })
    // The comparison rides along verbatim, deprecated ratios included; an
    // anomaly is advisory and never becomes a finding.
    expect((body.data.details as Record<string, unknown>).sanity).toEqual(closeCheck.sanity)
    expect(body.data.findings).toEqual([
      expect.objectContaining({ severity: 'blocker', code: 'VAT_CLOSE_UNCATEGORIZED_TRANSACTIONS', details: expect.objectContaining({ count: 3 }) }),
      expect.objectContaining({ severity: 'warning', code: 'VAT_CLOSE_MISSING_HIGH_VALUE_RECEIPTS' }),
      expect.objectContaining({ severity: 'warning', code: 'FK004', details: { rutor: ['30'] } }),
    ])
  })

  it('carries the day and the verifikat behind moms left on 2650/1650, as the MCP tool does', async () => {
    const settlementAccounts = [{
      account_number: '2650',
      balance: 7300,
      drift: 5200,
      entries: [{ journal_entry_id: 'e3', voucher_label: 'A-14', entry_date: '2026-03-31', amount: 5200, counted: 5200, opening_balance: false }],
      entry_count: 1,
    }]
    mockServiceClient.mockReturnValue(makeSupabase({ tables: { company_members: MEMBERSHIP } }))
    mockComputeVatCloseCheck.mockResolvedValue({
      ...closeCheck,
      blockers: [{
        kind: 'earlier_vat_on_settlement_account',
        severity: 'medium',
        count: 1,
        message: 'Läget i bokföringen per 2026-11-16',
        hint: 'Bokför Skatteverkets momsrader',
        as_of: '2026-11-16',
        settlement_accounts: settlementAccounts,
      }],
    })

    const res = await call(makeRequest('?type=vat_close&period_type=quarterly&year=2026&period=3'))
    const body = (await res.json()) as { data: { findings: Array<{ code: string; severity: string; details: unknown }> } }

    expect(body.data.findings[0]).toMatchObject({
      severity: 'warning',
      code: 'VAT_CLOSE_EARLIER_VAT_ON_SETTLEMENT_ACCOUNT',
      details: { count: 1, as_of: '2026-11-16', settlement_accounts: settlementAccounts },
    })
  })

  it('carries the customers whose VAT number cannot be right, which the hint points at', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({ tables: { company_members: MEMBERSHIP } }))
    const customers = [
      { customer_id: 'cust-x', customer_name: 'Köpare X', message: 'Kund "Köpare X" ...', message_en: 'Customer "Köpare X" ...' },
      { customer_id: 'cust-y', customer_name: 'Köpare Y', message: 'Kund "Köpare Y" ...', message_en: 'Customer "Köpare Y" ...' },
    ]
    mockComputeVatCloseCheck.mockResolvedValue({
      ready_to_close: true,
      summary: 'Klart för stängning.',
      blockers: [{ kind: 'invalid_buyer_vat_number', severity: 'medium', count: 2, message: '2 kunder ...', hint: '...', customers }],
      declaration_checks: [],
    })

    const res = await call(makeRequest('?type=vat_close&period_type=quarterly&year=2026&period=3'))
    const body = (await res.json()) as { data: { findings: Array<{ code: string; severity: string; details: unknown }> } }

    expect(body.data.findings[0]).toMatchObject({
      severity: 'warning',
      code: 'VAT_CLOSE_INVALID_BUYER_VAT_NUMBER',
      details: { count: 2, customers },
    })
  })

  it('returns 400 for a malformed period, with the reason', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({ tables: { company_members: MEMBERSHIP } }))
    mockComputeVatCloseCheck.mockRejectedValue(codedRefusal('VALIDATION_ERROR', 'year must be between 2000 and 2100'))

    const res = await call(makeRequest('?type=vat_close&period_type=quarterly&period=3'))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { details?: { message?: string } } }
    expect(JSON.stringify(body)).toContain('year must be between 2000 and 2100')
  })

  it('answers a computation failure as a server error, never as a clean check', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({ tables: { company_members: MEMBERSHIP } }))
    mockComputeVatCloseCheck.mockRejectedValue(new Error('get_vat_declaration_totals timed out'))

    const res = await call(makeRequest('?type=vat_close&period_type=monthly&year=2026&period=9'))
    expect(res.status).toBeGreaterThanOrEqual(500)
  })

  it('returns 401 without a bearer token', async () => {
    mockServiceClient.mockReturnValue(makeSupabase({}))
    const res = await call(makeRequest('?type=vat_close&period_type=monthly&year=2026&period=9', { auth: false }))
    expect(res.status).toBe(401)
    expect(mockComputeVatCloseCheck).not.toHaveBeenCalled()
  })
})
