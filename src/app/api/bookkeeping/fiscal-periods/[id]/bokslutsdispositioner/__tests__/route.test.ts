/**
 * Tests for POST /api/bookkeeping/fiscal-periods/[id]/bokslutsdispositioner:
 * input-bound validation. The schablonintäkt rate feeds the avsättning cap
 * base (IL 30 kap 25 % limit), so an unbounded rate would let a caller
 * inflate the legal ceiling; these tests lock the bounds in.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'

// Partial: the POST computes each item with the builder's real per-kind
// functions (the ones the GET preview uses) on the mocked calculators below.
vi.mock('@/lib/bokslut/dispositions-proposal-builder', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/dispositions-proposal-builder')>()),
  buildDispositionsProposal: vi.fn(),
}))

vi.mock('@/lib/bokslut/tax-provision/tax-adjustment-service', () => ({
  // INK2S 4.9 (lib/bokslut/assets/building-tax-service): no buildings here.
  loadBuildingTaxAdjustment: vi.fn(async () => ({ net: 0, lines: [], warnings: [] })),
  loadTaxAdjustmentSnapshot: vi.fn(),
  saveTaxAdjustments: vi.fn(),
}))

vi.mock('@/lib/bokslut/tax-provision/bolagsskatt-calculator', () => ({
  calculateBolagsskatt: vi.fn(),
  getBookedBolagsskatt: vi.fn(),
}))

vi.mock('@/lib/bokslut/tax-provision/result-before-tax', () => ({
  readYearResult: vi.fn(),
}))

vi.mock('@/lib/bokslut/reserves/periodiseringsfond-service', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@/lib/bokslut/reserves/periodiseringsfond-service')
  >()
  return { ...actual, listExistingPeriodiseringsfonder: vi.fn() }
})

vi.mock('@/lib/bokslut/reserves/overavskrivningar-calculator', () => ({
  calculateOveravskrivningar: vi.fn(),
}))

vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn(),
}))

vi.mock('@/lib/bokslut/tax-provision/deferred-tax-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/tax-provision/deferred-tax-service')>()),
  postDeferredTax: vi.fn(),
}))

// The balansdag revaluation the close will post, while it is pending: none
// unless a test plants one.
vi.mock('@/lib/bookkeeping/currency-revaluation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/currency-revaluation')>()),
  pendingBalansdagRevaluation: vi.fn(),
}))

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

import { buildDispositionsProposal } from '@/lib/bokslut/dispositions-proposal-builder'
import {
  loadTaxAdjustmentSnapshot,
  saveTaxAdjustments,
} from '@/lib/bokslut/tax-provision/tax-adjustment-service'
import { calculateBolagsskatt, getBookedBolagsskatt } from '@/lib/bokslut/tax-provision/bolagsskatt-calculator'
import { readYearResult } from '@/lib/bokslut/tax-provision/result-before-tax'
import {
  listExistingPeriodiseringsfonder,
  SchablonintaktRateNotConfiguredError,
} from '@/lib/bokslut/reserves/periodiseringsfond-service'
import { calculateOveravskrivningar } from '@/lib/bokslut/reserves/overavskrivningar-calculator'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { postDeferredTax } from '@/lib/bokslut/tax-provision/deferred-tax-service'
import { pendingBalansdagRevaluation } from '@/lib/bookkeeping/currency-revaluation'
import { GET, POST, PUT } from '../route'

const idParams = { params: Promise.resolve({ id: 'period-1' }) }

function get(searchParams?: Record<string, string>) {
  return GET(
    createMockRequest('/api/bookkeeping/fiscal-periods/period-1/bokslutsdispositioner', {
      method: 'GET',
      searchParams,
    }),
    idParams,
  )
}

function post(body: unknown) {
  return POST(
    createMockRequest('/api/bookkeeping/fiscal-periods/period-1/bokslutsdispositioner', {
      method: 'POST',
      body,
    }),
    idParams,
  )
}

function put(body: unknown) {
  return PUT(
    createMockRequest('/api/bookkeeping/fiscal-periods/period-1/bokslutsdispositioner', {
      method: 'PUT',
      body,
    }),
    idParams,
  )
}

/** Routes fiscal_periods to the period row and companies to the legal form
 *  (resolveCompanyEntityType reads companies.entity_type; aktiebolag unless
 *  a test says otherwise). */
