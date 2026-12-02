/**
 * planBatchRotRutPayouts (lib/invoices/batch-rot-rut-payouts.ts): the lines a
 * begäran's payout books in a samlingsinbetalning are the settle flow's own
 * (buildRotRutPayoutLines, planRotRutPayoutLegs) without the bank leg, and
 * what the RPC would refuse under its locks is refused here first. The öre
 * and the second step are stubbed (each has its own suite); the line builder
 * is the real one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const { mockOre, mockRecognition } = vi.hoisted(() => ({ mockOre: vi.fn(), mockRecognition: vi.fn() }))
vi.mock('@/lib/invoices/rot-rut-receivable', () => ({
  getPayoutOreRounding: (...args: unknown[]) => mockOre(...args),
}))
vi.mock('@/lib/invoices/rot-rut-payout-recognition', () => ({
  getPayoutRecognition: (...args: unknown[]) => mockRecognition(...args),
}))
const { mockClearHints } = vi.hoisted(() => ({ mockClearHints: vi.fn(async () => undefined) }))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: mockClearHints,
}))

import { batchRotRutPayoutDoor, clearSettledRotRutPayoutHints, planBatchRotRutPayouts } from '../batch-rot-rut-payouts'

const REQ_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REQ_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const INV_PAID = '11111111-1111-4111-8111-111111111111'
const INV_IN_BATCH = '22222222-2222-4222-8222-222222222222'
/** A kontantmetoden sale in the batch that leaves its deduction share unbooked (two steps). */
const DEFERRED_SALE = { [INV_IN_BATCH]: [{ account_number: '3001' }, { account_number: '2611' }] }

function request(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `RUT ${id.slice(0, 4)}`,
    deduction_type: 'rut',
    status: 'submitted',
    requested_total: 1250,
    decided_total: null,
    decided_at: null,
    settlement_journal_entry_id: null,
    ...overrides,
  }
}

function plan(
  tables: { requests?: unknown[]; items?: unknown[]; invoices?: unknown[]; requestsError?: unknown },
  params: Partial<Parameters<typeof planBatchRotRutPayouts>[2]> = {},
) {
  const { supabase, calls } = createTableMockSupabase({
    rot_rut_payout_requests: { data: tables.requests ?? [request(REQ_A)], error: tables.requestsError ?? null },
    rot_rut_payout_request_items: { data: tables.items ?? [{ request_id: REQ_A, invoice_id: INV_PAID }], error: null },
    invoices: { data: tables.invoices ?? [], error: null },
  })
  const outcome = planBatchRotRutPayouts(supabase as unknown as SupabaseClient, 'company-1', {
    payouts: [{ request_id: REQ_A, amount: 1250 }],
    paymentDate: '2026-11-24',
    invoiceIds: [INV_IN_BATCH],
    cashLines: {},
    ...params,
  })
  return { outcome, calls }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockOre.mockResolvedValue({ rounding: 0, invoiceCount: 0 })
  mockRecognition.mockResolvedValue({ ok: true, recognition: null })
})

