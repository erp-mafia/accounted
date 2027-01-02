import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createRowsMockSupabase } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '../route'
import { resolvePeriodDates } from '@/lib/reports/vat-declaration'

interface SupabaseShape {
  from: ReturnType<typeof vi.fn>
  rpc: ReturnType<typeof vi.fn>
}

/**
 * `fiscalPeriodResult` is what a `fiscal_periods` lookup resolves to: the
 * explicit-id lookup, and as a list the "räkenskapsår ending in `year`" lookup
 * that `resolvePeriodDates` performs for helårsmoms.
 */
function buildSupabase(
  linesResult: { data: unknown; error: unknown },
  fiscalPeriodResult: { data: unknown; error: unknown } = { data: null, error: null },
  chartAccounts: Array<{
    account_number: string
    account_name?: string
    account_class?: number
    default_vat_rate: number | null
    default_vat_treatment?: string | null
  }> = []
): SupabaseShape {
  const chartResult = {
    data: chartAccounts.map((account) => ({
      account_class: 3,
      default_vat_treatment: null,
      ...account,
    })),
    error: null,
  }
  return {
    rpc: vi.fn().mockResolvedValue(linesResult),
    from: vi.fn().mockImplementation((table: string) => {
      // Ruta 05 also collects the company's own momspliktiga intäktskonton,
      // read off chart_of_accounts rather than the fixed ACCOUNT_RUTA map.
      if (table === 'chart_of_accounts') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          gte: vi.fn().mockReturnThis(),
          lte: vi.fn().mockReturnThis(),
          in: vi.fn().mockReturnThis(),
          not: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          range: vi.fn().mockResolvedValue(chartResult),
          then: (resolve: (v: unknown) => void) => resolve(chartResult),
        }
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        lte: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue(fiscalPeriodResult),
        single: vi.fn().mockResolvedValue(fiscalPeriodResult),
        range: vi.fn().mockResolvedValue(linesResult),
        then: (resolve: (v: unknown) => void) =>
          resolve(
            table === 'fiscal_periods'
              ? { ...fiscalPeriodResult, data: fiscalPeriodResult.data ? [fiscalPeriodResult.data] : [] }
              : linesResult,
          ),
      }
    }),
  }
}

/** The { p_start, p_end } the route handed to get_vat_ruta_source_lines. */
function rpcPeriod(supabase: SupabaseShape): { start: string; end: string } {
  const args = supabase.rpc.mock.calls[0][1] as { p_start: string; p_end: string }
  return { start: args.p_start, end: args.p_end }
}

function authOk(supabase: SupabaseShape) {
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
}

