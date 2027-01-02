/**
 * Unit tests for commitCreateVoucher and commitCorrectEntry executors.
 * The executors aren't exported individually, so we drive them through the
 * public `commitPendingOperation` dispatcher.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Whether the underlag is booked already (lib/operations/booked-invoice-warning.ts,
// tested there): here only that the door asks and obeys.
const bookedInvoiceWarningsMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []))
vi.mock('@/lib/operations/booked-invoice-warning', () => ({
  bookedInvoiceWarnings: (...args: unknown[]) => bookedInvoiceWarningsMock(...args),
}))
// The pair guard (lib/operations/inbox-pair-guard.ts, tested there): here only that the door asks and obeys.
const refuseWhenPairBookedMock = vi.hoisted(() => vi.fn())
// The booking-time voucher warnings have their own tests
// (lib/bookkeeping/__tests__/voucher-*.test.ts); here they pass, so the
// queued mock answers stay in step.
const mockVoucherGuard = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bookkeeping/voucher-warnings-guard', () => ({
  runVoucherWarningsGuard: (...args: unknown[]) => mockVoucherGuard(...args),
  recordVoucherWarningsAcknowledged: vi.fn(),
}))

vi.mock('@/lib/operations/inbox-pair-guard', () => ({
  refuseWhenPairBooked: (...args: unknown[]) => refuseWhenPairBookedMock(...args),
}))

// The bank matcher a posted typed verifikat is handed to
// (lib/reconciliation/voucher-bank-link.ts, tested there): here only that
// the door asks, and when it must not.
const mockBankLink = vi.hoisted(() => vi.fn())
const mockCorrectedBankLink = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ linked: 0, suggested: 0 })))
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToVoucher: (...args: unknown[]) => mockBankLink(...args),
  linkOpenBankRowsToCorrectedVoucher: (...args: unknown[]) => mockCorrectedBankLink(...args),
}))

// Where a correction lands and its VAT advice (lib/vat/moved-correction-vat.ts,
// tested there): here it answers "on the original's date" unless a test says
// otherwise, so the queued mock answers stay in step.
const mockCorrectionLanding = vi.hoisted(() => vi.fn())
vi.mock('@/lib/vat/moved-correction-vat', () => ({
  correctionLanding: (...args: unknown[]) => mockCorrectionLanding(...args),
}))

import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase, makeJournalEntry } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/bookkeeping/engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/engine')>(
    '@/lib/bookkeeping/engine'
  )
  return {
    ...actual,
    createJournalEntry: vi.fn(),
    findFiscalPeriod: vi.fn(),
    reverseEntry: vi.fn(),
  }
})

vi.mock('@/lib/core/bookkeeping/storno-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/core/bookkeeping/storno-service')>(
    '@/lib/core/bookkeeping/storno-service'
  )
  return {
    ...actual,
    correctEntry: vi.fn(),
  }
})

vi.mock('@/lib/core/documents/document-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/core/documents/document-service')>(
    '@/lib/core/documents/document-service'
  )
  return {
    ...actual,
    linkToJournalEntry: vi.fn(),
  }
})

// The receipt that follows an inbox invoice (lib/operations/inbox-companion.ts, tested there).
const followPairedReceipt = vi.fn()
vi.mock('@/lib/operations/inbox-companion', () => ({
  followPairedReceipt: (...args: unknown[]) => followPairedReceipt(...args),
}))

// The receipts series reads its setting and the underlag itself
// (lib/bookkeeping/receipt-voucher-series, tested there); blank by default.
const mockResolveReceiptSeries = vi.fn()
vi.mock('@/lib/bookkeeping/receipt-voucher-series', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/receipt-voucher-series')>()),
  resolveReceiptVoucherSeries: (...args: unknown[]) => mockResolveReceiptSeries(...args),
}))

// The omföring's own check (prior-result-omforing.ts, tested there): here only
// that the door asks for a proposal marked as one, and obeys.
const priorResultRefusalMock = vi.hoisted(() => vi.fn())
vi.mock('../prior-result-omforing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../prior-result-omforing')>()),
  priorResultOmforingRefusal: (...args: unknown[]) => priorResultRefusalMock(...args),
}))

import { commitPendingOperation } from '../commit'
import { getActor, type CommitActor } from '@/lib/bookkeeping/actor-context'
import { createJournalEntry, findFiscalPeriod, reverseEntry } from '@/lib/bookkeeping/engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { BookkeepingDatabaseError, K3TransitionCorrectionOwnFlowError, TargetPeriodClosedError } from '@/lib/bookkeeping/errors'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'

function makePendingOp(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'create_voucher',
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'high',
    created_at: '2026-05-12T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-05-12T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

beforeEach(() => {
  mockResolveReceiptSeries.mockReset()
  mockResolveReceiptSeries.mockResolvedValue(undefined)
  mockVoucherGuard.mockReset()
  mockVoucherGuard.mockResolvedValue({ ok: true, acknowledged: [] })
  mockCorrectionLanding.mockReset()
  mockCorrectionLanding.mockResolvedValue({
    target: { date: '2025-11-15', fiscal_period_id: 'fp-1', moved: false },
    vatWarning: null,
  })
  vi.clearAllMocks()
  eventBus.clear()
})

// ─── create_voucher ─────────────────────────────────────────────────

describe('commitPendingOperation: create_voucher', () => {
  it('happy path: posts a balanced entry with the provided fiscal_period_id', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-100', voucher_number: 42, voucher_series: 'A' })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Capitalize Cursor subscription to 1010',
        fiscal_period_id: 'fp-1',
        lines: [
          { account_number: '1010', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      journal_entry_id: 'je-100',
      voucher_number: 42,
      voucher_series: 'A',
      fiscal_period_id: 'fp-1',
    })
    expect(createJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        fiscal_period_id: 'fp-1',
        entry_date: '2026-05-12',
        description: 'Capitalize Cursor subscription to 1010',
        source_type: 'manual',
      }),
      // Default commit_method when opts.commitMethod is not passed.
      // Must be one of the values allowed by the DB CHECK constraint
      // (migration 20260420120001_journal_entry_commit_metadata.sql).
      'user_accept',
      // The posting port's ledger adapter passes the rubricVersion position.
      undefined,
    )
    // findFiscalPeriod must NOT be called when fiscal_period_id is supplied:
    // it's the caller's explicit choice.
    expect(findFiscalPeriod).not.toHaveBeenCalled()
    // The posted verifikat meets the open bank row it books (crm#1958).
    expect(mockBankLink).toHaveBeenCalledTimes(1)
    const [, linkCompany, linkUser, linkedVoucher] = mockBankLink.mock.calls[0]
    expect([linkCompany, linkUser]).toEqual(['company-1', 'user-1'])
    expect(linkedVoucher).toMatchObject({ journalEntryId: 'je-100', entryDate: '2026-05-12' })
    expect((linkedVoucher as { lines: Array<{ account_number: string }> }).lines.map((l) => l.account_number)).toEqual(['1010', '1930'])
    // Nothing was linked (the matcher is mocked silent): the result says nothing about bank rows.
    expect(result.data).not.toHaveProperty('bank_rows_linked')
    expect(result.data).not.toHaveProperty('bank_rows_suggested')
  })

  it('tells the caller when the posted verifikat was linked to its open bank row (crm#1958)', async () => {
    // An agent that reads this does not link the same row once more with
    // gnubok_reconcile_match, which would answer ALREADY_LINKED.
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-101', voucher_number: 43, voucher_series: 'A' })
    )
    mockBankLink.mockResolvedValueOnce({ linked: 1, suggested: 0 })

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-09-01',
        description: 'Bank till kortskuld',
        fiscal_period_id: 'fp-1',
        lines: [
          { account_number: '1930', debit_amount: 0, credit_amount: 61.25 },
          { account_number: '2890', debit_amount: 61.25, credit_amount: 0 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ journal_entry_id: 'je-101', bank_rows_linked: 1 })
    expect(result.data).not.toHaveProperty('bank_rows_suggested')
  })

  it('runs the executor inside the opts.actor attribution scope (migration 20260619120000)', async () => {
    // The real commitEntry reads getActor() and forwards it to the commit RPC.
    // Here we assert the dispatcher establishes the scope around the executor:
    // the engine mock captures what attribution it would have seen.
    let seenActor: CommitActor | undefined
    vi.mocked(createJournalEntry).mockImplementationOnce(async () => {
      seenActor = getActor()
      return makeJournalEntry({ id: 'je-101', voucher_number: 43, voucher_series: 'A' })
    })

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Attribution scope test',
        fiscal_period_id: 'fp-1',
        lines: [
          { account_number: '1010', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, {
      actor: { type: 'api_key', label: 'Claude Desktop' },
    })

    expect(result.status).toBe('committed')
    // The approver rides along: the audit log names them for the executor's
    // service-role writes.
    expect(seenActor).toEqual({ type: 'api_key', label: 'Claude Desktop', userId: 'user-1' })
  })

  it('leaves attribution unset when opts.actor is omitted (pre-attribution behaviour)', async () => {
    let seenActor: CommitActor | undefined = { type: 'system' } // sentinel, must be overwritten
    vi.mocked(createJournalEntry).mockImplementationOnce(async () => {
      seenActor = getActor()
      return makeJournalEntry({ id: 'je-102', voucher_number: 44, voucher_series: 'A' })
    })

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: null })

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'No actor scope',
        fiscal_period_id: 'fp-1',
        lines: [
          { account_number: '1010', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)
    expect(seenActor).toBeUndefined()
  })

  it('resolves fiscal_period from entry_date when omitted', async () => {
    vi.mocked(findFiscalPeriod).mockResolvedValueOnce('fp-resolved')
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-101', voucher_number: 7 })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'no fiscal_period_id',
        lines: [
          { account_number: '5410', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ fiscal_period_id: 'fp-resolved' })
    expect(findFiscalPeriod).toHaveBeenCalledWith(expect.anything(), 'company-1', '2026-05-12')
  })

  it('opens the year after the latest one on approval, and books in it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-16T10:00:00Z') })
    vi.mocked(findFiscalPeriod).mockResolvedValueOnce(null).mockResolvedValueOnce('fp-2027')
    vi.mocked(createJournalEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-2027', voucher_number: 1 }))
    const year2026 = { id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' }
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'op-1' } }, // CAS claim
      { data: [year2026] }, // the latest recorded year
      { data: { role: 'member' } }, // the approver keeps the books
      { data: null }, // no lock date
      { data: null }, // no year on the date, locked or not
      { data: [] }, // no open year on the date
      { data: [year2026] }, // every recorded year
      { data: [] }, // nothing in the way
      { data: { id: 'fp-2027' } }, // the insert
      { data: [] }, // no later year to relink
      { data: null }, // dispatcher's commit update
    ])

    const op = makePendingOp({
      params: {
        entry_date: '2027-01-04',
        description: 'Hyra januari',
        lines: [
          { account_number: '5010', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, { actor: { type: 'user' } })
    vi.useRealTimers()

    expect(result.data).toMatchObject({ fiscal_period_id: 'fp-2027' })
    expect(findCalls('fiscal_periods', 'insert')).toEqual([
      [expect.objectContaining({ user_id: 'user-1', period_start: '2027-01-01', period_end: '2027-12-31', previous_period_id: 'fp-2026' })],
    ])
  })

  it('returns 400 in Swedish when no fiscal period covers the date', async () => {
    vi.mocked(findFiscalPeriod).mockResolvedValueOnce(null)

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2027-12-31',
        description: 'far-future date',
        lines: [
          { account_number: '5410', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toMatch(/^Inget öppet räkenskapsår täcker datumet 2027-12-31\. Skapa räkenskapsåret under Inställningar .* förlänga det där/)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when required fields are missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        // missing description and lines
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('hardcodes source_type to manual even if params.source_type is tampered', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-tamper', voucher_number: 8 })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'attempt to spoof source_type',
        fiscal_period_id: 'fp-1',
        // Direct DB insert or future stager could put anything here.
        source_type: 'bank_transaction',
        lines: [
          { account_number: '1010', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    // Critical assertion: source_type is ALWAYS 'manual', never the
    // caller-supplied value. Bypassing this lets a tampered operation
    // misrepresent the audit trail as a bank-feed or invoice entry.
    expect(createJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ source_type: 'manual' }),
      'user_accept',
      undefined,
    )
    expect(createJournalEntry).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ source_type: 'bank_transaction' }),
      expect.anything()
    )
  })

  // ── opening-balance (IB) flow ──────────────────────────────────────
  // gnubok_create_voucher accepts a typed boolean is_opening_balance. The
  // executor derives source_type='opening_balance' (so bank reconciliation
  // excludes the IB from period movement) ONLY after re-validating the entry:
  // every line must be a balance-sheet account (class 1/2) AND entry_date must
  // equal the fiscal period's period_start. It never trusts a raw source_type.

  it('opening_balance: derives source_type=opening_balance for a valid IB (class 1/2 lines, dated on period_start)', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-ib', voucher_number: 1, voucher_series: 'A' })
    )

    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { period_start: '2026-01-01', name: '2026' }, error: null }) // fiscal_periods lookup
    // existing-IB check: no pointer on the year, no posted IB entry in it
    enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null }, error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null }) // no account the year opens on is left out
    enqueue({ data: null, error: null }) // the year's pointer to the new IB
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-01-01',
        description: 'Ingående balanser (migrering)',
        fiscal_period_id: 'fp-1',
        is_opening_balance: true,
        lines: [
          { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
          { account_number: '2081', debit_amount: 0, credit_amount: 5000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(createJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ source_type: 'opening_balance' }),
      'user_accept',
      undefined,
    )
    // The year points at its IB, as after every other IB writer, so
    // gnubok_correct_opening_balances can replace it (it reads the pointer).
    expect(findCalls('fiscal_periods', 'update')).toContainEqual([
      { opening_balance_entry_id: 'je-ib', opening_balances_set: true },
    ])
    // An IB's bank line is a balance, never a bank movement: no row to meet.
    expect(mockBankLink).not.toHaveBeenCalled()
  })

  // Agent feedback seqs 892914, 897234, 897844: a second IB voucher in a year
  // that already has one was posted, and every report then read the second as
  // a movement of the same balances.
  it('opening_balance: refuses with 409 when the year already points at an IB, without posting', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { period_start: '2026-01-01', name: '2026' }, error: null }) // fiscal_periods lookup
    enqueue({
      data: {
        opening_balances_set: true,
        opening_balance_entry_id: 'je-ib-1',
        opening_balance_entry: { voucher_series: 'A', voucher_number: 1 },
      },
      error: null,
    })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-01-01',
        description: 'Second IB',
        fiscal_period_id: 'fp-1',
        is_opening_balance: true,
        lines: [
          { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
          { account_number: '2081', debit_amount: 0, credit_amount: 5000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // 409 is a state refusal: the dispatcher auto-rejects the op.
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toMatch(/redan en ingående balans \(verifikation A-1\)/)
    expect(result.error).toMatch(/gnubok_correct_opening_balances/)
    expect(result.error).toMatch(/gnubok_reverse_journal_entry/)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('opening_balance: refuses with 409 when a posted IB voucher exists without the year pointer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { period_start: '2026-01-01', name: '2026' }, error: null }) // fiscal_periods lookup
    enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null }, error: null })
    enqueue({ data: [{ id: 'je-ib-orphan', voucher_series: 'B', voucher_number: 3 }], error: null })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-01-01',
        description: 'Manual reversal of an imported IB, booked as IB',
        fiscal_period_id: 'fp-1',
        is_opening_balance: true,
        lines: [
          { account_number: '2081', debit_amount: 5000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 5000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // 409 is a state refusal: the dispatcher auto-rejects the op.
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toMatch(/verifikation B-3/)
    // Without the pointer the correct-IB operation cannot replace it, so the
    // message only offers the storno path.
    expect(result.error).not.toMatch(/gnubok_correct_opening_balances/)
    expect(result.error).toMatch(/gnubok_reverse_journal_entry/)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  // #5524: an event on the first day booked as the IB put every account it did
  // not name at zero, because the year opens on its IB's lines alone.
  const partialIb = () =>
    makePendingOp({
      params: {
        entry_date: '2026-01-01',
        description: 'Aktieägartillskott',
        fiscal_period_id: 'fp-1',
        is_opening_balance: true,
        lines: [
          { account_number: '1930', debit_amount: 40000, credit_amount: 0 },
          { account_number: '2093', debit_amount: 0, credit_amount: 40000 },
        ],
      },
    })
  const yearWithoutIb = (leftOut: { data: unknown; error: unknown }) => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    mock.enqueue({ data: { period_start: '2026-01-01', name: '2026' }, error: null }) // fiscal_periods lookup
    mock.enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null }, error: null })
    mock.enqueue({ data: [], error: null })
    mock.enqueue(leftOut as never)
    mock.enqueue({ data: null, error: null }) // dispatcher's reject update
    return mock
  }

  it('opening_balance: refuses with 409 when the year opens on accounts the voucher does not name (#5524)', async () => {
    const { supabase } = yearWithoutIb({
      data: [{ account_number: '2440', balance: -100 }, { account_number: '1510', balance: 250 }],
      error: null,
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', partialIb())

    expect(supabase.rpc).toHaveBeenCalledWith('opening_balance_accounts_left_out', {
      p_company_id: 'company-1',
      p_period_start: '2026-01-01',
      p_accounts: ['1930', '2093'],
    })
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('OB_LEAVES_ACCOUNTS_OUT')
    expect(result.error).toMatch(/inte har med: 1510, 2440\./)
    expect(result.error).toMatch(/utan is_opening_balance/)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('opening_balance: posts nothing and stays pending when what the year opens on cannot be read', async () => {
    const { supabase } = yearWithoutIb({ data: null, error: { message: 'connection reset' } })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', partialIb())

    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('opening_balance: posts nothing and stays pending when the existing-IB check cannot run', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { period_start: '2026-01-01', name: '2026' }, error: null }) // fiscal_periods lookup
    enqueue({ data: null, error: { message: 'connection reset' } })
    enqueue({ data: null, error: null }) // dispatcher: back to pending

    const op = makePendingOp({
      params: {
        entry_date: '2026-01-01',
        description: 'IB',
        fiscal_period_id: 'fp-1',
        is_opening_balance: true,
        lines: [
          { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
          { account_number: '2081', debit_amount: 0, credit_amount: 5000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({ http_status: 503, code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('opening_balance: rejects with 400 when any line is a P&L account (class 3-8)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-01-01',
        description: 'IB with a revenue account smuggled in',
        fiscal_period_id: 'fp-1',
        is_opening_balance: true,
        lines: [
          { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 5000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toMatch(/balanskonton|3001/i)
    // No period lookup and no engine call once a P&L account is detected.
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('opening_balance: rejects with 400 when entry_date is not the fiscal period start', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { period_start: '2026-01-01', name: '2026' }, error: null }) // fiscal_periods lookup
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-03-15',
        description: 'IB dated mid-year',
        fiscal_period_id: 'fp-1',
        is_opening_balance: true,
        lines: [
          { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
          { account_number: '2081', debit_amount: 0, credit_amount: 5000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toMatch(/första dag|2026-01-01/i)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('opening_balance absent: source_type stays manual (no period lookup, unchanged behaviour)', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-manual', voucher_number: 50 })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-03-15',
        description: 'ordinary manual voucher, mid-year, on class-1 accounts',
        fiscal_period_id: 'fp-1',
        // is_opening_balance omitted: must NOT trigger the IB path or its
        // extra fiscal_periods lookup, even though the lines are class 1/2.
        lines: [
          { account_number: '1930', debit_amount: 250, credit_amount: 0 },
          { account_number: '1910', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(createJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ source_type: 'manual' }),
      'user_accept',
      undefined,
    )
  })

  it('passes bulk_accept commit_method when invoked from the bulk-commit path', async () => {
    // The bulk-commit route passes opts.commitMethod = 'bulk_accept' so the
    // resulting journal_entry rows are tagged correctly per BFNAR 2013:2
    // behandlingshistorik. Without this assertion, a regression that drops
    // opts on the way to the engine would silently book everything as
    // 'user_accept'.
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-bulk', voucher_number: 9 })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'bulk-approved voucher',
        fiscal_period_id: 'fp-1',
        lines: [
          { account_number: '1010', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, {
      commitMethod: 'bulk_accept',
    })

    expect(result.status).toBe('committed')
    expect(createJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.anything(),
      'bulk_accept',
      undefined,
    )
  })

  it('returns 400 with Swedish error when params are unbalanced (tamper defense)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'tampered: debit ≠ credit',
        fiscal_period_id: 'fp-1',
        // The MCP tool validates balance before staging, but a hand-inserted
        // pending_operations row could bypass that. The executor's own
        // validateBalance() gate catches it before reaching the engine.
        lines: [
          { account_number: '1010', debit_amount: 1000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 800 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toMatch(/balanserar inte/i)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  // ── inbox-direct booking flow ──────────────────────────────────────
  // gnubok_create_voucher accepts an optional inbox_item_id. On commit, the
  // executor must stamp invoice_inbox_items.created_journal_entry_id (the
  // signal that drops the row out of "needs action") and attach the OCR
  // document to the new JE. Status is left untouched: the status CHECK only
  // allows received|error, so the link column alone marks the row processed.
  const STANDS_PARAMS = {
  entry_date: '2026-05-12',
  description: 'kvitto',
  fiscal_period_id: 'fp-1',
  inbox_item_id: 'inbox-1',
  document_id: 'doc-1',
  lines: [
    { account_number: '5410', debit_amount: 250, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 250 },
  ],
}
const UNBOOKED_ITEM = { created_journal_entry_id: null, created_supplier_invoice_id: null }

  it('inbox-direct: posts the entry, links the inbox row, and attaches the document', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-inbox', voucher_number: 17, voucher_series: 'A' })
    )
    vi.mocked(linkToJournalEntry).mockResolvedValueOnce({
      id: 'doc-1',
      journal_entry_id: 'je-inbox',
    } as never)

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: UNBOOKED_ITEM, error: null }) // inbox item read before posting
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // inbox claim: 1 row claimed
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Kvitto Clas Ohlson: adapter',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      journal_entry_id: 'je-inbox',
      inbox_item_id: 'inbox-1',
      inbox_linked: true,
    })
    expect(linkToJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'doc-1',
      'je-inbox',
      // Booked from the document inside an approval of a staged operation.
      expect.objectContaining({ link_basis: 'agent_proposed_user_approved' }),
    )
    // The receipt the invoice came with follows it onto the voucher.
    expect(followPairedReceipt).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), 'inbox-1')
  })

  it('inbox-direct: a receipt takes the receipts series when the agent named none', async () => {
    mockResolveReceiptSeries.mockResolvedValue('K')
    vi.mocked(createJournalEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-inbox', voucher_number: 3, voucher_series: 'K' }))
    vi.mocked(linkToJournalEntry).mockResolvedValueOnce({ id: 'doc-1', journal_entry_id: 'je-inbox' } as never)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: UNBOOKED_ITEM, error: null }) // inbox item read before posting
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // inbox claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Kvitto',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(mockResolveReceiptSeries).toHaveBeenCalledWith(expect.anything(), 'company-1', { inboxItemIds: ['inbox-1'] })
    expect(vi.mocked(createJournalEntry).mock.calls[0][3]).toEqual(
      expect.objectContaining({ source_type: 'manual', voucher_series: 'K' }),
    )
  })

  it("inbox-direct: the agent's own voucher_series wins over the receipts series", async () => {
    mockResolveReceiptSeries.mockResolvedValue('K')
    vi.mocked(createJournalEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-inbox', voucher_number: 3, voucher_series: 'D' }))
    vi.mocked(linkToJournalEntry).mockResolvedValueOnce({ id: 'doc-1', journal_entry_id: 'je-inbox' } as never)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: UNBOOKED_ITEM, error: null })
    enqueue({ data: [{ id: 'inbox-1' }], error: null })
    enqueue({ data: null, error: null })

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Kvitto',
        fiscal_period_id: 'fp-1',
        voucher_series: 'D',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(mockResolveReceiptSeries).not.toHaveBeenCalled()
    expect(vi.mocked(createJournalEntry).mock.calls[0][3]).toEqual(expect.objectContaining({ voucher_series: 'D' }))
  })

  it('inbox-direct: refuses an item whose other half is booked already, naming that verifikat, before posting', async () => {
    refuseWhenPairBookedMock.mockResolvedValueOnce({
      ok: false,
      code: 'INBOX_ITEM_PAIR_ALREADY_BOOKED',
      details: { inbox_item_id: 'inbox-1', sibling_item_id: 'item-receipt', sibling_kind: 'receipt', journal_entry_id: 'je-66', voucher: 'A66', supplier_invoice_id: null },
      messageSv: 'Kvittot från samma köp är redan bokfört på verifikat A66. Lägg till det här underlaget där i stället, så bokförs köpet inte två gånger.',
      messageEn: 'The receipt from the same purchase is booked already on voucher A66. Add this document there instead, so the purchase is not booked twice.',
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: UNBOOKED_ITEM, error: null }) // inbox item read before posting
    enqueue({ data: null, error: null }) // dispatcher's failure update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Anthropic',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)
    expect(result.status).not.toBe('committed')
    expect(JSON.stringify(result)).toContain('INBOX_ITEM_PAIR_ALREADY_BOOKED')
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('inbox-direct: a pair guard that cannot read the books keeps the proposal pending, posting nothing', async () => {
    refuseWhenPairBookedMock.mockRejectedValueOnce(new Error('statement timeout'))
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: UNBOOKED_ITEM, error: null }) // inbox item read before posting
    enqueue({ data: null, error: null }) // back to pending

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Anthropic',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)
    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR' })
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(JSON.stringify(calls)).toContain('"status":"pending"')
  })

  it('inbox-direct: asks the guard again about a receipt from a seller abroad booked without reverse charge', async () => {
    mockVoucherGuard.mockResolvedValueOnce({ ok: false, code: 'VOUCHER_NEEDS_CONFIRMATION', details: { warnings: [] } })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { ...UNBOOKED_ITEM, extracted_data: { supplier: { vatNumber: 'DE123456789', address: 'Hauptstr. 1, 10117 Berlin' } } },
      error: null,
    }) // inbox item read before posting
    enqueue({ data: [], error: null }) // chart_of_accounts: the company's own momskoder
    enqueue({ data: null, error: null }) // dispatcher's failure update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Programvara',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5420', debit_amount: 1000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
        ],
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    const options = mockVoucherGuard.mock.calls[0][4] as { extra?: Array<{ code: string }> }
    expect(options.extra?.map((w) => w.code)).toEqual(['FOREIGN_SELLER_REVERSE_CHARGE'])
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('inbox-direct: asks the guard about an invoice booked already since it was staged', async () => {
    const BOOKED = { code: 'INVOICE_ALREADY_BOOKED', message_sv: 'sv', message_en: 'en', details: { journal_entry_id: 'je-123', voucher: 'A123' } }
    bookedInvoiceWarningsMock.mockResolvedValueOnce([BOOKED])
    mockVoucherGuard.mockResolvedValueOnce({ ok: false, code: 'VOUCHER_NEEDS_CONFIRMATION', details: { warnings: [BOOKED] } })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: UNBOOKED_ITEM, error: null }) // inbox item read before posting
    enqueue({ data: null, error: null }) // dispatcher's failure update

    const lines = [
      { account_number: '5410', debit_amount: 250, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 250 },
    ]
    const op = makePendingOp({
      params: { entry_date: '2026-05-12', description: 'Exempel AB', fiscal_period_id: 'fp-1', inbox_item_id: 'inbox-1', document_id: 'doc-1', lines },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    expect(bookedInvoiceWarningsMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ inboxItemId: 'inbox-1', lines: [expect.objectContaining(lines[0]), expect.objectContaining(lines[1])] }),
      expect.anything(),
    )
    expect((mockVoucherGuard.mock.calls[0][4] as { extra?: unknown[] }).extra).toEqual([BOOKED])
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('inbox-direct without document_id: links the inbox row but does not attempt document attach', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-no-doc', voucher_number: 18 })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: UNBOOKED_ITEM, error: null }) // inbox item read before posting
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // inbox claim: 1 row claimed
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'inbox without scanned doc',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: null,
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ inbox_linked: true, inbox_item_id: 'inbox-1' })
    expect(linkToJournalEntry).not.toHaveBeenCalled()
  })

  it('inbox-direct: document attach failure does NOT roll back the posted entry', async () => {
    // The verifikat is already posted and immutable: failing the doc link
    // must not cascade into a failed commit, only a logged warning.
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-link-fails', voucher_number: 19 })
    )
    vi.mocked(linkToJournalEntry).mockRejectedValueOnce(new Error('storage RLS denied'))

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: UNBOOKED_ITEM, error: null }) // inbox item read before posting
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // inbox claim: 1 row claimed
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'doc link fails',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ journal_entry_id: 'je-link-fails', inbox_linked: true })
  })

  it('inbox-direct: refuses a foreign underlag booked at its face amount as kronor, before posting (crm#1146)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: {
        created_journal_entry_id: null,
        created_supplier_invoice_id: null,
        extracted_data: { invoice: { currency: 'EUR' }, totals: { total: 100 } },
      },
      error: null,
    }) // the inbox item: open, an EUR receipt for 100
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'EUR-kvitto som kronor',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // A 400 refusal: the op is consumed (rejected in the row), the call failed.
    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('INBOX_BOOK_DIRECT_FX_FACE_AMOUNT')
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
  })

  it('inbox-direct: refuses an underlag booked on the account that paid it, before posting', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: UNBOOKED_ITEM, error: null }) // inbox item read before posting
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'Kvitto betalt privat',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '2018', debit_amount: 800, credit_amount: 0 },
          { account_number: '2641', debit_amount: 200, credit_amount: 0 },
          { account_number: '2018', debit_amount: 0, credit_amount: 1000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('INBOX_BOOK_ON_PAYING_ACCOUNT')
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
  })

  it('inbox-direct: refuses with 409 before posting when the item is already booked (accounted#14)', async () => {
    // Staging checked the item, but another booking landed before approval:
    // approving this op used to post a second verifikat for the same underlag.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: { created_journal_entry_id: 'je-winner', created_supplier_invoice_id: null }, error: null })
    enqueue({ data: { status: 'posted' }, error: null }) // the pointer's verifikat still books it
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'second approval of the same kvitto',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // Nothing was posted, so the op is an ordinary auto-rejected 409.
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('INBOX_ITEM_ALREADY_BOOKED')
    expect(result.data).toMatchObject({ journal_entry_id: 'je-winner' })
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(reverseEntry).not.toHaveBeenCalled()
    expect(linkToJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('invoice_inbox_items', 'update')).toEqual([])
  })

  it('inbox-direct: replaces a stale pointer at a reversed verifikat, exactly that value', async () => {
    // The kvitto was booked, the booking was reversed, and it is booked
    // again: the stornoed verifikat no longer books the underlag.
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-rebook', voucher_number: 23 })
    )
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: { created_journal_entry_id: 'je-reversed', created_supplier_invoice_id: null }, error: null })
    enqueue({ data: { status: 'reversed' }, error: null })
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // claim on the observed stale value
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'rebooked kvitto',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(findCalls('invoice_inbox_items', 'eq')).toContainEqual(['created_journal_entry_id', 'je-reversed'])
    expect(findCalls('invoice_inbox_items', 'is')).toEqual([['created_supplier_invoice_id', null]])
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  it('inbox-direct: the second claim loses: its verifikat is reversed, no doc attach, op failed_partial (accounted#14)', async () => {
    // Two pending ops on the same inbox item approved at once: both pass the
    // read, both post; the compare-and-set lets one keep its verifikat and
    // the loser reverses its own through the storno service.
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-race-loser', voucher_number: 22 })
    )

    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: UNBOOKED_ITEM, error: null }) // the read still sees it unbooked
    enqueue({ data: [], error: null }) // inbox claim returned ZERO rows (race lost)
    enqueue({ data: { created_journal_entry_id: 'je-winner', created_supplier_invoice_id: null }, error: null }) // who holds it
    enqueue({ data: null, error: null }) // dispatcher's failed_partial update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'racy concurrent commit',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        document_id: 'doc-1',
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(409)
    expect(result.operation_status).toBe('failed_partial')
    expect(result.data).toMatchObject({ posted_ids: { journal_entry_id: 'je-race-loser' } })
    expect(reverseEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'je-race-loser')
    expect(findCalls('invoice_inbox_items', 'is')).toEqual([
      ['created_journal_entry_id', null],
      ['created_supplier_invoice_id', null],
    ])
    // Critical: document MUST NOT be linked to the racing loser JE: the
    // inbox already points at the winner's JE.
    expect(linkToJournalEntry).not.toHaveBeenCalled()
    // Nor does a reversed verifikat take a bank row.
    expect(mockBankLink).not.toHaveBeenCalled()
  })

  // The active company switched in another tab between the posting and the
  // claim: the write matches no row though nobody holds the item, and the
  // storno would be refused by the same rule.
  it('inbox-direct: a claim that matched no row of a free item reverses nothing and says the verifikat stands', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-only-booking', voucher_series: 'A', voucher_number: 19 })
    )
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: UNBOOKED_ITEM, error: null })
    enqueue({ data: [], error: null }) // inbox claim matched no row
    enqueue({ data: UNBOOKED_ITEM, error: null }) // nobody holds it
    enqueue({ data: null, error: null }) // dispatcher's failed_partial update: no row either

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({ params: STANDS_PARAMS }))

    expect(reverseEntry).not.toHaveBeenCalled()
    expect(result.operation_status).toBe('failed_partial')
    expect(result.data).toMatchObject({ posted_ids: { journal_entry_id: 'je-only-booking' } })
    expect(result.error).toContain('A19')
    expect(result.error).toContain('står kvar')
    expect(result.error).not.toMatch(/återförts|annan verifikation/)
  })

  it('inbox-direct: never says the verifikat was reversed when its storno failed', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-loser-stands', voucher_series: 'A', voucher_number: 19 })
    )
    vi.mocked(reverseEntry).mockRejectedValueOnce(new Error('new row violates row-level security policy'))
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: UNBOOKED_ITEM, error: null })
    enqueue({ data: [], error: null }) // inbox claim matched no row
    enqueue({ data: { created_journal_entry_id: 'je-winner', created_supplier_invoice_id: null }, error: null })
    enqueue({ data: { status: 'posted' }, error: null }) // the verifikat after the failed storno
    enqueue({ data: null, error: null })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({ params: STANDS_PARAMS }))

    expect(result.operation_status).toBe('failed_partial')
    expect(result.error).toContain('kunde inte återföras')
    expect(result.error).not.toContain('har återförts')
  })

  it('inbox-direct: a claim write that errors releases its own claim and reverses the verifikat', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-inbox-fails', voucher_number: 20 })
    )

    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: UNBOOKED_ITEM, error: null })
    enqueue({ data: null, error: { message: 'connection reset' } }) // inbox claim errors
    enqueue({ data: UNBOOKED_ITEM, error: null }) // nobody holds it: the write did not land
    enqueue({ data: null, error: null }) // release keyed on this verifikat's id
    enqueue({ data: null, error: null }) // dispatcher's failed_partial update

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'racy double-commit',
        fiscal_period_id: 'fp-1',
        inbox_item_id: 'inbox-1',
        // No document_id → linkToJournalEntry must not be called even after
        // inbox update fails.
        lines: [
          { account_number: '5410', debit_amount: 250, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.operation_status).toBe('failed_partial')
    expect(findCalls('invoice_inbox_items', 'update')).toEqual([
      [{ created_journal_entry_id: 'je-inbox-fails' }],
      [{ created_journal_entry_id: null }],
    ])
    expect(findCalls('invoice_inbox_items', 'eq')).toContainEqual(['created_journal_entry_id', 'je-inbox-fails'])
    expect(reverseEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'je-inbox-fails')
    expect(linkToJournalEntry).not.toHaveBeenCalled()
  })

  it('no inbox_item_id: does not touch invoice_inbox_items at all', async () => {
    // Regression guard: standalone voucher creation must not query the inbox
    // table: that would surprise users who never use the inbox flow.
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-standalone', voucher_number: 21 })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: null }) // dispatcher's commit update: no inbox call between

    const op = makePendingOp({
      params: {
        entry_date: '2026-05-12',
        description: 'pure capitalization, no inbox',
        fiscal_period_id: 'fp-1',
        lines: [
          { account_number: '1010', debit_amount: 1000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).not.toHaveProperty('inbox_item_id')
    expect(result.data).not.toHaveProperty('inbox_linked')
    expect(linkToJournalEntry).not.toHaveBeenCalled()

    // Confirm no `from('invoice_inbox_items')` call was issued.
    const fromCalls = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((args) => args[0])
    expect(fromCalls).not.toContain('invoice_inbox_items')
  })
})

// ─── create_voucher: booking-time warnings at approval (#206) ───────

describe('commitPendingOperation: create_voucher refused for its booking-time warnings', () => {
  const WARNING = {
    code: 'VOUCHER_DUPLICATE_IN_BOOKS',
    message_sv: 'En verifikation med samma datum och belopp finns redan.',
    message_en: 'A voucher with the same date and amount already exists.',
    details: { journal_entry_id: 'je-older' },
  }
  const params = {
    entry_date: '2026-05-12',
    description: 'Hyra maj',
    fiscal_period_id: 'fp-1',
    lines: [
      { account_number: '5010', debit_amount: 250, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 250 },
    ],
  }
  const refused = { ok: false, code: 'VOUCHER_NEEDS_CONFIRMATION', details: { warnings: [WARNING] } }

  it('the app approval keeps the proposal pending and returns the code and the warnings, posting nothing', async () => {
    mockVoucherGuard.mockResolvedValueOnce(refused)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // claim released back to pending

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({ params }), {
      commitMethod: 'user_accept',
      keepFixableRefusals: true,
    })

    expect(result).toMatchObject({
      status: 'failed',
      http_status: 409,
      code: 'VOUCHER_NEEDS_CONFIRMATION',
      data: { warnings: [WARNING] },
      operation_status: 'pending',
    })
    expect(createJournalEntry).not.toHaveBeenCalled()
    const updates = findCalls('pending_operations', 'update')
    expect(updates).toContainEqual([{ status: 'pending' }])
    expect(updates.some((args) => (args[0] as { status?: string }).status === 'rejected')).toBe(false)
  })

  it('every other door still rejects the proposal on the same refusal', async () => {
    mockVoucherGuard.mockResolvedValueOnce(refused)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // auto-reject update

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({ params }), {
      commitMethod: 'bulk_accept',
    })

    expect(result).toMatchObject({ status: 'rejected', code: 'VOUCHER_NEEDS_CONFIRMATION', operation_status: 'rejected' })
    expect(createJournalEntry).not.toHaveBeenCalled()
    const updates = findCalls('pending_operations', 'update')
    expect(updates.some((args) => (args[0] as { status?: string }).status === 'rejected')).toBe(true)
    expect(updates).not.toContainEqual([{ status: 'pending' }])
  })

  it('a refusal that is not on the list still rejects under the app approval', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      // No lines: the executor's own validation refuses (400), before the guard.
      makePendingOp({ params: { entry_date: '2026-05-12', description: 'Hyra maj', lines: [] } }),
      { commitMethod: 'user_accept', keepFixableRefusals: true },
    )

    expect(result).toMatchObject({ status: 'failed', http_status: 400, operation_status: 'rejected' })
    const updates = findCalls('pending_operations', 'update')
    expect(updates.some((args) => (args[0] as { status?: string }).status === 'rejected')).toBe(true)
  })

  it('the confirmed codes reach the guard beside the staged ones, and the booking goes through', async () => {
    mockVoucherGuard.mockResolvedValueOnce({ ok: true, acknowledged: [WARNING] })
    vi.mocked(createJournalEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-200', voucher_number: 7, voucher_series: 'A' })
    )
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...params, acknowledged_warnings: ['VOUCHER_STAGED_ONE'] } }),
      { commitMethod: 'user_accept', keepFixableRefusals: true, acknowledgedWarnings: ['VOUCHER_DUPLICATE_IN_BOOKS'] },
    )

    expect(result.status).toBe('committed')
    expect(mockVoucherGuard.mock.calls[0][4]).toEqual({
      acknowledged: ['VOUCHER_STAGED_ONE', 'VOUCHER_DUPLICATE_IN_BOOKS'],
    })
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
  })
})

// ─── correct_entry ──────────────────────────────────────────────────

describe('commitPendingOperation: create_voucher that moves last year\'s result', () => {
  const omforing = (flag = true) =>
    makePendingOp({
      params: {
        entry_date: '2026-01-01',
        description: 'Omföring av föregående års resultat (2099 → 2098)',
        fiscal_period_id: 'fp-1',
        voucher_series: 'I',
        lines: [
          { account_number: '2099', debit_amount: 1000, credit_amount: 0 },
          { account_number: '2098', debit_amount: 0, credit_amount: 1000 },
        ],
        ...(flag ? { moves_prior_result: true } : {}),
      },
    })
  const queued = () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    mock.enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher's final update
    return mock
  }

  beforeEach(() => {
    priorResultRefusalMock.mockReset()
  })

  it('posts it while the books still ask for exactly it', async () => {
    priorResultRefusalMock.mockResolvedValue(null)
    vi.mocked(createJournalEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-7', voucher_number: 3, voucher_series: 'I' }))
    const { supabase } = queued()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', omforing())

    expect(result.status).toBe('committed')
    expect(priorResultRefusalMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ fiscalPeriodId: 'fp-1', entryDate: '2026-01-01' }),
    )
    expect(vi.mocked(createJournalEntry).mock.calls[0][3]).toMatchObject({ voucher_series: 'I', source_type: 'manual' })
  })

  it('refuses it, posting nothing, once the result is moved some other way', async () => {
    priorResultRefusalMock.mockResolvedValue('PRIOR_RESULT_OMFORING_CHANGED')
    const { supabase } = queued()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', omforing())

    expect(result.status).toBe('rejected')
    expect(result.code).toBe('PRIOR_RESULT_OMFORING_CHANGED')
    expect(result.error).toMatch(/Inget är bokfört/)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('leaves it waiting when the check could not run', async () => {
    priorResultRefusalMock.mockRejectedValue(new Error('timeout'))
    const { supabase } = queued()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', omforing())

    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses it once the year before is open again', async () => {
    priorResultRefusalMock.mockResolvedValue('PRIOR_RESULT_PREVIOUS_YEAR_OPEN')
    const { supabase } = queued()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', omforing())

    expect(result).toMatchObject({ status: 'rejected', code: 'PRIOR_RESULT_PREVIOUS_YEAR_OPEN' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('asks nothing for any other voucher', async () => {
    vi.mocked(createJournalEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-8' }))
    const { supabase } = queued()

    await commitPendingOperation(supabase as never, 'user-1', 'company-1', omforing(false))

    expect(priorResultRefusalMock).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation: set_opening_balances (one IB per year)', () => {
  const op = () =>
    makePendingOp({
      operation_type: 'set_opening_balances',
      // The params shape staged before and after this change.
      params: { closed_period_id: 'fp-2025', next_period_id: 'fp-2026' },
    })

  it('refuses with 409 OB_PERIOD_ALREADY_HAS_BALANCES when the next year has a pointer-less IB, posting nothing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null }, error: null })
    enqueue({ data: [{ id: 'je-ib-voucher', voucher_series: 'A', voucher_number: 4 }], error: null })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op())

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('OB_PERIOD_ALREADY_HAS_BALANCES')
    expect(result.error).toMatch(/redan en ingående balans \(verifikation A-4\)/)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses with 409 when the next year already points at its IB (year-end ran)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        opening_balances_set: true,
        opening_balance_entry_id: 'je-ib-1',
        opening_balance_entry: { voucher_series: 'A', voucher_number: 1 },
      },
      error: null,
    })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op())

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('OB_PERIOD_ALREADY_HAS_BALANCES')
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation: explain_voucher_gap (one write, write-once)', () => {
  const PERIOD = '7b3a1c2d-0000-4000-8000-000000000001'
  // The params shape staged before and after the shared write.
  const op = (params: Record<string, unknown>) =>
    makePendingOp({ operation_type: 'explain_voucher_gap', params })

  it('commits a row staged in the old shape through the shared write', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: PERIOD }, error: null }) // the company's year
    enqueue({ data: { id: 'exp-1', fiscal_period_id: PERIOD, voucher_series: 'A', gap_start: 5, gap_end: 7, explanation: 'Avbruten bokning', created_at: '2026-10-13' }, error: null })
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      op({ fiscal_period_id: PERIOD, voucher_series: 'A', gap_start: '5', gap_end: 7, explanation: 'Avbruten bokning' }),
    )

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ explanation_id: 'exp-1' })
    expect(findCall('voucher_gap_explanations', 'insert')?.[0]).toMatchObject({ company_id: 'company-1', gap_start: 5, gap_end: 7 })
  })

  it('refuses an explained gap with 409 VOUCHER_GAP_ALREADY_EXPLAINED instead of a raw 500', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: PERIOD }, error: null })
    enqueue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      op({ fiscal_period_id: PERIOD, voucher_series: 'A', gap_start: 5, gap_end: 7, explanation: 'Avbruten bokning' }),
    )

    expect(result.http_status).toBe(409)
    expect(result.code).toBe('VOUCHER_GAP_ALREADY_EXPLAINED')
  })

  it('refuses an explanation over 500 characters with 400 before any write', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      op({ fiscal_period_id: PERIOD, voucher_series: 'A', gap_start: 5, gap_end: 7, explanation: 'x'.repeat(501) }),
    )

    expect(result.http_status).toBe(400)
    expect(result.code).toBe('VALIDATION_ERROR')
    expect(findCall('voucher_gap_explanations', 'insert')).toBeUndefined()
  })
})

describe('commitPendingOperation: correct_entry', () => {
  it('happy path: posts storno + corrected for a posted entry in an open period', async () => {
    vi.mocked(correctEntry).mockResolvedValueOnce({
      reversal: makeJournalEntry({ id: 'je-storno', voucher_number: 50 }),
      corrected: makeJournalEntry({ id: 'je-corrected', voucher_number: 51 }),
    })

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'je-original',
        status: 'posted',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false },
      },
      error: null,
    }) // executor's pre-flight fetch
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-original',
        lines: [
          { account_number: '2645', debit_amount: 250, credit_amount: 0 },
          { account_number: '2614', debit_amount: 0, credit_amount: 250 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      original_entry_id: 'je-original',
      storno_entry_id: 'je-storno',
      corrected_entry_id: 'je-corrected',
      storno_voucher_number: 50,
      corrected_voucher_number: 51,
    })
    expect(correctEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-original',
      expect.arrayContaining([
        expect.objectContaining({ account_number: '2645' }),
        expect.objectContaining({ account_number: '2614' }),
      ]),
      // A locked original is corrected in the first open period.
      { allowDeepChain: false, inFirstOpenPeriodWhenLocked: true }
    )
    // A row staged without a description keeps correctEntry's default text.
    expect(vi.mocked(correctEntry).mock.calls[0][5]?.description).toBeUndefined()
    // The corrected verifikat meets an open bank row it books.
    expect(mockCorrectedBankLink).toHaveBeenCalledTimes(1)
    expect(mockCorrectedBankLink).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', 'je-corrected', expect.anything())
  })

  it('passes a staged description through to correctEntry (#1031 on the MCP door)', async () => {
    vi.mocked(correctEntry).mockResolvedValueOnce({
      reversal: makeJournalEntry({ id: 'je-storno', voucher_number: 50 }),
      corrected: makeJournalEntry({ id: 'je-corrected', voucher_number: 51 }),
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'je-original', status: 'posted', fiscal_period_id: 'fp-1', fiscal_periods: { is_closed: false } },
      error: null,
    })
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-original',
        lines: [
          { account_number: '5410', debit_amount: 1000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
        ],
        description: 'Förbrukningsinventarier, rätt leverantör',
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(vi.mocked(correctEntry).mock.calls[0][5]).toEqual({
      allowDeepChain: false,
      description: 'Förbrukningsinventarier, rätt leverantör',
      inFirstOpenPeriodWhenLocked: true,
    })
  })

  it('passes a staged sides_swapped through to correctEntry (crm#1397)', async () => {
    vi.mocked(correctEntry).mockResolvedValueOnce({
      reversal: makeJournalEntry({ id: 'je-storno', voucher_number: 50 }),
      corrected: makeJournalEntry({ id: 'je-corrected', voucher_number: 51 }),
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'je-original', status: 'posted', fiscal_period_id: 'fp-1', fiscal_periods: { is_closed: false } },
      error: null,
    })
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-original',
        lines: [
          { account_number: '6570', debit_amount: 0, credit_amount: 100 },
          { account_number: '1930', debit_amount: 100, credit_amount: 0 },
        ],
        sides_swapped: true,
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(vi.mocked(correctEntry).mock.calls[0][5]).toEqual({
      allowDeepChain: false,
      description: undefined,
      sidesSwapped: true,
      inFirstOpenPeriodWhenLocked: true,
    })
  })

  it('returns 404 when the original entry does not exist', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // executor's pre-flight fetch (no row)
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-missing',
        lines: [
          { account_number: '5410', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.auto_rejected).toBe(true)
    expect(result.http_status).toBe(404)
    expect(correctEntry).not.toHaveBeenCalled()
  })

  it('returns 409 when the original entry is not posted', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'je-draft',
        status: 'draft',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false },
      },
      error: null,
    }) // executor's pre-flight fetch
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-draft',
        lines: [
          { account_number: '5410', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toMatch(/bokförda verifikationer/)
    expect(correctEntry).not.toHaveBeenCalled()
  })

  // A closed or locked year is no longer refused here: correctEntry books
  // the storno and the corrected verifikat in the first open period, or
  // refuses with a typed error before anything is written.
  it('hands an original in a closed year to correctEntry, to be corrected in the first open period', async () => {
    vi.mocked(correctEntry).mockResolvedValueOnce({
      reversal: makeJournalEntry({ id: 'je-storno', voucher_number: 3, fiscal_period_id: 'fp-2' }),
      corrected: makeJournalEntry({ id: 'je-corrected', voucher_number: 4, fiscal_period_id: 'fp-2' }),
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'je-original', status: 'posted' }, error: null }) // executor's pre-flight fetch
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-original',
        lines: [
          { account_number: '5410', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(vi.mocked(correctEntry).mock.calls[0][5]).toMatchObject({ inFirstOpenPeriodWhenLocked: true })
  })

  it('says in the answer when the pair landed in the first open period', async () => {
    vi.mocked(correctEntry).mockResolvedValueOnce({
      reversal: makeJournalEntry({ id: 'je-storno', voucher_number: 3, entry_date: '2026-11-24' }),
      corrected: makeJournalEntry({ id: 'je-corrected', voucher_number: 4, entry_date: '2026-11-24' }),
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'je-original', status: 'posted', entry_date: '2025-11-15' }, error: null }) // pre-flight
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-original',
        lines: [
          { account_number: '5410', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ moved_to_first_open_period: true, entry_date: '2026-11-24' })
    expect(String((result.data as { note_sv?: string }).note_sv)).toContain('första öppna period')
  })

  // The original's year was locked after the proposal was staged: the pair
  // would land in the first open period, and its VAT advice
  // (VAT_OF_MOVED_CORRECTION) was never in the staged preview.
  describe('a period locked after staging', () => {
    const ORIGINAL_ROW = {
      id: 'je-original',
      status: 'posted',
      entry_date: '2025-11-15',
      fiscal_period_id: 'fp-2025',
      source_type: 'manual',
      lines: [
        { account_number: '5410', debit_amount: 1000, credit_amount: 0 },
        { account_number: '2641', debit_amount: 250, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 1250 },
      ],
    }
    const CORRECTED_LINES = [
      { account_number: '5410', debit_amount: 1250, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 1250 },
    ]
    const VAT_WARNING = {
      code: 'VAT_OF_MOVED_CORRECTION',
      message_sv: 'Rättelsen ändrar momsen. Den bokförs 2026-11-24, men felet hör till 2025-11.',
      message_en: 'The correction changes VAT.',
      details: { original_entry_date: '2025-11-15', correction_date: '2026-11-24', vat_account_change: { '2641': -250 } },
    }
    const moved = (vatWarning: typeof VAT_WARNING | null) => ({
      target: { date: '2026-11-24', fiscal_period_id: 'fp-2026', moved: true },
      vatWarning,
    })
    const op = (preview: Record<string, unknown>) =>
      makePendingOp({
        operation_type: 'correct_entry',
        params: { entry_id: 'je-original', lines: CORRECTED_LINES },
        preview_data: preview,
      })
    // What gnubok_correct_entry stages for a pair on the original's date.
    const STAGED_UNMOVED = { correction: { description: 'Rättelse: Skärm', line_count: 2 } }

    it('refuses with CORRECTION_MOVED_SINCE_STAGED and posts nothing when the moved pair changes VAT', async () => {
      mockCorrectionLanding.mockResolvedValueOnce(moved(VAT_WARNING))
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: ORIGINAL_ROW, error: null }) // executor's pre-flight fetch
      enqueue({ data: null, error: null }) // dispatcher's reject update

      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op(STAGED_UNMOVED))

      expect(result).toMatchObject({
        status: 'rejected',
        auto_rejected: true,
        http_status: 409,
        code: 'CORRECTION_MOVED_SINCE_STAGED',
        operation_status: 'rejected',
        data: { entry_date: '2026-11-24', vat_warning: { code: 'VAT_OF_MOVED_CORRECTION' } },
      })
      expect(result.error).toMatch(/Inget har bokförts/)
      expect(correctEntry).not.toHaveBeenCalled()
      // The same landing check every correction door previews with, on the
      // original's own lines and the staged ones.
      expect(mockCorrectionLanding).toHaveBeenCalledWith(
        supabase,
        'company-1',
        expect.objectContaining({
          id: 'je-original',
          fiscal_period_id: 'fp-2025',
          entry_date: '2025-11-15',
          source_type: 'manual',
          lines: ORIGINAL_ROW.lines,
        }),
        [
          expect.objectContaining({ account_number: '5410', debit_amount: 1250, credit_amount: 0 }),
          expect.objectContaining({ account_number: '1930', debit_amount: 0, credit_amount: 1250 }),
        ],
      )
      // The refusal and the warning are kept on the proposal.
      const rejectWrite = findCalls('pending_operations', 'update').at(-1)?.[0]
      expect(rejectWrite).toMatchObject({
        status: 'rejected',
        result_data: { error_code: 'CORRECTION_MOVED_SINCE_STAGED', details: { vat_warning: { code: 'VAT_OF_MOVED_CORRECTION' } } },
      })
    })

    it('books a moved pair that changes no VAT account', async () => {
      mockCorrectionLanding.mockResolvedValueOnce(moved(null))
      vi.mocked(correctEntry).mockResolvedValueOnce({
        reversal: makeJournalEntry({ id: 'je-storno', voucher_number: 3, entry_date: '2026-11-24' }),
        corrected: makeJournalEntry({ id: 'je-corrected', voucher_number: 4, entry_date: '2026-11-24' }),
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: ORIGINAL_ROW, error: null }) // pre-flight
      enqueue({ data: null, error: null }) // dispatcher's commit update

      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op(STAGED_UNMOVED))

      expect(result.status).toBe('committed')
      expect(result.data).toMatchObject({ moved_to_first_open_period: true, entry_date: '2026-11-24' })
      expect(correctEntry).toHaveBeenCalledTimes(1)
    })

    it('books a pair staged as moved: its preview carried the VAT advice', async () => {
      vi.mocked(correctEntry).mockResolvedValueOnce({
        reversal: makeJournalEntry({ id: 'je-storno', voucher_number: 3, entry_date: '2026-11-24' }),
        corrected: makeJournalEntry({ id: 'je-corrected', voucher_number: 4, entry_date: '2026-11-24' }),
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: ORIGINAL_ROW, error: null }) // pre-flight
      enqueue({ data: null, error: null }) // dispatcher's commit update

      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        op({
          correction: { description: 'Rättelse av verifikat A12 (2025-11-15): Skärm', entry_date: '2026-11-20' },
          warnings: [VAT_WARNING.message_sv],
        }),
      )

      expect(result.status).toBe('committed')
      expect(mockCorrectionLanding).not.toHaveBeenCalled()
      expect(correctEntry).toHaveBeenCalledTimes(1)
    })
  })

  it('rejects the operation when correctEntry refuses (an entry type whose date cannot move)', async () => {
    vi.mocked(correctEntry).mockRejectedValueOnce(new TargetPeriodClosedError('2025-03-15'))
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'je-original', status: 'posted' }, error: null }) // executor's pre-flight fetch
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-original',
        lines: [
          { account_number: '5410', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.operation_status).toBe('rejected')
    expect(result.code).toBe('TARGET_PERIOD_CLOSED')
    expect(result.error).toBe(getErrorEntry('TARGET_PERIOD_CLOSED')!.message_sv)
    expect(result.data?.message_en).toMatch(/closed/)
  })

  // The K3 transition's verifikat in its open year, staged before the
  // refusal or its year reopened since: correctEntry refuses it before
  // anything is written (own-correction-flow.ts), and the approval answers
  // it as the typed refusal it is (its code, status and sentences), not a 500
  // executor failure.
  it("rejects the operation as a typed refusal when correctEntry refuses the K3 transition's verifikat", async () => {
    vi.mocked(correctEntry).mockRejectedValueOnce(new K3TransitionCorrectionOwnFlowError('je-original'))
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'je-original', status: 'posted', entry_date: '2026-01-01', source_type: 'system' }, error: null }) // pre-flight
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-original',
        lines: [
          { account_number: '2091', debit_amount: 20000, credit_amount: 0 },
          { account_number: '2240', debit_amount: 0, credit_amount: 20000 },
        ],
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.operation_status).toBe('rejected')
    const refusal = new K3TransitionCorrectionOwnFlowError('je-original')
    expect(result.code).toBe(refusal.code)
    expect(result.http_status).toBe(getErrorEntry(refusal.code)!.httpStatus)
    expect(result.data?.message_en).toMatch(/transition to K3: reverse it/)
    expect(mockCorrectedBankLink).not.toHaveBeenCalled()
  })

  it('returns 400 when required fields are missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'correct_entry',
      params: {
        entry_id: 'je-1',
        // missing lines
      },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(correctEntry).not.toHaveBeenCalled()
  })
})

// ─── reverse_entry ──────────────────────────────────────────────────

describe('commitPendingOperation: reverse_entry', () => {
  it('happy path: posts storno for a posted entry in an open period', async () => {
    vi.mocked(reverseEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-storno', voucher_number: 99, voucher_series: 'A', fiscal_period_id: 'fp-1' })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'je-original',
        status: 'posted',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false },
      },
      error: null,
    }) // executor's pre-flight fetch
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-original' },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      original_entry_id: 'je-original',
      reversal_entry_id: 'je-storno',
      reversal_voucher_number: 99,
      reversal_voucher_series: 'A',
    })
    expect(reverseEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-original',
      undefined,
      { allowDeepChain: false }
    )
  })

  it('forwards reversal_date when provided', async () => {
    vi.mocked(reverseEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-storno', voucher_number: 100, fiscal_period_id: 'fp-1' })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'je-original',
        status: 'posted',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false },
      },
      error: null,
    })
    enqueue({ data: null, error: null })

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-original', reversal_date: '2026-05-20' },
    })

    await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(reverseEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-original',
      '2026-05-20',
      { allowDeepChain: false }
    )
  })

  it('returns 404 when the original entry does not exist', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: null }) // pre-flight finds no row
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-missing' },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.auto_rejected).toBe(true)
    expect(result.http_status).toBe(404)
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  it('returns 409 when the original entry is not posted', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: {
        id: 'je-draft',
        status: 'draft',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false },
      },
      error: null,
    })
    enqueue({ data: null, error: null })

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-draft' },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toMatch(/bokförda verifikationer kan makuleras/)
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  it('returns 409 when the period is closed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: {
        id: 'je-original',
        status: 'posted',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: true },
      },
      error: null,
    })
    enqueue({ data: null, error: null })

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-original' },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toMatch(/omprövning/i)
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when entry_id is missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: null })

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: {},
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  // An SIE import holds the verifikat's year: guard_sie_period_hold refuses
  // the storno's draft, so nothing is written, and the import ends by itself.
  describe('while an SIE import holds the year', () => {
    const held = () => new BookkeepingDatabaseError('create_reversal_entry', 'SIE_IMPORT_HOLD: importen pågår eller är oavslutad', '55000')
    const op = makePendingOp({ operation_type: 'reverse_entry', params: { entry_id: 'je-original' } })
    const refusedReversal = () => {
      vi.mocked(reverseEntry).mockRejectedValueOnce(held())
      const mock = createQueuedMockSupabase()
      mock.enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      mock.enqueue({
        data: { id: 'je-original', status: 'posted', fiscal_period_id: 'fp-1', fiscal_periods: { is_closed: false } },
        error: null,
      })
      return mock
    }

    it('the app approval keeps the proposal, with the import to wait for', async () => {
      const { supabase, findCalls } = refusedReversal()

      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, {
        commitMethod: 'user_accept',
        keepFixableRefusals: true,
      })

      expect(result).toMatchObject({ status: 'failed', http_status: 409, code: 'SIE_IMPORT_UNFINISHED', operation_status: 'pending' })
      expect(result.error).toMatch(/^En SIE-import för företaget är inte klar ännu\./)
      const updates = findCalls('pending_operations', 'update')
      expect(updates).toContainEqual([{ status: 'pending' }])
      expect(updates.some((args) => (args[0] as { status?: string }).status === 'rejected')).toBe(false)
    })

    it('every other door closes the proposal, with the same reason', async () => {
      const { supabase } = refusedReversal()

      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, { commitMethod: 'bulk_accept' })

      expect(result).toMatchObject({ status: 'rejected', code: 'SIE_IMPORT_UNFINISHED', operation_status: 'rejected' })
      expect(result.error).toMatch(/^En SIE-import för företaget är inte klar ännu\./)
    })
  })

  it('returns 500 with BFL invariant error if engine returns a storno in a different period', async () => {
    // Engine guarantee per BFL 5 kap 5§: storno lands in original.fiscal_period_id
    // (lib/bookkeeping/engine.ts:492). The executor asserts this so a future engine
    // change that breaks the invariant fails fast.
    vi.mocked(reverseEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-storno', voucher_number: 99, fiscal_period_id: 'fp-WRONG' })
    )

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: {
        id: 'je-original',
        status: 'posted',
        entry_date: '2026-05-15',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false },
      },
      error: null,
    })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-original' },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(500)
    expect(result.error).toMatch(/BFL invariant broken/i)
  })

  it('returns 409 when the entry_date is covered by the company-wide lock', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'je-original',
        status: 'posted',
        entry_date: '2025-12-15',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false },
      },
      error: null,
    }) // pre-flight fetch: per-period OK
    // resolvePeriodStatusForDate: company_settings says 2025-12-31 lock_through.
    enqueue({ data: { bookkeeping_locked_through: '2025-12-31' }, error: null })
    enqueue({ data: { id: 'fp-1' }, error: null }) // covering period lookup
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-original' },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toMatch(/låst|omprövning/i)
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  // A storno staged with a reversal_date after the company lock date, of an
  // original dated before it, in a year that is still open: the staging
  // (assertStornoTarget on the storno's date), the engine and the v1 reverse
  // route all take it. The approval checked the original's date instead and
  // refused it as "Räkenskapsperioden är låst".
  it('posts a storno whose reversal_date is after the company-wide lock, of an original before it', async () => {
    vi.mocked(reverseEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-storno', voucher_number: 101, voucher_series: 'A', fiscal_period_id: 'fp-1' })
    )

    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'je-original',
        status: 'posted',
        entry_date: '2026-09-09',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false, locked_at: null },
      },
      error: null,
    }) // pre-flight fetch: the original's year is open
    // resolvePeriodStatusForDate: the company is locked through 2025-09-30.
    enqueue({ data: { bookkeeping_locked_through: '2026-09-30' }, error: null })
    enqueue({ data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null }) // the year covering the storno's date
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-original', reversal_date: '2026-11-25' },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ original_entry_id: 'je-original', reversal_entry_id: 'je-storno' })
    // The lock was read for the storno's date, the one the staging checked.
    expect(findCalls('fiscal_periods', 'lte')).toContainEqual(['period_start', '2026-11-25'])
    expect(reverseEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-original',
      '2026-11-25',
      { allowDeepChain: false }
    )
  })

  it('still refuses a storno whose reversal_date is on or before the company-wide lock', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'je-original',
        status: 'posted',
        entry_date: '2026-09-09',
        fiscal_period_id: 'fp-1',
        fiscal_periods: { is_closed: false, locked_at: null },
      },
      error: null,
    })
    enqueue({ data: { bookkeeping_locked_through: '2026-09-30' }, error: null })
    enqueue({ data: { id: 'fp-1' }, error: null }) // covering period lookup
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      operation_type: 'reverse_entry',
      params: { entry_id: 'je-original', reversal_date: '2026-09-30' },
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toMatch(/låst/i)
    expect(reverseEntry).not.toHaveBeenCalled()
  })
})
