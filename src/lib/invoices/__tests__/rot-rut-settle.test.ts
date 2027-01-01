import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const mockCreatePayoutEntry = vi.fn()
const mockCreatePayoutSetEntry = vi.fn()
vi.mock('@/lib/bookkeeping/rot-rut-entries', () => ({
  createRotRutPayoutEntry: (...args: unknown[]) => mockCreatePayoutEntry(...args),
  createRotRutPayoutSetEntry: (...args: unknown[]) => mockCreatePayoutSetEntry(...args),
}))

const mockLogMatchEvent = vi.fn()
vi.mock('@/lib/invoices/match-log', () => ({
  logMatchEvent: (...args: unknown[]) => mockLogMatchEvent(...args),
}))

// Mocked so the sibling-hint sweep consumes no slot in the queued mock; its
// query shape is pinned by clear-settled-invoice-suggestions.test.ts.
const mockClearSuggestions = vi.fn()
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: (...args: unknown[]) => mockClearSuggestions(...args),
}))

const mockPropagateUnderlag = vi.fn()
vi.mock('@/lib/transactions/inbox-underlag', () => ({
  propagateUnderlagForBookedTransaction: (...args: unknown[]) => mockPropagateUnderlag(...args),
}))

// The receivable lookup is pinned by rot-rut-receivable.test.ts; here only
// which legs ask for it and what the writer receives.
const mockGetPayoutOreRounding = vi.fn()
vi.mock('@/lib/invoices/rot-rut-receivable', () => ({
  getPayoutOreRounding: (...args: unknown[]) => mockGetPayoutOreRounding(...args),
}))

// Which invoices take kontantmetoden's second step is pinned by
// rot-rut-payout-recognition.test.ts; here only that the writer gets it.
const mockGetPayoutRecognition = vi.fn()
vi.mock('@/lib/invoices/rot-rut-payout-recognition', () => ({
  getPayoutRecognition: (...args: unknown[]) => mockGetPayoutRecognition(...args),
}))

// The check itself is tested in lib/invoices/__tests__/rot-rut-payout-duplicate.test.ts.
const mockCheckDuplicate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/invoices/rot-rut-payout-duplicate', () => ({
  checkRotRutPayoutDuplicate: (...args: unknown[]) => mockCheckDuplicate(...args),
  rotRutPayoutTarget: async () => ({}),
  recordRotRutPayoutDuplicateBypass: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/settlement-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/settlement-account')>()),
  resolvePrimaryBankAccount: async () => '1930',
}))

import {
  attachRotRutPayoutVoucher,
  releaseRotRutPayoutVoucher,
  settleRotRutPayoutRequest,
  settleRotRutPayoutRequestSet,
  type PayoutRequestRow,
} from '../rot-rut-settle'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()
const supabase = mockSupabase as unknown as SupabaseClient

const REQUEST_ID = '22222222-2222-4222-8222-222222222222'
const TX_ID = '11111111-1111-4111-8111-111111111111'

function makeRequestRow(overrides: Record<string, unknown> = {}) {
  return {
    id: REQUEST_ID,
    company_id: 'company-1',
    name: 'ROT 2026-07',
    deduction_type: 'rot',
    status: 'submitted',
    requested_total: 3000,
    decided_total: null,
    decided_at: null,
    settlement_journal_entry_id: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockCheckDuplicate.mockResolvedValue({ ok: true, dismissed: null, unread: false })
  reset()
  mockCreatePayoutEntry.mockResolvedValue({ id: 'je-1' })
  mockGetPayoutOreRounding.mockResolvedValue({ rounding: 0, invoiceCount: 0 })
  mockGetPayoutRecognition.mockResolvedValue({ ok: true, recognition: null })
})

