import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  makeJournalEntry,
} from '@/tests/helpers'
import { K3TransitionCorrectionOwnFlowError, TargetPeriodLockedError, MeaninglessCorrectionError } from '@/lib/bookkeeping/errors'

const mockCreateClient = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => mockCreateClient(),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

const mockRecordateEntry = vi.fn()
vi.mock('@/lib/core/bookkeeping/storno-service', () => ({
  recordateEntry: (...args: unknown[]) => mockRecordateEntry(...args),
}))

// The bank matcher the verifikat on its new date meets afterwards (its own
// tests in lib/reconciliation/__tests__/voucher-bank-link.test.ts).
const mockMeetBankRows = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ linked: 0, suggested: 0 })))
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToCorrectedVoucher: (...args: unknown[]) => mockMeetBankRows(...args),
}))

// The behandlingshistorik record of a move past the date-ahead warning.
const mockAppendHistory = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => 'evt-1'))
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => mockAppendHistory(...args),
}))

import { POST } from '../route'

describe('POST /api/bookkeeping/journal-entries/[id]/recordate', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
    })
  })

  it('returns 401 when not authenticated', async () => {
    mockCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
    })

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/recordate', {
      method: 'POST',
      body: { new_entry_date: '2025-07-03' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'entry-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 400 when new_entry_date is missing', async () => {
    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/recordate', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'entry-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    // Inverted from `toBe('Validation failed')`: the constant was the bug.
    expect(body.error).toMatch(/^Valideringsfel: /)
    expect(body.error).toContain('new_entry_date')
  })

  it('returns 400 when new_entry_date is not an ISO date', async () => {
    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/recordate', {
      method: 'POST',
      body: { new_entry_date: '03/07/2025' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'entry-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toMatch(/^Valideringsfel: /)
    expect(body.error).toContain('new_entry_date')
  })

  it('returns reversal and corrected entries on success', async () => {
    const reversal = makeJournalEntry({ id: 'reversal-1', reverses_id: 'entry-1', source_type: 'storno' })
    const corrected = makeJournalEntry({
      id: 'corrected-1',
      correction_of_id: 'entry-1',
      source_type: 'correction',
      entry_date: '2025-07-03',
    })
    mockRecordateEntry.mockResolvedValue({ reversal, corrected })

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/recordate', {
      method: 'POST',
      body: { new_entry_date: '2025-07-03' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'entry-1' }))
    const { status, body } = await parseJsonResponse<{ data: { reversal: unknown; corrected: unknown } }>(response)

    expect(status).toBe(200)
    expect(body.data.corrected).toEqual(corrected)
    expect(mockRecordateEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'entry-1',
      '2025-07-03',
      { allowDeepChain: undefined }
    )
    // The verifikat on its new date meets an open bank row it books.
    expect(mockMeetBankRows).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'corrected-1', expect.anything())
  })

  it('maps a no-op move (same date) to a 400 with the typed reason', async () => {
    mockRecordateEntry.mockRejectedValue(new MeaninglessCorrectionError('no_date_change'))

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/recordate', {
      method: 'POST',
      body: { new_entry_date: '2026-07-03' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'entry-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { reason: string } } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('MEANINGLESS_CORRECTION')
    expect(body.error.details.reason).toBe('no_date_change')
  })

  it('maps a locked target period to a 409 with the typed code', async () => {
    mockRecordateEntry.mockRejectedValue(new TargetPeriodLockedError('2025-07-03', '2025-12-31'))

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/recordate', {
      method: 'POST',
      body: { new_entry_date: '2025-07-03' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'entry-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { lockDate: string } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TARGET_PERIOD_LOCKED')
    expect(body.error.details.lockDate).toBe('2025-12-31')
    // A refused move posted nothing: no bank row is met.
    expect(mockMeetBankRows).not.toHaveBeenCalled()
  })

  // Rätta datum on the K3 transition's verifikat: recordateEntry refuses it
  // before anything is written (own-correction-flow.ts), and the door answers
  // its registered 409, naming the verifikat and Återför.
  it("maps the K3 transition's refusal to a 409 naming the verifikat", async () => {
    mockRecordateEntry.mockRejectedValue(new K3TransitionCorrectionOwnFlowError('entry-1'))

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/recordate', {
      method: 'POST',
      body: { new_entry_date: '2026-06-30' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'entry-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: unknown } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('K3_TRANSITION_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ journal_entry_id: 'entry-1' })
    expect(body.error.message).toMatch(/Återför det med storno/)
    expect(mockMeetBankRows).not.toHaveBeenCalled()
  })
})

