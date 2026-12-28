import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  makeJournalEntry,
} from '@/tests/helpers'
import {
  AccrualDraftPostedByScheduleError,
  BookkeepingDatabaseError,
  JournalEntryNotBalancedError,
  JournalEntryNotFoundError,
} from '@/lib/bookkeeping/errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const ENTRY_1 = '017acff0-ac7e-5f8b-99fb-6567a5691e8f'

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

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

const mockCommitEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  commitEntry: (...args: unknown[]) => mockCommitEntry(...args),
}))

const mockAppendProcessingHistory = vi.fn().mockResolvedValue('event-1')
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => mockAppendProcessingHistory(...args),
}))

// The bank matcher a posted typed verifikat is handed to
// (lib/reconciliation/voucher-bank-link.ts, tested there).
const mockLink = vi.fn()
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToVoucher: (...args: unknown[]) => mockLink(...args),
}))

// The release of skattekonto rows an edited draft no longer books
// (lib/skatteverket/skattekonto-draft-release.ts, tested there).
const mockRelease = vi.fn()
vi.mock('@/lib/skatteverket/skattekonto-draft-release', () => ({
  releaseSkattekontoRowsTheDraftNoLongerBooks: (...args: unknown[]) => mockRelease(...args),
}))

/**
 * The draft the route reads before committing, as every query answers it:
 * one thenable chain whose terminal call resolves to `result`.
 */
function clientWithDraft(draft: unknown, error: unknown = null) {
  const chain: Record<string, unknown> = {}
  const result = { data: draft, error }
  for (const method of ['select', 'eq', 'in', 'or', 'gte', 'lte', 'not', 'order', 'limit']) {
    chain[method] = () => chain
  }
  chain.maybeSingle = () => Promise.resolve(result)
  chain.then = (resolve: (v: unknown) => void) => resolve({ data: [], error: null })
  return {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
    from: () => chain,
  }
}

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  }),
}))

import { POST } from '../route'