describe('kontantmetoden: the payout books the deduction share it recognises', () => {
  const recognition = {
    amount: 3000,
    lines: [
      { account_number: '3001', debit_amount: 0, credit_amount: 2400, line_description: 'Försäljning faktura 1042, ROT-avdrag' },
      { account_number: '2611', debit_amount: 0, credit_amount: 600, line_description: 'Utgående moms 25% faktura 1042, ROT-avdrag' },
    ],
    invoices: [{ invoiceId: 'inv-1', paid: 3000 }],
  }

  it('hands the recognition to the voucher writer for the payment date', async () => {
    mockGetPayoutRecognition.mockResolvedValue({ ok: true, recognition })
    enqueue({ data: makeRequestRow() })
    enqueue({ data: { ...makeRequestRow(), status: 'paid', settlement_journal_entry_id: 'je-1' } })
    enqueue({ data: [] }) // items for the decided_amount mirror
    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
    })
    expect(outcome.ok).toBe(true)
    expect(mockGetPayoutRecognition).toHaveBeenCalledWith(supabase, 'company-1', expect.objectContaining({ id: REQUEST_ID }), 3000, '2026-07-10')
    expect(mockCreatePayoutEntry.mock.calls[0][3]).toMatchObject({ amount: 3000, recognition })
  })

  it('refuses before booking when the per-invoice split is unknown', async () => {
    mockGetPayoutRecognition.mockResolvedValue({
      ok: false,
      code: 'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN',
      details: { request_id: REQUEST_ID },
    })
    enqueue({ data: makeRequestRow() })
    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
    })
    expect(outcome).toEqual({
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN',
      details: { request_id: REQUEST_ID },
    })
    expect(mockCreatePayoutEntry).not.toHaveBeenCalled()
  })
})