function periodClient(period: unknown, error: unknown = null, entityType = 'aktiebolag') {
  const builder = {
    select: vi.fn(),
    eq: vi.fn(),
    single: vi.fn().mockResolvedValue({ data: period, error }),
    // The year's dispositions, read before one is computed.
    in: vi.fn(),
    neq: vi.fn(),
    order: vi.fn(),
    // The year's dispositions, read before one is computed: none.
    range: vi.fn().mockResolvedValue({ data: [], error: null }),
  }
  builder.select.mockReturnValue(builder)
  builder.eq.mockReturnValue(builder)
  builder.in.mockReturnValue(builder)
  builder.neq.mockReturnValue(builder)
  builder.order.mockReturnValue(builder)
  const companyBuilder = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { entity_type: entityType }, error: null }),
  }
  companyBuilder.select.mockReturnValue(companyBuilder)
  companyBuilder.eq.mockReturnValue(companyBuilder)
  return {
    from: vi.fn((table: string) => (table === 'companies' ? companyBuilder : builder)),
  }
}

/** Like periodClient but also answers a companies.accounting_framework
 *  lookup, the year having no row of its own in fiscal_period_frameworks.
 *  Pass null to simulate a missing company row. */
function frameworkClient(period: unknown, framework: string | null) {
  const periodBuilder = {
    select: vi.fn(),
    eq: vi.fn(),
    single: vi.fn().mockResolvedValue({ data: period, error: null }),
    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
  }
  periodBuilder.select.mockReturnValue(periodBuilder)
  periodBuilder.eq.mockReturnValue(periodBuilder)
  const companyBuilder = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: framework === null ? null : { accounting_framework: framework, entity_type: 'aktiebolag' },
      error: null,
    }),
  }
  companyBuilder.select.mockReturnValue(companyBuilder)
  companyBuilder.eq.mockReturnValue(companyBuilder)
  return {
    from: vi.fn((table: string) =>
      table === 'companies' ? companyBuilder : periodBuilder,
    ),
  }
}

const openPeriod = {
  id: 'period-1',
  name: '2025',
  period_start: '2025-01-01',
  period_end: '2025-12-31',
  opening_balance_entry_id: null,
  is_closed: false,
  locked_at: null,
  closing_entry_id: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: {}, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
  vi.mocked(buildDispositionsProposal).mockResolvedValue({
    entityType: 'aktiebolag',
    fiscalPeriod: {
      id: 'period-1',
      name: '2025',
      period_start: '2024-10-07',
      period_end: '2025-12-31',
    },
    netResultBefore: 592_722.21,
    proposals: [],
  })
  vi.mocked(saveTaxAdjustments).mockResolvedValue()
  vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
    items: [],
    nonDeductibleExpenses: 5_244,
    nonTaxableIncome: 0,
    deficitCarryforward: 0,
  })
  vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 592_722.21, beforeTax: 592_722.21 })
  vi.mocked(pendingBalansdagRevaluation).mockResolvedValue(null)
  vi.mocked(getBookedBolagsskatt).mockResolvedValue(0)
  vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([])
  vi.mocked(calculateOveravskrivningar).mockResolvedValue({
    status: 'not_applicable',
    proposal: null,
    warning: null,
    currentReserve: 0,
    currentPeriodChange: 0,
    targetReserve: 0,
    maximumSignedChange: 0,
  })
  vi.mocked(calculateBolagsskatt).mockReturnValue({
    kind: 'bolagsskatt',
    label: 'Bolagsskatt 20,6 %',
    description: 'Skatt på årets skattemässiga resultat.',
    amount: 123_180,
    lines: [
      { account_number: '8910', debit_amount: 123_180, credit_amount: 0 },
      { account_number: '2512', debit_amount: 0, credit_amount: 123_180 },
    ],
    warnings: [],
  })
  vi.mocked(createJournalEntry).mockResolvedValue({ id: 'entry-tax' } as Awaited<
    ReturnType<typeof createJournalEntry>
  >)
})