// A new date after today is asked as a typed verifikat's is
// (VOUCHER_NEEDS_CONFIRMATION, acknowledged_warnings): one click moves it,
// and the click is recorded on the verifikat posted on the new date.
describe('POST /api/bookkeeping/journal-entries/[id]/recordate: a date after today', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const corrected = makeJournalEntry({ id: 'corrected-1', correction_of_id: 'entry-1', source_type: 'correction', entry_date: '2027-01-20' })
  const reversal = makeJournalEntry({ id: 'reversal-1', reverses_id: 'entry-1', source_type: 'storno' })
  /** The client, with the verifikat's own date as the date-ahead check reads it. */
  function client(read: { data: unknown; error: unknown }) {
    const chain = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      maybeSingle: vi.fn(async () => read),
    }
    return {
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
      from: vi.fn(() => chain),
    }
  }
  const post = (body: Record<string, unknown>) =>
    POST(createMockRequest('/api/bookkeeping/journal-entries/entry-1/recordate', { method: 'POST', body }), createMockRouteParams({ id: 'entry-1' }))

  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateClient.mockResolvedValue(client({ data: { entry_date: '2026-12-10' }, error: null }))
    mockRecordateEntry.mockResolvedValue({ reversal, corrected })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-16T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('asks before the move, and moves nothing', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: Array<{ code: string; message_sv: string }> } } }>(
      await post({ new_entry_date: '2027-01-20' }),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings.map((w) => w.code)).toEqual(['VOUCHER_DATED_AHEAD'])
    expect(body.error.details.warnings[0].message_sv).toContain('2027-01-20, efter dagens datum 2026-12-16')
    expect(mockRecordateEntry).not.toHaveBeenCalled()
  })

  it('moves once the code is acknowledged, and records the click on the verifikat on the new date', async () => {
    const { status } = await parseJsonResponse(
      await post({ new_entry_date: '2027-01-20', allow_deep_chain: true, acknowledged_warnings: ['VOUCHER_DATED_AHEAD'] }),
    )

    expect(status).toBe(200)
    expect(mockRecordateEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'entry-1', '2027-01-20', { allowDeepChain: true })
    expect(mockAppendHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'VoucherWarningsAcknowledged',
        aggregateId: 'corrected-1',
        payload: expect.objectContaining({ door: 'dashboard_recordate', codes: ['VOUCHER_DATED_AHEAD'] }),
      }),
    )
  })

  it('asks nothing, and reads nothing, for a date up to today', async () => {
    const reading = client({ data: null, error: null })
    mockCreateClient.mockResolvedValue(reading)

    const { status } = await parseJsonResponse(await post({ new_entry_date: '2026-12-16' }))

    expect(status).toBe(200)
    expect(reading.from).not.toHaveBeenCalled()
    expect(mockAppendHistory).not.toHaveBeenCalled()
  })

  it('asks anyway when the verifikat cannot be read: the typed date is after today', async () => {
    mockCreateClient.mockResolvedValue(client({ data: null, error: { message: 'timeout' } }))

    const { status } = await parseJsonResponse(await post({ new_entry_date: '2027-01-20' }))

    expect(status).toBe(409)
    expect(mockRecordateEntry).not.toHaveBeenCalled()
  })
})