describe('settleRotRutPayoutRequest', () => {
  it('returns ROT_RUT_REQUEST_NOT_FOUND for an unknown request', async () => {
    enqueue({ data: null })
    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
    })
    expect(outcome).toEqual({ ok: false, kind: 'code', code: 'ROT_RUT_REQUEST_NOT_FOUND' })
    expect(mockCreatePayoutEntry).not.toHaveBeenCalled()
  })

  it('refuses an already settled or cancelled request before booking anything', async () => {
    enqueue({ data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-0' }) })
    const settled = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
    })
    expect(settled.ok).toBe(false)
    expect(settled).toMatchObject({ code: 'ROT_RUT_SETTLE_INVALID_STATE' })

    enqueue({ data: makeRequestRow({ status: 'cancelled' }) })
    const cancelled = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
    })
    expect(cancelled).toMatchObject({ ok: false, code: 'ROT_RUT_SETTLE_INVALID_STATE' })
    expect(mockCreatePayoutEntry).not.toHaveBeenCalled()
  })

  it('refuses a partial payout when no beslut is recorded', async () => {
    enqueue({ data: makeRequestRow() })
    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 2500,
    })
    expect(outcome).toMatchObject({ ok: false, code: 'ROT_RUT_SETTLE_INVALID_STATE' })
    expect(mockCreatePayoutEntry).not.toHaveBeenCalled()
  })

  it('refuses a payout above the requested (or decided) amount before booking', async () => {
    enqueue({ data: makeRequestRow() })
    const over = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 12500,
    })
    expect(over).toEqual({
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_AMOUNT_EXCEEDS',
      details: { amount: 12500, expected_amount: 3000, status: 'submitted' },
    })

    // With a beslut recorded, the beslut is the ceiling.
    reset()
    enqueue({ data: makeRequestRow({ decided_total: 2500 }) })
    const overDecided = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 3000,
    })
    expect(overDecided).toMatchObject({ ok: false, code: 'ROT_RUT_SETTLE_AMOUNT_EXCEEDS' })
    expect(mockCreatePayoutEntry).not.toHaveBeenCalled()
  })

  it('reports ROT_RUT_SETTLE_RACE when another settle attached first, keeping the voucher', async () => {
    enqueue({ data: makeRequestRow() })
    enqueue({ data: null }) // request CAS on settlement_journal_entry_id IS NULL matched 0 rows

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      transactionId: TX_ID,
    })

    expect(outcome).toEqual({
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_RACE',
      details: { journal_entry_id: 'je-1', request_id: REQUEST_ID },
    })
    expect(findCall('rot_rut_payout_requests', 'is')).toEqual(['settlement_journal_entry_id', null])
    // The loser never touches the bank row.
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('locks the link on a stale pointer when the route passes one (issue #988 rows)', async () => {
    enqueue({ data: makeRequestRow() })
    enqueue({
      data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-1', decided_total: 3000 }),
    })
    enqueue({ data: [{ id: TX_ID }] })
    enqueue({ data: [] })

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 3000,
      transactionId: TX_ID,
      previousJournalEntryId: 'je-reversed',
    })

    expect(outcome.ok).toBe(true)
    const eqCalls = findCalls('transactions', 'eq')
    expect(eqCalls).toContainEqual(['journal_entry_id', 'je-reversed'])
    expect(findCall('transactions', 'is')).toBeUndefined()
  })

  it('books the voucher, completes the request and mirrors decided_amount (headless)', async () => {
    enqueue({ data: makeRequestRow() })
    enqueue({
      data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-1', decided_total: 3000 }),
    })
    enqueue({ data: [{ id: 'item-1', requested_amount: 3000 }] })
    enqueue({ data: null })

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      bankAccount: '1920',
    })

    expect(outcome).toMatchObject({ ok: true, journalEntryId: 'je-1', amount: 3000, fullyPaid: true })
    expect(mockCreatePayoutEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        requestId: REQUEST_ID,
        amount: 3000,
        paymentDate: '2026-07-10',
        bankAccount: '1920',
      }),
      expect.any(Function),
    )
    const requestUpdate = findCall('rot_rut_payout_requests', 'update')?.[0] as Record<string, unknown>
    expect(requestUpdate).toMatchObject({
      settlement_journal_entry_id: 'je-1',
      status: 'paid',
      decided_total: 3000,
    })
    // No transaction was passed: nothing is written to transactions.
    expect(findCalls('transactions', 'update')).toEqual([])
    expect(mockLogMatchEvent).not.toHaveBeenCalled()
    expect(mockClearSuggestions).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'rot_rut_payout_request',
      REQUEST_ID,
      { exceptTransactionId: null },
    )
  })

  it('refuses a date ahead of today typed by hand, before anything is read or booked', async () => {
    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2099-01-01',
      amount: 3000,
    })

    expect(outcome).toMatchObject({ ok: false, kind: 'code', code: 'PAYMENT_DATE_IN_FUTURE' })
    expect(findCall('rot_rut_payout_requests', 'select')).toBeUndefined()
    expect(mockCreatePayoutEntry).not.toHaveBeenCalled()
  })

  it('does not judge a bank row: its date is the bank\'s fact', async () => {
    enqueue({ data: makeRequestRow() })
    enqueue({
      data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-1', decided_total: 3000 }),
    })
    enqueue({ data: [{ id: TX_ID }] }) // transactions CAS update
    enqueue({ data: [] }) // items

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2099-01-01',
      amount: 3000,
      bankAccount: '1930',
      transactionId: TX_ID,
    })

    expect(outcome.ok).toBe(true)
  })

  it('links the bank transaction to the settlement voucher and clears its hints', async () => {
    enqueue({ data: makeRequestRow() })
    enqueue({
      data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-1', decided_total: 3000 }),
    })
    enqueue({ data: [{ id: TX_ID }] }) // transactions CAS update
    enqueue({ data: [] }) // items
    // payment_match_log insert is mocked (logMatchEvent)

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 3000,
      bankAccount: '1930',
      transactionId: TX_ID,
    })

    expect(outcome.ok).toBe(true)
    const txUpdate = findCall('transactions', 'update')?.[0] as Record<string, unknown>
    expect(txUpdate).toEqual({
      journal_entry_id: 'je-1',
      is_business: true,
      category: 'income_other',
      potential_invoice_id: null,
      potential_supplier_invoice_id: null,
      potential_rot_rut_payout_request_id: null,
      reconciliation_method: null,
      link_basis: 'user_confirmed',
      link_evidence: null,
    })
    // Optimistic lock: only a free row absorbs the link.
    expect(findCall('transactions', 'is')).toEqual(['journal_entry_id', null])
    expect(mockLogMatchEvent).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      TX_ID,
      'matched',
      expect.objectContaining({
        matchMethod: 'rot_rut_payout_manual_confirm',
        newState: expect.objectContaining({ journal_entry_id: 'je-1', rot_rut_payout_request_id: REQUEST_ID }),
      }),
    )
    expect(mockClearSuggestions).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'rot_rut_payout_request',
      REQUEST_ID,
      { exceptTransactionId: TX_ID },
    )
  })

  it('reports ROT_RUT_MATCH_TX_LINK_FAILED when the optimistic lock loses, keeping the voucher', async () => {
    enqueue({ data: makeRequestRow() })
    enqueue({
      data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-1', decided_total: 3000 }),
    })
    enqueue({ data: [] }) // CAS matched 0 rows: someone booked the row meanwhile

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 3000,
      transactionId: TX_ID,
    })

    expect(outcome).toEqual({
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_MATCH_TX_LINK_FAILED',
      details: { journal_entry_id: 'je-1', request_id: REQUEST_ID },
    })
    expect(mockLogMatchEvent).not.toHaveBeenCalled()
  })

  it('records a partial payout as partially_paid once a beslut exists', async () => {
    enqueue({ data: makeRequestRow({ decided_total: 2500, decided_at: '2026-07-01T00:00:00Z' }) })
    enqueue({
      data: makeRequestRow({
        status: 'partially_paid',
        settlement_journal_entry_id: 'je-2',
        decided_total: 2500,
      }),
    })
    mockCreatePayoutEntry.mockResolvedValue({ id: 'je-2' })

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 2500,
    })

    expect(outcome).toMatchObject({ ok: true, journalEntryId: 'je-2', amount: 2500, fullyPaid: false })
    const requestUpdate = findCall('rot_rut_payout_requests', 'update')?.[0] as Record<string, unknown>
    expect(requestUpdate).toEqual({
      settlement_journal_entry_id: 'je-2',
      status: 'partially_paid',
      decided_total: 2500,
    })
    // No item mirror on a partial payout.
    expect(findCalls('rot_rut_payout_request_items', 'update')).toEqual([])
  })

  it('clears the öre remainder on a fully paid begäran', async () => {
    enqueue({ data: makeRequestRow({ requested_total: 671 }) })
    enqueue({
      data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-1', decided_total: 671 }),
    })
    enqueue({ data: [] })
    mockGetPayoutOreRounding.mockResolvedValue({ rounding: 0.25, invoiceCount: 1 })

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 671,
    })

    expect(outcome).toMatchObject({ ok: true, amount: 671, fullyPaid: true })
    expect(mockGetPayoutOreRounding).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ id: REQUEST_ID }),
      671,
    )
    expect(mockCreatePayoutEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ amount: 671, oreRounding: 0.25, invoiceCount: 1 }),
      expect.any(Function),
    )
  })

  it('never rounds a partial payout: its remainder stays on 1513', async () => {
    enqueue({ data: makeRequestRow({ decided_total: 2500, decided_at: '2026-07-01T00:00:00Z' }) })
    enqueue({
      data: makeRequestRow({ status: 'partially_paid', settlement_journal_entry_id: 'je-1', decided_total: 2500 }),
    })

    await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
      amount: 2500,
    })

    expect(mockGetPayoutOreRounding).not.toHaveBeenCalled()
    expect(mockCreatePayoutEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ amount: 2500, oreRounding: 0 }),
      expect.any(Function),
    )
  })

  it('surfaces an engine failure as a raw error without touching the request', async () => {
    enqueue({ data: makeRequestRow() })
    mockCreatePayoutEntry.mockRejectedValue(new Error('No open fiscal period'))

    const outcome = await settleRotRutPayoutRequest(supabase, 'user-1', 'company-1', {
      requestId: REQUEST_ID,
      paymentDate: '2026-07-10',
    })

    expect(outcome).toMatchObject({ ok: false, kind: 'error', stage: 'book' })
    expect(findCalls('rot_rut_payout_requests', 'update')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Bundled payout: several begäran paid in ONE transfer (#2239)
// ---------------------------------------------------------------------------
const REQUEST_ID_2 = '33333333-3333-4333-8333-333333333333'

function makeSecondRequestRow(overrides: Record<string, unknown> = {}) {
  return makeRequestRow({
    id: REQUEST_ID_2,
    name: 'RUT 2026-07',
    deduction_type: 'rut',
    requested_total: 2250,
    ...overrides,
  })
}

describe('settleRotRutPayoutRequestSet', () => {
  const setParams = {
    requestIds: [REQUEST_ID, REQUEST_ID_2],
    paymentDate: '2026-07-10',
    amount: 5250,
    bankAccount: '1930',
  }

  it('returns ROT_RUT_REQUEST_NOT_FOUND naming the begäran that are missing', async () => {
    enqueue({ data: [makeRequestRow()] })
    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', setParams)
    expect(outcome).toEqual({
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_REQUEST_NOT_FOUND',
      details: { request_ids: [REQUEST_ID_2] },
    })
    expect(mockCreatePayoutSetEntry).not.toHaveBeenCalled()
  })

  it('refuses when any begäran is settled or cancelled, before booking anything', async () => {
    enqueue({ data: [makeRequestRow(), makeSecondRequestRow({ settlement_journal_entry_id: 'je-0' })] })
    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', setParams)
    expect(outcome).toMatchObject({
      ok: false,
      code: 'ROT_RUT_SETTLE_INVALID_STATE',
      details: { request_id: REQUEST_ID_2, already_settled: true },
    })
    expect(mockCreatePayoutSetEntry).not.toHaveBeenCalled()
  })

  it('refuses a transfer that is not the exact sum of the expected payouts', async () => {
    enqueue({ data: [makeRequestRow(), makeSecondRequestRow()] })
    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', {
      ...setParams,
      amount: 5000,
    })
    expect(outcome).toEqual({
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_SET_AMOUNT',
      details: { amount: 5000, expected_total: 5250, request_ids: [REQUEST_ID, REQUEST_ID_2] },
    })
    expect(mockCreatePayoutSetEntry).not.toHaveBeenCalled()
    expect(findCalls('rot_rut_payout_requests', 'update')).toEqual([])
  })

  it('sums against the recorded beslut, not the requested total', async () => {
    enqueue({ data: [makeRequestRow({ decided_total: 2500 }), makeSecondRequestRow()] })
    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', setParams)
    expect(outcome).toMatchObject({ code: 'ROT_RUT_SETTLE_SET_AMOUNT', details: { expected_total: 4750 } })
  })

  it('books ONE voucher with a 1513 leg per begäran, marks every begäran paid and links the row', async () => {
    enqueue({ data: [makeRequestRow(), makeSecondRequestRow()] })
    mockCreatePayoutSetEntry.mockResolvedValue({ id: 'je-set' })
    enqueue({
      data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-set', decided_total: 3000 }),
    })
    enqueue({
      data: makeSecondRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-set', decided_total: 2250 }),
    })
    enqueue({ data: [{ id: TX_ID }] }) // transactions CAS update
    enqueue({ data: [{ id: 'item-1', requested_amount: 3000 }] }) // items, request 1
    enqueue({ data: null }) // item mirror
    enqueue({ data: [] }) // items, request 2

    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', {
      ...setParams,
      transactionId: TX_ID,
    })

    expect(outcome).toMatchObject({ ok: true, journalEntryId: 'je-set', amount: 5250 })
    expect(outcome.ok && outcome.requests.map((r) => r.id)).toEqual([REQUEST_ID, REQUEST_ID_2])
    expect(mockCreatePayoutSetEntry).toHaveBeenCalledTimes(1)
    expect(mockCreatePayoutSetEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', {
      paymentDate: '2026-07-10',
      bankAccount: '1930',
      legs: [
        { requestId: REQUEST_ID, requestName: 'ROT 2026-07', deductionType: 'rot', amount: 3000, oreRounding: 0, invoiceCount: 0 },
        { requestId: REQUEST_ID_2, requestName: 'RUT 2026-07', deductionType: 'rut', amount: 2250, oreRounding: 0, invoiceCount: 0 },
      ],
    }, expect.any(Function))
    // The single-request writer is never used for a bundle.
    expect(mockCreatePayoutEntry).not.toHaveBeenCalled()

    const requestUpdates = findCalls('rot_rut_payout_requests', 'update').map((c) => c[0])
    expect(requestUpdates).toHaveLength(2)
    for (const update of requestUpdates) {
      expect(update).toMatchObject({ settlement_journal_entry_id: 'je-set', status: 'paid' })
    }
    expect(findCalls('rot_rut_payout_requests', 'is')).toEqual([
      ['settlement_journal_entry_id', null],
      ['settlement_journal_entry_id', null],
    ])

    const txUpdate = findCall('transactions', 'update')?.[0] as Record<string, unknown>
    expect(txUpdate).toMatchObject({
      journal_entry_id: 'je-set',
      is_business: true,
      category: 'income_other',
      potential_rot_rut_payout_request_id: null,
    })
    expect(mockLogMatchEvent).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      TX_ID,
      'matched',
      expect.objectContaining({
        matchMethod: 'rot_rut_payout_manual_confirm',
        newState: expect.objectContaining({
          journal_entry_id: 'je-set',
          rot_rut_payout_request_ids: [REQUEST_ID, REQUEST_ID_2],
        }),
      }),
    )
    expect(mockClearSuggestions).toHaveBeenCalledTimes(2)
    expect(mockClearSuggestions).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'rot_rut_payout_request',
      REQUEST_ID_2,
      { exceptTransactionId: TX_ID },
    )
  })

  it('reports ROT_RUT_SETTLE_RACE with the begäran that did attach when a later lock loses', async () => {
    enqueue({ data: [makeRequestRow(), makeSecondRequestRow()] })
    mockCreatePayoutSetEntry.mockResolvedValue({ id: 'je-set' })
    enqueue({
      data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-set', decided_total: 3000 }),
    })
    enqueue({ data: null }) // second CAS matched 0 rows

    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', {
      ...setParams,
      transactionId: TX_ID,
    })

    expect(outcome).toEqual({
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_RACE',
      details: { journal_entry_id: 'je-set', request_id: REQUEST_ID_2, settled_request_ids: [REQUEST_ID] },
    })
    // The loser never touches the bank row.
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('reports ROT_RUT_MATCH_TX_LINK_FAILED when the optimistic lock loses, keeping the voucher', async () => {
    enqueue({ data: [makeRequestRow(), makeSecondRequestRow()] })
    mockCreatePayoutSetEntry.mockResolvedValue({ id: 'je-set' })
    enqueue({ data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-set' }) })
    enqueue({ data: makeSecondRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-set' }) })
    enqueue({ data: [] }) // CAS matched 0 rows: someone booked the row meanwhile

    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', {
      ...setParams,
      transactionId: TX_ID,
    })

    expect(outcome).toEqual({
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_MATCH_TX_LINK_FAILED',
      details: { journal_entry_id: 'je-set', request_ids: [REQUEST_ID, REQUEST_ID_2] },
    })
    expect(mockLogMatchEvent).not.toHaveBeenCalled()
  })

  it('leaves a partially decided begäran partially_paid and un-mirrored inside a bundle', async () => {
    // Skatteverket decided 2 500 of the 3 000 requested on the first begäran:
    // its leg is the beslut, the bundle is 2 500 + 2 250 = 4 750 exactly.
    enqueue({
      data: [
        makeRequestRow({ decided_total: 2500, decided_at: '2026-07-01T00:00:00Z' }),
        makeSecondRequestRow(),
      ],
    })
    mockCreatePayoutSetEntry.mockResolvedValue({ id: 'je-set' })
    enqueue({
      data: makeRequestRow({
        status: 'partially_paid',
        settlement_journal_entry_id: 'je-set',
        decided_total: 2500,
      }),
    })
    enqueue({
      data: makeSecondRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-set', decided_total: 2250 }),
    })
    enqueue({ data: [{ id: 'item-2', requested_amount: 2250 }] }) // items, request 2 only
    enqueue({ data: null }) // item mirror, request 2

    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', {
      ...setParams,
      amount: 4750,
    })

    expect(outcome).toMatchObject({ ok: true, journalEntryId: 'je-set', amount: 4750 })
    expect(outcome.ok && outcome.requests.map((r) => r.status)).toEqual(['partially_paid', 'paid'])
    expect(mockCreatePayoutSetEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        legs: [
          expect.objectContaining({ requestId: REQUEST_ID, amount: 2500 }),
          expect.objectContaining({ requestId: REQUEST_ID_2, amount: 2250 }),
        ],
      }),
      expect.any(Function),
    )
    const requestUpdates = findCalls('rot_rut_payout_requests', 'update').map((c) => c[0])
    expect(requestUpdates).toEqual([
      { settlement_journal_entry_id: 'je-set', status: 'partially_paid', decided_total: 2500 },
      expect.objectContaining({ settlement_journal_entry_id: 'je-set', status: 'paid', decided_total: 2250 }),
    ])
    // Only the fully paid begäran mirrors requested_amount onto its items.
    expect(
      findCalls('rot_rut_payout_request_items', 'eq').filter((c) => c[0] === 'request_id'),
    ).toEqual([['request_id', REQUEST_ID_2]])
    expect(findCalls('rot_rut_payout_request_items', 'update').map((c) => c[0])).toEqual([
      { decided_amount: 2250 },
    ])
    // Both carry a voucher now, so both retire their sibling hints.
    expect(mockClearSuggestions).toHaveBeenCalledTimes(2)
  })

  it('rounds only the fully paid leg of a bundle with a reduced beslut', async () => {
    enqueue({
      data: [
        makeRequestRow({ decided_total: 2500, decided_at: '2026-07-01T00:00:00Z' }),
        makeSecondRequestRow(),
      ],
    })
    mockCreatePayoutSetEntry.mockResolvedValue({ id: 'je-set' })
    mockGetPayoutOreRounding.mockResolvedValue({ rounding: 0.75, invoiceCount: 1 })
    enqueue({
      data: makeRequestRow({ status: 'partially_paid', settlement_journal_entry_id: 'je-set', decided_total: 2500 }),
    })
    enqueue({
      data: makeSecondRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-set', decided_total: 2250 }),
    })
    enqueue({ data: [] })

    await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', { ...setParams, amount: 4750 })

    expect(mockGetPayoutOreRounding).toHaveBeenCalledTimes(1)
    expect(mockGetPayoutOreRounding).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ id: REQUEST_ID_2 }),
      2250,
    )
    expect(mockCreatePayoutSetEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        legs: [
          expect.objectContaining({ requestId: REQUEST_ID, amount: 2500, oreRounding: 0 }),
          expect.objectContaining({ requestId: REQUEST_ID_2, amount: 2250, oreRounding: 0.75 }),
        ],
      }),
      expect.any(Function),
    )
  })

  it('surfaces an engine failure as a raw error without touching any request', async () => {
    enqueue({ data: [makeRequestRow(), makeSecondRequestRow()] })
    mockCreatePayoutSetEntry.mockRejectedValue(new Error('No open fiscal period'))
    const outcome = await settleRotRutPayoutRequestSet(supabase, 'user-1', 'company-1', setParams)
    expect(outcome).toMatchObject({ ok: false, kind: 'error', stage: 'book' })
    expect(findCalls('rot_rut_payout_requests', 'update')).toEqual([])
  })
})