describe('POST /api/bookkeeping/journal-entries/[id]/commit', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
      // No typed draft to check: the commit goes straight through.
      from: clientWithDraft(null).from,
    })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockRelease.mockResolvedValue(null)
  })

  it('returns 401 when not authenticated', async () => {
    mockCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
    })

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, {
      method: 'POST',
    })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 403 when the caller lacks write permission (role/MFA write gate)', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json(
        { error: 'Du har bara läsbehörighet i det här företaget.' },
        { status: 403 },
      ),
    })

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, {
      method: 'POST',
    })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(403)
    expect(mockCommitEntry).not.toHaveBeenCalled()
  })

  it('answers 404 for an id that is not a uuid, before it reads or commits', async () => {
    // The draft read and the commit RPC both filter a uuid column: Postgres
    // refused `new` there, which this route answered as a 500.
    const from = vi.fn()
    mockCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: mockUser } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
      from,
    })

    const request = createMockRequest('/api/bookkeeping/journal-entries/new/commit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'new' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
    expect(from).not.toHaveBeenCalled()
    expect(mockCommitEntry).not.toHaveBeenCalled()
  })

  it('says so with the posted entry when the edited draft no longer booked its skattekonto rows, released before the commit', async () => {
    const postedEntry = makeJournalEntry({ id: ENTRY_1, status: 'posted', voucher_series: 'A', voucher_number: 43 })
    mockCommitEntry.mockResolvedValue(postedEntry)
    const released = {
      skattekonto_transaction_ids: ['5e0f0c8a-1111-4111-8111-111111111111'],
      message:
        'Verifikatet bokför inte längre skattekontohändelsen på konto 1630, så kopplingen till den togs bort. Händelsen ligger åter under Att bokföra.',
    }
    mockRelease.mockResolvedValue(released)

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ ...postedEntry, skattekonto_rows_released: released })
    expect(mockRelease).toHaveBeenCalledWith(expect.anything(), 'company-1', ENTRY_1)
    expect(mockRelease.mock.invocationCallOrder[0]).toBeLessThan(mockCommitEntry.mock.invocationCallOrder[0])
  })

  it('posts nothing when the skattekonto rows cannot be read', async () => {
    mockRelease.mockRejectedValue(new Error('Kunde inte läsa kopplade rader'))
    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(mockCommitEntry).not.toHaveBeenCalled()
  })

  it('returns posted entry on success', async () => {
    const postedEntry = makeJournalEntry({
      id: ENTRY_1,
      status: 'posted',
      voucher_series: 'A',
      voucher_number: 42,
    })
    mockCommitEntry.mockResolvedValue(postedEntry)

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, {
      method: 'POST',
    })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ data: unknown }>(response)

    expect(status).toBe(200)
    expect(body.data).toEqual(postedEntry)
    expect(mockCommitEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      ENTRY_1,
      'user_accept'
    )
  })

  it('maps a typed engine error to the canonical structured envelope', async () => {
    // commitEntry throws typed bookkeeping errors; the wrapper routes them
    // through errorResponse() → registry status + { error: { code, ... } }.
    mockCommitEntry.mockRejectedValue(new JournalEntryNotBalancedError(1000, 900))

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, {
      method: 'POST',
    })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message_en?: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('JOURNAL_ENTRY_NOT_BALANCED')
  })

  it('names the lock date when the draft is dated on or before it', async () => {
    mockCommitEntry.mockRejectedValue(
      new BookkeepingDatabaseError(
        'commit_entry',
        'Bokföringen är låst t.o.m. 2026-03-31. Kan inte skapa verifikation med datum 2026-03-14.',
        'P0001',
      ),
    )

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('PERIOD_LOCKED')
    expect(getErrorMessage(body, { context: 'journal_entry' })).toBe('Bokföringen är låst t.o.m. 2026-03-31.')
  })

  it('refuses a periodisering draft with 409 and the Swedish reason: only its schedule posts it', async () => {
    // A draft a killed accrual run left behind, picked up by a person or an
    // agent cleaning up drafts: the engine's generic commit refuses it.
    mockCreateClient.mockResolvedValue(clientWithDraft({ entry_date: '2026-03-01', description: 'Periodisering 2026-03', source_type: 'accrual', lines: [] }))
    mockCommitEntry.mockRejectedValue(new AccrualDraftPostedByScheduleError(ENTRY_1))

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details?: unknown } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('ACCRUAL_DRAFT_POSTED_BY_SCHEDULE')
    expect(body.error.message).toMatch(/^Periodiseringens verifikat bokförs av periodiseringen själv/)
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_1 })
    // Through the one generic commit, which is where the refusal lives.
    expect(mockCommitEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', ENTRY_1, 'user_accept')
  })

  it('answers 404 for a draft the company does not hold: the engine refuses it and nothing is posted', async () => {
    // The route's own read finds nothing (the default client), and the
    // commit is the engine's to answer: not found, before it reads anything else.
    mockCommitEntry.mockRejectedValue(new JournalEntryNotFoundError())

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
    expect(getErrorMessage(body, { context: 'journal_entry' })).toBe('Verifikationen kunde inte hittas.')
    expect(mockLink).not.toHaveBeenCalled()
  })

  it('answers a currency revaluation draft refused beside half of a month end pair left alone with 409 and its own words', async () => {
    // refuse_revaluation_beside_month_end_half (20261212160200): a revaluation
    // draft committed while half of a month end's pair stands alone.
    mockCreateClient.mockResolvedValue(
      clientWithDraft({ entry_date: '2026-09-30', description: 'Omvärdering utländsk valuta 2026-09-30', source_type: 'currency_revaluation', lines: [] }),
    )
    mockCommitEntry.mockRejectedValue(new BookkeepingDatabaseError('commit_entry', 'FX_MONTHLY_REVALUATION_HALF_STANDS', 'PT409'))

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('FX_MONTHLY_REVALUATION_HALF_STANDS')
    expect(body.error.message).toMatch(/^Valutan omvärderas inte på det datumet: ena halvan av en valutaomvärdering per månadsskifte står kvar ensam/)
    expect(body.error.message_en).toMatch(/^Currency is not revalued on that date: half of a month-end currency revaluation stands alone/)
  })

  it('answers a bank-row draft without its bank link with 409 and where to book it, not a database error', async () => {
    // 2026-11-16: guard_bank_booking_context refused it (23514) and the
    // person read "Verifikationen kunde inte sparas. Försök igen.", twice.
    mockCreateClient.mockResolvedValue(clientWithDraft({ entry_date: '2026-09-02', description: 'Kortköp', source_type: 'bank_transaction', lines: [] }))
    mockCommitEntry.mockRejectedValue(new BookkeepingDatabaseError('commit_entry', 'BANK_BOOKING_CONTEXT_REQUIRED', '23514'))

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('BANK_BOOKING_CONTEXT_REQUIRED')
    expect(body.error.message).toBe(
      'Utkastet kommer från en banktransaktion men saknar kopplingen till den, så det kan inte bokföras härifrån. ' +
      'Öppna transaktionen under Transaktioner och bokför den där. Är den redan bokförd behövs inte utkastet.')
  })

  it("answers a currency revaluation draft refused beside the year's own with 409 and its own words, not the generic conflict", async () => {
    // refuse_second_year_currency_revaluation (20261212140100): a revaluation
    // draft left behind, committed after the year's own revaluation was posted.
    mockCreateClient.mockResolvedValue(
      clientWithDraft({ entry_date: '2025-12-31', description: 'Omvärdering utländsk valuta 2025-12-31', source_type: 'currency_revaluation', lines: [] }),
    )
    mockCommitEntry.mockRejectedValue(new BookkeepingDatabaseError('commit_entry', 'CURRENCY_REVALUATION_ALREADY_EXISTS', 'PT409'))

    const request = createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: ENTRY_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('CURRENCY_REVALUATION_ALREADY_EXISTS')
    expect(body.error.message).toBe('En valutaomvärdering finns redan för den här perioden.')
    expect(body.error.message_en).toBe('Currency revaluation already exists for this period.')
    expect(getErrorMessage(body, { context: 'journal_entry' })).toBe('En valutaomvärdering finns redan för den här perioden.')
  })

  describe('booking-time voucher warnings on a typed draft', () => {
    const typedDraft = {
      entry_date: '2026-07-05',
      description: 'Dryck till kontoret',
      source_type: 'manual',
      lines: [
        { account_number: '5460', debit_amount: 195.7, credit_amount: 0 },
        { account_number: '2641', debit_amount: 135.3, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 331 },
      ],
    }

    it('refuses with the warnings and commits nothing', async () => {
      mockCreateClient.mockResolvedValue(clientWithDraft(typedDraft))

      const response = await POST(
        createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' }),
        createMockRouteParams({ id: ENTRY_1 }),
      )
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: Array<{ code: string }> } } }>(response)

      expect(status).toBe(409)
      expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
      expect(body.error.details.warnings.map((w) => w.code)).toEqual(['INPUT_VAT_ABOVE_RATE'])
      expect(mockCommitEntry).not.toHaveBeenCalled()
    })

    it('posts nothing when the draft could not be read: its warnings were never asked', async () => {
      mockCreateClient.mockResolvedValue(
        clientWithDraft(null, { code: '57014', message: 'canceling statement due to statement timeout' }),
      )
      mockCommitEntry.mockResolvedValue(makeJournalEntry({ id: ENTRY_1, status: 'posted' }))

      const response = await POST(
        createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' }),
        createMockRouteParams({ id: ENTRY_1 }),
      )
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

      expect(status).toBe(500)
      expect(body.error.code).toBe('BOOKKEEPING_DATABASE_ERROR')
      expect(mockCommitEntry).not.toHaveBeenCalled()
    })

    it('commits once the warnings are confirmed and records it', async () => {
      mockCreateClient.mockResolvedValue(clientWithDraft(typedDraft))
      mockCommitEntry.mockResolvedValue(makeJournalEntry({ id: ENTRY_1, status: 'posted' }))

      const response = await POST(
        createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, {
          method: 'POST',
          body: { acknowledged_warnings: ['INPUT_VAT_ABOVE_RATE'] },
        }),
        createMockRouteParams({ id: ENTRY_1 }),
      )

      expect((await parseJsonResponse(response)).status).toBe(200)
      expect(mockCommitEntry).toHaveBeenCalledTimes(1)
      expect(mockAppendProcessingHistory).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'VoucherWarningsAcknowledged', aggregateId: ENTRY_1 }),
      )
    })

    it('leaves a draft another flow generated to its own checks', async () => {
      mockCreateClient.mockResolvedValue(clientWithDraft({ ...typedDraft, source_type: 'system' }))
      mockCommitEntry.mockResolvedValue(makeJournalEntry({ id: ENTRY_1, status: 'posted' }))

      const response = await POST(
        createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' }),
        createMockRouteParams({ id: ENTRY_1 }),
      )

      expect((await parseJsonResponse(response)).status).toBe(200)
    })

    it('answers 400 to a body that is not JSON', async () => {
      const request = new Request(`http://localhost/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST', body: '{nope' })
      const response = await POST(request as never, createMockRouteParams({ id: ENTRY_1 }))
      expect((await parseJsonResponse(response)).status).toBe(400)
    })
  })

  describe('a committed typed draft meets its open bank row (crm#1958)', () => {
    const bankPayment = {
      entry_date: '2026-09-01',
      description: 'Bank till kortskuld',
      source_type: 'manual',
      lines: [
        { account_number: '1930', debit_amount: 0, credit_amount: 61.25 },
        { account_number: '2890', debit_amount: 61.25, credit_amount: 0 },
      ],
    }

    it('hands the posted verifikat, its date and its lines to the bank matcher', async () => {
      mockCreateClient.mockResolvedValue(clientWithDraft(bankPayment))
      mockCommitEntry.mockResolvedValue(makeJournalEntry({ id: ENTRY_1, status: 'posted' }))

      const response = await POST(
        createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' }),
        createMockRouteParams({ id: ENTRY_1 }),
      )

      expect((await parseJsonResponse(response)).status).toBe(200)
      expect(mockLink).toHaveBeenCalledTimes(1)
      const [, companyId, userId, voucher] = mockLink.mock.calls[0]
      expect([companyId, userId]).toEqual(['company-1', 'user-1'])
      expect(voucher).toEqual({ journalEntryId: ENTRY_1, entryDate: '2026-09-01', lines: bankPayment.lines })
    })

    it('hands a skattekonto inbetalning draft to the bank matcher for suggestions only: no flow of its own meets the row', async () => {
      const inbetalning = {
        entry_date: '2026-11-12',
        description: 'Skattekonto: Inbetalning bokförd 261110',
        source_type: 'tax_account',
        lines: [
          { account_number: '1630', debit_amount: 12500, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 12500 },
        ],
      }
      mockCreateClient.mockResolvedValue(clientWithDraft(inbetalning))
      mockCommitEntry.mockResolvedValue(makeJournalEntry({ id: ENTRY_1, status: 'posted' }))

      const response = await POST(
        createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' }),
        createMockRouteParams({ id: ENTRY_1 }),
      )

      expect((await parseJsonResponse(response)).status).toBe(200)
      expect(mockLink).toHaveBeenCalledTimes(1)
      expect(mockLink.mock.calls[0][3]).toEqual({
        journalEntryId: ENTRY_1,
        entryDate: '2026-11-12',
        lines: inbetalning.lines,
        suggestOnly: true,
      })
    })

    it('leaves a draft another flow generated alone: that flow anchors its own bank row', async () => {
      mockCreateClient.mockResolvedValue(clientWithDraft({ ...bankPayment, source_type: 'bank_transaction' }))
      mockCommitEntry.mockResolvedValue(makeJournalEntry({ id: ENTRY_1, status: 'posted' }))

      const response = await POST(
        createMockRequest(`/api/bookkeeping/journal-entries/${ENTRY_1}/commit`, { method: 'POST' }),
        createMockRouteParams({ id: ENTRY_1 }),
      )

      expect((await parseJsonResponse(response)).status).toBe(200)
      expect(mockLink).not.toHaveBeenCalled()
    })
  })
})
