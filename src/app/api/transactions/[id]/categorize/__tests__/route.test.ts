import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeCategorizationTemplate,
  makeTransaction,
} from '@/tests/helpers'
import { generateOcrReference } from '@/lib/bankgiro/luhn'
import { eventBus } from '@/lib/events'
import { recordDecisions, snapshotSuggestions } from '@/lib/suggestion-log/record'
import {
  BookkeepingDatabaseError,
  JournalEntryNotBalancedError,
  TransactionLinesNotBalancedError,
} from '@/lib/bookkeeping/errors'
import { CASH_ACCOUNT_BUSY_RETRY } from '@/lib/bookkeeping/cash-account-busy'
import { defaultCommitMethod, getActor, type CommitActor } from '@/lib/bookkeeping/actor-context'
import { buildCounterpartySuggestion } from '@/lib/transactions/category-suggestions'
import type { BookingProposal } from '@/lib/bookkeeping/proposal'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
// Whether the underlag is booked already (lib/operations/booked-invoice-warning.ts,
// tested there): here only that the door asks and obeys.
const bookedInvoiceWarningsMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []))
vi.mock('@/lib/operations/booked-invoice-warning', () => ({
  bookedInvoiceWarnings: (...args: unknown[]) => bookedInvoiceWarningsMock(...args),
}))
// suggestion_log is recorded around every booking; its own reads and writes
// are covered in lib/suggestion-log, not by this file's queued client.
vi.mock('@/lib/suggestion-log/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: vi.fn(async (_supabase: unknown, companyId: string) => ({ companyId, byTransaction: new Map() })),
  recordDecisions: vi.fn(async () => undefined),
}))

// The company's skattekonto account (PH 175): read only for a template that
// names 1630; no queued read is spent on it.
const resolveSkattekontoMock = vi.fn(async () => '1630')
vi.mock('@/lib/skatteverket/skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-account')>()),
  resolveSkattekontoAccount: () => resolveSkattekontoMock(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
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

const mockBuildMappingResultFromCategory = vi.fn()
vi.mock('@/lib/bookkeeping/category-mapping', () => ({
  buildMappingResultFromCategory: (...args: unknown[]) =>
    mockBuildMappingResultFromCategory(...args),
}))

const mockCreateTransactionJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/transaction-entries', () => ({
  createTransactionJournalEntry: (...args: unknown[]) =>
    mockCreateTransactionJournalEntry(...args),
}))

// Booking-time duplicate guard: mocked to "no duplicate" by default so these
// tests exercise categorization, not the guard. The detection query is
// unit-tested in lib/transactions/__tests__/booking-duplicate-detection.test.ts.
const mockDetectDup = vi.fn()
// Spread the real module so pure helpers the route also imports from here
// (resolveTransactionAmountSek) keep their real behaviour; only the DB-backed
// detector is stubbed. A bare factory would leave those exports undefined.
vi.mock('@/lib/transactions/booking-duplicate-detection', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: (...args: unknown[]) => mockDetectDup(...args),
}))

// Behandlingshistorik append: mocked so we can assert the dismissal is
// persisted without reaching the service-role client.
const mockAppendProcessingHistory = vi.fn()
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => mockAppendProcessingHistory(...args),
}))

const mockSaveUserMappingRule = vi.fn()
// The real applySettlementAccount: it is the pure bank-leg rewrite these tests
// exercise (crm#1046). Only the learning write is stubbed.
vi.mock('@/lib/bookkeeping/mapping-engine', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/mapping-engine')>()),
  saveUserMappingRule: (...args: unknown[]) => mockSaveUserMappingRule(...args),
}))

// Spread the real module so buildMappingResultFromCounterpartyTemplate (pure)
// replays a learned template exactly as production does; only the learning
// write is stubbed.
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  upsertCounterpartyTemplate: vi.fn().mockResolvedValue(undefined),
}))

// Posted-orphan compensation is centralized and routes through engine storno.
const mockReverseOrphanedJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  reverseOrphanedJournalEntry: (...args: unknown[]) => mockReverseOrphanedJournalEntry(...args),
}))

// Null-return disambiguation (issue #1947): the route asks checkPeriodLock
// whether the engine's null was a closed covering period or a missing one.
const mockCheckPeriodLock = vi.fn()
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: (...args: unknown[]) => mockCheckPeriodLock(...args),
}))

const mockFindMissingActiveAccounts = vi.fn()
vi.mock('@/lib/bookkeeping/account-validation', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/account-validation')>(
    '@/lib/bookkeeping/account-validation',
  )
  return {
    ...actual,
    findUnresolvableAccounts: (...args: unknown[]) => mockFindMissingActiveAccounts(...args),
  }
})

// Already-booked guard: passes by default so the wiring tests keep their query
// queue; the guard cases switch to the real implementation (useRealGuard).
const mockAssertBookable = vi.fn()
vi.mock('@/lib/transactions/is-booked', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/is-booked')>()),
  assertTransactionBookable: (...args: unknown[]) => mockAssertBookable(...args),
}))
async function useRealGuard() {
  const actual = await vi.importActual<typeof import('@/lib/transactions/is-booked')>(
    '@/lib/transactions/is-booked',
  )
  mockAssertBookable.mockImplementation(actual.assertTransactionBookable)
}

// The question about a filed momsperiod (lib/transactions/filed-vat-categorize.ts)
// reads the row and the filing record: none by default, so the queued reads
// stay the booking's own. Its own test pins what it asks.
const mockFiledVatWarning = vi.hoisted(() => vi.fn())
vi.mock('@/lib/transactions/filed-vat-categorize', () => ({
  filedPeriodCategorizeWarning: mockFiledVatWarning,
}))

// The question about a row dated after today (lib/transactions/dated-ahead-booking.ts)
// reads the row: none by default, so the queued reads stay the booking's own.
// Its own test pins what it asks.
const mockDatedAheadWarning = vi.hoisted(() => vi.fn())
vi.mock('@/lib/transactions/dated-ahead-booking', () => ({
  categorizeDatedAheadWarning: mockDatedAheadWarning,
}))

// The question about the moms on leasing or hiring a personbil
// (lib/transactions/personbil-vat-booking.ts) reads a learned rule and dry
// runs the booking: none by default, for the same reason.
const mockPersonbilWarning = vi.hoisted(() => vi.fn())
vi.mock('@/lib/transactions/personbil-vat-booking', () => ({
  personbilVatCategorizeWarning: mockPersonbilWarning,
}))

import { POST } from '../route'

