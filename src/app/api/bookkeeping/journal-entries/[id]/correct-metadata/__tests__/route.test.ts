/**
 * Tests for POST /api/bookkeeping/journal-entries/[id]/correct-metadata
 * (metadata rättelse of a posted verifikat via the audited RPC).
 *
 * Covers: 401, validation 400 (empty body / blank description / bad date),
 * rule-violation 409 passthrough (Swedish RPC messages verbatim), a booked
 * salary run's verifikat as SALARY_RUN_CORRECTION_OWN_FLOW, half of a month
 * end's currency revaluation pair as FX_MONTHLY_REVALUATION_CORRECTION_REFUSED,
 * the K3 transition's verifikat as JOURNAL_RATTELSE_K3_TRANSITION_DATE,
 * tenant guard 403, unexpected RPC failure 500, and the happy path.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  createMockRouteParams,
  parseJsonResponse,
} from '@/tests/helpers'

const { supabase, reset, enqueue } = createQueuedMockSupabase()

const rpcMock = vi.fn()
;(supabase as { rpc?: unknown }).rpc = rpcMock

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

// The bank matcher a moved date runs afterwards (its own tests in
// lib/reconciliation/__tests__/voucher-bank-link.test.ts).
const meetBankRowsMock = vi.fn().mockResolvedValue({ linked: 0, suggested: 0 })
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToCorrectedVoucher: (...args: unknown[]) => meetBankRowsMock(...args),
}))

// The behandlingshistorik record of a date moved past the warning.
const appendHistoryMock = vi.fn().mockResolvedValue('evt-1')
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => appendHistoryMock(...args),
}))

import { POST } from '../route'

const params = () => createMockRouteParams({ id: 'entry-1' })

function makeRequest(body: unknown) {
  return createMockRequest('/api/bookkeeping/journal-entries/entry-1/correct-metadata', {
    method: 'POST',
    body,
  })
}

describe('POST /api/bookkeeping/journal-entries/[id]/correct-metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await POST(makeRequest({ description: 'Rättad text' }), params())
    expect(response.status).toBe(401)
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it.each([
    ['empty body', {}],
    ['blank description', { description: '   ' }],
    ['bad date', { entry_date: 'inte-ett-datum' }],
  ])('rejects invalid body (%s) with 400', async (_label, body) => {
    const response = await POST(makeRequest(body), params())
    expect(response.status).toBe(400)
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('passes rule violations through as 409 with the Swedish message', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: 'P0001', message: 'Perioden är stängd eller låst — använd rättelseverifikat (storno).' },
    })

    const response = await POST(makeRequest({ description: 'Rättad text' }), params())
    const { body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(response.status).toBe(409)
    // Failures answer the structured envelope (sessionFailureResponse) since the
    // route moved onto the shared operation service; the message is in error.message.
    expect(body.error.message).toContain('låst')
  })

  // A new date on a booked salary run's verifikat: correct_entry_metadata
  // refuses it while Korrigera lönekörning can act (migration 20261128170000).
  it('answers a date change of a booked salary run\'s verifikat as 409 SALARY_RUN_CORRECTION_OWN_FLOW naming the run', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: {
        code: 'P0001',
        message: 'Verifikatet hör till en bokförd lönekörning och rättas med Korrigera lönekörning på lönekörningen.',
        hint: 'salary_run_correction_own_flow',
        details: 'run-1',
      },
    })

    const response = await POST(makeRequest({ entry_date: '2026-07-24' }), params())
    const { body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { salaryRunId?: string } }
    }>(response)

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('SALARY_RUN_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ salaryRunId: 'run-1' })
    expect(body.error.message).toMatch(/Korrigera lönekörning/)
  })

  // A new date on half of a month end's currency revaluation pair:
  // correct_entry_metadata refuses it (migration 20261210021600).
  it("answers a date change of half of a month end's currency revaluation pair as 409 FX_MONTHLY_REVALUATION_CORRECTION_REFUSED", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: {
        code: 'P0001',
        message: 'Valutaomvärderingen per månadsskifte och dess återföring rättas inte var för sig.',
        hint: 'fx_monthly_revaluation_pair',
        details: 'entry-1',
      },
    })

    const response = await POST(makeRequest({ entry_date: '2026-07-02' }), params())
    const { body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { journal_entry_id?: string } }
    }>(response)

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('FX_MONTHLY_REVALUATION_CORRECTION_REFUSED')
    expect(body.error.details).toEqual({ journal_entry_id: 'entry-1' })
    expect(body.error.message).toMatch(/omvärdera per månadsskiftet igen/)
  })

  // A new date on the verifikat a K3 transition was booked with:
  // correct_entry_metadata refuses it by its registered name (migration
  // 20261210142317).
  it("answers a date change of the K3 transition's verifikat as 409 JOURNAL_RATTELSE_K3_TRANSITION_DATE", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: {
        code: 'PT409',
        message: 'JOURNAL_RATTELSE_K3_TRANSITION_DATE',
        hint: 'The transition voucher keeps the transition date: reverse it (storno), and the transition opens again and is booked again. Its text alone can be corrected.',
        details: 'entry-1',
      },
    })

    const response = await POST(makeRequest({ entry_date: '2026-06-30' }), params())
    const { body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { journal_entry_id?: string } }
    }>(response)

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('JOURNAL_RATTELSE_K3_TRANSITION_DATE')
    expect(body.error.details).toEqual({ journal_entry_id: 'entry-1' })
    expect(body.error.message).toMatch(/övergången till K3.*Återför verifikatet med storno/)
  })

  it('maps the tenant guard (42501) to 403', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: '42501', message: 'unauthorized: caller is not a member of company company-1' },
    })

    const response = await POST(makeRequest({ description: 'Rättad text' }), params())
    expect(response.status).toBe(403)
  })

  it('returns 500 on unexpected RPC failure', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: '57P01', message: 'connection refused' } })

    const response = await POST(makeRequest({ description: 'Rättad text' }), params())
    expect(response.status).toBe(500)
  })

  it('corrects description and date via the RPC with the caller as actor (happy path)', async () => {
    rpcMock.mockResolvedValue({
      data: {
        changed: true,
        log_id: 'log-1',
        old_description: 'Gamal text',
        new_description: 'Rättad text',
        old_entry_date: '2026-07-01',
        new_entry_date: '2026-07-05',
      },
      error: null,
    })

    const response = await POST(
      makeRequest({ description: 'Rättad text', entry_date: '2026-07-05' }),
      params(),
    )
    const { body } = await parseJsonResponse<{ data: { changed: boolean; log_id: string } }>(response)

    expect(response.status).toBe(200)
    expect(body.data.changed).toBe(true)
    expect(rpcMock).toHaveBeenCalledWith('correct_entry_metadata', {
      p_company_id: 'company-1',
      p_entry_id: 'entry-1',
      p_description: 'Rättad text',
      p_entry_date: '2026-07-05',
      p_user_id: 'user-1',
      // The cookie-session door runs as actor 'user' (withRouteContext).
      p_actor_type: 'user',
      p_actor_label: null,
    })
    // The date moved: the verifikat meets the open bank row it now books.
    expect(meetBankRowsMock).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', 'entry-1', expect.anything())
  })

  it('retries once without the actor when the database predates the actor parameters (PGRST202)', async () => {
    // A deploy that lands before migration 20261016005000: PostgREST knows
    // only the five-argument function. The rättelse still goes through.
    rpcMock
      .mockResolvedValueOnce({
        data: null,
        error: { code: 'PGRST202', message: 'Could not find the function public.correct_entry_metadata in the schema cache' },
      })
      .mockResolvedValueOnce({ data: { changed: true, log_id: 'log-3' }, error: null })

    const response = await POST(makeRequest({ description: 'Rättad text' }), params())

    expect(response.status).toBe(200)
    expect(rpcMock).toHaveBeenCalledTimes(2)
    expect(rpcMock).toHaveBeenNthCalledWith(1, 'correct_entry_metadata', expect.objectContaining({ p_actor_type: 'user' }))
    expect(rpcMock).toHaveBeenNthCalledWith(2, 'correct_entry_metadata', {
      p_company_id: 'company-1',
      p_entry_id: 'entry-1',
      p_description: 'Rättad text',
      p_entry_date: null,
      p_user_id: 'user-1',
    })
  })

  it('sends null for omitted fields (description-only edit)', async () => {
    rpcMock.mockResolvedValue({
      data: { changed: true, log_id: 'log-2', old_entry_date: '2026-07-01', new_entry_date: '2026-07-01' },
      error: null,
    })

    const response = await POST(makeRequest({ description: 'Bara texten' }), params())

    expect(response.status).toBe(200)
    expect(rpcMock).toHaveBeenCalledWith(
      'correct_entry_metadata',
      expect.objectContaining({ p_description: 'Bara texten', p_entry_date: null }),
    )
    // Only the text changed: the verifikat books what it booked before.
    expect(meetBankRowsMock).not.toHaveBeenCalled()
  })
})

// A new date after today is asked as a typed verifikat's is
// (VOUCHER_NEEDS_CONFIRMATION, acknowledged_warnings): one click moves it,
// and the click is recorded on the verifikat.
describe('POST /api/bookkeeping/journal-entries/[id]/correct-metadata: a date after today', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-16T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const moved = { changed: true, log_id: 'log-1', old_entry_date: '2026-12-10', new_entry_date: '2027-01-20' }

  it('asks before the rättelse and changes nothing', async () => {
    enqueue({ data: { entry_date: '2026-12-10' }, error: null }) // the verifikat's own date

    const response = await POST(makeRequest({ entry_date: '2027-01-20' }), params())
    const { body } = await parseJsonResponse<{ error: { code: string; details: { warnings: Array<{ code: string; message_sv: string }> } } }>(response)

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings).toHaveLength(1)
    expect(body.error.details.warnings[0]).toMatchObject({ code: 'VOUCHER_DATED_AHEAD' })
    expect(body.error.details.warnings[0].message_sv).toContain('2027-01-20, efter dagens datum 2026-12-16')
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('moves the date once the code is acknowledged, and records the click on the verifikat', async () => {
    enqueue({ data: { entry_date: '2026-12-10' }, error: null })
    rpcMock.mockResolvedValue({ data: moved, error: null })

    const response = await POST(makeRequest({ entry_date: '2027-01-20', acknowledged_warnings: ['VOUCHER_DATED_AHEAD'] }), params())

    expect(response.status).toBe(200)
    // The answer stays at the door: the RPC gets the rättelse alone.
    expect(rpcMock).toHaveBeenCalledWith('correct_entry_metadata', expect.objectContaining({ p_entry_date: '2027-01-20' }))
    expect(JSON.stringify(rpcMock.mock.calls)).not.toContain('acknowledged_warnings')
    expect(appendHistoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'VoucherWarningsAcknowledged',
        aggregateId: 'entry-1',
        payload: expect.objectContaining({ door: 'dashboard_correct_metadata', codes: ['VOUCHER_DATED_AHEAD'] }),
      }),
    )
  })

  it('does not ask again when the verifikat already has that date', async () => {
    enqueue({ data: { entry_date: '2027-01-20' }, error: null })
    rpcMock.mockResolvedValue({ data: { changed: true, log_id: 'log-2', old_entry_date: '2027-01-20', new_entry_date: '2027-01-20' }, error: null })

    const response = await POST(makeRequest({ description: 'Rättad text', entry_date: '2027-01-20' }), params())

    expect(response.status).toBe(200)
    expect(appendHistoryMock).not.toHaveBeenCalled()
  })

  it('asks nothing for a date up to today or a text-only rättelse', async () => {
    rpcMock.mockResolvedValue({ data: { changed: true, log_id: 'log-3' }, error: null })

    expect((await POST(makeRequest({ entry_date: '2026-12-16' }), params())).status).toBe(200)
    expect((await POST(makeRequest({ description: 'Bara texten' }), params())).status).toBe(200)
    expect(rpcMock).toHaveBeenCalledTimes(2)
    expect(appendHistoryMock).not.toHaveBeenCalled()
  })
})