// Issue #93: a set-off on the skattekonto is the payout, booked by the
// skattekonto booking with the payout's lines; this points the begäran at it
// with the settle's own writes.
describe('attachRotRutPayoutVoucher', () => {
  it('settles the begäran on the verifikat with the CAS, mirrors a full payout and clears hints', async () => {
    enqueue({ data: makeRequestRow() }) // request read
    enqueue({ data: makeRequestRow({ status: 'paid', settlement_journal_entry_id: 'je-skv' }) }) // CAS update
    enqueue({ data: [{ id: 'item-1', requested_amount: 3000 }] }) // mirror read
    enqueue({ data: null }) // mirror write

    const outcome = await attachRotRutPayoutVoucher(supabase, 'company-1', {
      requestId: REQUEST_ID,
      journalEntryId: 'je-skv',
      amount: 3000,
    })

    expect(outcome).toMatchObject({ ok: true, fullyPaid: true, request: { status: 'paid' } })
    expect(findCall('rot_rut_payout_requests', 'update')?.[0]).toMatchObject({
      settlement_journal_entry_id: 'je-skv',
      status: 'paid',
      decided_total: 3000,
    })
    expect(findCalls('rot_rut_payout_requests', 'is')).toContainEqual(['settlement_journal_entry_id', null])
    expect(mockClearSuggestions).toHaveBeenCalledWith(supabase, 'company-1', 'rot_rut_payout_request', REQUEST_ID, {
      exceptTransactionId: null,
    })
  })

  it('refuses a begäran that is already settled or lost the CAS, and one not found', async () => {
    enqueue({ data: makeRequestRow({ settlement_journal_entry_id: 'je-bank' }) })
    expect(
      await attachRotRutPayoutVoucher(supabase, 'company-1', { requestId: REQUEST_ID, journalEntryId: 'je-skv', amount: 3000 }),
    ).toEqual({ ok: false, kind: 'code', code: 'ROT_RUT_SETTLE_INVALID_STATE' })

    enqueue({ data: makeRequestRow() })
    enqueue({ data: null }) // CAS lost
    expect(
      await attachRotRutPayoutVoucher(supabase, 'company-1', { requestId: REQUEST_ID, journalEntryId: 'je-skv', amount: 3000 }),
    ).toEqual({ ok: false, kind: 'code', code: 'ROT_RUT_SETTLE_RACE' })

    enqueue({ data: null })
    expect(
      await attachRotRutPayoutVoucher(supabase, 'company-1', { requestId: REQUEST_ID, journalEntryId: 'je-skv', amount: 3000 }),
    ).toEqual({ ok: false, kind: 'code', code: 'ROT_RUT_REQUEST_NOT_FOUND' })
    expect(mockCreatePayoutEntry).not.toHaveBeenCalled()
  })

  it('tells a cancelled or rejected begäran from one another verifikat settled', async () => {
    for (const status of ['cancelled', 'rejected']) {
      enqueue({ data: makeRequestRow({ status }) })
      expect(
        await attachRotRutPayoutVoucher(supabase, 'company-1', { requestId: REQUEST_ID, journalEntryId: 'je-skv', amount: 3000 }),
      ).toEqual({ ok: false, kind: 'code', code: 'ROT_RUT_REQUEST_CANCELLED_OR_REJECTED' })
    }
    // Settled by another verifikat: that stays the answer, whatever the status.
    enqueue({ data: makeRequestRow({ status: 'cancelled', settlement_journal_entry_id: 'je-bank' }) })
    expect(
      await attachRotRutPayoutVoucher(supabase, 'company-1', { requestId: REQUEST_ID, journalEntryId: 'je-skv', amount: 3000 }),
    ).toEqual({ ok: false, kind: 'code', code: 'ROT_RUT_SETTLE_INVALID_STATE' })
    expect(findCall('rot_rut_payout_requests', 'update')).toBeUndefined()
  })

  it('a failed settle write names the begäran as it was read, so a caller can put it back', async () => {
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    enqueue({ data: makeRequestRow() })
    enqueue({ data: null, error: timeout }) // CAS write fails
    expect(
      await attachRotRutPayoutVoucher(supabase, 'company-1', { requestId: REQUEST_ID, journalEntryId: 'je-skv', amount: 3000 }),
    ).toEqual({
      ok: false,
      kind: 'error',
      error: timeout,
      previous: expect.objectContaining({ id: REQUEST_ID, status: 'submitted', decided_total: null, decided_at: null }),
    })

    // A failed read wrote nothing: nothing to put back.
    enqueue({ data: null, error: timeout })
    const unread = await attachRotRutPayoutVoucher(supabase, 'company-1', { requestId: REQUEST_ID, journalEntryId: 'je-skv', amount: 3000 })
    expect(unread).toEqual({ ok: false, kind: 'error', error: timeout })
  })
})