describe('POST /api/transactions/[id]/categorize', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const defaultMappingResult = {
    rule: null,
    debit_account: '6200',
    credit_account: '1930',
    risk_level: 'NONE',
    confidence: 1,
    requires_review: false,
    default_private: false,
    vat_lines: [{ account_number: '2641', debit_amount: 62.5, credit_amount: 0, description: 'Ingående moms' }],
    description: 'Test expense',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    mockBuildMappingResultFromCategory.mockReturnValue(defaultMappingResult)
    // Default: every mapped account exists and is active. Tests covering the
    // missing-account path override this per-case.
    mockFindMissingActiveAccounts.mockResolvedValue([])
    // Default: no booking-time duplicate. The dedicated guard test overrides this.
    mockDetectDup.mockResolvedValue(null)
    mockAppendProcessingHistory.mockResolvedValue('evt-1')
    mockFiledVatWarning.mockResolvedValue(null)
    mockDatedAheadWarning.mockResolvedValue(null)
    mockPersonbilWarning.mockResolvedValue(null)
    bookedInvoiceWarningsMock.mockResolvedValue([])
    mockReverseOrphanedJournalEntry.mockResolvedValue(undefined)
    // Default: no covering period at all. The closed-period test overrides this.
    mockCheckPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })
    mockAssertBookable.mockResolvedValue({ ok: true })
  })

  // accounted#130: the row's one click (review_shown false) books only what
  // the direct-booking policy lets through without a review, judged on what
  // is on offer now and the company's switch read with it.
  describe('one click (review_shown false)', () => {
    const settled = {
      ...buildCounterpartySuggestion(
        makeCategorizationTemplate({ id: 't-settled', counterparty_name: 'github', occurrence_count: 9, source: 'user_approved' }),
        0.95,
      ),
    }
    const imported = buildCounterpartySuggestion(
      makeCategorizationTemplate({ id: 't-imported', counterparty_name: 'github', occurrence_count: 140, source: 'sie_import' }),
      0.95,
    )
    const offer = (proposals: BookingProposal[], enabled = true) =>
      vi.mocked(snapshotSuggestions).mockResolvedValueOnce({
        companyId: 'company-1',
        directBooking: { enabled },
        byTransaction: new Map([['tx-1', { proposals, read: null, documentId: null, inputHash: null }]]),
      })
    const oneClick = (proposalId: string, reviewShown: boolean | string = false) =>
      POST(
        createMockRequest('/api/transactions/tx-1/categorize', {
          method: 'POST',
          body: { is_business: true, category: 'expense_software', proposal_id: proposalId, review_shown: reviewShown },
        }),
        createMockRouteParams({ id: 'tx-1' }),
      )
    const queueBooking = () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'GitHub', journal_entry_id: null }), error: null })
      enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null }) // settings
      enqueue({ data: [], error: null }) // resolveSettlementAccount
      enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
      mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
      mockSaveUserMappingRule.mockResolvedValue(undefined)
      enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update
    }

    it('rejects a review_shown that is not a boolean with 400', async () => {
      const response = await oneClick(settled.template_id, 'no')
      expect((await parseJsonResponse(response)).status).toBe(400)
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    })

    it('refuses an imported rule nobody has confirmed here, before any guard runs, and books nothing', async () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
      offer([imported])
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(
        await oneClick(imported.template_id),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('TX_CATEGORIZE_REVIEW_REQUIRED')
      expect(body.error.details).toEqual({ proposal_id: imported.template_id, reason: 'rule_import_unconfirmed' })
      expect(mockDetectDup).not.toHaveBeenCalled()
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
      expect(recordDecisions).not.toHaveBeenCalled()
      expect(findCalls('transactions', 'update')).toEqual([])
    })

    it("refuses even a settled habit when the company switched one click off", async () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
      offer([settled], false)
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(
        await oneClick(settled.template_id),
      )
      expect(status).toBe(409)
      expect(body.error.details.reason).toBe('company_off')
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    })

    it('refuses a rule a person set to always ask', async () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
      offer([{ ...settled, rule_always_review: true }])
      const { body } = await parseJsonResponse<{ error: { details: Record<string, unknown> } }>(await oneClick(settled.template_id))
      expect(body.error.details.reason).toBe('rule_always_review')
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    })

    it('refuses a proposal a booking review rule matches, whatever its evidence (accounted#130 step 2)', async () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
      offer([{ ...settled, review_blocked: true }])
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(
        await oneClick(settled.template_id),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('TX_CATEGORIZE_REVIEW_REQUIRED')
      expect(body.error.details).toEqual({ proposal_id: settled.template_id, reason: 'booking_blocked' })
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    })

    it('refuses a proposal that is not on offer now: the review opens, nothing is skipped on a guess', async () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
      offer([settled])
      const { status, body } = await parseJsonResponse<{ error: { details: Record<string, unknown> } }>(await oneClick('cp:gone'))
      expect(status).toBe(409)
      expect(body.error.details).toEqual({ proposal_id: 'cp:gone', reason: 'proposal_not_on_offer' })
    })

    it('books a settled habit, on the one snapshot it was judged on, and records that no review was shown', async () => {
      queueBooking()
      offer([settled])
      const response = await oneClick(settled.template_id)
      const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(response)
      expect(status, JSON.stringify(body)).toBe(200)
      expect(body.journal_entry_id).toBe('je-1')
      expect(snapshotSuggestions).toHaveBeenCalledTimes(1)
      expect(vi.mocked(recordDecisions).mock.calls[0][1]).toEqual([
        expect.objectContaining({ actedOn: settled.template_id, reviewShown: false }),
      ])
    })

    it('books an imported rule from its review, and records that the review was shown', async () => {
      queueBooking()
      const response = await oneClick(imported.template_id, true)
      const { status, body } = await parseJsonResponse<unknown>(response)
      expect(status, JSON.stringify(body)).toBe(200)
      expect(vi.mocked(recordDecisions).mock.calls[0][1]).toEqual([
        expect.objectContaining({ actedOn: imported.template_id, reviewShown: true }),
      ])
    })
  })

  it('returns 409 and books nothing for a row anchored only by a bank_line link (bulk-book, NULL pointer)', async () => {
    await useRealGuard()
    // The junction rows ride along on the transaction read.
    enqueue({
      data: {
        ...makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }),
        transaction_voucher_links: [{ journal_entry_id: 'je-samling', role: 'bank_line' }],
      },
      error: null,
    })
    enqueue({ data: [{ id: 'je-samling', status: 'posted' }] }) // journal_entries

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_ALREADY_CATEGORIZED')
    expect(body.error.details).toEqual({ journal_entry_id: 'je-samling', via: 'link' })
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('books a row whose only link names a reversed verifikat (storno released it)', async () => {
    await useRealGuard()
    const tx = makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'GitHub', journal_entry_id: null })
    // The junction rows ride along on the transaction read.
    enqueue({ data: { ...tx, transaction_voucher_links: [{ journal_entry_id: 'je-old', role: 'bank_line' }] }, error: null })
    enqueue({ data: [{ id: 'je-old', status: 'reversed' }] }) // journal_entries
    enqueue({ data: null, error: null }) // standing_correction: none
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the row (#203)
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-new' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(response)

    expect(status, JSON.stringify(body)).toBe(200)
    expect(body.journal_entry_id).toBe('je-new')
  })

  it('delegates the CAS-race orphan to engine-backed storno compensation', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'GitHub',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod

    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)

    // Lost the CAS: another request stamped journal_entry_id first.
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: unknown }>(response)

    expect(status).toBe(409)
    expect((body.error as { code: string }).code).toBe('TX_CATEGORIZE_RACE')

    // No hand-rolled insert: the helper owns the real column set.
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledTimes(1)
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-1',
      'Kategoriseringsverifikation utan transaktionskoppling; den kunde inte återföras automatiskt. Stäm av den för hand.',
    )
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 404 when transaction not found', async () => {
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/transactions/tx-999/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-999' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect((body.error as unknown as { code: string }).code).toBe('TX_CATEGORIZE_TX_NOT_FOUND')
  })

  it('updates category only when transaction already has journal entry', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      journal_entry_id: 'je-existing',
      category: 'uncategorized',
    })
    // A posted verifikat books the row through its pointer.
    mockAssertBookable.mockResolvedValue({
      ok: false,
      code: 'TRANSACTION_ALREADY_CATEGORIZED',
      journalEntryId: 'je-existing',
      via: 'pointer',
    })
    // Fetch transaction
    enqueue({ data: tx, error: null })
    // Update transaction
    enqueue({ data: [{ ...tx, is_business: true, category: 'expense_software' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      already_had_journal_entry: boolean
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.already_had_journal_entry).toBe(true)
    expect(body.journal_entry_id).toBe('je-existing')
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    expect(
      findCalls('transactions', 'eq').filter(([column]) => column === 'company_id'),
    ).toHaveLength(2)
  })

  // VAT registration: the route loads company_settings.vat_registered and
  // hands it to the category mapping as loaded, so a non-registered company
  // books no moms line (lib/bookkeeping/vat-registration.ts). Same queue as
  // the business-expense case right below.
  it.each([false, true])(
    'hands company_settings.vat_registered = %s to the category mapping as loaded',
    async (vatRegistered) => {
      const tx = makeTransaction({
        id: 'tx-1',
        amount: -500,
        merchant_name: 'Adobe',
        journal_entry_id: null,
      })

      enqueue({ data: tx, error: null }) // fetch transaction
      enqueue({
        data: { entity_type: 'ideell_forening', fiscal_year_start_month: 1, vat_registered: vatRegistered },
        error: null,
      }) // settings
      enqueue({ data: [], error: null }) // resolveSettlementAccount: no cash accounts -> 1930
      enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod

      mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
      mockSaveUserMappingRule.mockResolvedValue(undefined)

      enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

      const request = createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software' },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<unknown>(response)

      expect(status, JSON.stringify(body)).toBe(200)
      expect(mockBuildMappingResultFromCategory).toHaveBeenCalledWith(
        'expense_software',
        expect.objectContaining({ id: 'tx-1' }),
        true,
        'ideell_forening',
        undefined,
        undefined,
        vatRegistered,
        undefined,
      )
    },
  )

  // Who decided: createTransactionJournalEntry commits through the engine
  // with no method, so the verifikat records the actor in scope and the
  // method it implies (user_accept). The scope is the one withRouteContext
  // opens for the signed-in user.
  it('books inside the signed-in user\'s commit-actor scope', async () => {
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'GitHub', journal_entry_id: null }), error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    let seen: CommitActor | undefined
    mockCreateTransactionJournalEntry.mockImplementation(async () => {
      seen = getActor()
      return { id: 'je-1' }
    })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(response.status).toBe(200)
    expect(seen).toEqual({ type: 'user', userId: 'user-1' })
    expect(defaultCommitMethod(seen)).toBe('user_accept')
  })

  describe('a row dated in a filed momsperiod', () => {
    const FILED = {
      code: 'VAT_PERIOD_ALREADY_FILED',
      message_sv:
        'Bokföringen ändrar underlaget för en momsdeklaration som redan är inlämnad: 2026-Q3 (inlämnad 2026-11-11). Bokförs raden kan deklarationen behöva rättas.',
      message_en:
        'The booking changes the figures behind a VAT return already filed: 2026-Q3 (filed 2026-11-11). If the row is booked, the return may need correcting.',
      details: { entry_date: '2026-09-27', filed_periods: [] },
    }
    const post = (body: Record<string, unknown>) =>
      POST(createMockRequest('/api/transactions/tx-1/categorize', { method: 'POST', body }), createMockRouteParams({ id: 'tx-1' }))
    /** The reads of a plain booking of tx-1, as in the happy path below. */
    const queueBooking = () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'Loopia', journal_entry_id: null }), error: null })
      enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: [{ id: 'period-1' }], error: null })
      mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
      mockSaveUserMappingRule.mockResolvedValue(undefined)
      enqueue({ data: [{ id: 'tx-1' }], error: null })
    }

    it('asks before booking when the booking changes the underlag for the filed declaration, and books nothing', async () => {
      mockFiledVatWarning.mockResolvedValue(FILED)

      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: Array<{ code: string }> } } }>(
        await post({ is_business: true, category: 'expense_software' }),
      )

      expect(status).toBe(409)
      expect(body.error.code).toBe('TX_CATEGORIZE_VAT_PERIOD_FILED')
      expect(body.error.details.warnings).toEqual([FILED])
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
      expect(mockFiledVatWarning).toHaveBeenCalledWith(
        expect.anything(),
        'user-1',
        'company-1',
        'tx-1',
        expect.objectContaining({ is_business: true, category: 'expense_software' }),
        expect.objectContaining({ onBooked: 'update_flags' }),
      )
    })

    it('books once the person has confirmed, and records the booking as made past the warning', async () => {
      mockFiledVatWarning.mockResolvedValue(FILED)
      queueBooking()

      const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(
        await post({ is_business: true, category: 'expense_software', confirm_filed_vat_period: true }),
      )

      expect(status).toBe(200)
      expect(body.journal_entry_id).toBe('je-1')
      expect(mockAppendProcessingHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'VoucherWarningsAcknowledged',
          aggregateId: 'je-1',
          payload: expect.objectContaining({ door: 'dashboard_categorize', codes: ['VAT_PERIOD_ALREADY_FILED'] }),
        }),
      )
    })

    it('records nothing when the confirmed booking posts no verifikat', async () => {
      mockFiledVatWarning.mockResolvedValue(FILED)
      // A row a posted verifikat already books: its flags are updated, nothing is posted.
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: 'je-old' }), error: null })
      mockAssertBookable.mockResolvedValue({ ok: false, via: 'pointer', journalEntryId: 'je-old' })

      const { status, body } = await parseJsonResponse<{ journal_entry_created: boolean }>(
        await post({ is_business: true, category: 'expense_software', confirm_filed_vat_period: true }),
      )

      expect(status).toBe(200)
      expect(body.journal_entry_created).toBe(false)
      expect(mockAppendProcessingHistory).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'VoucherWarningsAcknowledged' }))
    })

    it('refuses one of a selection, to be asked about once with the rest', async () => {
      mockFiledVatWarning.mockResolvedValue(FILED)

      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await post({ is_business: true, category: 'expense_software', in_bulk: true }),
      )

      expect(status).toBe(409)
      expect(body.error.code).toBe('TX_CATEGORIZE_VAT_PERIOD_FILED')
      expect(mockFiledVatWarning).toHaveBeenCalledWith(
        expect.anything(), 'user-1', 'company-1', 'tx-1', expect.anything(),
        expect.objectContaining({ withoutReview: true }),
      )
    })

    it('books as before, with nothing recorded, when there is nothing to ask', async () => {
      queueBooking()

      const { status } = await parseJsonResponse(await post({ is_business: true, category: 'expense_software' }))

      expect(status).toBe(200)
      expect(mockAppendProcessingHistory).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'VoucherWarningsAcknowledged' }))
    })

    it('never asks about a private marking: it carries no moms', async () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })

      await post({ is_business: false })

      expect(mockFiledVatWarning).not.toHaveBeenCalled()
    })
  })

  // A row dated after today books a verifikat dated after today: asked as a
  // typed verifikat is (VOUCHER_NEEDS_CONFIRMATION, acknowledged_warnings).
  describe('a row dated after today', () => {
    const AHEAD = {
      code: 'VOUCHER_DATED_AHEAD',
      message_sv: 'Verifikationen är daterad 2027-01-20, efter dagens datum 2026-12-16. Stäm av datumet mot underlaget.',
      message_en: "The voucher is dated 2027-01-20, after today's date 2026-12-16. Check the date against the underlag.",
      details: { entry_date: '2027-01-20', today: '2026-12-16' },
    }
    const post = (body: Record<string, unknown>) =>
      POST(createMockRequest('/api/transactions/tx-1/categorize', { method: 'POST', body }), createMockRouteParams({ id: 'tx-1' }))
    const queueBooking = () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'Loopia', journal_entry_id: null }), error: null })
      enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: [{ id: 'period-1' }], error: null })
      mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
      mockSaveUserMappingRule.mockResolvedValue(undefined)
      enqueue({ data: [{ id: 'tx-1' }], error: null })
    }

    it('asks before booking with the warning, and books nothing', async () => {
      mockDatedAheadWarning.mockResolvedValue(AHEAD)

      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(
        await post({ is_business: true, category: 'expense_software' }),
      )

      expect(status).toBe(409)
      expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
      expect(body.error.details.warnings).toEqual([AHEAD])
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
      expect(mockDatedAheadWarning).toHaveBeenCalledWith(expect.anything(), 'company-1', 'tx-1', expect.anything())
    })

    it('books once the code is acknowledged, and records the booking as made past the warning', async () => {
      mockDatedAheadWarning.mockResolvedValue(AHEAD)
      queueBooking()

      const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(
        await post({ is_business: true, category: 'expense_software', acknowledged_warnings: ['VOUCHER_DATED_AHEAD'] }),
      )

      expect(status).toBe(200)
      expect(body.journal_entry_id).toBe('je-1')
      expect(mockCreateTransactionJournalEntry).toHaveBeenCalledTimes(1)
      expect(mockAppendProcessingHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'VoucherWarningsAcknowledged',
          aggregateId: 'je-1',
          payload: expect.objectContaining({ door: 'dashboard_categorize', codes: ['VOUCHER_DATED_AHEAD'] }),
        }),
      )
    })

    it('still asks when another code is acknowledged', async () => {
      mockDatedAheadWarning.mockResolvedValue(AHEAD)

      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await post({ is_business: true, category: 'expense_software', acknowledged_warnings: ['INPUT_VAT_ABOVE_RATE'] }),
      )

      expect(status).toBe(409)
      expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    })

    it('does not ask one of a selection (in_bulk): the page asks no question for many rows', async () => {
      mockDatedAheadWarning.mockResolvedValue(AHEAD)
      queueBooking()

      const { status } = await parseJsonResponse(await post({ is_business: true, category: 'expense_software', in_bulk: true }))

      expect(status).toBe(200)
      expect(mockDatedAheadWarning).not.toHaveBeenCalled()
      expect(mockPersonbilWarning).not.toHaveBeenCalled()
    })

    // Leasing or hire of a personbil booked with all its moms: the same
    // question in the same answer.
    const PERSONBIL = {
      code: 'PERSONBIL_VAT_ABOVE_HALF',
      message_sv: 'Verifikationen drar av mer än hälften av momsen på leasing eller hyra av personbil på 5615 (ingående moms 250,00 kr).',
      message_en: 'The voucher deducts more than half the VAT on leasing or hiring a passenger car on 5615 (input VAT 250.00 kr).',
      details: { accounts: ['5615'], input_vat: 250 },
    }
    const LEASING = { is_business: true, category: 'expense_vehicle', account_override: '5615', vat_treatment: 'standard_25' }

    it('asks about a personbil leased with all its moms, and books nothing', async () => {
      mockPersonbilWarning.mockResolvedValue(PERSONBIL)

      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(await post(LEASING))

      expect(status).toBe(409)
      expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
      expect(body.error.details.warnings).toEqual([PERSONBIL])
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
      expect(mockPersonbilWarning).toHaveBeenCalledWith(
        expect.anything(),
        'user-1',
        'company-1',
        'tx-1',
        expect.objectContaining(LEASING),
        expect.objectContaining({ onBooked: 'update_flags' }),
      )
    })

    it('names both warnings until both are confirmed, then books and records both', async () => {
      mockDatedAheadWarning.mockResolvedValue(AHEAD)
      mockPersonbilWarning.mockResolvedValue(PERSONBIL)

      const half = await parseJsonResponse<{ error: { details: { warnings: unknown[] } } }>(
        await post({ ...LEASING, acknowledged_warnings: ['VOUCHER_DATED_AHEAD'] }),
      )
      expect(half.status).toBe(409)
      expect(half.body.error.details.warnings).toEqual([AHEAD, PERSONBIL])
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()

      queueBooking()
      const both = await parseJsonResponse(
        await post({ is_business: true, category: 'expense_vehicle', acknowledged_warnings: ['VOUCHER_DATED_AHEAD', 'PERSONBIL_VAT_ABOVE_HALF'] }),
      )
      expect(both.status).toBe(200)
      expect(mockAppendProcessingHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'VoucherWarningsAcknowledged',
          payload: expect.objectContaining({ codes: ['VOUCHER_DATED_AHEAD', 'PERSONBIL_VAT_ABOVE_HALF'] }),
        }),
      )
    })

    it('never asks about the moms of a private marking', async () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })

      await post({ is_business: false })

      expect(mockPersonbilWarning).not.toHaveBeenCalled()
    })

    // The row's underlag is booked already from another copy of it.
    const BOOKED = {
      code: 'INVOICE_ALREADY_BOOKED',
      message_sv: 'Fakturanummer 1042 från Exempel AB är redan bokfört på verifikat A123. Är det en kopia ska den inte bokföras igen.',
      message_en: 'Invoice number 1042 from Exempel AB is already booked on voucher A123. If this is a copy, do not book it again.',
      details: { journal_entry_id: 'je-123', voucher: 'A123', matched_on: 'number' },
    }

    it('asks about an underlag booked already, naming the verifikat, and books past it once acknowledged', async () => {
      bookedInvoiceWarningsMock.mockResolvedValue([BOOKED])

      const asked = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(
        await post({ is_business: true, category: 'expense_software' }),
      )
      expect(asked.status).toBe(409)
      expect(asked.body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
      expect(asked.body.error.details.warnings).toEqual([BOOKED])
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
      expect(bookedInvoiceWarningsMock).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        expect.objectContaining({ transactionIds: ['tx-1'], lines: expect.any(Function), dismissedEntryId: null }),
        expect.anything(),
      )

      queueBooking()
      const booked = await parseJsonResponse(
        await post({ is_business: true, category: 'expense_software', acknowledged_warnings: ['INVOICE_ALREADY_BOOKED'] }),
      )
      expect(booked.status).toBe(200)
      expect(mockAppendProcessingHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'VoucherWarningsAcknowledged',
          payload: expect.objectContaining({ codes: ['INVOICE_ALREADY_BOOKED'] }),
        }),
      )
    })

    it('leaves that row of a selection unbooked, with the verifikat named as its reason', async () => {
      bookedInvoiceWarningsMock.mockResolvedValue([BOOKED])

      const { status, body } = await parseJsonResponse(await post({ is_business: true, category: 'expense_software', in_bulk: true }))

      expect(status).toBe(409)
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
      // The summary of a selection has no dialog for the warnings: they are the reason it gives.
      expect(getErrorMessage(body, { context: 'transaction', statusCode: status })).toBe(BOOKED.message_sv)
      expect(getErrorMessage(body, { context: 'transaction', statusCode: status, locale: 'en' })).toBe(BOOKED.message_en)
    })

    it('never asks it of a private marking: nothing is booked', async () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })

      await post({ is_business: false })

      expect(bookedInvoiceWarningsMock).not.toHaveBeenCalled()
    })
  })

  it('creates journal entry for business expense', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'GitHub',
      journal_entry_id: null,
    })

    // Fetch transaction
    enqueue({ data: tx, error: null })
    // Fetch company settings
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    // ensureFiscalPeriod: check existing
    enqueue({ data: [{ id: 'period-1' }], error: null })

    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)

    // Update transaction (CAS guard: returns matched row)
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const emitSpy = vi.spyOn(eventBus, 'emit')

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_created: boolean
      journal_entry_id: string
      category: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_created).toBe(true)
    expect(body.journal_entry_id).toBe('je-1')
    expect(body.category).toBe('expense_software')
    expect(mockSaveUserMappingRule).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'GitHub',
      '6200',
      '1930',
      false,
      undefined,
      undefined
    )
    expect(emitSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'transaction.categorized' })
    )
  })

  it('says so beside the booking when the duplicate check could not be made', async () => {
    mockDetectDup.mockRejectedValue(new Error('statement timeout'))
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'GitHub', journal_entry_id: null }), error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(await POST(request, createMockRouteParams({ id: 'tx-1' })))

    expect(status).toBe(200)
    expect(body).toMatchObject({
      journal_entry_id: 'je-1',
      warnings: [{ code: 'DUPLICATE_CHECK_FAILED', message: expect.stringContaining('redan var bokförd'), message_en: expect.any(String) }],
    })
  })

  it('records the decision with the suggestion it started from, the snapshot taken before booking', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'GitHub', journal_entry_id: null })
    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software', proposal_id: 'assistant:tx-1' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(response.status).toBe(200)
    const snapshotOrder = vi.mocked(snapshotSuggestions).mock.invocationCallOrder[0]
    expect(snapshotOrder).toBeLessThan(mockCreateTransactionJournalEntry.mock.invocationCallOrder[0])
    expect(vi.mocked(recordDecisions)).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1' }),
      [{
        transactionId: 'tx-1',
        actedOn: 'assistant:tx-1',
        final: expect.objectContaining({ journal_entry_id: 'je-1', account: '6200' }),
        // A 6200 booking has no open invoice to match, so the intercept is not recorded.
        checks: [
          { id: 'already_booked', result: 'pass', detail: null },
          { id: 'duplicate', result: 'pass', detail: null },
          { id: 'counter_legs', result: 'pass', detail: null },
          { id: 'chart', result: 'pass', detail: null },
          { id: 'period_lock', result: 'pass', detail: null },
        ],
      }],
      'user-1',
    )
  })

  it('records nothing when the verifikat could not be created', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'GitHub', journal_entry_id: null })
    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockRejectedValue(new Error('boom'))

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software', proposal_id: 'assistant:tx-1' },
    })
    await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(vi.mocked(recordDecisions)).not.toHaveBeenCalled()
  })

  // crm#1136: a refund (a category booked against its direction) is a mirrored
  // pair. Saved as a "Learned: <merchant>" rule it would propose every later
  // sale to the same counterparty with revenue on the debit side.
  it('books a refund to a customer without learning a mapping rule from it', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -125,
      merchant_name: 'Kund AB',
      journal_entry_id: null,
    })
    const refundMapping = {
      ...defaultMappingResult,
      debit_account: '3001',
      credit_account: '1930',
      vat_lines: [{ account_number: '2611', debit_amount: 25, credit_amount: 0, description: 'Återföring utgående moms 25%' }],
      direction_mismatch: true,
    }
    mockBuildMappingResultFromCategory.mockReturnValue(refundMapping)

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'income_services' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-1')
    // The verifikat is built from the mirrored pair as the mapping returned it.
    expect(mockCreateTransactionJournalEntry.mock.calls[0][4]).toMatchObject({
      debit_account: '3001',
      credit_account: '1930',
      direction_mismatch: true,
    })
    expect(mockSaveUserMappingRule).not.toHaveBeenCalled()
  })

  it('books a standardmall bank leg on the single enabled cash account when cash_account_id is NULL (#1722)', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'Banken',
      journal_entry_id: null,
      cash_account_id: null,
    })

    // Fetch transaction
    enqueue({ data: tx, error: null })
    // Fetch company settings
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    // resolveSettlementAccount currency fallback: the company's ONLY enabled
    // SEK cash account is a PlusGiro on 1920, so the template's hardcoded
    // 1930 leg must be rewritten to 1920 before posting.
    enqueue({ data: [{ ledger_account: '1920' }], error: null })
    // ensureFiscalPeriod: check existing
    enqueue({ data: [{ id: 'period-1' }], error: null })

    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)

    // Update transaction (CAS guard: returns matched row)
    enqueue({ data: [{ id: 'tx-1' }], error: null })
    enqueue({ data: [], error: null }) // inbox propagation: no matched items

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, template_id: 'bank_fees' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_created: boolean
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_created).toBe(true)
    // The posted mapping carries the real settlement account, not the
    // template's hardcoded 1930 (bank_fees is Dr 6570 / Cr 1930).
    const mappingArg = mockCreateTransactionJournalEntry.mock.calls[0][4] as {
      debit_account: string
      credit_account: string
    }
    expect(mappingArg.debit_account).toBe('6570')
    expect(mappingArg.credit_account).toBe('1920')
    // The fallback listing was narrowed to enabled accounts in the
    // transaction's currency.
    const eqArgs = findCalls('cash_accounts', 'eq')
    expect(eqArgs).toContainEqual(['enabled', true])
    expect(eqArgs).toContainEqual(['currency', 'SEK'])
  })

  it('books "Insättning skattekonto" on 2012 for an enskild firma that runs its skattekonto there (PH 175)', async () => {
    resolveSkattekontoMock.mockResolvedValueOnce('2012')
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -3000,
      merchant_name: 'Skatteverket',
      journal_entry_id: null,
      cash_account_id: null,
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [{ ledger_account: '1930' }], error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, template_id: 'financial_tax_account' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    expect(response.status).toBe(200)
    const mappingArg = mockCreateTransactionJournalEntry.mock.calls[0][4] as {
      debit_account: string
      credit_account: string
    }
    expect([mappingArg.debit_account, mappingArg.credit_account]).toEqual(['2012', '1930'])
    expect(resolveSkattekontoMock).toHaveBeenCalledTimes(1)
  })

  it('books a transaction dated before the first fiscal year without minting a period (pre-FY, issue #1825)', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      date: '2026-03-10',
      amount: 25000,
      merchant_name: null,
      journal_entry_id: null,
      description: 'Insättning aktiekapital',
    })

    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [], error: null }) // ensureFiscalPeriod: no covering open period
    enqueue({ data: [{ period_start: '2026-05-12' }], error: null }) // ensureFiscalPeriod: earliest period

    // A deposit books the bank in debet (the default fixture is an expense).
    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult, debit_account: '1930', credit_account: '2081', vat_lines: [],
    })
    // The clamp inside createTransactionJournalEntry (unit-tested in
    // lib/bookkeeping/__tests__/transaction-entries.test.ts) books into the
    // first open period; here it is mocked to the successful outcome.
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })

    enqueue({ data: [{ id: 'tx-1' }], error: null }) // guarded update matched

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'income_other' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_created: boolean
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_created).toBe(true)
    expect(body.journal_entry_id).toBe('je-1')
    // The pre-FY guard must not upsert a calendar-year (pre-registration) period.
    expect(findCalls('fiscal_periods', 'upsert')).toHaveLength(0)
  })
  it('refuses a booking that puts another account on the bank side before any draft (O17)', async () => {
    // A mall for a payment TO the skattekonto (D 1630 / K 1930) picked for a
    // refund FROM it: commit_journal_entry used to refuse the draft with a
    // bare BANK_BOOKING_SETTLEMENT_CHANGED, logged as an error.
    const tx = makeTransaction({ id: 'tx-1', amount: 900, merchant_name: null, journal_entry_id: null })
    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult, debit_account: '1630', credit_account: '1930', vat_lines: [],
    })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_other' },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('TRANSACTION_BOOK_BANK_LINE_DIRECTION')
    expect(body.error.message).toContain('konto 1930 ska stå i debet')
    expect(body.error.message).toContain('konto 1630')
    expect(body.error.details).toMatchObject({ settlement_account: '1930', required_side: 'debit', booked_account: '1630' })
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })
  it('atomically unignores an ignored transaction when categorizing it', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: null,
      journal_entry_id: null,
      is_ignored: true,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ ...tx, is_business: false, category: 'private', is_ignored: false, journal_entry_id: 'je-1' }], error: null })

    const categorizedHandler = vi.fn()
    eventBus.on('transaction.categorized', categorizedHandler)

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: false },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(response.status).toBe(200)
    expect(findCalls('transactions', 'update')).toContainEqual([
      expect.objectContaining({
        is_business: false,
        category: 'private',
        is_ignored: false,
        journal_entry_id: 'je-1',
      }),
    ])
    expect(categorizedHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        transaction: expect.objectContaining({ is_ignored: false }),
      }),
    )
  })

  it('passes body.dimensions onto the mapping result the engine books', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'GitHub',
      journal_entry_id: null,
    })
    // Fresh copy: the route mutates the mapping result in place, and the
    // shared defaultMappingResult object would leak dimensions across tests.
    mockBuildMappingResultFromCategory.mockReturnValue({ ...defaultMappingResult })

    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null }) // fiscal period check
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // tx update (CAS matched)

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: {
        is_business: true,
        category: 'expense_software',
        dimensions: { '1': 'KS1', '6': 'P001' },
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(mockCreateTransactionJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'tx-1' }),
      expect.objectContaining({ dimensions: { '1': 'KS1', '6': 'P001' } }),
      undefined,
      // The posting port pilot adds the business event context beside it.
      expect.objectContaining({ rubricVersion: undefined }),
    )
  })

  it('rejects a malformed dimensions bag with 400', async () => {
    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: {
        is_business: true,
        category: 'expense_software',
        // Key must be a SIE dim number: 'projekt' is not.
        dimensions: { projekt: 'P001' },
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(400)
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('flags an inbox underlag matched to the transaction as booked', async () => {
    // A document was attached to this transaction in the inbox
    // (matched_transaction_id) but not booked from there. Booking the
    // transaction here (no inbox_item_id in the body) must still stamp the
    // matched inbox item with the new journal entry and link its document.
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'GitHub',
      journal_entry_id: null,
      document_id: null, // ensure document_attachments is touched ONLY by the inbox propagation
    })

    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null }) // fiscal period check
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // tx update (CAS matched)
    // Underlag propagation (propagateUnderlagForBookedTransaction): the row's
    // own pin (none), then one matched item with a document.
    enqueue({ data: { document_id: null }, error: null })
    enqueue({ data: [{ id: 'inbox-1', document_id: 'doc-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-1')
    // The propagation looked up matched inbox items and linked the document.
    expect(mockSupabase.from).toHaveBeenCalledWith('invoice_inbox_items')
    expect(mockSupabase.from).toHaveBeenCalledWith('document_attachments')
  })

  it('does not touch the inbox when no underlag is matched to the transaction', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'GitHub',
      journal_entry_id: null,
      document_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // tx update
    enqueue({ data: [], error: null }) // inbox propagation: no matched items

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    // No matched underlag → no document/inbox writes from the propagation.
    expect(mockSupabase.from).not.toHaveBeenCalledWith('document_attachments')
  })

  describe('fails closed when the verifikat cannot be created (issue #1947)', () => {
    // Queue order up to the engine call: tx fetch, settings, settlement
    // accounts, ensureFiscalPeriod. Nothing after that: a refused verifikat
    // must not reach the transactions update.
    const enqueueUpToEngine = () => {
      const tx = makeTransaction({
        id: 'tx-1',
        amount: -500,
        merchant_name: 'Test',
        journal_entry_id: null,
      })
      enqueue({ data: tx, error: null })
      enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
      enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
      enqueue({ data: [{ id: 'period-1' }], error: null })
    }

    const categorize = async () => {
      const request = createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software' },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      return parseJsonResponse<{
        error: {
          code: string
          message: string
          message_en?: string
          details?: { cause?: string; reason?: string; fiscal_period_id?: string }
        }
      }>(response)
    }

    it('refuses the booking and leaves the row untouched when the period is locked', async () => {
      enqueueUpToEngine()
      mockCreateTransactionJournalEntry.mockRejectedValue(
        new BookkeepingDatabaseError('commit_entry', 'Cannot write to locked/closed fiscal period "2025"'),
      )

      const { status, body } = await categorize()

      expect(status).toBe(409)
      expect(body.error.code).toBe('TX_CATEGORIZE_JOURNAL_ENTRY_FAILED')
      expect(body.error.message).toBe(
        'Perioden är låst. Verifikationen kan inte skapas i en stängd eller låst period.',
      )
      // The sv/en pair is derived from the SAME underlying error, per the
      // errorResponseFromCode contract (provide both or neither): the English
      // side must not stay on the generic registry text while the Swedish
      // side names the period lock, and must never carry envelope-field prose.
      // The lock refusal is PERIOD_LOCKED, so both name the lock.
      expect(body.error.message_en).toBe('Period is locked or closed; entries cannot be added.')
      expect(body.error.message_en).not.toContain('details.cause')
      expect(body.error.details?.cause).toBe('PERIOD_LOCKED')
      // Nothing persisted: is_business/category stay NULL so the row keeps
      // matching the worklist predicate and stays in "Att bokföra".
      expect(findCalls('transactions', 'update')).toEqual([])
      expect(mockSaveUserMappingRule).not.toHaveBeenCalled()
      expect(mockReverseOrphanedJournalEntry).not.toHaveBeenCalled()
    })

    it('translates typed engine errors to Swedish in the refusal (issue #337)', async () => {
      enqueueUpToEngine()
      mockCreateTransactionJournalEntry.mockRejectedValue(new JournalEntryNotBalancedError(100, 80))

      const { status, body } = await categorize()

      expect(status).toBe(409)
      expect(body.error.code).toBe('TX_CATEGORIZE_JOURNAL_ENTRY_FAILED')
      expect(body.error.message).toContain('balanserar inte')
      expect(body.error.message).toMatch(/100/)
      expect(body.error.message).toMatch(/80/)
      expect(body.error.message).not.toContain('not balanced')
      expect(body.error.message).not.toContain('check constraint')
      expect(findCalls('transactions', 'update')).toEqual([])
    })

    it('answers lines that do not balance as a 400 that names both totals, before any draft', async () => {
      enqueueUpToEngine()
      // Thrown where the lines are built (buildTransactionEntryLines), so the
      // engine is never handed them.
      mockCreateTransactionJournalEntry.mockRejectedValue(
        new TransactionLinesNotBalancedError('tx-1', 800, 1200, true),
      )

      const { status, body } = await categorize()

      expect(status).toBe(400)
      expect(body.error.code).toBe('TX_LINES_NOT_BALANCED')
      expect(body.error.message).toContain('Den inlärda konteringen för motparten passar inte')
      expect(body.error.message).toContain('800,00 kr i debet')
      expect(body.error.message).toContain('1\u00a0200,00 kr i kredit')
      expect(body.error.message_en).toContain('do not balance')
      expect(body.error.details).toMatchObject({ total_debit: 800, total_credit: 1200, from_line_pattern: true })
      expect(findCalls('transactions', 'update')).toEqual([])
      expect(mockSaveUserMappingRule).not.toHaveBeenCalled()
    })

    it('maps untyped errors to the Swedish transaction fallback without leaking the raw text', async () => {
      enqueueUpToEngine()
      mockCreateTransactionJournalEntry.mockRejectedValue(new Error('boom'))

      const { status, body } = await categorize()

      expect(status).toBe(409)
      expect(body.error.code).toBe('TX_CATEGORIZE_JOURNAL_ENTRY_FAILED')
      expect(body.error.message).toBe('Kunde inte hantera transaktionen. Försök igen.')
      expect(body.error.message).not.toContain('boom')
      expect(findCalls('transactions', 'update')).toEqual([])
    })

    it('returns NO_OPEN_PERIOD_FOR_DATE when the engine finds no covering period (null entry)', async () => {
      enqueueUpToEngine()
      mockCreateTransactionJournalEntry.mockResolvedValue(null)
      mockCheckPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })

      const { status, body } = await categorize()

      expect(status).toBe(400)
      expect(body.error.code).toBe('NO_OPEN_PERIOD_FOR_DATE')
      expect(body.error.details?.reason).toBe('no_fiscal_period')
      // Refused before the CAS write: no update, no orphan, so no storno.
      expect(findCalls('transactions', 'update')).toEqual([])
      expect(mockSaveUserMappingRule).not.toHaveBeenCalled()
      expect(mockReverseOrphanedJournalEntry).not.toHaveBeenCalled()
    })

    it('returns PERIOD_LOCKED (reason period_is_closed) when the covering year is closed', async () => {
      // findFiscalPeriod filters is_closed = false, so a klarmarkerad year
      // also surfaces as the engine's null return. The route must not claim
      // the räkenskapsår does not exist when it exists and is closed.
      enqueueUpToEngine()
      mockCreateTransactionJournalEntry.mockResolvedValue(null)
      mockCheckPeriodLock.mockResolvedValue({
        locked: true,
        reason: 'period_is_closed',
        fiscal_period_id: 'fp-2024',
      })

      const { status, body } = await categorize()

      expect(status).toBe(400)
      expect(body.error.code).toBe('PERIOD_LOCKED')
      expect(body.error.details?.reason).toBe('period_is_closed')
      expect(body.error.details?.fiscal_period_id).toBe('fp-2024')
      expect(findCalls('transactions', 'update')).toEqual([])
      expect(mockSaveUserMappingRule).not.toHaveBeenCalled()
      expect(mockReverseOrphanedJournalEntry).not.toHaveBeenCalled()
    })

    it('returns TX_CATEGORIZE_PRIVATE_PERIOD_LOCKED (suggested_action ignore) for a private marking in a locked period (issue #1661)', async () => {
      // A private marking books eget uttag/insättning, so the lock applies,
      // but the row is usually no affärshändelse: the pre-check answers with
      // the ignore-steering code before the engine is asked to book anything.
      enqueueUpToEngine()
      mockCheckPeriodLock.mockResolvedValue({
        locked: true,
        reason: 'period_locked_at_set',
        fiscal_period_id: 'fp-2024',
      })

      const request = createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: false },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<{
        error: { code: string; message: string; details?: { reason?: string; suggested_action?: string } }
      }>(response)

      expect(status).toBe(400)
      expect(body.error.code).toBe('TX_CATEGORIZE_PRIVATE_PERIOD_LOCKED')
      expect(body.error.message).toContain('Ignorera')
      expect(body.error.details?.reason).toBe('period_locked_at_set')
      expect(body.error.details?.suggested_action).toBe('ignore')
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
      expect(findCalls('transactions', 'update')).toEqual([])
      expect(mockReverseOrphanedJournalEntry).not.toHaveBeenCalled()
    })
  })

  it('returns 500 when transaction update fails', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      journal_entry_id: null,
      merchant_name: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null })

    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })

    // Transaction update fails
    enqueue({ data: null, error: { message: 'Update failed' } })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(500)
    expect((body.error as unknown as { code: string }).code).toBe('INTERNAL_ERROR')
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-1',
      expect.any(String),
    )
  })

  describe('the bank-row link refused by a busy bank-account lock (CASH_ACCOUNT_OPERATION_BUSY)', () => {
    // Live 2026-10-29: a batch of five parallel bookings had the link refused
    // whenever another booking of the company was being numbered; each such
    // row answered 500 and its verifikat was stornoed (or, when the storno
    // hit the same lock, left posted beside a row booked again later).
    const realDelays = CASH_ACCOUNT_BUSY_RETRY.delaysMs
    beforeEach(() => {
      CASH_ACCOUNT_BUSY_RETRY.delaysMs = [0, 0, 0, 0]
    })
    afterEach(() => {
      CASH_ACCOUNT_BUSY_RETRY.delaysMs = realDelays
    })
    const busy = { code: 'PT409', message: 'CASH_ACCOUNT_OPERATION_BUSY', details: null, hint: null }
    const enqueueUpToLink = () => {
      enqueue({ data: makeTransaction({ id: 'tx-1', journal_entry_id: null, merchant_name: null }), error: null })
      enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
      enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
      enqueue({ data: [{ id: 'period-1' }], error: null })
      mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    }

    it('links the row on a retry and keeps the verifikat', async () => {
      enqueueUpToLink()
      enqueue({ data: null, error: busy }) // link refused: another booking is being numbered
      enqueue({ data: [makeTransaction({ id: 'tx-1', journal_entry_id: 'je-1' })], error: null }) // link retried

      const request = createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software' },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(response)

      expect(status, JSON.stringify(body)).toBe(200)
      expect(body.journal_entry_id).toBe('je-1')
      expect(findCalls('transactions', 'update')).toHaveLength(2)
      expect(mockReverseOrphanedJournalEntry).not.toHaveBeenCalled()
    })

    it('answers the retryable 409 in Swedish, not a 500, when the lock outlasts the retries, and stornos the verifikat', async () => {
      enqueueUpToLink()
      for (let i = 0; i < 5; i++) enqueue({ data: null, error: busy })

      const request = createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software' },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

      expect(status).toBe(409)
      expect(body.error.code).toBe('CASH_ACCOUNT_OPERATION_BUSY')
      expect(body.error.message).toMatch(/försök igen/)
      expect(findCalls('transactions', 'update')).toHaveLength(5)
      expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'je-1', expect.any(String))
    })
  })

  it('maps an ignored-row constraint to a typed conflict and stornos the posted orphan', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      journal_entry_id: null,
      merchant_name: null,
      is_ignored: true,
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({
      data: null,
      error: {
        code: '23514',
        message:
          'new row for relation "transactions" violates check constraint "transactions_is_ignored_no_journal_entry"',
      },
    })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: false },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_IGNORED_CONFLICT')
    expect(body.error.message).not.toContain('check constraint')
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-1',
      expect.any(String),
    )
  })

  it('returns 400 when mapping result has empty debit_account', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '',
    })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('TX_CATEGORIZE_INVALID_MAPPING')
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 409 TX_CATEGORIZE_SUGGEST_SI_MATCH when 2440 mapping matches an open supplier invoice', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -10000,
      merchant_name: 'Leverantör AB',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '2440',
    })

    // Prong B: supplier lookup
    enqueue({ data: [{ id: 'sup-1' }], error: null })
    // Open supplier invoices candidate query
    enqueue({
      data: [
        {
          id: 'si-1',
          supplier_invoice_number: 'INV-2026-0042',
          invoice_date: '2026-05-01',
          remaining_amount: 10000,
          currency: 'SEK',
          supplier: { name: 'Leverantör AB' },
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { candidates: unknown[] } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_SUGGEST_SI_MATCH')
    expect(body.error.details.candidates).toHaveLength(1)
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('proceeds with 2440 categorization when confirm_no_match=true', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -10000,
      merchant_name: 'Leverantör AB',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '2440',
    })

    // No supplier/invoice lookups happen because confirm_no_match=true skips the block
    // ensureFiscalPeriod
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    // Transaction update
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software', confirm_no_match: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_created: boolean
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_created).toBe(true)
    expect(body.journal_entry_id).toBe('je-1')
  })

  it('does not trigger SI suggestion when 2440 has no matching open supplier invoice', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -10000,
      merchant_name: 'Leverantör AB',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '2440',
    })

    // Supplier lookup returns a supplier
    enqueue({ data: [{ id: 'sup-1' }], error: null })
    // No open invoices in the amount window
    enqueue({ data: [], error: null })
    // ensureFiscalPeriod
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    // Transaction update
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_created: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_created).toBe(true)
  })

  // ── Suggestion-guard currency. `transactions.amount` is denominated in
  // `transactions.currency`; `remaining_amount` is denominated in the invoice's
  // currency. A plus-minus 2 % band around a EUR bank row applied to a kronor
  // `remaining_amount` column is off by the whole exchange rate.
  const eurExpenseTx = (over: Record<string, unknown> = {}) =>
    makeTransaction({
      id: 'tx-1',
      amount: -1000,
      currency: 'EUR',
      amount_sek: null,
      exchange_rate: 11.5,
      merchant_name: 'Leverantör AB',
      journal_entry_id: null,
      ...over,
    })

  const sekSupplierInvoice = (remaining: number) => ({
    id: 'si-1',
    supplier_invoice_number: 'INV-2026-0042',
    invoice_date: '2026-05-01',
    remaining_amount: remaining,
    total: remaining,
    currency: 'SEK',
    total_sek: remaining,
    exchange_rate: null,
    supplier: { name: 'Leverantör AB' },
  })

  it('EUR transaction: a 1 000 SEK supplier invoice is not suggested for a 1 000 EUR payment', async () => {
    enqueue({ data: eurExpenseTx(), error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '2440',
    })

    enqueue({ data: [{ id: 'sup-1' }], error: null })
    // First sweep returns the same-magnitude kronor invoice the old EUR band
    // selected; the shared-unit re-check must drop it.
    enqueue({ data: [sekSupplierInvoice(1000)], error: null })
    enqueue({ data: [], error: null })
    // ensureFiscalPeriod + transaction update
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_created: boolean
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_created).toBe(true)
  })

  it('EUR transaction with a rate: the 11 500 SEK supplier invoice IS suggested', async () => {
    enqueue({ data: eurExpenseTx(), error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '2440',
    })

    enqueue({ data: [{ id: 'sup-1' }], error: null })
    // EUR sweep finds nothing; the kronor sweep finds the invoice at the
    // converted magnitude.
    enqueue({ data: [], error: null })
    enqueue({ data: [sekSupplierInvoice(11500)], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ supplier_invoice_id: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_SUGGEST_SI_MATCH')
    expect(body.error.details.candidates.map((c) => c.supplier_invoice_id)).toEqual(['si-1'])
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('EUR transaction without a rate: kronor invoices are excluded, never compared raw', async () => {
    enqueue({ data: eurExpenseTx({ exchange_rate: null }), error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '2440',
    })

    enqueue({ data: [{ id: 'sup-1' }], error: null })
    // Only the EUR sweep is planned; the kronor invoice it returns here has no
    // shared unit with the bank row and must be dropped.
    enqueue({ data: [sekSupplierInvoice(1000)], error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
  })

  it('EUR transaction: a 1 000 EUR supplier invoice still matches in its own currency', async () => {
    enqueue({ data: eurExpenseTx(), error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '2440',
    })

    enqueue({ data: [{ id: 'sup-1' }], error: null })
    enqueue({
      data: [
        {
          ...sekSupplierInvoice(1000),
          currency: 'EUR',
          total_sek: 11500,
          exchange_rate: 11.5,
        },
      ],
      error: null,
    })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_SUGGEST_SI_MATCH')
  })

  it('EUR inbound transaction: a 1 000 SEK customer invoice is not suggested', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: 1000,
      currency: 'EUR',
      amount_sek: null,
      exchange_rate: 11.5,
      description: 'Inbetalning Acme AB',
      merchant_name: 'Acme AB',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '1930',
      credit_account: '1510',
    })

    // Customer lookups (merchant_name, description)
    enqueue({ data: [{ id: 'cust-1' }], error: null })
    enqueue({ data: [{ id: 'cust-1' }], error: null })
    // EUR sweep returns the same-magnitude kronor invoice; kronor sweep empty.
    enqueue({
      data: [
        {
          id: 'inv-1',
          invoice_number: '2026-0042',
          invoice_date: '2026-05-01',
          due_date: '2026-05-31',
          remaining_amount: 1000,
          total: 1000,
          currency: 'SEK',
          total_sek: 1000,
          exchange_rate: null,
          customer: { name: 'Acme AB' },
        },
      ],
      error: null,
    })
    enqueue({ data: [], error: null })
    // ensureFiscalPeriod + transaction update
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'income_services' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
  })

  it('EUR inbound transaction with a rate: the 11 500 SEK customer invoice IS suggested', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: 1000,
      currency: 'EUR',
      amount_sek: 11500,
      exchange_rate: null,
      description: 'Inbetalning Acme AB',
      merchant_name: 'Acme AB',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '1930',
      credit_account: '1510',
    })

    enqueue({ data: [{ id: 'cust-1' }], error: null })
    enqueue({ data: [{ id: 'cust-1' }], error: null })
    // EUR sweep empty; kronor sweep finds the invoice at the converted amount.
    enqueue({ data: [], error: null })
    enqueue({
      data: [
        {
          id: 'inv-1',
          invoice_number: '2026-0042',
          invoice_date: '2026-05-01',
          due_date: '2026-05-31',
          remaining_amount: 11500,
          total: 11500,
          currency: 'SEK',
          total_sek: 11500,
          exchange_rate: null,
          customer: { name: 'Acme AB' },
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'income_services' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ invoice_id: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_SUGGEST_CI_MATCH')
    expect(body.error.details.candidates.map((c) => c.invoice_id)).toEqual(['inv-1'])
  })

  it('returns 409 TX_CATEGORIZE_SUGGEST_CI_MATCH when 1930/1510 mapping matches an open customer invoice', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: 12500,
      description: 'Inbetalning Acme AB',
      merchant_name: 'Acme AB',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '1930',
      credit_account: '1510',
    })

    // Customer lookup pass 1 (merchant_name): one match
    enqueue({ data: [{ id: 'cust-1' }], error: null })
    // Customer lookup pass 2 (description)
    enqueue({ data: [{ id: 'cust-1' }], error: null })
    // Open invoices by customer
    enqueue({
      data: [
        {
          id: 'inv-1',
          invoice_number: '2026-0042',
          invoice_date: '2026-05-01',
          remaining_amount: 12500,
          total: 12500,
          currency: 'SEK',
          customer: { name: 'Acme AB' },
        },
      ],
      error: null,
    })
    // OCR pass: tx.reference is null so the route still runs the OCR query
    // with a no-op result. Provide an empty data set so the chain resolves.
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'income_services' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ invoice_id: string; match_reason: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_SUGGEST_CI_MATCH')
    expect(body.error.details.candidates).toHaveLength(1)
    expect(body.error.details.candidates[0].invoice_id).toBe('inv-1')
    expect(body.error.details.candidates[0].match_reason).toBe('name_amount_fuzzy')
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('suggests the invoice when the bank reference is the printed OCR, check digit and all', async () => {
    // The payer used the OCR from the invoice PDF: the invoice number's digits
    // plus a Luhn check digit. Neither merchant_name nor description names the
    // customer, so only the OCR pass can find it (issue #2555).
    const tx = makeTransaction({
      id: 'tx-1',
      amount: 12500,
      description: 'Bg inbetalning',
      merchant_name: null,
      reference: generateOcrReference('2026-0042'),
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '1930',
      credit_account: '1510',
    })

    // Customer lookup by description: no name match, so no customer sweep runs.
    enqueue({ data: [], error: null })
    // OCR pass (one sweep: the transaction is in kronor).
    enqueue({
      data: [
        {
          id: 'inv-1',
          invoice_number: '2026-0042',
          invoice_date: '2026-05-01',
          due_date: '2026-05-31',
          remaining_amount: 12500,
          total: 12500,
          currency: 'SEK',
          total_sek: 12500,
          exchange_rate: null,
          customer: { name: 'Acme AB' },
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'income_services' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ invoice_id: string; match_reason: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_SUGGEST_CI_MATCH')
    expect(body.error.details.candidates).toHaveLength(1)
    expect(body.error.details.candidates[0].invoice_id).toBe('inv-1')
    expect(body.error.details.candidates[0].match_reason).toBe('ocr_exact')
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('proceeds with 1930/1510 categorization when confirm_no_match=true (customer side)', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: 12500,
      description: 'Inbetalning Acme AB',
      merchant_name: 'Acme AB',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '1930',
      credit_account: '1510',
    })

    // No customer/invoice lookups: confirm_no_match=true skips the block.
    // ensureFiscalPeriod
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    // Transaction update
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'income_services', confirm_no_match: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-1')
  })

  it('warns (409) and books nothing when a booked sibling shares date+amount', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null })
    enqueue({ data: tx, error: null }) // fetch: guard runs right after, before any booking work

    mockDetectDup.mockResolvedValue({
      transaction_id: '660e8400-e29b-41d4-a716-446655440111',
      journal_entry_id: 'je-existing',
      voucher_label: 'A142',
      entry_date: '2025-01-15',
      description: 'redan bokförd',
      amount: -500,
    })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'income_services', confirm_no_match: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidate: { voucher_label: string } } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect(body.error.details.candidate.voucher_label).toBe('A142')
    // The duplicate guard fires before any verifikat is created.
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    // Blocking a duplicate is not a dismissal: nothing is logged.
    expect(mockAppendProcessingHistory).not.toHaveBeenCalled()
  })

  it('persists a behandlingshistorik event when force=true dismisses a duplicate', async () => {
    const SIBLING_UUID = '660e8400-e29b-41d4-a716-446655440111'
    const tx = makeTransaction({ id: 'tx-1', amount: -500, merchant_name: 'GitHub', journal_entry_id: null })

    enqueue({ data: tx, error: null }) // fetch
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod existing check
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // tx update (CAS matched)

    mockDetectDup.mockResolvedValue({
      transaction_id: SIBLING_UUID,
      journal_entry_id: 'je-existing',
      voucher_label: 'A142',
      entry_date: '2025-01-15',
      description: null,
      amount: -500,
    })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: {
        is_business: true,
        category: 'expense_software',
        force: true,
        expected_duplicate_transaction_id: SIBLING_UUID,
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_created: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_created).toBe(true)
    // The dismissal is recorded to behandlingshistorik (BFNAR 2013:2 kap 8).
    expect(mockAppendProcessingHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'BankTransactionDuplicateDismissed',
        aggregateType: 'BankTransaction',
        aggregateId: 'tx-1',
        actor: { type: 'user', id: 'user-1' },
        payload: expect.objectContaining({ dismissed_transaction_id: SIBLING_UUID }),
      }),
    )
  })

  it('does not ask again about the verifikat the person went past in the duplicate question', async () => {
    const VOUCHER = '770e8400-e29b-41d4-a716-446655440222'
    const SIBLING_UUID = '660e8400-e29b-41d4-a716-446655440111'
    const answers = [
      { answer: { force: true, expected_duplicate_journal_entry_id: VOUCHER }, dismissed: VOUCHER },
      { answer: { expected_duplicate_journal_entry_id: VOUCHER }, dismissed: null },
      // Answered by the bank row, so nothing has checked the verifikat named beside it.
      { answer: { force: true, expected_duplicate_transaction_id: SIBLING_UUID, expected_duplicate_journal_entry_id: VOUCHER }, dismissed: null },
      { answer: { force: true, expected_duplicate_transaction_id: SIBLING_UUID }, dismissed: null },
    ]
    for (const { answer, dismissed } of answers) {
      enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
      const request = createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software', ...answer },
      })
      await POST(request, createMockRouteParams({ id: 'tx-1' }))
      expect(bookedInvoiceWarningsMock).toHaveBeenLastCalledWith(
        expect.anything(), 'company-1', expect.objectContaining({ dismissedEntryId: dismissed }), expect.anything(),
      )
    }
  })

  it('categorizes as private when is_business is false', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      journal_entry_id: null,
      merchant_name: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null })

    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })

    // Update transaction (CAS guard: returns matched row)
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: false },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      category: string
    }>(response)

    expect(status).toBe(200)
    expect(body.category).toBe('private')
    // Should NOT save mapping rule for private transactions
    expect(mockSaveUserMappingRule).not.toHaveBeenCalled()
  })

  it('returns 400 ACCOUNTS_NOT_IN_CHART when the mapped debit account is not active in the chart', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'GitHub',
      journal_entry_id: null,
    })

    // Fetch transaction
    enqueue({ data: tx, error: null })
    // Fetch company settings
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    // Mapping built from category, but the debit account is missing/inactive
    // in this company's kontoplan. findMissingActiveAccounts is mocked at the
    // module level; flag the debit account here to simulate the same outcome
    // the engine would otherwise hit at AccountsNotInChartError.
    mockFindMissingActiveAccounts.mockResolvedValueOnce(['6200'])

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; account_numbers: string[]; message: string }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
    expect(body.error.account_numbers).toEqual(['6200'])
    expect(body.error.message).toMatch(/Följande konton behöver aktiveras/)
    // Engine must NOT be called once validation flagged a missing account.
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    // No save of mapping rule either: the categorization didn't go through.
    expect(mockSaveUserMappingRule).not.toHaveBeenCalled()
  })

  it('returns 400 ACCOUNTS_NOT_IN_CHART listing every missing/inactive account', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -1000,
      merchant_name: 'Acme',
      journal_entry_id: null,
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    // Multiple accounts missing: covers the common "imported a template with
    // accounts that this kontoplan never enabled" case.
    mockFindMissingActiveAccounts.mockResolvedValueOnce(['5410', '2641'])

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_office' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; account_numbers: string[]; message: string }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
    // AccountsNotInChartError sorts + dedupes its input.
    expect(body.error.account_numbers).toEqual(['2641', '5410'])
    expect(body.error.message).toContain('2641')
    expect(body.error.message).toContain('5410')
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 ACCOUNTS_NOT_IN_CHART when the engine throws AccountsNotInChartError (defense in depth)', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'GitHub',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    // ensureFiscalPeriod existing-period check
    enqueue({ data: [{ id: 'period-1' }], error: null })

    // Pre-validation says everything is fine: simulates a race where an
    // account got deactivated between our chart_of_accounts read and the
    // engine's resolveAccountIds read. The engine throws and the route must
    // surface a structured 400 rather than the partial-success path that
    // would have marked the row bokförd with no verifikation.
    const { AccountsNotInChartError } = await import('@/lib/bookkeeping/errors')
    mockCreateTransactionJournalEntry.mockRejectedValue(
      new AccountsNotInChartError(['6200']),
    )

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; account_numbers: string[] }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
    expect(body.error.account_numbers).toEqual(['6200'])
    // Transaction update must NOT have run: if it had, the test would have
    // had to enqueue a response for it. The absence of an enqueue here plus
    // the 400 status is the assertion that the route did not fall through.
  })

  // The transactions page surfaces TX_CATEGORIZE_INVALID_ACCOUNT with an
  // inline "Aktivera och bokför" toast and reads details.accountNumber to
  // call POST /accounts/activate. This test pins the error shape that flow
  // depends on: if the field name changes the recovery UI silently breaks.
  it('returns 400 TX_CATEGORIZE_INVALID_ACCOUNT with details.accountNumber when account_override is not in the chart', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -869.25,
      merchant_name: 'Paddle',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    // chart_of_accounts lookup for '5420': not in the company's chart.
    // Using a plain expense account (Programvaror) avoids the implication
    // that 4535 (Inköp av varor från annat EU-land, reverse-charge) would
    // be a valid override on a domestic transaction without its paired
    // moms legs (2614/2645): see the Swedish compliance review note.
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_software', account_override: '5420' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { accountNumber?: string } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('TX_CATEGORIZE_INVALID_ACCOUNT')
    expect(body.error.details.accountNumber).toBe('5420')
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  // ----------------------------------------------------------------
  // Orphaned counter-account guard (issue #1643 problem 4)
  // ----------------------------------------------------------------

  it('returns 400 TX_CATEGORIZE_ORPHANED_COUNTER_ACCOUNT when a learned template credits a ledger held by a revoked connection', async () => {
    // The issue's exact shape: +217,04 interest on the live 1940 account, and
    // a template learned while the detector paired with the orphan row
    // proposes 1940 debit / 1931 credit (revenue onto a junk asset account).
    const tx = makeTransaction({
      id: 'tx-1',
      amount: 217.04,
      merchant_name: 'SEB',
      journal_entry_id: null,
      cash_account_id: 'ca-live',
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    // categorization_templates: the learned counterparty template
    enqueue({
      data: {
        id: '11111111-1111-4111-8111-111111111111',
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
        source: 'auto_learned',
        is_active: true,
      },
      error: null,
    })
    // resolveSettlementAccount: the row's own cash account is the live 1940
    enqueue({ data: { ledger_account: '1940', currency: 'SEK' }, error: null })
    // Guard: cash_accounts scan + bank_connections status lookup
    enqueue({
      data: [
        { id: 'ca-live', ledger_account: '1940', bank_connection_id: 'conn-new', iban: 'SE455', enabled: true },
        { id: 'ca-orphan', ledger_account: '1931', bank_connection_id: 'conn-old', iban: 'SE455', enabled: true },
      ],
      error: null,
    })
    enqueue({
      data: [
        { id: 'conn-new', status: 'active' },
        { id: 'conn-old', status: 'revoked' },
      ],
      error: null,
    })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, counterparty_template_id: '11111111-1111-4111-8111-111111111111' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { accountNumber?: string } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('TX_CATEGORIZE_ORPHANED_COUNTER_ACCOUNT')
    expect(body.error.details.accountNumber).toBe('1931')
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('rewrites a learned template whose stale BANK leg is a twin of the settlement row instead of refusing (#1643)', async () => {
    // Template learned as 5010 / 1931 while the account sat on 1931; the
    // transaction now settles on the live 1940 row of the same IBAN. The
    // counter (5010) is fine, only the bank side is stale.
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -1200,
      merchant_name: 'Hyresvärden',
      journal_entry_id: null,
      cash_account_id: 'ca-live',
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({
      data: {
        id: '11111111-1111-4111-8111-111111111111',
        company_id: 'company-1',
        counterparty_name: 'Hyresvärden',
        counterparty_aliases: [],
        debit_account: '5010',
        credit_account: '1931',
        vat_treatment: null,
        vat_account: null,
        category: null,
        line_pattern: null,
        occurrence_count: 3,
        confidence: 0.9,
        source: 'auto_learned',
        is_active: true,
      },
      error: null,
    })
    enqueue({ data: { ledger_account: '1940', currency: 'SEK' }, error: null }) // resolveSettlementAccount
    // No topology lookup: applySettlementAccount already put the stale 1931
    // bank leg on 1940, so guardCounterLegs sees no foreign 19xx leg (crm#1046).
    // ensureFiscalPeriod: existing period
    enqueue({ data: [{ id: 'period-1' }], error: null })
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    // Update transaction (CAS guard)
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, counterparty_template_id: '11111111-1111-4111-8111-111111111111' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<unknown>(response)

    expect(status, JSON.stringify(body)).toBe(200)
    expect(mockCreateTransactionJournalEntry).toHaveBeenCalledTimes(1)
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as {
      debit_account: string
      credit_account: string
    }
    expect(mapping.debit_account).toBe('5010')
    expect(mapping.credit_account).toBe('1940')
  })

  // crm#1046: a user with several currency accounts learned a card-fee
  // template on the GBP ledger (6570 / 1934). Replayed on the EUR ledger it
  // must credit 1932: commit_journal_entry refuses a verifikat that does not
  // move the transaction's own ledger on the bank side.
  const cardFeeLearnedOnGbp = (overrides: Record<string, unknown> = {}) => ({
    id: '11111111-1111-4111-8111-111111111111',
    company_id: 'company-1',
    counterparty_name: 'wise card fee',
    counterparty_aliases: [],
    debit_account: '6570',
    credit_account: '1934',
    vat_treatment: null,
    vat_account: null,
    category: 'expense_bank_fees',
    line_pattern: null,
    occurrence_count: 6,
    confidence: 0.9,
    source: 'user_approved',
    is_active: true,
    ...overrides,
  })

  it('books a learned template on the transaction\'s own currency account, not the one it was learned on (crm#1046)', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -0.5,
      currency: 'EUR',
      amount_sek: -5.48,
      exchange_rate: 10.96,
      merchant_name: 'Wise',
      journal_entry_id: null,
      cash_account_id: 'ca-eur',
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: cardFeeLearnedOnGbp(), error: null }) // categorization_templates
    enqueue({ data: { ledger_account: '1932', currency: 'EUR' }, error: null }) // resolveSettlementAccount
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, counterparty_template_id: '11111111-1111-4111-8111-111111111111' },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<unknown>(response)

    expect(status, JSON.stringify(body)).toBe(200)
    expect(mockCreateTransactionJournalEntry).toHaveBeenCalledTimes(1)
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as {
      debit_account: string
      credit_account: string
    }
    expect(mapping.debit_account).toBe('6570')
    expect(mapping.credit_account).toBe('1932')
  })

  it('keeps the counter leg of a learned transfer between two own accounts (crm#1046)', async () => {
    // Learned on the EUR ledger: money moved from 1932 to the GBP ledger 1934.
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -200,
      currency: 'EUR',
      amount_sek: -2192,
      exchange_rate: 10.96,
      merchant_name: 'Wise',
      journal_entry_id: null,
      cash_account_id: 'ca-eur',
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'enskild_firma', fiscal_year_start_month: 1 }, error: null })
    enqueue({
      data: cardFeeLearnedOnGbp({ counterparty_name: 'wise transfer', debit_account: '1934', credit_account: '1932', category: null }),
      error: null,
    })
    enqueue({ data: { ledger_account: '1932', currency: 'EUR' }, error: null }) // resolveSettlementAccount
    // guardCounterLegs: 1934 is a live account of its own (another IBAN, another currency)
    enqueue({
      data: [
        { id: 'ca-eur', ledger_account: '1932', bank_connection_id: 'conn-1', iban: 'BE001', enabled: true, currency: 'EUR' },
        { id: 'ca-gbp', ledger_account: '1934', bank_connection_id: 'conn-1', iban: 'GB002', enabled: true, currency: 'GBP' },
      ],
      error: null,
    })
    enqueue({ data: [{ id: 'conn-1', status: 'active' }], error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, counterparty_template_id: '11111111-1111-4111-8111-111111111111' },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<unknown>(response)

    expect(status, JSON.stringify(body)).toBe(200)
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as {
      debit_account: string
      credit_account: string
    }
    expect(mapping.debit_account).toBe('1934')
    expect(mapping.credit_account).toBe('1932')
  })

  // Learned dimension bags (D5): a learned code whose value was archived since
  // is dropped when the template is applied, instead of rejecting the booking.
  // An explicit pick is the user's decision and passes through untouched.
  const learnedTemplate = (overrides: Record<string, unknown> = {}) => ({
    id: '11111111-1111-4111-8111-111111111111',
    company_id: 'company-1',
    counterparty_name: 'Telia',
    counterparty_aliases: [],
    debit_account: '6200',
    credit_account: '1930',
    vat_treatment: null,
    vat_account: null,
    category: null,
    line_pattern: null,
    occurrence_count: 3,
    confidence: 0.9,
    source: 'user_approved',
    is_active: true,
    ...overrides,
  })

  it('drops a learned dimension code the registry has archived and books the active ones', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -1250, merchant_name: 'Telia', journal_entry_id: null })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: learnedTemplate({ default_dimensions: { '1': 'KS01', '6': 'P001' } }), error: null })
    // Registry check of the learned bag: dimensions enabled, P001 archived.
    enqueue({ data: { dimensions_enabled: true }, error: null })
    enqueue({ data: [{ id: 'dim-1', sie_dim_no: 1 }, { id: 'dim-6', sie_dim_no: 6 }], error: null })
    enqueue({
      data: [
        { dimension_id: 'dim-1', code: 'KS01', is_active: true },
        { dimension_id: 'dim-6', code: 'P001', is_active: false },
      ],
      error: null,
    })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, counterparty_template_id: '11111111-1111-4111-8111-111111111111' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<unknown>(response)

    expect(status, JSON.stringify(body)).toBe(200)
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as { dimensions?: Record<string, string> }
    expect(mapping.dimensions).toEqual({ '1': 'KS01' })
  })

  it('never filters an explicit pick: an archived code in body.dimensions reaches the engine, which rejects it', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -1250, merchant_name: 'Telia', journal_entry_id: null })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: learnedTemplate(), error: null }) // no learned bag: no registry read
    enqueue({ data: [], error: null }) // resolveSettlementAccount
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: {
        is_business: true,
        counterparty_template_id: '11111111-1111-4111-8111-111111111111',
        dimensions: { '6': 'P001' },
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as { dimensions?: Record<string, string> }
    expect(mapping.dimensions).toEqual({ '6': 'P001' })
  })

  it('returns 404 for a counterparty template that is not an active template of the company', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -1250, merchant_name: 'Telia', journal_entry_id: null })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: null, error: null }) // categorization_templates: not found

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, counterparty_template_id: '11111111-1111-4111-8111-111111111111' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('still books a transfer whose 19xx counter is a live cash account', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      merchant_name: 'Sparkonto',
      journal_entry_id: null,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    // account_override chart lookup: 1940 exists and is active
    enqueue({ data: { account_number: '1940', account_class: 1, is_active: true }, error: null })
    // Guard: 1940 is held by an ACTIVE connection, so it is a genuine transfer target
    enqueue({
      data: [{ id: 'ca-live', ledger_account: '1940', bank_connection_id: 'conn-live', iban: 'SE455', enabled: true }],
      error: null,
    })
    enqueue({ data: [{ id: 'conn-live', status: 'active' }], error: null })
    // ensureFiscalPeriod: existing period
    enqueue({ data: [{ id: 'period-1' }], error: null })

    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)

    // Update transaction (CAS guard)
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/categorize', {
      method: 'POST',
      body: { is_business: true, category: 'expense_other', account_override: '1940' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-1')
    expect(mockCreateTransactionJournalEntry).toHaveBeenCalledTimes(1)
  })

  // #2919: the category path now adds the 45xx/4598 basis pair for a
  // reverse-charge purchase. An account_override onto a basis account (the
  // cost line reports ruta 22 itself) must drop it, or ruta 22 doubles. The
  // route settles it on the final account with the company's momskoder
  // (crm#1096), read once the mapping carries a pair.
  it.each([
    ['4531', null, ['2645', '2614']],
    ['6540', null, ['2645', '2614', '4535', '4598']],
    ['6541', 'reverse_charge_non_eu_services', ['2645', '2614']],
  ] as const)('reconciles the reverse-charge basis pair with override %s (treatment %s)', async (account, treatment, expected) => {
    const tx = makeTransaction({ id: 'tx-1', amount: -250, merchant_name: 'Google Play', journal_entry_id: null })
    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '5420',
      credit_account: '1930',
      vat_lines: [
        { account_number: '2645', debit_amount: 62.5, credit_amount: 0, description: '' },
        { account_number: '2614', debit_amount: 0, credit_amount: 62.5, description: '' },
        { account_number: '4535', debit_amount: 250, credit_amount: 0, description: '' },
        { account_number: '4598', debit_amount: 0, credit_amount: 250, description: '' },
      ],
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [], error: null }) // the seller-VAT check: no inbox item matched to the row
    enqueue({ data: { account_number: account, account_class: Number(account[0]), is_active: true }, error: null })
    // reconcileRcBasisWithChart: the company's momskoder on class 4-6 accounts
    enqueue({ data: treatment ? [{ account_number: account, default_vat_treatment: treatment }] : [], error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software', vat_treatment: 'reverse_charge', account_override: account },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<unknown>(response)
    expect(status, JSON.stringify(body)).toBe(200)
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as {
      debit_account: string
      vat_lines: Array<{ account_number: string }>
    }
    expect(mapping.debit_account).toBe(account)
    expect(mapping.vat_lines.map((l) => l.account_number)).toEqual(expected)
  })

  // The utlägg's rule (reverseChargeAccountConflict): an account that
  // declares another box itself takes no reverse charge, or the basis pair
  // beside it would declare the purchase a second time (ruta 50 and ruta 21).
  it.each([
    ['4545', null],
    ['6550', 'import_goods'],
  ] as const)('400 TX_CATEGORIZE_REVERSE_CHARGE_ACCOUNT on override %s (momskod %s), nothing posted', async (account, treatment) => {
    const tx = makeTransaction({ id: 'tx-1', amount: -250, merchant_name: 'Google Play', journal_entry_id: null })
    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '5420',
      credit_account: '1930',
      vat_lines: [
        { account_number: '2645', debit_amount: 62.5, credit_amount: 0, description: '' },
        { account_number: '2614', debit_amount: 0, credit_amount: 62.5, description: '' },
        { account_number: '4535', debit_amount: 250, credit_amount: 0, description: '' },
        { account_number: '4598', debit_amount: 0, credit_amount: 250, description: '' },
      ],
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [], error: null }) // the seller-VAT check: no inbox item matched to the row
    enqueue({ data: { account_number: account, account_class: Number(account[0]), is_active: true }, error: null })
    enqueue({ data: treatment ? [{ account_number: account, default_vat_treatment: treatment, default_vat_rate: 0.25 }] : [], error: null })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software', vat_treatment: 'reverse_charge', account_override: account },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: Record<string, unknown> } }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('TX_CATEGORIZE_REVERSE_CHARGE_ACCOUNT')
    expect(body.error.message).toContain(`Konto ${account} är beskattningsunderlaget vid import (ruta 50)`)
    expect(body.error.message).toContain('utan omvänd betalningsskyldighet')
    expect(body.error.details).toMatchObject({ reason: 'other_box', account_number: account, account_box: 'ruta50' })
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  // The review names the box an account with its own ruta 20-24 reports and
  // offers no other, so the box the body still carries is not compared: the
  // account's box is booked, as the review said.
  it('books an own-box account in its own box whatever box the review body carries', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -250, merchant_name: 'Vercel', journal_entry_id: null })
    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '5420',
      credit_account: '1930',
      vat_lines: [
        { account_number: '2645', debit_amount: 62.5, credit_amount: 0, description: '' },
        { account_number: '2614', debit_amount: 0, credit_amount: 62.5, description: '' },
        { account_number: '4535', debit_amount: 250, credit_amount: 0, description: '' },
        { account_number: '4598', debit_amount: 0, credit_amount: 250, description: '' },
      ],
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [], error: null }) // the seller-VAT check: no inbox item matched to the row
    enqueue({ data: { account_number: '4531', account_class: 4, is_active: true }, error: null })
    enqueue({ data: [], error: null }) // the company's momskoder: none
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software', vat_treatment: 'reverse_charge', reverse_charge_kind: 'eu_services', account_override: '4531' },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<unknown>(response)
    expect(status, JSON.stringify(body)).toBe(200)
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as { vat_lines: Array<{ account_number: string }> }
    expect(mapping.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])
  })

  // Bokför valda: the person chooses the box for a whole selection and no
  // review shows an account's own box, so the box chosen is compared with it
  // as a named one is. The same request for one row books the account's box.
  it.each([
    [true, 400],
    [false, 200],
  ] as const)('a box chosen for a selection (in_bulk %s) that the account contradicts answers %s', async (inBulk, expected) => {
    const tx = makeTransaction({ id: 'tx-1', amount: -250, merchant_name: 'Vercel', journal_entry_id: null })
    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '5420',
      credit_account: '1930',
      vat_lines: [
        { account_number: '2645', debit_amount: 62.5, credit_amount: 0, description: '' },
        { account_number: '2614', debit_amount: 0, credit_amount: 62.5, description: '' },
        { account_number: '4531', debit_amount: 250, credit_amount: 0, description: '' },
        { account_number: '4598', debit_amount: 0, credit_amount: 250, description: '' },
      ],
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [], error: null }) // the seller-VAT check: no inbox item matched to the row
    // The company's momskoder: 5420 reports ruta 21 itself.
    enqueue({ data: [{ account_number: '5420', default_vat_treatment: 'reverse_charge_eu_services', default_vat_rate: 0.25 }], error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: {
          is_business: true, category: 'expense_software', vat_treatment: 'reverse_charge', reverse_charge_kind: 'non_eu_services',
          ...(inBulk ? { in_bulk: true } : {}),
        },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error?: { code: string; message: string; details: Record<string, unknown> } }>(response)
    expect(status, JSON.stringify(body)).toBe(expected)
    if (inBulk) {
      expect(body.error?.code).toBe('TX_CATEGORIZE_REVERSE_CHARGE_ACCOUNT')
      expect(body.error?.message).toContain('Konto 5420 redovisar själv ruta 21, men den valda rutan är 22')
      expect(body.error?.details).toMatchObject({ reason: 'other_kind', account_box: 'ruta21', requested_box: 'ruta22' })
      expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
    } else {
      const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as { vat_lines: Array<{ account_number: string }> }
      expect(mapping.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])
    }
  })

  it('posts no basis pair when the category account itself has a reverse-charge momskod (crm#1096)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -250, merchant_name: 'Google Play', journal_entry_id: null })
    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '5420',
      credit_account: '1930',
      vat_lines: [
        { account_number: '2645', debit_amount: 62.5, credit_amount: 0, description: '' },
        { account_number: '2614', debit_amount: 0, credit_amount: 62.5, description: '' },
        { account_number: '4535', debit_amount: 250, credit_amount: 0, description: '' },
        { account_number: '4598', debit_amount: 0, credit_amount: 250, description: '' },
      ],
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [], error: null }) // the seller-VAT check: no inbox item matched to the row
    // reconcileRcBasisWithChart: 5420 reports ruta 21 itself
    enqueue({ data: [{ account_number: '5420', default_vat_treatment: 'reverse_charge_eu_services' }], error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software', vat_treatment: 'reverse_charge' },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<unknown>(response)
    expect(status, JSON.stringify(body)).toBe(200)
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as { vat_lines: Array<{ account_number: string }> }
    expect(mapping.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])
    expect(findCalls('chart_of_accounts', 'not')).toEqual([['default_vat_treatment', 'is', null]])
  })

  // crm#1028: the proposal names the basis box of a reverse charge (a service
  // from outside the EU is ruta 22), and the route hands it to the mapping
  // instead of letting every such purchase book as an EU service.
  it('hands the reverse-charge kind of the body to the category mapping', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -250, merchant_name: 'Vercel', journal_entry_id: null })
    mockBuildMappingResultFromCategory.mockReturnValue({
      ...defaultMappingResult,
      debit_account: '5420',
      credit_account: '1930',
      vat_lines: [
        { account_number: '2645', debit_amount: 62.5, credit_amount: 0, description: '' },
        { account_number: '2614', debit_amount: 0, credit_amount: 62.5, description: '' },
        { account_number: '4531', debit_amount: 250, credit_amount: 0, description: '' },
        { account_number: '4598', debit_amount: 0, credit_amount: 250, description: '' },
      ],
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [], error: null }) // the seller-VAT check: no inbox item matched to the row
    enqueue({ data: [], error: null }) // reconcileRcBasisWithChart: no momskoder
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software', vat_treatment: 'reverse_charge', reverse_charge_kind: 'non_eu_services' },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<unknown>(response)
    expect(status, JSON.stringify(body)).toBe(200)
    expect(mockBuildMappingResultFromCategory.mock.calls[0][4]).toBe('reverse_charge')
    expect(mockBuildMappingResultFromCategory.mock.calls[0][7]).toBe('non_eu_services')
    const mapping = mockCreateTransactionJournalEntry.mock.calls[0][4] as { vat_lines: Array<{ account_number: string }> }
    expect(mapping.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614', '4531', '4598'])
  })

  // accounted#35: the review books the box the person picked, on the account
  // they set, in the body categorizeBodyFor sends.
  it.each(['eu_goods', 'eu_services', 'non_eu_services'] as const)('hands the review\'s box %s to the category mapping on an overridden account', async (kind) => {
    const tx = makeTransaction({ id: 'tx-1', amount: -250, merchant_name: 'Vercel', journal_entry_id: null })
    mockBuildMappingResultFromCategory.mockReturnValue({ ...defaultMappingResult, debit_account: '5420', credit_account: '1930', vat_lines: [] })

    enqueue({ data: tx, error: null })
    enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [], error: null }) // the seller-VAT check: no inbox item matched to the row
    enqueue({ data: { account_number: '6540', account_class: 6, is_active: true }, error: null })
    enqueue({ data: [{ id: 'period-1' }], error: null }) // ensureFiscalPeriod
    mockCreateTransactionJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSaveUserMappingRule.mockResolvedValue(undefined)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // CAS update

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software', account_override: '6540', vat_treatment: 'reverse_charge', reverse_charge_kind: kind },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<unknown>(response)
    expect(status, JSON.stringify(body)).toBe(200)
    expect(mockBuildMappingResultFromCategory.mock.calls[0][4]).toBe('reverse_charge')
    expect(mockBuildMappingResultFromCategory.mock.calls[0][7]).toBe(kind)
    expect((mockCreateTransactionJournalEntry.mock.calls[0][4] as { debit_account: string }).debit_account).toBe('6540')
  })

  it('rejects a reverse-charge kind on a treatment that is not reverse charge with 400', async () => {
    const response = await POST(
      createMockRequest('/api/transactions/tx-1/categorize', {
        method: 'POST',
        body: { is_business: true, category: 'expense_software', vat_treatment: 'standard_25', reverse_charge_kind: 'non_eu_services' },
      }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    expect((await parseJsonResponse(response)).status).toBe(400)
    expect(mockBuildMappingResultFromCategory).not.toHaveBeenCalled()
  })
})