function authFail(supabase: SupabaseShape) {
  requireAuthMock.mockResolvedValue({
    user: null,
    supabase,
    error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/reports/vat-declaration/ruta/[ruta]/sources', () => {
  it('returns 401 when not authenticated', async () => {
    authFail(buildSupabase({ data: [], error: null }))
    const req = createMockRequest(
      '/api/reports/vat-declaration/ruta/10/sources',
      { searchParams: { periodType: 'monthly', year: '2026', period: '5' } }
    )
    const res = await GET(req, createMockRouteParams({ ruta: '10' }))
    expect(res.status).toBe(401)
  })

  it('returns 400 when period params are missing', async () => {
    authOk(buildSupabase({ data: [], error: null }))
    const req = createMockRequest(
      '/api/reports/vat-declaration/ruta/10/sources'
    )
    const res = await GET(req, createMockRouteParams({ ruta: '10' }))
    expect(res.status).toBe(400)
  })

  it('returns 404 when ruta has no underlying BAS accounts', async () => {
    authOk(buildSupabase({ data: [], error: null }))
    const req = createMockRequest(
      '/api/reports/vat-declaration/ruta/99/sources',
      { searchParams: { periodType: 'monthly', year: '2026', period: '5' } }
    )
    const res = await GET(req, createMockRouteParams({ ruta: '99' }))
    expect(res.status).toBe(404)
  })

  it('happy path: returns mapped lines for ruta10', async () => {
    const linesData = [
      {
        line_id: 'line-1',
        journal_entry_id: 'je-1',
        voucher_number: 12,
        voucher_series: 'A',
        entry_date: '2026-05-12',
        description: 'Faktura 1001',
        debit_amount: 0,
        credit_amount: 250,
      },
    ]
    authOk(buildSupabase({ data: linesData, error: null }))

    const req = createMockRequest(
      '/api/reports/vat-declaration/ruta/10/sources',
      { searchParams: { periodType: 'monthly', year: '2026', period: '5' } }
    )
    const res = await GET(req, createMockRouteParams({ ruta: '10' }))
    expect(res.status).toBe(200)

    const body = (await res.json()) as {
      data: {
        ruta: string
        lines: Array<{ voucher_number: number; credit: number }>
      }
    }

    expect(body.data.ruta).toBe('ruta10')
    expect(body.data.lines).toHaveLength(1)
    expect(body.data.lines[0].voucher_number).toBe(12)
    expect(body.data.lines[0].credit).toBe(250)
  })

  it('lists a sold anläggningstillgång and an advance from a customer in ruta 05 at their price without moms, in date order', async () => {
    const saleLines = [
      { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
      { account_number: '2611', debit_amount: 0, credit_amount: 1000 },
      { account_number: '1220', debit_amount: 0, credit_amount: 4100 },
      { account_number: '7973', debit_amount: 100, credit_amount: 0 },
    ]
    const { supabase } = createRowsMockSupabase({
      chart_of_accounts: [],
      assets: [{ id: 'asset-1', company_id: 'company-1', disposal_journal_entry_id: 'je-sale', disposed_proceeds: 5000, disposed_proceeds_vat: 1000, disposed_vat_treatment: 'standard_25' }],
      journal_entries: [{
        id: 'je-sale', company_id: 'company-1', status: 'posted', reverses_id: null, correction_of_id: null,
        entry_date: '2026-05-10', voucher_series: 'A', voucher_number: 25, description: 'Avyttring', lines: saleLines,
      }],
    })
    const ledgerLine = (id: string, voucher_number: number, entry_date: string, credit_amount: number) => ({
      line_id: id, journal_entry_id: `je-${id}`, voucher_number, voucher_series: 'A', entry_date,
      description: 'Faktura', debit_amount: 0, credit_amount,
    })
    const ledgerLines = [ledgerLine('early', 4, '2026-05-02', 800), ledgerLine('late', 30, '2026-05-20', 800)]
    const none = { order: () => none, range: async () => ({ data: [], error: null }) }
    const advance = {
      id: 'je-advance', entry_date: '2026-05-15', voucher_series: 'A', voucher_number: 27, description: 'Förskott',
      status: 'posted', source_type: 'manual', source_id: null, reverses_id: null, correction_of_id: null,
      lines: [
        { id: 'l1', account_number: '1930', debit_amount: 10000, credit_amount: 0 },
        { id: 'l2', account_number: '2420', debit_amount: 0, credit_amount: 8000 },
        { id: 'l3', account_number: '2611', debit_amount: 0, credit_amount: 2000 },
      ],
    }
    authOk({
      from: (supabase as unknown as SupabaseShape).from,
      // The advance's 8 000 kr stands on 2420, which the ledger read of ruta 05 does not ask for.
      rpc: vi.fn((name: string) => name === 'vat_invoice_deferral_shares' || name === 'vat_declaration_special_entries'
        ? none
        : Promise.resolve({
            data: name === 'get_entries_with_account_lines' ? [advance] : ledgerLines,
            error: null,
          })),
    })
    const sources = async (ruta: string) => {
      const req = createMockRequest(`/api/reports/vat-declaration/ruta/${ruta}/sources`, {
        searchParams: { periodType: 'monthly', year: '2026', period: '5' },
      })
      const res = await GET(req, createMockRouteParams({ ruta }))
      expect(res.status).toBe(200)
      return ((await res.json()) as { data: { lines: Array<{ journal_entry_id: string; debit: number; credit: number }> } }).data.lines
    }

    expect((await sources('05')).map((l) => [l.journal_entry_id, l.debit, l.credit])).toEqual([
      ['je-early', 0, 800], ['je-sale', 0, 4000], ['je-advance', 0, 8000], ['je-late', 0, 800],
    ])
    // No other ruta lists them: their moms is a line on 2611, which the ledger read has.
    expect((await sources('10')).map((l) => l.journal_entry_id)).toEqual(['je-early', 'je-late'])
  })

  it('lists every sold anläggningstillgång once, on the first page, beside the gain on a coded 3973', async () => {
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const sale = (n: number, entry_date: string) => ({
      id: uuid(n), company_id: 'company-1', status: 'posted', reverses_id: null, correction_of_id: null,
      entry_date, voucher_series: 'A', voucher_number: n, description: 'Avyttring',
      lines: [
        { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
        { account_number: '2611', debit_amount: 0, credit_amount: 1000 },
        { account_number: '1220', debit_amount: 0, credit_amount: 1500 },
        { account_number: '3973', debit_amount: 0, credit_amount: 2500 },
      ],
    })
    const sold = (n: number) => ({
      id: `asset-${n}`, company_id: 'company-1', disposal_journal_entry_id: uuid(n),
      disposed_proceeds: 5000, disposed_proceeds_vat: 1000, disposed_vat_treatment: 'standard_25',
    })
    const { supabase } = createRowsMockSupabase({
      chart_of_accounts: [{
        company_id: 'company-1', account_number: '3973', account_name: 'Vinst', account_class: 3,
        default_vat_rate: 0.25, default_vat_treatment: 'standard_25', vat_box: null,
      }],
      assets: [sold(100), sold(900)],
      journal_entries: [sale(100, '2026-05-02'), sale(900, '2026-05-20')],
    })
    const ledgerLine = (n: number, entry_date: string, credit_amount: number) => ({
      line_id: uuid(n + 5000), journal_entry_id: uuid(n), voucher_number: n, voucher_series: 'A', entry_date,
      description: 'Rad', debit_amount: 0, credit_amount,
    })
    // 502 ledger lines: the gain of each sale on 3973, and 500 invoices between them.
    const ledgerLines = [
      ledgerLine(100, '2026-05-02', 2500),
      ...Array.from({ length: 500 }, (_, i) => ledgerLine(101 + i, '2026-05-02', 800)),
      ledgerLine(900, '2026-05-20', 2500),
    ]
    authOk({
      from: (supabase as unknown as SupabaseShape).from,
      rpc: vi.fn(async (name: string, args: { p_cursor_voucher_number: number | null; p_limit: number }) => ({
        data: name === 'get_entries_with_account_lines'
          ? []
          : ledgerLines.filter((l) => l.voucher_number > (args.p_cursor_voucher_number ?? 0)).slice(0, args.p_limit),
        error: null,
      })),
    })
    type Page = { lines: Array<{ voucher_number: number; credit: number }>; next_cursor: string | null }
    const page = async (cursor?: string) => {
      const req = createMockRequest('/api/reports/vat-declaration/ruta/05/sources', {
        searchParams: { periodType: 'monthly', year: '2026', period: '5', ...(cursor ? { cursor } : {}) },
      })
      const res = await GET(req, createMockRouteParams({ ruta: '05' }))
      expect(res.status).toBe(200)
      return ((await res.json()) as { data: Page }).data
    }
    const creditsOf = ({ lines }: Page, n: number) => lines.filter((l) => l.voucher_number === n).map((l) => l.credit)

    const first = await page()
    expect([creditsOf(first, 100), creditsOf(first, 900)]).toEqual([[2500, 1500], [1500]])
    const second = await page(first.next_cursor as string)
    expect(second.next_cursor).toBeNull()
    expect([creditsOf(second, 100), creditsOf(second, 900)]).toEqual([[], [2500]])
    // Every invoice once, and each sale at its price.
    expect([...first.lines, ...second.lines].reduce((sum, l) => sum + l.credit, 0)).toBe(500 * 800 + 2 * 4000)
  })

  it.each([
    ['random', '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-b456-426614174001', 200],
    ['time-ordered', '019b8f3c-1a2b-7c3d-8e4f-0123456789ab', '019b8f3c-1a2c-7001-9abc-fedcba987654', 200],
    ['no', '019b8f3c-1a2b-7c3d-8e4f-0123456789ab,x.eq.1', '019b8f3c-1a2c-7001-9abc-fedcba987654', 400],
  ])('reads a cursor with %s ids', async (_kind, entry, line, status) => {
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null })
    authOk({ from: (buildSupabase({ data: [], error: null }) as unknown as SupabaseShape).from, rpc })
    const req = createMockRequest('/api/reports/vat-declaration/ruta/10/sources', {
      searchParams: { periodType: 'monthly', year: '2026', period: '5', cursor: `2026-05-02|5|${entry}|${line}` },
    })
    const res = await GET(req, createMockRouteParams({ ruta: '10' }))
    expect(res.status).toBe(status)
    expect(rpc.mock.calls.filter(([name]) => name === 'get_vat_ruta_source_lines').map(([, args]) => [args.p_cursor_entry_id, args.p_cursor_line_id]))
      .toEqual(status === 200 ? [[entry, line]] : [])
  })

  it('returns 400 when the cursor date component is not a structural ISO date', async () => {
    // Defense-in-depth (ASVS V1.2): the cursor is applied in JS, but a
    // malformed date component must still be rejected structurally.
    authOk(buildSupabase({ data: [], error: null }))
    const req = createMockRequest(
      '/api/reports/vat-declaration/ruta/10/sources',
      {
        searchParams: {
          periodType: 'monthly',
          year: '2026',
          period: '5',
          cursor: 'notadate|5',
        },
      }
    )
    const res = await GET(req, createMockRouteParams({ ruta: '10' }))
    expect(res.status).toBe(400)
  })

  it('preserves the stable chronological order returned by the paged RPC', async () => {
    const linesData = [
      {
        line_id: 'line-early',
        journal_entry_id: 'je-early',
        voucher_number: 4,
        voucher_series: 'A',
        entry_date: '2026-05-02',
        description: 'Early',
        debit_amount: 0,
        credit_amount: 100,
      },
      {
        line_id: 'line-mid',
        journal_entry_id: 'je-mid',
        voucher_number: 18,
        voucher_series: 'A',
        entry_date: '2026-05-11',
        description: 'Mid',
        debit_amount: 0,
        credit_amount: 250,
      },
      {
        line_id: 'line-late',
        journal_entry_id: 'je-late',
        voucher_number: 30,
        voucher_series: 'A',
        entry_date: '2026-05-20',
        description: 'Late',
        debit_amount: 0,
        credit_amount: 500,
      },
    ]
    authOk(buildSupabase({ data: linesData, error: null }))

    const req = createMockRequest(
      '/api/reports/vat-declaration/ruta/10/sources',
      { searchParams: { periodType: 'monthly', year: '2026', period: '5' } }
    )
    const res = await GET(req, createMockRouteParams({ ruta: '10' }))
    expect(res.status).toBe(200)

    const body = (await res.json()) as {
      data: { lines: Array<{ journal_entry_id: string }> }
    }

    expect(body.data.lines.map((l) => l.journal_entry_id)).toEqual([
      'je-early',
      'je-mid',
      'je-late',
    ])
  })
})

describe('GET /api/reports/vat-declaration/ruta/[ruta]/sources: account overrides', () => {
  /** The p_accounts array the route handed to get_vat_ruta_source_lines. */
  function rpcAccounts(supabase: SupabaseShape): string[] {
    return (supabase.rpc.mock.calls[0][1] as { p_accounts: string[] }).p_accounts
  }

  function get(ruta: string) {
    const req = createMockRequest(
      `/api/reports/vat-declaration/ruta/${ruta}/sources`,
      { searchParams: { periodType: 'monthly', year: '2026', period: '5' } }
    )
    return GET(req, createMockRouteParams({ ruta }))
  }

  it('drills into the company own revenue accounts too (#1261)', async () => {
    // Without this the drill-down would list a smaller sum than the ruta 05
    // figure it drills into: the konto feeds the total but not the source list.
    const supabase = buildSupabase({ data: [], error: null }, { data: null, error: null }, [
      { account_number: '3013', default_vat_rate: 0.06 },
    ])
    authOk(supabase)

    expect((await get('05')).status).toBe(200)

    const accounts = rpcAccounts(supabase)
    expect(accounts).toContain('3013')
    expect(accounts).toContain('3001') // static mapping still there
  })

  it('drills into a null-rate account when its number and label resolve the rate (#1289)', async () => {
    const supabase = buildSupabase({ data: [], error: null }, { data: null, error: null }, [{
      account_number: '3011',
      account_name: 'Försäljning tjänster inom Sverige, 25 % moms',
      default_vat_rate: null,
    }])
    authOk(supabase)

    expect((await get('05')).status).toBe(200)
    expect(rpcAccounts(supabase)).toContain('3011')
  })

  it('leaves other rutor on the static mapping alone', async () => {
    const supabase = buildSupabase({ data: [], error: null }, { data: null, error: null }, [
      { account_number: '3013', default_vat_rate: 0.06 },
    ])
    authOk(supabase)

    expect((await get('10')).status).toBe(200)

    const accounts = rpcAccounts(supabase)
    expect(accounts).toContain('2611')
    expect(accounts).not.toContain('3013')
    // Every ruta resolves explicit account overrides before the static BAS
    // fallback, but a ruta 05-only custom account still stays out of ruta 10.
    expect(supabase.from).toHaveBeenCalledWith('chart_of_accounts')
  })

  it('drills into a custom EU purchase account in ruta 20', async () => {
    const supabase = buildSupabase({ data: [], error: null }, { data: null, error: null }, [{
      account_number: '4056',
      account_name: 'Inköp varor 25% EU',
      account_class: 4,
      default_vat_rate: 0.25,
      default_vat_treatment: 'reverse_charge_eu_goods',
    }])
    authOk(supabase)

    expect((await get('20')).status).toBe(200)
    expect(rpcAccounts(supabase)).toContain('4056')
  })
})

describe('GET /api/reports/vat-declaration/ruta/[ruta]/sources: period resolution', () => {
  // A first räkenskapsår may run up to 18 months (BFL 3 kap 3 §), and
  // helårsmoms is filed per räkenskapsår, not per calendar year
  // (SFL 26 kap 10-11 §§).
  const EXTENDED_FIRST_YEAR = { period_start: '2025-07-03', period_end: '2026-12-31' }
  const CALENDAR_YEAR = { period_start: '2026-01-01', period_end: '2026-12-31' }

  const noLines = () => ({ data: [], error: null })

  function get(searchParams: Record<string, string>, ruta = '05') {
    const req = createMockRequest(
      `/api/reports/vat-declaration/ruta/${ruta}/sources`,
      { searchParams }
    )
    return GET(req, createMockRouteParams({ ruta }))
  }

  it('yearly: drills into the räkenskapsår, agreeing with the declaration resolver', async () => {
    const supabase = buildSupabase(noLines(), { data: EXTENDED_FIRST_YEAR, error: null })
    authOk(supabase)

    const res = await get({ periodType: 'yearly', year: '2026', period: '1' })
    expect(res.status).toBe(200)

    // The old calendar-span behaviour would have started 2026-01-01 and hidden
    // every verifikat from 2025-07-03 to 2025-12-31 that the declaration counts.
    expect(rpcPeriod(supabase)).toEqual({ start: '2025-07-03', end: '2026-12-31' })

    // And it is the exact span `calculateVatDeclaration` computes the figure
    // from: both go through resolvePeriodDates with the same arguments.
    const declarationPeriod = await resolvePeriodDates(
      buildSupabase(noLines(), {
        data: EXTENDED_FIRST_YEAR,
        error: null,
      }) as unknown as Parameters<typeof resolvePeriodDates>[0],
      'company-1',
      'yearly',
      2026,
      1
    )
    expect(declarationPeriod.source).toBe('fiscal_period')
    expect(rpcPeriod(supabase)).toEqual({ start: declarationPeriod.start, end: declarationPeriod.end })
  })

  it('yearly: an explicit fiscal_period_id selects that räkenskapsår', async () => {
    const supabase = buildSupabase(noLines(), { data: EXTENDED_FIRST_YEAR, error: null })
    authOk(supabase)

    const res = await get({
      periodType: 'yearly',
      year: '2026',
      period: '1',
      fiscal_period_id: '11111111-1111-4111-8111-111111111111',
    })
    expect(res.status).toBe(200)
    expect(rpcPeriod(supabase)).toEqual({ start: '2025-07-03', end: '2026-12-31' })
  })

  it('yearly: calendar-year company is unchanged (Jan-Dec)', async () => {
    const supabase = buildSupabase(noLines(), { data: CALENDAR_YEAR, error: null })
    authOk(supabase)

    const res = await get({ periodType: 'yearly', year: '2026', period: '1' })
    expect(res.status).toBe(200)
    expect(rpcPeriod(supabase)).toEqual({ start: '2026-01-01', end: '2026-12-31' })
  })

  it('yearly: falls back to the calendar span when no fiscal period is found', async () => {
    const supabase = buildSupabase(noLines(), { data: null, error: null })
    authOk(supabase)

    const res = await get({ periodType: 'yearly', year: '2026', period: '1' })
    expect(res.status).toBe(200)
    expect(rpcPeriod(supabase)).toEqual({ start: '2026-01-01', end: '2026-12-31' })
  })

  it('monthly: stays a calendar month even for a broken fiscal year', async () => {
    // kalendermånad per SFL 26 kap: fiscal_period_id must not widen the span.
    const supabase = buildSupabase(noLines(), { data: EXTENDED_FIRST_YEAR, error: null })
    authOk(supabase)

    const res = await get({
      periodType: 'monthly',
      year: '2026',
      period: '5',
      fiscal_period_id: '11111111-1111-4111-8111-111111111111',
    })
    expect(res.status).toBe(200)
    expect(rpcPeriod(supabase)).toEqual({ start: '2026-05-01', end: '2026-05-31' })
  })

  it('quarterly: stays a calendar quarter', async () => {
    const supabase = buildSupabase(noLines(), { data: EXTENDED_FIRST_YEAR, error: null })
    authOk(supabase)

    const res = await get({ periodType: 'quarterly', year: '2026', period: '2' })
    expect(res.status).toBe(200)
    expect(rpcPeriod(supabase)).toEqual({ start: '2026-04-01', end: '2026-06-30' })
  })

  it('returns 400 for an unknown periodType', async () => {
    authOk(buildSupabase(noLines()))
    const res = await get({ periodType: 'weekly', year: '2026', period: '5' })
    expect(res.status).toBe(400)
  })

  it('fiscal_period_id alone still selects the period by its own bounds', async () => {
    const supabase = buildSupabase(noLines(), { data: EXTENDED_FIRST_YEAR, error: null })
    authOk(supabase)

    const res = await get({ fiscal_period_id: '11111111-1111-4111-8111-111111111111' })
    expect(res.status).toBe(200)
    expect(rpcPeriod(supabase)).toEqual({ start: '2025-07-03', end: '2026-12-31' })
  })

  it('returns 404 when fiscal_period_id alone matches no period', async () => {
    authOk(buildSupabase(noLines(), { data: null, error: null }))
    const res = await get({ fiscal_period_id: '11111111-1111-4111-8111-111111111111' })
    expect(res.status).toBe(404)
  })
})
