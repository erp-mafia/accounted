/**
 * Tests for POST /api/bookkeeping/journal-entries/[id]/strike-lines
 * (inline line rättelse of a posted verifikat via the audited RPC).
 *
 * Covers: 401, validation 400 (empty rättelse / bad account / bad uuid),
 * rule-violation 409 passthrough (Swedish RPC messages verbatim), the K3
 * transition's verifikat as JOURNAL_RATTELSE_K3_TRANSITION_LINES, tenant
 * guard 403, unexpected RPC failure 500, the happy path (incl. BAS account
 * backfill before the RPC) and the strike-only path.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  createMockRouteParams,
  parseJsonResponse,
} from '@/tests/helpers'

const { supabase, reset, enqueueMany, findCall } = createQueuedMockSupabase()

const rpcMock = vi.fn()
;(supabase as { rpc?: unknown }).rpc = rpcMock

const backfillMock = vi.fn().mockResolvedValue([])
vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: (...args: unknown[]) => backfillMock(...args),
}))

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

// The bank matcher a rättelse runs afterwards (its own tests in
// lib/reconciliation/__tests__/voucher-bank-link.test.ts).
const meetBankRowsMock = vi.fn().mockResolvedValue({ linked: 0, suggested: 0 })
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToCorrectedVoucher: (...args: unknown[]) => meetBankRowsMock(...args),
}))

// What a corrected booking says about a rule on auto (its own tests in
// lib/bookkeeping/handlers/__tests__/unlearn-on-reversal.test.ts).
const stopAutoRuleMock = vi.fn().mockResolvedValue(undefined)
vi.mock('@/lib/bookkeeping/handlers/unlearn-on-reversal', () => ({
  stopAutoRuleOnInlineCorrection: (...args: unknown[]) => stopAutoRuleMock(...args),
}))

const appendHistoryMock = vi.fn().mockResolvedValue(undefined)
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => appendHistoryMock(...args),
}))

import { POST } from '../route'

const LINE_ID = '11111111-1111-4111-8111-111111111111'

const params = () => createMockRouteParams({ id: 'entry-1' })

function makeRequest(body: unknown) {
  return createMockRequest('/api/bookkeeping/journal-entries/entry-1/strike-lines', {
    method: 'POST',
    body,
  })
}

describe('POST /api/bookkeeping/journal-entries/[id]/strike-lines', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    backfillMock.mockResolvedValue([])
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await POST(makeRequest({ strike_line_ids: [LINE_ID] }), params())
    expect(response.status).toBe(401)
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it.each([
    ['empty rättelse', { strike_line_ids: [], lines: [] }],
    ['bad line id', { strike_line_ids: ['not-a-uuid'] }],
    ['bad account number', { lines: [{ account_number: '19', debit_amount: 100 }] }],
    ['negative amount', { lines: [{ account_number: '1930', debit_amount: -5 }] }],
    ['rate of zero', { lines: [{ account_number: '1940', debit_amount: 100, currency: 'EUR', amount_in_currency: 9, exchange_rate: 0 }] }],
    ['amount in currency as text', { lines: [{ account_number: '1940', debit_amount: 100, currency: 'EUR', amount_in_currency: '9', exchange_rate: 11 }] }],
  ])('rejects invalid body (%s) with 400', async (_label, body) => {
    const response = await POST(makeRequest(body), params())
    expect(response.status).toBe(400)
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('passes rule violations through as 409 with the Swedish message', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: 'P0001', message: 'Verifikationen balanserar inte efter rättelsen (debet 100.00, kredit 0.00).' },
    })

    const response = await POST(makeRequest({ strike_line_ids: [LINE_ID] }), params())
    const { body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(response.status).toBe(409)
    // Failures answer the structured envelope (sessionFailureResponse) since the
    // route moved onto the shared operation service; the message is in error.message.
    expect(body.error.message).toContain('balanserar')
    // A refused rättelse changed nothing: no bank row is met.
    expect(meetBankRowsMock).not.toHaveBeenCalled()
  })

  it('answers a booked salary run\'s verifikat as 409 SALARY_RUN_CORRECTION_OWN_FLOW naming the run', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: {
        code: 'P0001',
        message: 'Verifikatet hör till en bokförd lönekörning och rättas med Korrigera lönekörning på lönekörningen.',
        hint: 'salary_run_correction_own_flow',
        details: 'run-1',
      },
    })

    const response = await POST(makeRequest({ strike_line_ids: [LINE_ID] }), params())
    const { body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { salaryRunId?: string } }
    }>(response)

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('SALARY_RUN_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ salaryRunId: 'run-1' })
    expect(body.error.message).toMatch(/Korrigera lönekörning/)
  })

  it("answers half of a month end's currency revaluation pair as 409 FX_MONTHLY_REVALUATION_CORRECTION_REFUSED", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: {
        code: 'P0001',
        message: 'Valutaomvärderingen per månadsskifte och dess återföring rättas inte var för sig.',
        hint: 'fx_monthly_revaluation_pair',
        details: 'entry-1',
      },
    })

    const response = await POST(makeRequest({ strike_line_ids: [LINE_ID] }), params())
    const { body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { journal_entry_id?: string } }
    }>(response)

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('FX_MONTHLY_REVALUATION_CORRECTION_REFUSED')
    expect(body.error.details).toEqual({ journal_entry_id: 'entry-1' })
    expect(body.error.message).toMatch(/Makulera verifikatet på sitt eget datum/)
    expect(meetBankRowsMock).not.toHaveBeenCalled()
  })

  // The verifikat a K3 transition was booked with: correct_entry_lines_inline
  // refuses any line rättelse of it by its registered name (migration
  // 20261210142317).
  it("answers a line rättelse of the K3 transition's verifikat as 409 JOURNAL_RATTELSE_K3_TRANSITION_LINES", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: {
        code: 'PT409',
        message: 'JOURNAL_RATTELSE_K3_TRANSITION_LINES',
        hint: 'The transition voucher keeps its lines: reverse it (storno), and the transition opens again and is booked again.',
        details: 'entry-1',
      },
    })

    const response = await POST(makeRequest({ strike_line_ids: [LINE_ID] }), params())
    const { body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { journal_entry_id?: string } }
    }>(response)

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('JOURNAL_RATTELSE_K3_TRANSITION_LINES')
    expect(body.error.details).toEqual({ journal_entry_id: 'entry-1' })
    expect(body.error.message).toMatch(/övergången till K3.*Återför det med storno/)
    expect(meetBankRowsMock).not.toHaveBeenCalled()
  })

  // The same verifikat: the chart is not seeded for it, so the RPC's refusal
  // leaves chart_of_accounts as it was; the RPC still answers, so its lock
  // and status refusals keep coming first.
  it("does not seed the chart for a line rättelse of the K3 transition's verifikat", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: 'PT409', message: 'JOURNAL_RATTELSE_K3_TRANSITION_LINES', details: 'entry-1' },
    })
    enqueueMany([
      // standingStornoOf: no storno stands against it
      { data: [] },
      // the verifikat as it stands: the one commit_k3_transition booked
      {
        data: {
          source_type: 'system',
          lines: [
            { id: LINE_ID, account_number: '2091', debit_amount: 20600, credit_amount: 0 },
            { id: '22222222-2222-4222-8222-222222222222', account_number: '2240', debit_amount: 0, credit_amount: 20600 },
          ],
        },
      },
      // k3_transitions names it
      { data: { id: 'transition-1' } },
    ])

    const response = await POST(
      makeRequest({
        strike_line_ids: [LINE_ID],
        lines: [{ account_number: '2099', debit_amount: 20600 }],
      }),
      params(),
    )
    const { body } = await parseJsonResponse<{
      error: { code: string; details?: { journal_entry_id?: string } }
    }>(response)

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('JOURNAL_RATTELSE_K3_TRANSITION_LINES')
    expect(body.error.details).toEqual({ journal_entry_id: 'entry-1' })
    expect(findCall('k3_transitions', 'eq')).toEqual(['company_id', 'company-1'])
    expect(backfillMock).not.toHaveBeenCalled()
    expect(rpcMock).toHaveBeenCalledWith('correct_entry_lines_inline', expect.objectContaining({ p_entry_id: 'entry-1' }))
  })

  // The RPC knows no momsrutor: past a failed read, nothing asked the
  // importmoms rule and the lines were replaced unjudged.
  it('replaces no line when the verifikat could not be read for the importmoms rule', async () => {
    rpcMock.mockResolvedValue({ data: { log_id: 'log-1', struck_count: 1, added_count: 1 }, error: null })
    enqueueMany([
      { data: [] }, // standingStornoOf
      { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    ])

    const response = await POST(
      makeRequest({ strike_line_ids: [LINE_ID], lines: [{ account_number: '2645', debit_amount: 500 }] }),
      params(),
    )
    const { body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(response.status).toBe(500)
    expect(body.error.code).toBe('JOURNAL_RATTELSE_FAILED')
    expect(backfillMock).not.toHaveBeenCalled()
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('tells the rule behind the booking what the rättelse left, once the lines are replaced', async () => {
    rpcMock.mockResolvedValue({ data: { log_id: 'log-1', struck_count: 1, added_count: 1 }, error: null })
    const bankLeg = { id: '22222222-2222-4222-8222-222222222222', account_number: '1930', debit_amount: 0, credit_amount: 500 }
    const verifikat = {
      id: 'entry-1',
      source_type: 'bank_transaction',
      source_id: 'tx-1',
      correction_of_id: null,
      lines: [{ id: LINE_ID, account_number: '6540', debit_amount: 500, credit_amount: 0 }, bankLeg],
    }
    enqueueMany([{ data: [] }, { data: verifikat }])

    const response = await POST(
      makeRequest({ strike_line_ids: [LINE_ID], lines: [{ account_number: '5420', debit_amount: 500 }] }),
      params(),
    )

    expect(response.status).toBe(200)
    expect(stopAutoRuleMock).toHaveBeenCalledTimes(1)
    const [, companyId, before, resulting] = stopAutoRuleMock.mock.calls[0]
    expect(companyId).toBe('company-1')
    expect(before).toEqual(verifikat)
    expect(resulting).toEqual([bankLeg, expect.objectContaining({ account_number: '5420', debit_amount: 500 })])
  })

  // ML 13 kap. 22 §: as on /correct, a person confirms the full moms on a personbil.
  it('asks before a verifikat is left deducting all the moms on a leased personbil, and records the answer', async () => {
    rpcMock.mockResolvedValue({ data: { log_id: 'log-1', struck_count: 1, added_count: 1 }, error: null })
    const verifikat = {
      id: 'entry-1',
      source_type: 'manual',
      lines: [
        { id: LINE_ID, account_number: '5410', debit_amount: 4000, credit_amount: 0 },
        { id: '22222222-2222-4222-8222-222222222222', account_number: '2641', debit_amount: 1000, credit_amount: 0 },
        { id: '33333333-3333-4333-8333-333333333333', account_number: '1930', debit_amount: 0, credit_amount: 5000 },
      ],
    }
    const toPersonbil = { strike_line_ids: [LINE_ID], lines: [{ account_number: '5615', debit_amount: 4000 }] }

    enqueueMany([{ data: [] }, { data: verifikat }])
    const asked = await parseJsonResponse<{ error: { code: string; details: { warnings: { code: string }[] } } }>(
      await POST(makeRequest(toPersonbil), params()),
    )
    expect(asked.status).toBe(409)
    expect(asked.body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(asked.body.error.details.warnings.map((w) => w.code)).toEqual(['PERSONBIL_VAT_ABOVE_HALF'])
    expect(rpcMock).not.toHaveBeenCalled()
    expect(backfillMock).not.toHaveBeenCalled()

    enqueueMany([{ data: [] }, { data: verifikat }])
    const answered = await POST(makeRequest({ ...toPersonbil, acknowledged_warnings: ['PERSONBIL_VAT_ABOVE_HALF'] }), params())
    expect(answered.status).toBe(200)
    expect(rpcMock).toHaveBeenCalledTimes(1)
    expect(appendHistoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ door: 'dashboard_strike_lines', codes: ['PERSONBIL_VAT_ABOVE_HALF'] }),
      }),
    )
  })

  it('tells the rule nothing when the rättelse is refused', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: '57P01', message: 'connection refused' } })
    enqueueMany([
      { data: [] },
      { data: { id: 'entry-1', source_type: 'bank_transaction', source_id: 'tx-1', lines: [{ id: LINE_ID, account_number: '6540', debit_amount: 500, credit_amount: 0 }] } },
    ])
    await POST(makeRequest({ strike_line_ids: [LINE_ID], lines: [{ account_number: '5420', debit_amount: 500 }] }), params())
    expect(stopAutoRuleMock).not.toHaveBeenCalled()
  })

  it('maps the tenant guard (42501) to 403', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: '42501', message: 'unauthorized: caller is not a member of company company-1' },
    })

    const response = await POST(makeRequest({ strike_line_ids: [LINE_ID] }), params())
    expect(response.status).toBe(403)
  })

  it('returns 500 on unexpected RPC failure', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: '57P01', message: 'connection refused' } })

    const response = await POST(makeRequest({ strike_line_ids: [LINE_ID] }), params())
    expect(response.status).toBe(500)
  })

  it('strikes and replaces via the RPC, backfilling BAS accounts first (happy path)', async () => {
    rpcMock.mockResolvedValue({
      data: { log_id: 'log-1', struck_count: 1, added_count: 1, total_debit: 500, total_credit: 500 },
      error: null,
    })

    const response = await POST(
      makeRequest({
        strike_line_ids: [LINE_ID],
        lines: [{ account_number: '5420', debit_amount: 500, line_description: 'Programvara' }],
      }),
      params(),
    )
    const { body } = await parseJsonResponse<{ data: { struck_count: number; added_count: number } }>(response)

    expect(response.status).toBe(200)
    expect(body.data.struck_count).toBe(1)
    expect(body.data.added_count).toBe(1)
    expect(backfillMock).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', ['5420'])
    expect(rpcMock).toHaveBeenCalledWith('correct_entry_lines_inline', {
      p_company_id: 'company-1',
      p_entry_id: 'entry-1',
      p_strike_line_ids: [LINE_ID],
      p_new_lines: [
        {
          account_number: '5420',
          debit_amount: 500,
          credit_amount: 0,
          line_description: 'Programvara',
          dimensions: {},
        },
      ],
      p_user_id: 'user-1',
      // The cookie-session door runs as actor 'user' (withRouteContext).
      p_actor_type: 'user',
      p_actor_label: null,
    })
    // The verifikat as the rättelse left it meets the open bank row it books.
    expect(meetBankRowsMock).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', 'entry-1', expect.anything())
  })

  it('hands a replacement line\'s currency, amount in currency and rate to the RPC as stated', async () => {
    rpcMock.mockResolvedValue({
      data: { log_id: 'log-3', struck_count: 1, added_count: 1, total_debit: 11000, total_credit: 11000 },
      error: null,
    })

    const response = await POST(
      makeRequest({
        strike_line_ids: [LINE_ID],
        lines: [{ account_number: '1940', debit_amount: 11000, currency: 'EUR', amount_in_currency: 1000, exchange_rate: 11 }],
      }),
      params(),
    )

    expect(response.status).toBe(200)
    expect(rpcMock).toHaveBeenCalledWith(
      'correct_entry_lines_inline',
      expect.objectContaining({
        p_new_lines: [
          {
            account_number: '1940',
            debit_amount: 11000,
            credit_amount: 0,
            line_description: null,
            dimensions: {},
            currency: 'EUR',
            amount_in_currency: 1000,
            exchange_rate: 11,
          },
        ],
      }),
    )
  })

  it('accepts a strike-only rättelse without new lines (skips backfill)', async () => {
    rpcMock.mockResolvedValue({
      data: { log_id: 'log-2', struck_count: 2, added_count: 0, total_debit: 100, total_credit: 100 },
      error: null,
    })

    const response = await POST(
      makeRequest({ strike_line_ids: [LINE_ID, '22222222-2222-4222-8222-222222222222'] }),
      params(),
    )

    expect(response.status).toBe(200)
    expect(backfillMock).not.toHaveBeenCalled()
    expect(rpcMock).toHaveBeenCalledWith(
      'correct_entry_lines_inline',
      expect.objectContaining({ p_new_lines: [] }),
    )
  })
})
