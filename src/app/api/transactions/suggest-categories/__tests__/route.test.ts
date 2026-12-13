/**
 * POST /api/transactions/suggest-categories: counterparty suggestions whose
 * learned accounts reference an ORPHANED cash-account ledger are withheld
 * (issue #1643 problem 4). A learned template carries the ledger it was
 * learned on; replaying it after a broken reconnect would pre-fill a junk
 * balance-sheet account as the booking dialog's counter-account.
 *
 * Beside the proposals it names the rows a booked salary run already pays
 * out (crm#1685), from the same matcher the MCP tool uses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const findCounterpartyTemplatesBatchMock = vi.fn()
// Spread the real module: category-suggestions also imports pure helpers from
// here (normalizeCounterpartyName), and only the DB-backed batch lookup is stubbed.
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: (...args: unknown[]) => findCounterpartyTemplatesBatchMock(...args),
}))

const loadCounterLegTopologyMock = vi.fn()
vi.mock('@/lib/cash-accounts/service', () => ({
  loadCounterLegTopology: (...args: unknown[]) => loadCounterLegTopologyMock(...args),
}))

// The matcher has its own tests (lib/transactions/__tests__/salary-run-payouts.test.ts);
// here only what the route does with its answer.
const findSalaryRunPayoutsMock = vi.fn()
vi.mock('@/lib/transactions/salary-run-payouts', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/salary-run-payouts')>()),
  findSalaryRunPayouts: (...args: unknown[]) => findSalaryRunPayoutsMock(...args),
}))

const noPayouts = () => ({ links: new Map(), to_book: new Map(), without_run: new Set() })

/** Topology stub mirroring lib/cash-accounts/service: orphan set + per-row context. */
function topology(
  orphaned: string[],
  contexts: Record<string, { settlementLedger: string | null; twins: string[] }> = {},
) {
  return {
    orphaned: new Set(orphaned),
    cardLedgers: [] as string[],
    contextFor: (cashAccountId: string | null | undefined) => {
      const ctx = cashAccountId ? contexts[cashAccountId] : undefined
      return ctx
        ? { settlementLedger: ctx.settlementLedger, twins: new Set(ctx.twins) }
        : { settlementLedger: null, twins: new Set<string>() }
    },
  }
}

import { POST } from '../route'

const emptyParams = { params: Promise.resolve({}) }
const TX_ID = '22222222-2222-4222-8222-222222222222'

function makeTemplate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cpt-1',
    user_id: null,
    company_id: 'company-1',
    counterparty_name: 'SEB',
    counterparty_aliases: [],
    debit_account: '1940',
    credit_account: '1931',
    vat_treatment: null,
    vat_account: null,
    category: null,
    line_pattern: null,
    occurrence_count: 3,
    confidence: 0.9,
    last_seen_date: '2026-07-01',
    source: 'auto_learned',
    is_active: true,
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
    ...overrides,
  }
}

/** Queue the queries the route always runs, in order. */
function enqueueBaseQueries() {
  enqueue({ data: [{ id: TX_ID, amount: 217.04, currency: 'SEK', description: 'Ränta' }] }) // transactions
  enqueue({ data: [] }) // mapping_rules (company)
  enqueue({ data: [] }) // mapping_rules (global defaults)
  enqueue({ data: { direct_booking_enabled: true } }) // company_settings: the one-click switch
  enqueue({ data: { entity_type: 'aktiebolag' } }) // company_settings
}

function request() {
  return createMockRequest('/api/transactions/suggest-categories', {
    method: 'POST',
    body: { transaction_ids: [TX_ID] },
  })
}

type Body = {
  template_suggestions: Record<string, Array<{ template_id: string; debit_account: string; credit_account: string }>>
  direct_booking?: { enabled: boolean }
  salary_payouts?: Record<string, { journal_entry_id: string; salary_run_id: string; period: string }>
  salary_runs_to_book?: Record<string, { salary_run_id: string; period: string }>
}

const PAYOUT = {
  journal_entry_id: 'je-salary',
  salary_run_id: 'run-1',
  voucher: 'L12',
  entry_date: '2026-10-25',
  period: '2026-10',
}