describe('GET /api/bookkeeping/fiscal-periods/[id]/bokslutsdispositioner', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: null,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await get()
    expect(res.status).toBe(401)
  })

  it('returns the proposal snapshot', async () => {
    const { status, body } = await parseJsonResponse<{ data: { entityType: string } }>(await get())
    expect(status).toBe(200)
    expect(body.data.entityType).toBe('aktiebolag')
  })

  it('previews the proposals as proposed when no choice is sent', async () => {
    await get()
    expect(vi.mocked(buildDispositionsProposal)).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      'period-1',
      { skip: [], avsattningAmount: undefined, overavskrivningarAmount: undefined },
    )
  })

  it('hands the skipped kinds and the typed amounts to the builder, so the tax follows them', async () => {
    const res = await get({
      skip: 'periodiseringsfond_avsattning,sarskild_loneskatt',
      overavskrivningar: '4000',
    })
    expect(res.status).toBe(200)
    expect(vi.mocked(buildDispositionsProposal)).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      'period-1',
      {
        skip: ['periodiseringsfond_avsattning', 'sarskild_loneskatt'],
        avsattningAmount: undefined,
        overavskrivningarAmount: 4000,
      },
    )

    await get({ avsattning: '12500' })
    expect(vi.mocked(buildDispositionsProposal)).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      'period-1',
      expect.objectContaining({ skip: [], avsattningAmount: 12500 }),
    )
  })

  it('refuses a skip of a kind the tax does not rest on, or a negative amount', async () => {
    expect((await get({ skip: 'bolagsskatt' })).status).toBe(400)
    expect((await get({ avsattning: '-5' })).status).toBe(400)
    expect((await get({ overavskrivningar: 'abc' })).status).toBe(400)
    expect(vi.mocked(buildDispositionsProposal)).not.toHaveBeenCalled()
  })

  it('returns 404 when the builder cannot find the period', async () => {
    vi.mocked(buildDispositionsProposal).mockRejectedValue(new Error('Fiscal period not found'))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await get())
    expect(status).toBe(404)
    expect(body.error.code).toBe('PERIOD_NOT_FOUND')
  })

  it('surfaces a missing SLR year as a typed Swedish error, not a generic 500', async () => {
    vi.mocked(buildDispositionsProposal).mockRejectedValue(
      new SchablonintaktRateNotConfiguredError(2030),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await get(),
    )
    expect(status).toBe(500)
    expect(body.error.code).toBe('SCHABLONINTAKT_RATE_NOT_CONFIGURED')
    expect(body.error.message).toMatch(/Statslåneräntan/)
  })
})

describe('PUT /api/bookkeeping/fiscal-periods/[id]/bokslutsdispositioner', () => {
  const validBody = {
    manualAdjustments: { nonDeductibleExpenses: 0, nonTaxableIncome: 0, deficitCarryforward: 0 },
    detectedAccounts: { '6992': true, '8423': true },
  }

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await put(validBody)).status).toBe(401)
  })

  it('returns 400 for a negative manual adjustment', async () => {
    const res = await put({
      ...validBody,
      manualAdjustments: { nonDeductibleExpenses: -1, nonTaxableIncome: 0 },
    })
    expect(res.status).toBe(400)
  })

  it('returns 400 for a negative or non-numeric prior-year deficit', async () => {
    const negative = await put({
      ...validBody,
      manualAdjustments: { nonDeductibleExpenses: 0, nonTaxableIncome: 0, deficitCarryforward: -5 },
    })
    expect(negative.status).toBe(400)
    const text = await put({
      ...validBody,
      manualAdjustments: { nonDeductibleExpenses: 0, nonTaxableIncome: 0, deficitCarryforward: '12000' },
    })
    expect(text.status).toBe(400)
    expect(saveTaxAdjustments).not.toHaveBeenCalled()
  })

  it('treats an omitted prior-year deficit as zero so older clients keep working', async () => {
    const supabase = periodClient({
      id: 'period-1',
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const res = await put({
      manualAdjustments: { nonDeductibleExpenses: 10, nonTaxableIncome: 0 },
      detectedAccounts: { '6992': true, '8423': true },
    })

    expect(res.status).toBe(200)
    expect(saveTaxAdjustments).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'period-1',
      'user-1',
      expect.objectContaining({
        manualAdjustments: { nonDeductibleExpenses: 10, nonTaxableIncome: 0, deficitCarryforward: 0 },
      }),
    )
  })

  it('returns 400 when a detected-account key is not a four-digit account', async () => {
    const res = await put({ ...validBody, detectedAccounts: { '69921': true } })
    expect(res.status).toBe(400)
  })

  it('accepts a form-specific detected account such as 3901', async () => {
    const res = await put({ ...validBody, detectedAccounts: { '6992': true, '8423': false, '3901': true } })
    expect(res.status).not.toBe(400)
  })

  it('returns 404 when the fiscal period is missing', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase: periodClient(null, { message: 'not found' }),
      error: null,
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await put(validBody),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('PERIOD_NOT_FOUND')
  })

  it('returns PERIOD_LOCKED when the fiscal period is locked', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase: periodClient({
        id: 'period-1',
        is_closed: false,
        locked_at: '2026-07-21T08:00:00Z',
        closing_entry_id: null,
      }),
      error: null,
    })
    const { body } = await parseJsonResponse<{ error: { code: string } }>(await put(validBody))
    expect(body.error.code).toBe('PERIOD_LOCKED')
  })

  it('saves the adjustments and returns the recalculated proposal', async () => {
    const supabase = periodClient({
      id: 'period-1',
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase,
      error: null,
    })

    const { status, body } = await parseJsonResponse<{ data: { netResultBefore: number } }>(
      await put(validBody),
    )

    expect(status).toBe(200)
    expect(saveTaxAdjustments).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'period-1',
      'user-1',
      validBody,
    )
    expect(body.data.netResultBefore).toBe(592_722.21)
  })

  it.each(['ideell_forening', 'enskild_firma'])(
    'refuses tax adjustments for %s with a 400 before touching the period',
    async (entityType) => {
      const supabase = periodClient(openPeriod, null, entityType)
      requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

      const { status, body } = await parseJsonResponse<{
        error: { code: string; details: { entity_type: string } }
      }>(await put(validBody))

      expect(status).toBe(400)
      expect(body.error.code).toBe('YEAR_END_DISPOSITIONS_WRONG_LEGAL_FORM')
      expect(body.error.details.entity_type).toBe(entityType)
      expect(saveTaxAdjustments).not.toHaveBeenCalled()
      expect(supabase.from).not.toHaveBeenCalledWith('fiscal_periods')
    },
  )
})