describe('releaseRotRutPayoutVoucher', () => {
  it('puts back what the settle wrote, only on a begäran this verifikat settled', async () => {
    enqueue({ data: null, error: null })
    const previous = makeRequestRow({ status: 'approved', decided_total: 2800, decided_at: '2026-10-01T00:00:00Z' }) as PayoutRequestRow

    expect(await releaseRotRutPayoutVoucher(supabase, 'company-1', { previous, journalEntryId: 'je-skv' })).toEqual({ error: null })

    expect(findCall('rot_rut_payout_requests', 'update')?.[0]).toEqual({
      settlement_journal_entry_id: null,
      status: 'approved',
      decided_total: 2800,
      decided_at: '2026-10-01T00:00:00Z',
    })
    expect(findCalls('rot_rut_payout_requests', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', 'company-1'],
        ['id', REQUEST_ID],
        ['settlement_journal_entry_id', 'je-skv'],
      ]),
    )
  })

  it('answers a failed write', async () => {
    enqueue({ data: null, error: { code: '08006', message: 'connection failure' } })
    const outcome = await releaseRotRutPayoutVoucher(supabase, 'company-1', { previous: makeRequestRow() as PayoutRequestRow, journalEntryId: 'je-skv' })
    expect(outcome.error).toMatchObject({ code: '08006' })
  })
})