describe('POST /api/transactions/suggest-categories', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    loadCounterLegTopologyMock.mockResolvedValue(topology([]))
    findSalaryRunPayoutsMock.mockResolvedValue(noPayouts())
  })

  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await POST(request(), emptyParams)
    expect(response.status).toBe(401)
  })

  it('returns 400 without transaction ids', async () => {
    const response = await POST(
      createMockRequest('/api/transactions/suggest-categories', { method: 'POST', body: { transaction_ids: [] } }),
      emptyParams,
    )
    expect(response.status).toBe(400)
    expect(findSalaryRunPayoutsMock).not.toHaveBeenCalled()
  })

  describe('salary run payouts (crm#1685)', () => {
    /** An outgoing row with no text the catalog knows, as an Open Payments payout lands. */
    function enqueuePayoutRow(row: Record<string, unknown> = {}) {
      enqueue({
        data: [{ id: TX_ID, date: '2026-10-25', amount: -18500, currency: 'SEK', description: 'Okänd transaktion', cash_account_id: 'ca-1', ...row }],
      })
      enqueue({ data: [] }) // mapping_rules (company)
      enqueue({ data: [] }) // mapping_rules (global defaults)
      enqueue({ data: { direct_booking_enabled: true } }) // company_settings: the one-click switch
      enqueue({ data: { entity_type: 'aktiebolag' } }) // company_settings
      findCounterpartyTemplatesBatchMock.mockResolvedValue(new Map())
    }

    it("names the run's verifikat for a row a booked run pays out, whatever the row's text", async () => {
      enqueuePayoutRow()
      findSalaryRunPayoutsMock.mockResolvedValue({ ...noPayouts(), links: new Map([[TX_ID, PAYOUT]]) })

      const { status, body } = await parseJsonResponse<Body>(await POST(request(), emptyParams))

      expect(status).toBe(200)
      expect(body.salary_payouts).toEqual({ [TX_ID]: PAYOUT })
      expect(findSalaryRunPayoutsMock).toHaveBeenCalledWith(
        supabase,
        'company-1',
        [expect.objectContaining({ id: TX_ID, amount: -18500 })],
      )
      // The proposals still come: the payout is the row's match, not a booking.
      expect(body.template_suggestions).toBeDefined()
    })

    it('names the run for a row that pays one nobody has booked yet', async () => {
      enqueuePayoutRow()
      const toBook = { salary_run_id: 'run-1', period: '2026-10' }
      findSalaryRunPayoutsMock.mockResolvedValue({ ...noPayouts(), to_book: new Map([[TX_ID, toBook]]) })

      const { status, body } = await parseJsonResponse<Body>(await POST(request(), emptyParams))

      expect(status).toBe(200)
      expect(body.salary_runs_to_book).toEqual({ [TX_ID]: toBook })
      expect(body.salary_payouts).toEqual({})
    })

    it('names nothing for a row with no cash account: the match names the bank account', async () => {
      enqueuePayoutRow({ cash_account_id: null })
      findSalaryRunPayoutsMock.mockResolvedValue({ ...noPayouts(), links: new Map([[TX_ID, PAYOUT]]) })

      const { status, body } = await parseJsonResponse<Body>(await POST(request(), emptyParams))

      expect(status).toBe(200)
      expect(body.salary_payouts).toEqual({})
    })

    it('answers the proposals when the salary read fails', async () => {
      enqueuePayoutRow()
      findSalaryRunPayoutsMock.mockRejectedValue(new Error('salary_runs read failed'))

      const { status, body } = await parseJsonResponse<Body>(await POST(request(), emptyParams))

      expect(status).toBe(200)
      expect(body.salary_payouts).toEqual({})
      expect(body.salary_runs_to_book).toEqual({})
      expect(body.template_suggestions[TX_ID]).toBeDefined()
      expect(body.direct_booking).toEqual({ enabled: true })
    })
  })

  it("answers the company's one-click switch with the proposals, read once (accounted#130)", async () => {
    enqueue({ data: [{ id: TX_ID, amount: -100, currency: 'SEK', description: 'Kontorsbolaget' }] }) // transactions
    enqueue({ data: [] }) // mapping_rules (company)
    enqueue({ data: [] }) // mapping_rules (global defaults)
    enqueue({ data: { direct_booking_enabled: false } }) // company_settings: the one-click switch
    enqueue({ data: { entity_type: 'aktiebolag' } }) // company_settings
    findCounterpartyTemplatesBatchMock.mockResolvedValue(new Map())

    const { status, body } = await parseJsonResponse<Body>(await POST(request(), emptyParams))

    expect(status).toBe(200)
    expect(body.direct_booking).toEqual({ enabled: false })
  })

  it('withholds a counterparty suggestion whose learned accounts hit an orphaned ledger', async () => {
    enqueueBaseQueries()
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate(), confidence: 0.9 }]]),
    )
    loadCounterLegTopologyMock.mockResolvedValue(topology(['1931']))

    const response = await POST(request(), emptyParams)
    const { status, body } = await parseJsonResponse<Body>(response)

    expect(status).toBe(200)
    const suggestions = body.template_suggestions[TX_ID] ?? []
    expect(suggestions.find((s) => s.template_id?.startsWith('cp:'))).toBeUndefined()
  })

  it('keeps a template whose stale BANK leg is a twin of the live row, shown on the settlement ledger (#1643 round 2)', async () => {
    // Transaction on the live 1940 row; the template was learned as 5010 /
    // 1931 before the reconnect moved the account. The commit guard rewrites
    // 1931 to 1940 and books it, so the suggestion must be offered the same way.
    enqueue({ data: [{ id: TX_ID, amount: -1200, currency: 'SEK', description: 'Hyra', cash_account_id: 'ca-live' }] })
    enqueue({ data: [] }) // mapping_rules (company)
    enqueue({ data: [] }) // mapping_rules (global defaults)
    enqueue({ data: { direct_booking_enabled: true } }) // company_settings: the one-click switch
    enqueue({ data: { entity_type: 'aktiebolag' } }) // company_settings
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate({ debit_account: '5010', credit_account: '1931' }), confidence: 0.9 }]]),
    )
    loadCounterLegTopologyMock.mockResolvedValue(
      topology(['1931'], { 'ca-live': { settlementLedger: '1940', twins: ['1931'] } }),
    )

    const response = await POST(request(), emptyParams)
    const { status, body } = await parseJsonResponse<Body>(response)

    expect(status).toBe(200)
    const suggestions = body.template_suggestions[TX_ID] ?? []
    expect(suggestions.some((s) => s.debit_account === '5010' && s.credit_account === '1940')).toBe(true)
    expect(suggestions.some((s) => s.credit_account === '1931')).toBe(false)
  })

  it('rewrites a both-active twin leg (two ledgers on one connection) to the settlement ledger (#1643 round 2)', async () => {
    // Nothing is orphaned: 1930 and 1931 are both enabled on the active
    // connection. The template learned on 1931 is still the same account.
    enqueue({ data: [{ id: TX_ID, amount: -1200, currency: 'SEK', description: 'Hyra', cash_account_id: 'ca-1930' }] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: { entity_type: 'aktiebolag' } })
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate({ debit_account: '5010', credit_account: '1931' }), confidence: 0.9 }]]),
    )
    loadCounterLegTopologyMock.mockResolvedValue(
      topology([], { 'ca-1930': { settlementLedger: '1930', twins: ['1931'] } }),
    )

    const response = await POST(request(), emptyParams)
    const { body } = await parseJsonResponse<Body>(response)
    const suggestions = body.template_suggestions[TX_ID] ?? []
    expect(suggestions.some((s) => s.debit_account === '5010' && s.credit_account === '1930')).toBe(true)
  })

  it('withholds a template whose twin leg sits in the COUNTER position (settlement against itself)', async () => {
    enqueue({ data: [{ id: TX_ID, amount: 217.04, currency: 'SEK', description: 'Ränta', cash_account_id: 'ca-live' }] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: { entity_type: 'aktiebolag' } })
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate({ debit_account: '1940', credit_account: '1931' }), confidence: 0.9 }]]),
    )
    loadCounterLegTopologyMock.mockResolvedValue(
      topology([], { 'ca-live': { settlementLedger: '1940', twins: ['1931'] } }),
    )

    const response = await POST(request(), emptyParams)
    const { body } = await parseJsonResponse<Body>(response)
    const suggestions = body.template_suggestions[TX_ID] ?? []
    expect(suggestions.find((s) => s.template_id?.startsWith('cp:'))).toBeUndefined()
  })

  it('keeps a learned suggestion whose only 19xx leg is the transaction\'s OWN (orphaned) settlement ledger', async () => {
    // A transaction still stranded on the orphaned 1931 row: the template
    // learned as 5010 / 1931 is valid for it, the 1931 leg is its bank side.
    enqueue({ data: [{ id: TX_ID, amount: -1200, currency: 'SEK', description: 'Hyra', cash_account_id: 'ca-orphan' }] })
    enqueue({ data: [] }) // mapping_rules (company)
    enqueue({ data: [] }) // mapping_rules (global defaults)
    enqueue({ data: { direct_booking_enabled: true } }) // company_settings: the one-click switch
    enqueue({ data: { entity_type: 'aktiebolag' } }) // company_settings
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate({ debit_account: '5010', credit_account: '1931' }), confidence: 0.9 }]]),
    )
    loadCounterLegTopologyMock.mockResolvedValue(
      topology(['1931'], { 'ca-orphan': { settlementLedger: '1931', twins: ['1940'] } }),
    )

    const response = await POST(request(), emptyParams)
    const { status, body } = await parseJsonResponse<Body>(response)

    expect(status).toBe(200)
    const suggestions = body.template_suggestions[TX_ID] ?? []
    expect(suggestions.some((s) => s.debit_account === '5010' && s.credit_account === '1931')).toBe(true)
  })

  it('offers a template learned on another own currency account on the transaction\'s own ledger (crm#1046)', async () => {
    // A card fee learned on the GBP ledger 1934, matched on the EUR row: the
    // booking credits 1932 (applySettlementAccount), so the review must show 1932.
    enqueue({ data: [{ id: TX_ID, amount: -0.5, currency: 'EUR', description: 'Card fee', cash_account_id: 'ca-eur' }] })
    enqueue({ data: [] }) // mapping_rules (company)
    enqueue({ data: [] }) // mapping_rules (global defaults)
    enqueue({ data: { direct_booking_enabled: true } }) // company_settings: the one-click switch
    enqueue({ data: { entity_type: 'enskild_firma' } }) // company_settings
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate({ debit_account: '6570', credit_account: '1934' }), confidence: 0.9 }]]),
    )
    loadCounterLegTopologyMock.mockResolvedValue(
      topology([], { 'ca-eur': { settlementLedger: '1932', twins: [] } }),
    )

    const response = await POST(request(), emptyParams)
    const { status, body } = await parseJsonResponse<Body>(response)

    expect(status).toBe(200)
    const suggestions = body.template_suggestions[TX_ID] ?? []
    expect(suggestions.some((s) => s.debit_account === '6570' && s.credit_account === '1932')).toBe(true)
    expect(suggestions.some((s) => s.credit_account === '1934')).toBe(false)
  })

  it('keeps an own-account transfer suggestion\'s counter ledger (crm#1046)', async () => {
    enqueue({ data: [{ id: TX_ID, amount: -200, currency: 'EUR', description: 'To GBP', cash_account_id: 'ca-eur' }] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: { entity_type: 'enskild_firma' } })
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate({ debit_account: '1934', credit_account: '1932' }), confidence: 0.9 }]]),
    )
    loadCounterLegTopologyMock.mockResolvedValue(
      topology([], { 'ca-eur': { settlementLedger: '1932', twins: [] } }),
    )

    const response = await POST(request(), emptyParams)
    const { body } = await parseJsonResponse<Body>(response)
    const suggestions = body.template_suggestions[TX_ID] ?? []
    expect(suggestions.some((s) => s.debit_account === '1934' && s.credit_account === '1932')).toBe(true)
  })

  it('keeps a counterparty suggestion whose accounts are clean', async () => {
    enqueueBaseQueries()
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate({ debit_account: '1930', credit_account: '8311' }), confidence: 0.9 }]]),
    )
    loadCounterLegTopologyMock.mockResolvedValue(topology(['1931']))

    const response = await POST(request(), emptyParams)
    const { status, body } = await parseJsonResponse<Body>(response)

    expect(status).toBe(200)
    const suggestions = body.template_suggestions[TX_ID] ?? []
    expect(suggestions.some((s) => s.debit_account === '1930' && s.credit_account === '8311')).toBe(true)
  })

  it('does not query the orphan set when no counterparty template references a 19xx account', async () => {
    enqueueBaseQueries()
    findCounterpartyTemplatesBatchMock.mockResolvedValue(
      new Map([[TX_ID, { template: makeTemplate({ debit_account: '6570', credit_account: '2440' }), confidence: 0.9 }]]),
    )

    const response = await POST(request(), emptyParams)
    expect(response.status).toBe(200)
    expect(loadCounterLegTopologyMock).not.toHaveBeenCalled()
  })
})