describe('planBatchRotRutPayouts: the lines', () => {
  it('faktureringsmetoden: the begäran credits 1513 with what Skatteverket paid, the bank leg left to the RPC', async () => {
    const { outcome } = plan({})
    const result = await outcome
    expect(result).toEqual({
      ok: true,
      payouts: [
        {
          request_id: REQ_A,
          amount: 1250,
          lines: [
            {
              account_number: '1513',
              debit_amount: 0,
              credit_amount: 1250,
              line_description: `Utbetalning RUT-avdrag från Skatteverket (RUT ${REQ_A.slice(0, 4)})`,
            },
          ],
        },
      ],
      recognisedVatSek: { [REQ_A]: 0 },
    })
    // The legs are read as of the row's date, as the settle flow reads them.
    expect(mockRecognition).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ id: REQ_A }), 1250, '2026-11-24')
  })

  it('a fully paid begäran clears its öre: Dr 3740, Cr 1513 for the receivable, crediting net the paid sum', async () => {
    mockOre.mockResolvedValue({ rounding: 0.4, invoiceCount: 2 })
    const result = await plan({}).outcome
    if (!result.ok || !('payouts' in result)) throw new Error('expected a plan')
    expect(result.payouts[0]!.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['3740', 0.4, 0],
      ['1513', 0, 1250.4],
    ])
    expect(result.payouts[0]!.amount).toBe(1250)
  })

  it("kontantmetoden: the deferred share's försäljning and moms in place of 1513, its moms for the event", async () => {
    mockRecognition.mockResolvedValue({
      ok: true,
      recognition: {
        amount: 1250,
        lines: [
          { account_number: '3001', debit_amount: 0, credit_amount: 1000, line_description: 'Försäljning' },
          { account_number: '2611', debit_amount: 0, credit_amount: 250, line_description: 'Utgående moms 25 %' },
        ],
        invoices: [{ invoiceId: INV_PAID, paid: 1250 }],
      },
    })
    const result = await plan({}).outcome
    if (!result.ok || !('payouts' in result)) throw new Error('expected a plan')
    expect(result.payouts[0]!.lines.map((l) => [l.account_number, l.credit_amount])).toEqual([
      ['3001', 1000],
      ['2611', 250],
    ])
    expect(result.recognisedVatSek).toEqual({ [REQ_A]: 250 })
  })

  it('a lower beslut recorded: the begäran is paid at it and clears no öre', async () => {
    const result = await plan(
      { requests: [request(REQ_A, { decided_total: '1000.00', status: 'partially_paid' })] },
      { payouts: [{ request_id: REQ_A, amount: 1000 }] },
    ).outcome
    expect(result).toMatchObject({ ok: true, payouts: [{ request_id: REQ_A, amount: 1000 }] })
    expect(mockOre).not.toHaveBeenCalled()
  })

  it('several begäran keep the order given, one set of lines each', async () => {
    const result = await plan(
      {
        requests: [request(REQ_B, { requested_total: 500 }), request(REQ_A)],
        items: [
          { request_id: REQ_A, invoice_id: INV_PAID },
          { request_id: REQ_B, invoice_id: '33333333-3333-4333-8333-333333333333' },
        ],
      },
      {
        payouts: [
          { request_id: REQ_A, amount: 1250 },
          { request_id: REQ_B, amount: 500 },
        ],
      },
    ).outcome
    if (!result.ok || !('payouts' in result)) throw new Error('expected a plan')
    expect(result.payouts.map((p) => [p.request_id, p.amount])).toEqual([
      [REQ_A, 1250],
      [REQ_B, 500],
    ])
  })
})

