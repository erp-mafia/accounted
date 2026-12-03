/**
 * matchTransactionBatch (lib/transactions/match-batch.ts) with Skatteverket's
 * ROT/RUT payout in the deposit (input.rot_rut_payouts): the plan
 * (lib/invoices/batch-rot-rut-payouts.ts, its own suite) is stubbed; this
 * suite pins what the door does with it: refusals before anything is
 * written, the RPC's p_payout_lines, the dry run's lines and sums, the
 * answer, and the hints at each settled begäran cleared.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'

vi.mock('@/lib/transactions/is-booked', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/is-booked')>()),
  decideBankRowRebookingById: vi.fn(async () => ({ outcome: 'open' })),
}))
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
  bookSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, journalEntryIds: {}, postedJournalEntryIds: {}, warnings: [] })),
}))
vi.mock('@/lib/invoices/already-explained-guard', () => ({
  guardAlreadyExplained: vi.fn(async () => ({ status: 'clear' })),
  alreadyExplainedDetails: vi.fn(() => ({})),
  describeExplainingSet: vi.fn(() => ''),
  recordExplainedOverride: vi.fn(),
}))
vi.mock('@/lib/invoices/batch-cash-method-guard', () => ({
  findCashMethodUnbookedAllocations: vi.fn(async () => ({ ok: true, unbooked: [] })),
}))

const { mockCommitBatch, mockPlanPayouts, mockClearHints, mockUnresolvable, mockBackfill } = vi.hoisted(() => ({
  mockCommitBatch: vi.fn(),
  mockPlanPayouts: vi.fn(),
  mockClearHints: vi.fn(async () => undefined),
  mockUnresolvable: vi.fn(async (): Promise<string[]> => []),
  mockBackfill: vi.fn(async (): Promise<string[]> => []),
}))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  commitMatchBatchAllocation: mockCommitBatch,
}))
vi.mock('@/lib/bookkeeping/account-validation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: mockUnresolvable,
}))
vi.mock('@/lib/bookkeeping/account-backfill', () => ({ backfillStandardBASAccounts: mockBackfill }))
vi.mock('@/lib/transactions/batch-allocation-events', () => ({ emitBatchAllocationEvents: vi.fn(async () => undefined) }))
vi.mock('@/lib/invoices/clear-settled-batch-allocations', () => ({
  clearSettledBatchAllocationSuggestions: vi.fn(async () => undefined),
}))
vi.mock('@/lib/transactions/inbox-underlag', () => ({ propagateUnderlagForBookedTransaction: vi.fn(async () => undefined) }))
vi.mock('@/lib/collections/forward-hook', () => ({ scheduleCollectionForwardDrain: vi.fn() }))
vi.mock('@/lib/bookkeeping/settlement-account', () => ({ resolveSettlementAccount: vi.fn(async () => '1930') }))

import { transactionsMatchBatch } from '@/lib/operations/transactions'
import { matchTransactionBatch, type BatchRotRutPayoutDoor, type MatchBatchInput } from '../match-batch'

// The invoicing block's planner and settled tail, as the doors hand them in.
const door = { plan: mockPlanPayouts, settled: mockClearHints } as unknown as BatchRotRutPayoutDoor

const TX_ID = '11111111-1111-4111-8111-111111111111'
const INV_A = '22222222-2222-4222-8222-222222222222'
const REQ_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SI_A = '33333333-3333-4333-8333-333333333333'

const INPUT: MatchBatchInput = {
  allocations: [{ kind: 'customer_invoice', invoice_id: INV_A, amount: 3000 }],
  rot_rut_payouts: [{ request_id: REQ_A, amount: 1250 }],
}

const PAYOUT = {
  request_id: REQ_A,
  amount: 1250,
  lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 1250, line_description: 'Utbetalning RUT-avdrag från Skatteverket (RUT 1)' }],
}

const RPC_OK = {
  ok: true,
  tx_id: TX_ID,
  journal_entry_id: 'je-batch',
  voucher_series: 'A',
  voucher_number: 12,
  allocations: [
    { kind: 'customer_invoice', invoice_id: INV_A, payment_id: 'ip-a', status: 'paid', paid_amount: 3000, remaining_amount: 0, amount: 3000 },
  ],
  total_allocated: 3000,
  leftover: 0,
  total_rot_rut_payouts: 1250,
  rot_rut_payouts: [{ request_id: REQ_A, status: 'paid', amount: 1250 }],
}

function setup() {
  const mock = createQueuedMockSupabase()
  const ctx = { supabase: mock.supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') }
  // Step 1: the invoice is a faktura. Step 3r: the row's date.
  mock.enqueue({ data: [{ id: INV_A, document_type: 'invoice' }], error: null })
  mock.enqueue({ data: { date: '2026-11-24' }, error: null })
  return { ...mock, ctx }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockPlanPayouts.mockResolvedValue({ ok: true, payouts: [PAYOUT], recognisedVatSek: { [REQ_A]: 0 } })
  mockCommitBatch.mockResolvedValue({ data: RPC_OK, error: null })
  mockUnresolvable.mockResolvedValue([])
})

describe('matchTransactionBatch: a ROT/RUT payout in the deposit', () => {
  it('plans the payout as of the row, sends its lines to the RPC and answers what it settled', async () => {
    const { ctx } = setup()
    const outcome = await matchTransactionBatch(ctx, TX_ID, INPUT, { rotRutPayouts: door })

    expect(mockPlanPayouts).toHaveBeenCalledWith(ctx.supabase, 'company-1', {
      payouts: INPUT.rot_rut_payouts,
      paymentDate: '2026-11-24',
      invoiceIds: [INV_A],
      cashLines: {},
    })
    expect(mockUnresolvable).toHaveBeenCalledWith(ctx.supabase, 'company-1', ['1513'])
    expect(mockBackfill).toHaveBeenCalledWith(ctx.supabase, 'company-1', 'user-1', ['1513'])
    const [, , , rpcInput] = mockCommitBatch.mock.calls[0]!
    expect(rpcInput).toMatchObject({ transactionId: TX_ID, payoutLines: [PAYOUT] })

    if (!outcome.ok || outcome.dryRun) throw new Error('expected a committed batch')
    expect(outcome.data).toMatchObject({
      journal_entry_id: 'je-batch',
      total_rot_rut_payouts: 1250,
      rot_rut_payouts: [{ request_id: REQ_A, status: 'paid', amount: 1250 }],
    })
    // The begäran is settled: the other rows' hints at it die.
    expect(mockClearHints).toHaveBeenCalledWith(ctx.supabase, 'company-1', [REQ_A], TX_ID)
  })

  it('a door without the payout planner cannot book a payout row: an error, nothing written', async () => {
    const { ctx } = setup()
    const outcome = await matchTransactionBatch(ctx, TX_ID, INPUT)

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(mockPlanPayouts).not.toHaveBeenCalled()
    expect(mockCommitBatch).not.toHaveBeenCalled()
  })

  it('without payout rows nothing is planned and the RPC gets no payout lines', async () => {
    const { ctx } = setup()
    mockCommitBatch.mockResolvedValue({ data: { ...RPC_OK, total_rot_rut_payouts: 0, rot_rut_payouts: [] }, error: null })
    const outcome = await matchTransactionBatch(ctx, TX_ID, { allocations: INPUT.allocations }, { rotRutPayouts: door })

    expect(mockPlanPayouts).not.toHaveBeenCalled()
    expect(mockCommitBatch.mock.calls[0]![3]).not.toHaveProperty('payoutLines')
    if (!outcome.ok || outcome.dryRun) throw new Error('expected a committed batch')
    expect(outcome.data).not.toHaveProperty('rot_rut_payouts')
    expect(mockClearHints).not.toHaveBeenCalled()
  })

  it('a refusal of the plan refuses the batch before anything is written', async () => {
    const { ctx } = setup()
    mockPlanPayouts.mockResolvedValue({
      ok: false,
      code: 'BATCH_ROT_RUT_AMOUNT',
      details: { request_id: REQ_A, amount: 1250, expected_amount: 1000 },
    })
    const outcome = await matchTransactionBatch(ctx, TX_ID, INPUT, { rotRutPayouts: door })

    expect(outcome).toEqual({
      ok: false,
      code: 'BATCH_ROT_RUT_AMOUNT',
      details: { request_id: REQ_A, amount: 1250, expected_amount: 1000 },
    })
    expect(mockBackfill).not.toHaveBeenCalled()
    expect(mockCommitBatch).not.toHaveBeenCalled()
  })

  it('a payout line on an account the chart cannot take: BATCH_ROT_RUT_ACCOUNT_INVALID, nothing written', async () => {
    const { ctx } = setup()
    mockUnresolvable.mockResolvedValue(['3001'])
    const outcome = await matchTransactionBatch(ctx, TX_ID, INPUT, { rotRutPayouts: door })

    expect(outcome).toEqual({ ok: false, code: 'BATCH_ROT_RUT_ACCOUNT_INVALID', details: { accounts: ['3001'] } })
    expect(mockCommitBatch).not.toHaveBeenCalled()
  })

  it('a payout row on a supplier batch is refused before anything is read', async () => {
    const mock = createQueuedMockSupabase()
    const ctx = { supabase: mock.supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') }
    const outcome = await matchTransactionBatch(
      ctx,
      TX_ID,
      {
        allocations: [{ kind: 'supplier_invoice', supplier_invoice_id: SI_A, amount: 1000 }],
        rot_rut_payouts: [{ request_id: REQ_A, amount: 1250 }],
      } as MatchBatchInput,
      { rotRutPayouts: door },
    )

    expect(outcome).toEqual({ ok: false, code: 'BATCH_ROT_RUT_CUSTOMER_ONLY' })
    expect(mock.findCalls('transactions', 'select')).toHaveLength(0)
    expect(mockPlanPayouts).not.toHaveBeenCalled()
    expect(mockCommitBatch).not.toHaveBeenCalled()
  })

  describe('the dry run', () => {
    function queuePreview(enqueue: ReturnType<typeof setup>['enqueue'], txAmount: number) {
      // previewMatchBatch: the transaction, then the invoice.
      enqueue({
        data: { id: TX_ID, description: 'Bankgiro', merchant_name: null, amount: txAmount, currency: 'SEK', date: '2026-11-24', cash_account_id: null },
        error: null,
      })
      enqueue({ data: [{ id: INV_A, currency: 'SEK', exchange_rate: null, remaining_amount: 3000, total: 3000, journal_entry_id: 'je-issue', paid_amount: 0 }], error: null })
    }

    it('shows the payout lines before the bank leg and names the begäran it settles; writes nothing', async () => {
      const { ctx, enqueue } = setup()
      queuePreview(enqueue, 4250)
      const outcome = await matchTransactionBatch(ctx, TX_ID, INPUT, { dryRun: true, rotRutPayouts: door })

      if (!outcome.ok || !outcome.dryRun) throw new Error('expected a dry run')
      expect(outcome.preview).toMatchObject({
        total_allocated: 3000,
        total_rot_rut_payouts: 1250,
        rot_rut_payouts: [{ request_id: REQ_A, amount: 1250 }],
        expected_description: 'Samlingsinbetalning 2026-11-24',
        expected_lines_balanced: true,
      })
      expect(
        (outcome.preview.expected_lines as Array<{ account_number: string; debit: number; credit: number }>).map((l) => [
          l.account_number,
          l.debit,
          l.credit,
        ]),
      ).toEqual([
        ['1510', 0, 3000],
        ['1513', 0, 1250],
        ['1930', 4250, 0],
      ])
      expect(mockBackfill).not.toHaveBeenCalled()
      expect(mockCommitBatch).not.toHaveBeenCalled()
    })

    it('a deposit the invoices and the payouts do not meet: BATCH_AMOUNT_BELOW_TX names the payouts', async () => {
      const { ctx, enqueue } = setup()
      queuePreview(enqueue, 4300)
      const outcome = await matchTransactionBatch(ctx, TX_ID, INPUT, { dryRun: true, rotRutPayouts: door })

      expect(outcome).toEqual({
        ok: false,
        code: 'BATCH_AMOUNT_BELOW_TX',
        details: { total_allocated: 3000, total_rot_rut_payouts: 1250, transaction_amount: 4300 },
      })
    })
  })
})

describe('the agent refused a payout beside a deduction sale', () => {
  it.each(['BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE', 'BATCH_ROT_RUT_TOO_MANY_LINES'])(
    '%s names the three steps that book the row today, by tool',
    (code) => {
      const refusal = transactionsMatchBatch.mcp?.stage?.refusal?.({ code }, {} as never, [])
      expect(refusal?.message).toContain('Koppla befintligt verifikat')
      for (const tool of [
        'gnubok_create_voucher',
        'gnubok_link_rot_rut_payout_voucher',
        'gnubok_mark_invoice_as_paid',
        'gnubok_reconcile_match',
      ]) {
        expect(refusal?.message).toContain(tool)
      }
    },
  )
})