describe('POST /api/bookkeeping/fiscal-periods/[id]/bokslutsdispositioner', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await post({ items: [{ kind: 'bolagsskatt' }] })
    expect(res.status).toBe(401)
  })

  it('rejects an inflated schablonintäkt rate (cap-base attack) with 400', async () => {
    const { status } = await parseJsonResponse(
      await post({
        items: [{ kind: 'periodiseringsfond_avsattning', schablonintaktRate: 100 }],
      }),
    )
    expect(status).toBe(400)
  })

  it('rejects a negative desiredAmount with 400', async () => {
    const { status } = await parseJsonResponse(
      await post({
        items: [{ kind: 'periodiseringsfond_avsattning', desiredAmount: -50000 }],
      }),
    )
    expect(status).toBe(400)
  })

  it('rejects negative återföring amounts with 400', async () => {
    const { status } = await parseJsonResponse(
      await post({
        items: [{ kind: 'periodiseringsfond_ateforing', returns: { '2129': -10000 } }],
      }),
    )
    expect(status).toBe(400)
  })

  it('rejects an empty items array with 400', async () => {
    const { status } = await parseJsonResponse(await post({ items: [] }))
    expect(status).toBe(400)
  })

  it('rejects legacy client-supplied tax adjustments with 400', async () => {
    const { status } = await parseJsonResponse(
      await post({
        items: [{
          kind: 'bolagsskatt',
          manualAdjustments: { nonDeductibleExpenses: 999_999 },
        }],
      }),
    )
    expect(status).toBe(400)
  })

  it('posts the calculated tax through the bookkeeping engine', async () => {
    const supabase = periodClient({
      id: 'period-1',
      name: '2025',
      period_start: '2024-10-07',
      period_end: '2025-12-31',
      opening_balance_entry_id: null,
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase,
      error: null,
    })

    const { status, body } = await parseJsonResponse<{
      data: { created: Array<{ kind: string }> }
    }>(await post({ items: [{ kind: 'bolagsskatt' }] }))

    expect(status).toBe(200)
    expect(body.data.created).toHaveLength(1)
    // The tax the door books rests on the year's result, read once for every door.
    expect(calculateBolagsskatt).toHaveBeenCalledWith(expect.objectContaining({ resultBeforeTax: 592_722.21 }))
    expect(createJournalEntry).toHaveBeenCalledOnce()
    expect(createJournalEntry).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      expect.objectContaining({ source_id: 'period-1' }),
      // The posting port's ledger adapter passes commitMethod and rubricVersion, undefined as before.
      undefined,
      undefined,
    )
  })

  it('does not post a duplicate when the same tax is already booked', async () => {
    const supabase = periodClient({
      id: 'period-1',
      name: '2025',
      period_start: '2024-10-07',
      period_end: '2025-12-31',
      opening_balance_entry_id: null,
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase,
      error: null,
    })
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(123_180)

    const { status, body } = await parseJsonResponse<{
      data: { created: Array<{ kind: string }> }
    }>(await post({ items: [{ kind: 'bolagsskatt' }] }))

    expect(status).toBe(200)
    expect(body.data.created).toEqual([])
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('posts a validated excess depreciation increase through the bookkeeping engine', async () => {
    const supabase = periodClient({
      id: 'period-1',
      name: '2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      opening_balance_entry_id: null,
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase,
      error: null,
    })
    vi.mocked(calculateOveravskrivningar).mockResolvedValue({
      status: 'ready',
      proposal: {
        kind: 'overavskrivningar',
        label: 'Överavskrivningar',
        description: 'Skillnad mellan bokförd och skattemässig avskrivning.',
        amount: 10_000,
        signedAmount: 10_000,
        lines: [
          { account_number: '8853', debit_amount: 10_000, credit_amount: 0 },
          { account_number: '2153', debit_amount: 0, credit_amount: 10_000 },
        ],
        warnings: [],
        computation: {
          openingBookValue: 80_000,
          closingBookValue: 70_000,
          openingTaxValue: 80_000,
          closingTaxValue: 60_000,
          taxDepreciation: 20_000,
          bookedDepreciation: 10_000,
          maxAdditionalDepreciation: 10_000,
          targetReserve: 10_000,
          currentReserve: 0,
          method: '30-rule',
        },
      },
      warning: null,
      currentReserve: 0,
      currentPeriodChange: 0,
      targetReserve: 10_000,
      maximumSignedChange: 10_000,
    })

    const { status, body } = await parseJsonResponse<{
      data: { created: Array<{ kind: string }> }
    }>(
      await post({
        items: [{ kind: 'overavskrivningar', additionalAmount: 8_000 }],
      }),
    )

    expect(status).toBe(200)
    expect(body.data.created).toHaveLength(1)
    expect(createJournalEntry).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      expect.objectContaining({
        fiscal_period_id: 'period-1',
        entry_date: '2025-12-31',
        source_type: 'year_end',
        lines: [
          {
            account_number: '8853',
            debit_amount: 8_000,
            credit_amount: 0,
            line_description: 'Förändring av överavskrivningar',
          },
          {
            account_number: '2153',
            debit_amount: 0,
            credit_amount: 8_000,
            line_description: 'Ackumulerade överavskrivningar',
          },
        ],
      }),
      // The posting port's ledger adapter passes commitMethod and rubricVersion, undefined as before.
      undefined,
      undefined,
    )
  })

  it('returns 409 when a stale excess depreciation amount exceeds the current maximum', async () => {
    const supabase = periodClient({
      id: 'period-1',
      name: '2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      opening_balance_entry_id: null,
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase,
      error: null,
    })
    vi.mocked(calculateOveravskrivningar).mockResolvedValue({
      status: 'ready',
      proposal: {
        kind: 'overavskrivningar',
        label: 'Överavskrivningar',
        description: 'Skillnad mellan bokförd och skattemässig avskrivning.',
        amount: 5_000,
        signedAmount: 5_000,
        lines: [
          { account_number: '8853', debit_amount: 5_000, credit_amount: 0 },
          { account_number: '2153', debit_amount: 0, credit_amount: 5_000 },
        ],
        warnings: [],
      },
      warning: null,
      currentReserve: 0,
      currentPeriodChange: 0,
      targetReserve: 5_000,
      maximumSignedChange: 5_000,
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await post({
        items: [{ kind: 'overavskrivningar', additionalAmount: 6_000 }],
      }),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('posts a required excess depreciation release with reversed lines', async () => {
    const supabase = periodClient({
      id: 'period-1',
      name: '2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      opening_balance_entry_id: null,
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase,
      error: null,
    })
    vi.mocked(calculateOveravskrivningar).mockResolvedValue({
      status: 'ready',
      proposal: {
        kind: 'overavskrivningar',
        label: 'Återföring av överavskrivningar',
        description: 'Den skattemässiga reserven måste minskas.',
        amount: 10_000,
        signedAmount: -10_000,
        lines: [
          {
            account_number: '2153',
            debit_amount: 10_000,
            credit_amount: 0,
            line_description: 'Upplösning ackumulerade överavskrivningar',
          },
          {
            account_number: '8853',
            debit_amount: 0,
            credit_amount: 10_000,
            line_description: 'Förändring av överavskrivningar',
          },
        ],
        warnings: [],
        required: true,
      },
      warning: null,
      currentReserve: 20_000,
      currentPeriodChange: 0,
      targetReserve: 10_000,
      maximumSignedChange: -10_000,
    })

    const { status } = await parseJsonResponse(
      await post({
        items: [{ kind: 'overavskrivningar', additionalAmount: -10_000 }],
      }),
    )

    expect(status).toBe(200)
    expect(createJournalEntry).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      expect.objectContaining({
        lines: [
          {
            account_number: '2153',
            debit_amount: 10_000,
            credit_amount: 0,
            line_description: 'Upplösning ackumulerade överavskrivningar',
          },
          {
            account_number: '8853',
            debit_amount: 0,
            credit_amount: 10_000,
            line_description: 'Förändring av överavskrivningar',
          },
        ],
      }),
      // The posting port's ledger adapter passes commitMethod and rubricVersion, undefined as before.
      undefined,
      undefined,
    )
  })

  it('answers 409 when another request posted the disposition computed from the same ledger first', async () => {
    // Two requests at once read the same ledger: each names the same source,
    // and refuse_second_year_end_disposition refuses the second where it posts.
    const supabase = periodClient(openPeriod)
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
    vi.mocked(calculateOveravskrivningar).mockResolvedValue({
      status: 'ready',
      proposal: {
        kind: 'overavskrivningar',
        label: 'Överavskrivningar',
        description: 'Skillnad mellan bokförd och skattemässig avskrivning.',
        amount: 10_000,
        signedAmount: 10_000,
        lines: [
          { account_number: '8853', debit_amount: 10_000, credit_amount: 0 },
          { account_number: '2153', debit_amount: 0, credit_amount: 10_000 },
        ],
        warnings: [],
      },
      warning: null,
      currentReserve: 0,
      currentPeriodChange: 0,
      targetReserve: 10_000,
      maximumSignedChange: 10_000,
    } as never)
    vi.mocked(createJournalEntry).mockRejectedValue(
      new BookkeepingDatabaseError('commit_entry', 'YEAR_END_DISPOSITION_ALREADY_POSTED', 'PT409'),
    )

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await post({ items: [{ kind: 'overavskrivningar', additionalAmount: 8_000 }] }),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('YEAR_END_DISPOSITION_ALREADY_POSTED')
    // Named after the year and the dispositions it held when read.
    expect(vi.mocked(createJournalEntry).mock.calls[0]![3]).toMatchObject({
      source_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    })
  })

  it('does not post a duplicate excess depreciation decision', async () => {
    const supabase = periodClient({
      id: 'period-1',
      name: '2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      opening_balance_entry_id: null,
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase,
      error: null,
    })

    const { status, body } = await parseJsonResponse<{
      data: { created: Array<{ kind: string }> }
    }>(
      await post({
        items: [{ kind: 'overavskrivningar', additionalAmount: 8_000 }],
      }),
    )

    expect(status).toBe(200)
    expect(body.data.created).toEqual([])
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 409 instead of posting over a different booked tax amount', async () => {
    const supabase = periodClient({
      id: 'period-1',
      name: '2025',
      period_start: '2024-10-07',
      period_end: '2025-12-31',
      opening_balance_entry_id: null,
      is_closed: false,
      locked_at: null,
      closing_entry_id: null,
    })
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase,
      error: null,
    })
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(123_181)

    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { bookedAmount: number; expectedAmount: number } }
    }>(await post({ items: [{ kind: 'bolagsskatt' }] }))

    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
    expect(body.error.details).toEqual({ bookedAmount: 123_181, expectedAmount: 123_180 })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  describe('a tax the bokslut booked before the öre were dropped', () => {
    // 90 460 x 20,6 % = 18 634,76: the tax is 18 634 kr, the bokslut booked 18 635 kr before.
    const taxOn90460 = {
      kind: 'bolagsskatt' as const,
      label: 'Bolagsskatt 20,6 %',
      description: 'Skatt på årets skattemässiga resultat.',
      amount: 18_634,
      lines: [
        { account_number: '8910', debit_amount: 18_634, credit_amount: 0 },
        { account_number: '2512', debit_amount: 0, credit_amount: 18_634 },
      ],
      warnings: [],
      computation: { taxableResult: 90_460, taxableResultClamped: 90_460, taxAmount: 18_634 },
    }

    beforeEach(() => {
      requireAuthMock.mockResolvedValue({
        user: { id: 'user-1' },
        supabase: periodClient({
          id: 'period-1',
          name: '2025',
          period_start: '2025-01-01',
          period_end: '2025-12-31',
          opening_balance_entry_id: null,
          is_closed: false,
          locked_at: null,
          closing_entry_id: null,
        }),
        error: null,
      })
      vi.mocked(calculateBolagsskatt).mockReturnValue(taxOn90460)
    })

    it('stands as booked: no refusal and nothing posted', async () => {
      vi.mocked(getBookedBolagsskatt).mockResolvedValue(18_635)

      const { status, body } = await parseJsonResponse<{ data: { created: unknown[] } }>(
        await post({ items: [{ kind: 'bolagsskatt' }] }),
      )

      expect(status).toBe(200)
      expect(body.data.created).toEqual([])
      expect(createJournalEntry).not.toHaveBeenCalled()
    })

    it('still refuses a tax 1 kr above that', async () => {
      vi.mocked(getBookedBolagsskatt).mockResolvedValue(18_636)

      const { status, body } = await parseJsonResponse<{
        error: { code: string; details: { bookedAmount: number; expectedAmount: number } }
      }>(await post({ items: [{ kind: 'bolagsskatt' }] }))

      expect(status).toBe(409)
      expect(body.error.details).toEqual({ bookedAmount: 18_636, expectedAmount: 18_634 })
      expect(createJournalEntry).not.toHaveBeenCalled()
    })
  })

  describe('legal-form gate', () => {
    const kinds = [
      { kind: 'bolagsskatt' },
      { kind: 'sarskild_loneskatt' },
      { kind: 'periodiseringsfond_avsattning', desiredAmount: 10_000 },
      { kind: 'periodiseringsfond_ateforing', returns: { '2129': 1_000 } },
      { kind: 'overavskrivningar', additionalAmount: 8_000 },
    ]

    it.each(['ideell_forening', 'enskild_firma'])(
      'refuses every disposition kind for %s with a 400 and posts nothing',
      async (entityType) => {
        for (const item of kinds) {
          vi.clearAllMocks()
          const supabase = periodClient(openPeriod, null, entityType)
          requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
          requireWriteMock.mockResolvedValue({ ok: true })

          const { status, body } = await parseJsonResponse<{
            error: { code: string; details: { entity_type: string } }
          }>(await post({ items: [item] }))

          expect(status, item.kind).toBe(400)
          expect(body.error.code, item.kind).toBe('YEAR_END_DISPOSITIONS_WRONG_LEGAL_FORM')
          expect(body.error.details.entity_type).toBe(entityType)
          expect(createJournalEntry, item.kind).not.toHaveBeenCalled()
          expect(calculateBolagsskatt, item.kind).not.toHaveBeenCalled()
          expect(calculateOveravskrivningar, item.kind).not.toHaveBeenCalled()
          expect(supabase.from).not.toHaveBeenCalledWith('fiscal_periods')
        }
      },
    )

    it('reads the form from companies.entity_type and lets an aktiebolag through unchanged', async () => {
      const supabase = periodClient(openPeriod, null, 'aktiebolag')
      requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

      const { status, body } = await parseJsonResponse<{
        data: { created: Array<{ kind: string }> }
      }>(await post({ items: [{ kind: 'bolagsskatt' }] }))

      expect(status).toBe(200)
      expect(body.data.created).toEqual([{ kind: 'bolagsskatt', entry: { id: 'entry-tax' } }])
      expect(supabase.from).toHaveBeenCalledWith('companies')
      expect(createJournalEntry).toHaveBeenCalledOnce()
    })
  })

  it('posts the K3 deferred tax on temporary differences last, from the underskott the close leaves', async () => {
    // Not the removed kind below: uppskjuten_skatt_kap29 is deferred tax on
    // temporary differences and a recognised loss (K3 29.19), never on
    // obeskattade reserver (29.37).
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: periodClient(openPeriod), error: null })
    vi.mocked(calculateBolagsskatt).mockReturnValue({
      kind: 'bolagsskatt',
      label: 'Bolagsskatt 20,6 %',
      description: 'Ingen skatt.',
      amount: 0,
      lines: [],
      warnings: [],
      computation: { taxableResult: -100_000 },
    })
    vi.mocked(postDeferredTax).mockResolvedValue({ id: 'entry-deferred' } as Awaited<ReturnType<typeof postDeferredTax>>)
    // The close will post a balansdag revaluation of -20 000 kr on the result.
    vi.mocked(pendingBalansdagRevaluation).mockResolvedValue({ netEffect: -20_000, missingClosingRates: [] } as unknown as Awaited<ReturnType<typeof pendingBalansdagRevaluation>>)
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: -80_000, beforeTax: -80_000 })

    const { status, body } = await parseJsonResponse<{ data: { created: Array<{ kind: string }> } }>(
      await post({ items: [{ kind: 'uppskjuten_skatt_kap29' }, { kind: 'bolagsskatt' }] }),
    )

    expect(status).toBe(200)
    expect(body.data.created).toEqual([{ kind: 'uppskjuten_skatt_kap29', entry: { id: 'entry-deferred' } }])
    expect(postDeferredTax).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'period-1', period_end: '2025-12-31' }),
      { closingDeficit: expect.any(Function) },
    )
    // Read only when the step posts (a K3 year): the bolagsskatt computation
    // on the year's result with the pending revaluation in it.
    vi.mocked(calculateBolagsskatt).mockClear()
    const [, , , , options] = vi.mocked(postDeferredTax).mock.calls[0]
    await expect(options.closingDeficit()).resolves.toBe(100_000)
    expect(pendingBalansdagRevaluation).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ id: 'period-1', period_end: '2025-12-31' }),
    )
    expect(calculateBolagsskatt).toHaveBeenCalledWith(expect.objectContaining({ resultBeforeTax: -100_000 }))
  })

  it('refuses the K3 deferred tax while the close lacks a closing rate, before anything in the batch posts', async () => {
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: frameworkClient(openPeriod, 'k3'), error: null })
    // Riksbanken has no EUR rate for the balansdag: the close refuses to run.
    vi.mocked(pendingBalansdagRevaluation).mockResolvedValue({
      netEffect: 0,
      missingClosingRates: [{ currency: 'EUR', date: '2025-12-31' }],
    } as unknown as Awaited<ReturnType<typeof pendingBalansdagRevaluation>>)

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: unknown } }>(
      await post({ items: [{ kind: 'bolagsskatt' }, { kind: 'uppskjuten_skatt_kap29' }] }),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('DEFERRED_TAX_CLOSING_RATE_MISSING')
    expect(body.error.details).toEqual({ missingRates: [{ currency: 'EUR', date: '2025-12-31' }] })
    // The wizard shows the sentence that names the currency and the balansdag.
    expect(getErrorMessage(body.error)).toBe(body.error.message)
    expect(body.error.message).toMatch(/^Ingen valutakurs från Riksbanken finns för EUR per 2025-12-31\. /)
    expect(body.error.message).toMatch(/Ingenting har bokförts: försök igen när kursen är publicerad\.$/)
    // Nothing posted, the bolagsskatt ahead of it included.
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(postDeferredTax).not.toHaveBeenCalled()
  })

  it('answers deferred tax that commit_deferred_tax refuses behind a lock as 400 PERIOD_LOCKED, not a 500', async () => {
    // The year was open when the route read it and locked before the commit:
    // the function's own lock check refuses it (23514), and a retry meets it again.
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: periodClient(openPeriod), error: null })
    vi.mocked(postDeferredTax).mockRejectedValue(
      new BookkeepingDatabaseError('commit_deferred_tax', 'Cannot post deferred tax in a locked or closed fiscal period', '23514'),
    )

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await post({ items: [{ kind: 'uppskjuten_skatt_kap29' }] }),
    )

    expect(status).toBe(400)
    expect(body.error.code).toBe('PERIOD_LOCKED')
  })

  it('rejects the removed uppskjuten_skatt kind as a validation error (K3 29.37)', async () => {
    // The kind was removed 2026-08-05: in juridisk person obeskattade
    // reserver stay at gross (K3 29.37), so no deferred-tax disposition
    // exists for ANY framework. Old clients sending it get schema 400.
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase: frameworkClient(openPeriod, 'k3'),
      error: null,
    })

    const { status } = await parseJsonResponse<{ error: { code: string } }>(
      await post({ items: [{ kind: 'uppskjuten_skatt' }] }),
    )

    expect(status).toBe(400)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})