describe('planBatchRotRutPayouts: refusals before anything is written', () => {
  it('the same begäran twice', async () => {
    const result = await plan(
      {},
      {
        payouts: [
          { request_id: REQ_A, amount: 1250 },
          { request_id: REQ_A, amount: 1250 },
        ],
      },
    ).outcome
    expect(result).toEqual({ ok: false, code: 'BATCH_ROT_RUT_INVALID', details: { request_id: REQ_A, reason: 'duplicate_request' } })
  })

  it('a begäran that is not there', async () => {
    expect(await plan({ requests: [] }).outcome).toEqual({
      ok: false,
      code: 'BATCH_ROT_RUT_REQUEST_NOT_FOUND',
      details: { request_ids: [REQ_A] },
    })
  })

  it('a begäran already settled, cancelled or rejected', async () => {
    expect(await plan({ requests: [request(REQ_A, { settlement_journal_entry_id: 'je-1' })] }).outcome).toMatchObject({
      ok: false,
      code: 'BATCH_ROT_RUT_REQUEST_NOT_OPEN',
      details: { request_id: REQ_A, already_settled: true },
    })
    for (const status of ['cancelled', 'rejected']) {
      expect(await plan({ requests: [request(REQ_A, { status })] }).outcome).toMatchObject({
        ok: false,
        code: 'BATCH_ROT_RUT_REQUEST_NOT_OPEN',
        details: { status, already_settled: false },
      })
    }
  })

  it('an amount other than what Skatteverket decided', async () => {
    const result = await plan(
      { requests: [request(REQ_A, { decided_total: 1000 })] },
      { payouts: [{ request_id: REQ_A, amount: 1250 }] },
    ).outcome
    expect(result).toEqual({
      ok: false,
      code: 'BATCH_ROT_RUT_AMOUNT',
      details: { request_id: REQ_A, amount: 1250, expected_amount: 1000 },
    })
    expect(mockRecognition).not.toHaveBeenCalled()
  })

  it('a begäran with an invoice the batch also allocates', async () => {
    const result = await plan({ items: [{ request_id: REQ_A, invoice_id: INV_IN_BATCH }] }).outcome
    expect(result).toEqual({
      ok: false,
      code: 'BATCH_ROT_RUT_INVOICE_IN_BATCH',
      details: { request_id: REQ_A, invoice_id: INV_IN_BATCH },
    })
  })

  it('a 1513 line beside the kontantmetoden sale of an invoice with a deduction', async () => {
    const result = await plan(
      { invoices: [{ id: INV_IN_BATCH, deduction_total: '500.00', items: [] }] },
      { cashLines: DEFERRED_SALE },
    ).outcome
    expect(result).toEqual({
      ok: false,
      code: 'BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE',
      details: { invoice_id: INV_IN_BATCH },
    })
  })

  it('a sale whose own lines already debit 1513 reads as the 1513 path anyway: the payout passes, nothing read', async () => {
    const { outcome, calls } = plan(
      { invoices: [{ id: INV_IN_BATCH, deduction_total: 500, items: [] }] },
      {
        cashLines: {
          [INV_IN_BATCH]: [{ account_number: '1513' }, { account_number: '3001' }, { account_number: '2611' }],
        },
      },
    )
    expect((await outcome).ok).toBe(true)
    expect(calls.some((call) => call.table === 'invoices')).toBe(false)
  })

  it('a row marked with a deduction counts, an ordinary sale does not', async () => {
    const marked = await plan(
      { invoices: [{ id: INV_IN_BATCH, deduction_total: 0, items: [{ deduction_type: 'rut' }] }] },
      { cashLines: DEFERRED_SALE },
    ).outcome
    expect(marked).toMatchObject({ ok: false, code: 'BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE' })

    const ordinary = await plan(
      { invoices: [{ id: INV_IN_BATCH, deduction_total: 0, items: [{ deduction_type: null }] }] },
      { cashLines: DEFERRED_SALE },
    ).outcome
    expect(ordinary.ok).toBe(true)
  })

  it('the second step with no recognition lines beside a deduction sale books no 1513 and passes', async () => {
    mockRecognition.mockResolvedValue({
      ok: true,
      recognition: {
        amount: 1250,
        lines: [
          { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
          { account_number: '2611', debit_amount: 0, credit_amount: 250 },
        ],
        invoices: [{ invoiceId: INV_PAID, paid: 1250 }],
      },
    })
    const { outcome, calls } = plan(
      { invoices: [{ id: INV_IN_BATCH, deduction_total: 500, items: [] }] },
      { cashLines: DEFERRED_SALE },
    )
    expect((await outcome).ok).toBe(true)
    // No 1513 line: the invoices are not read at all.
    expect(calls.some((call) => call.table === 'invoices')).toBe(false)
  })

  it('a beslut over several invoices recorded as one total, as the settle flow refuses it', async () => {
    mockRecognition.mockResolvedValue({ ok: false, code: 'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN', details: { request_id: REQ_A } })
    expect(await plan({}).outcome).toEqual({
      ok: false,
      code: 'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN',
      details: { request_id: REQ_A },
    })
  })

  it('more lines for one begäran than a samlingsverifikat takes: BATCH_ROT_RUT_TOO_MANY_LINES on the dry run too', async () => {
    mockRecognition.mockResolvedValue({
      ok: true,
      recognition: {
        amount: 201,
        lines: Array.from({ length: 201 }, () => ({ account_number: '3001', debit_amount: 0, credit_amount: 1 })),
        invoices: [{ invoiceId: INV_PAID, paid: 201 }],
      },
    })
    const result = await plan(
      { requests: [request(REQ_A, { requested_total: 201 })] },
      { payouts: [{ request_id: REQ_A, amount: 201 }] },
    ).outcome
    expect(result).toEqual({
      ok: false,
      code: 'BATCH_ROT_RUT_TOO_MANY_LINES',
      details: { request_id: REQ_A, lines: 201, max: 200 },
    })
  })

  it('a request id in upper case finds its begäran, as the RPC compares ids', async () => {
    const result = await plan({}, { payouts: [{ request_id: REQ_A.toUpperCase(), amount: 1250 }] }).outcome
    expect(result).toMatchObject({ ok: true, payouts: [{ request_id: REQ_A }] })
  })

  it('a failed read is an error, never a refusal', async () => {
    const result = await plan({ requestsError: { message: 'timeout' } }).outcome
    expect(result).toEqual({ ok: false, error: { message: 'timeout' } })
  })
})

describe('batchRotRutPayoutDoor: what the batch door hands matchTransactionBatch', () => {
  it('plans with planBatchRotRutPayouts and retires every other row\'s hint at each settled begäran', async () => {
    expect(batchRotRutPayoutDoor.plan).toBe(planBatchRotRutPayouts)
    expect(batchRotRutPayoutDoor.settled).toBe(clearSettledRotRutPayoutHints)
    const supabase = {} as SupabaseClient
    await clearSettledRotRutPayoutHints(supabase, 'company-1', [REQ_A, REQ_B], 'tx-1')
    expect(mockClearHints.mock.calls).toEqual([
      [supabase, 'company-1', 'rot_rut_payout_request', REQ_A, { exceptTransactionId: 'tx-1' }],
      [supabase, 'company-1', 'rot_rut_payout_request', REQ_B, { exceptTransactionId: 'tx-1' }],
    ])
  })
})
