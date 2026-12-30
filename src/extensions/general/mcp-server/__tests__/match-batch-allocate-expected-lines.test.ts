/**
 * gnubok_match_batch_allocate: the staged preview carries the verifikat rows
 * approval will post (expected_lines).
 *
 * An API customer's review flow must approve exact konto, debet, kredit and
 * date before approve_pending_operation runs. Aggregates alone (count, total)
 * cannot be reviewed against the ledger. The tool is generated from the
 * operation transactions.match-batch: the rows are its dry run's
 * (lib/transactions/match-batch.ts through lib/invoices/batch-allocation-
 * preview.ts, which mirrors the RPC), the same answer v1's ?dry_run=true gives.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

// The sale-first rule (defer_invoice_booking) has its own suites
// (lib/invoices/__tests__/sale-first.test.ts and the deferred-door tests);
// here no invoice needs its sale booked first.
// The gate has its own door test (src/lib/transactions/__tests__/match-batch-booked-row.test.ts);
// this suite queues what follows it.
vi.mock('@/lib/transactions/is-booked', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/is-booked')>()),
  decideBankRowRebookingById: vi.fn(async () => ({ outcome: 'open' })),
}))

vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planSaleBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
}))
// The registration-first rule (defer_invoice_booking) has its own suites
// (registration-first.test.ts and the deferred-door tests); here no invoice
// needs its registration booked first.
vi.mock('@/lib/supplier-invoices/registration-first', () => ({
  planRegistrationBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planRegistrationBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  bookRegistrationBeforeSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryId: null,
    bookedHere: false,
    warnings: [],
  })),
  planRegistrationsBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
  bookRegistrationsBeforeBatchSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryIds: {},
    postedJournalEntryIds: {},
    warnings: [],
  })),
}))
// The bank payment read (lib/payments/orders/signed-payment.ts) has its own
// suites (its module's, and operations/match-batch-bank-payment): mocked so it
// consumes no slot in the queued Supabase mock.
vi.mock('@/lib/payments/orders/signed-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/signed-payment')>()),
  checkBankHeldPayments: vi.fn(async () => ({ payments: [], warnings: [], failed: false })),
}))
// The filed-momsperiod note (lib/pending-operations/filed-vat-note.ts, tested
// there) reads the filing record at staging: stubbed, so the queued reads stay
// the tool's own.
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({ stagedFiledVatNote: async () => null }))
import { createQueuedMockSupabase } from '@/tests/helpers'

const { mockDetectSet } = vi.hoisted(() => ({ mockDetectSet: vi.fn() }))
vi.mock('@/lib/invoices/duplicate-payment-detection', () => ({
  detectExplainingVoucherSetForTransaction: mockDetectSet,
  detectDuplicatePaymentVoucher: vi.fn(async () => null),
}))

// Kontantmetoden guard (lib/invoices/batch-cash-method-guard.ts). Mocked so
// it consumes no slot in the queued Supabase mock; defaults to "nothing
// unbooked" (accrual). Its own query shape is pinned by
// lib/invoices/__tests__/batch-cash-method-guard.test.ts.
const { mockFindCashUnbooked } = vi.hoisted(() => ({
  mockFindCashUnbooked: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, unbooked: [] })),
}))
// planBatchCashLines: unbooked invoices the samlingsverifikat cannot book
// (here: an installment); its lines are pinned by
// lib/invoices/__tests__/batch-cash-method-lines.test.ts.
const { mockPlanCashLines } = vi.hoisted(() => ({
  mockPlanCashLines: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: false, unsupported: 'partial_payment' })),
}))
vi.mock('@/lib/invoices/batch-cash-method-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/batch-cash-method-guard')>()),
  findCashMethodUnbookedAllocations: mockFindCashUnbooked,
  planBatchCashLines: mockPlanCashLines,
}))

import { tools } from '../server'

const allocate = tools.find((t) => t.name === 'gnubok_match_batch_allocate')!

const TX_ID = '11111111-1111-4111-8111-111111111111'
const INV_A = '22222222-2222-4222-8222-222222222222'
const INV_B = '33333333-3333-4333-8333-333333333333'
const SI_A = '44444444-4444-4444-8444-444444444444'

/** resolveSettlementAccount: the row's cash_account_id resolves to this ledger account. */
function enqueueBankAccount(enqueue: (r: { data?: unknown; error?: unknown }) => void, ledgerAccount: string) {
  enqueue({ data: { ledger_account: ledgerAccount, currency: 'SEK' }, error: null }) // cash_accounts
}

function enqueueStage(enqueue: (r: { data?: unknown; error?: unknown }) => void) {
  enqueue({ data: { bookkeeping_locked_through: null }, error: null }) // company_settings
  enqueue({ data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null }) // fiscal_periods
  enqueue({ data: { id: 'op-batch-1' }, error: null }) // pending_operations insert
}

type Staged = { staged: boolean; preview: Record<string, unknown>; next?: { description: string } }

beforeEach(() => {
  vi.clearAllMocks()
  mockDetectSet.mockResolvedValue(null)
})

describe('gnubok_match_batch_allocate: expected_lines in the staged preview', () => {
  it('customer batch: one Cr 1510 row per invoice in id order, Dr 1930 for the receipt, persisted in preview_data', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    // Only fakturor carry a receivable (the document-type check).
    enqueue({ data: [{ id: INV_B, document_type: 'invoice' }, { id: INV_A, document_type: 'invoice' }], error: null })
    enqueue({
      data: { id: TX_ID, description: 'BGGIRERING', merchant_name: null, amount: 88250, currency: 'SEK', date: '2026-07-31', journal_entry_id: null, cash_account_id: 'ca-1' },
      error: null,
    })
    enqueue({
      data: [
        { id: INV_B, currency: 'SEK', exchange_rate: null, remaining_amount: 25750, total: 25750 },
        { id: INV_A, currency: 'SEK', exchange_rate: null, remaining_amount: 62500, total: 62500 },
      ],
      error: null,
    })
    enqueueBankAccount(enqueue, '1930')
    enqueueStage(enqueue)

    const result = (await allocate.execute(
      {
        transaction_id: TX_ID,
        allocations: [
          { kind: 'customer_invoice', invoice_id: INV_B, amount: 25750 },
          { kind: 'customer_invoice', invoice_id: INV_A, amount: 62500 },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' } as never,
    )) as Staged

    expect(result.staged).toBe(true)
    expect(result.preview.expected_entry_date).toBe('2026-07-31')
    expect(result.preview.expected_description).toBe('Samlingsinbetalning 2026-07-31')
    expect(result.preview.expected_fx).toBe('none')
    expect(result.preview.expected_lines_balanced).toBe(true)
    expect(result.preview.expected_lines).toEqual([
      { account_number: '1510', description: 'Kundfaktura 1 av 2', debit: 0, credit: 62500 },
      { account_number: '1510', description: 'Kundfaktura 2 av 2', debit: 0, credit: 25750 },
      { account_number: '1930', description: 'Inbetalning 2026-07-31', debit: 88250, credit: 0 },
    ])
    // The approval card reads the persisted row, so the rows must be there too.
    const inserted = findCall('pending_operations', 'insert')?.[0] as { preview_data: Record<string, unknown> }
    expect(inserted.preview_data.expected_lines).toEqual(result.preview.expected_lines)
    // GDPR posture unchanged: no invoice ids or numbers in the preview.
    expect(JSON.stringify(result.preview)).not.toContain(INV_A)
    expect(result.next?.description).toContain('expected_lines')
    // The approver recognises the row, and the queue title says what is split.
    expect(result.preview).toMatchObject({
      transaction_description: 'BGGIRERING',
      transaction_amount: 88250,
      transaction_currency: 'SEK',
      transaction_date: '2026-07-31',
      allocations_count: 2,
      allocations_kind: 'customer_invoice',
      total_allocated: 88250,
    })
    expect((inserted as unknown as { title: string }).title).toBe('Fördela: BGGIRERING → 2 kundfakturor')
    expect(findCall('pending_operations', 'insert')?.[0]).toMatchObject({ operation_type: 'match_batch_allocate' })
  })

  // Issue #3097: the bank row sits on a cash account booked on 1931; the RPC
  // credits 1931 (capture_bank_booking_context), so the preview must too.
  it("supplier batch: Dr 2440 per bill, Cr the row's own bank account (1931) for the payment", async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: { id: TX_ID, description: 'LB UTBET', merchant_name: null, amount: -1250, currency: 'SEK', date: '2026-08-05', journal_entry_id: null, cash_account_id: 'ca-1' },
      error: null,
    })
    // 1 249,60 owed, 1 250 paid: the öre lands on 3740 (issue #1717).
    enqueue({ data: [{ id: SI_A, currency: 'SEK', exchange_rate: null, remaining_amount: 1249.6, total: 1249.6 }], error: null })
    enqueueBankAccount(enqueue, '1931')
    enqueueStage(enqueue)

    const result = (await allocate.execute(
      { transaction_id: TX_ID, allocations: [{ kind: 'supplier_invoice', supplier_invoice_id: SI_A, amount: 1250 }] },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' } as never,
    )) as Staged

    expect(result.preview.expected_lines).toEqual([
      { account_number: '2440', description: 'Leverantörsfaktura 1 av 1', debit: 1249.6, credit: 0 },
      { account_number: '3740', description: 'Öresavrundning', debit: 0.4, credit: 0 },
      { account_number: '1931', description: 'Utbetalning 2026-08-05', debit: 0, credit: 1250 },
    ])
    expect(result.preview.expected_lines_balanced).toBe(true)
    // One bill: the RPC's single-invoice header wording (feedback 708521),
    // without the number and supplier name it appends.
    expect(result.preview.expected_description).toBe('Utbetalning leverantörsfaktura')
    // Resolved from the transaction's own cash account, in this company.
    expect(findCalls('cash_accounts', 'eq')).toEqual(
      expect.arrayContaining([['id', 'ca-1'], ['company_id', 'company-1']]),
    )
  })

  // Issue #131: a payout net of the provider's fee. The approver sees the fee
  // line among the rows approval posts, and the fee total beside the invoices.
  it('fee rows: the fee on 6570 in expected_lines and total_fees, the invoices settled in full', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: INV_A, document_type: 'invoice' }, { id: INV_B, document_type: 'invoice' }], error: null })
    enqueue({
      data: { id: TX_ID, description: 'STRIPE PAYOUT', merchant_name: null, amount: 8500, currency: 'SEK', date: '2026-06-30', journal_entry_id: null, cash_account_id: 'ca-1' },
      error: null,
    })
    enqueue({
      data: [
        { id: INV_A, currency: 'SEK', exchange_rate: null, remaining_amount: 6000, total: 6000 },
        { id: INV_B, currency: 'SEK', exchange_rate: null, remaining_amount: 4000, total: 4000 },
      ],
      error: null,
    })
    enqueue({ data: [{ account_number: '6570' }], error: null }) // chart_of_accounts
    enqueueBankAccount(enqueue, '1930')
    enqueueStage(enqueue)

    const result = (await allocate.execute(
      {
        transaction_id: TX_ID,
        allocations: [
          { kind: 'customer_invoice', invoice_id: INV_A, amount: 6000 },
          { kind: 'customer_invoice', invoice_id: INV_B, amount: 4000 },
        ],
        fees: [{ account: '6570', amount: 1500, description: 'Stripe juni' }],
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' } as never,
    )) as Staged

    expect(result.staged).toBe(true)
    expect(result.preview.expected_lines).toEqual([
      { account_number: '1510', description: 'Kundfaktura 1 av 2', debit: 0, credit: 6000 },
      { account_number: '1510', description: 'Kundfaktura 2 av 2', debit: 0, credit: 4000 },
      { account_number: '6570', description: 'Stripe juni', debit: 1500, credit: 0 },
      { account_number: '1930', description: 'Inbetalning 2026-06-30', debit: 8500, credit: 0 },
    ])
    expect(result.preview).toMatchObject({ total_allocated: 10000, total_fees: 1500, expected_lines_balanced: true })
    expect(findCalls('chart_of_accounts', 'eq')).toEqual(expect.arrayContaining([['company_id', 'company-1'], ['is_active', true]]))
    const inserted = findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }
    // Approval runs the same operation on the stored params: the fee rows travel with them.
    expect(inserted.params).toMatchObject({ fees: [{ account: '6570', amount: 1500, description: 'Stripe juni' }] })
  })

  // crm#1954: a supplier payment that also pays invoices registered in the
  // bookkeeping kept before. The approver sees the 2440 debit for that debt.
  it('supplier debt rows: the old debt on 2440 in expected_lines and total_debts, the params carry the rows', async () => {
    const SI_B = '55555555-5555-4555-8555-555555555555'
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: { id: TX_ID, description: 'INTERNET BET 1', merchant_name: null, amount: -28546.5, currency: 'SEK', date: '2026-11-18', journal_entry_id: null, cash_account_id: 'ca-1' },
      error: null,
    })
    enqueue({
      data: [
        { id: SI_A, currency: 'SEK', exchange_rate: null, remaining_amount: 6000, total: 6000 },
        { id: SI_B, currency: 'SEK', exchange_rate: null, remaining_amount: 4000, total: 4000 },
      ],
      error: null,
    })
    enqueue({ data: [{ account_number: '2440' }], error: null }) // chart_of_accounts
    enqueueBankAccount(enqueue, '1930')
    enqueueStage(enqueue)

    const result = (await allocate.execute(
      {
        transaction_id: TX_ID,
        allocations: [
          { kind: 'supplier_invoice', supplier_invoice_id: SI_A, amount: 6000 },
          { kind: 'supplier_invoice', supplier_invoice_id: SI_B, amount: 4000 },
        ],
        supplier_debts: [{ account: '2440', amount: 18546.5 }],
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' } as never,
    )) as Staged

    expect(result.staged).toBe(true)
    expect(result.preview.expected_lines).toEqual([
      { account_number: '2440', description: 'Leverantörsfaktura 1 av 2', debit: 6000, credit: 0 },
      { account_number: '2440', description: 'Leverantörsfaktura 2 av 2', debit: 4000, credit: 0 },
      { account_number: '2440', description: 'Leverantörsskuld från tidigare bokföring', debit: 18546.5, credit: 0 },
      { account_number: '1930', description: 'Utbetalning 2026-11-18', debit: 0, credit: 28546.5 },
    ])
    expect(result.preview).toMatchObject({ total_allocated: 10000, total_debts: 18546.5, expected_lines_balanced: true })
    const inserted = findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }
    // Approval runs the same operation on the stored params: the debt rows travel with them.
    expect(inserted.params).toMatchObject({ supplier_debts: [{ account: '2440', amount: 18546.5 }] })
  })

  it('fee rows on a class 4 account never stage: a reverse-charge base would reach the momsdeklaration without its VAT', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()
    await expect(
      allocate.execute(
        {
          transaction_id: TX_ID,
          allocations: [{ kind: 'customer_invoice', invoice_id: INV_A, amount: 6000 }],
          fees: [{ account: '4535', amount: 100 }],
        },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' } as never,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('refuses to stage unbooked invoices under kontantmetoden and names the per-invoice route', async () => {
    mockFindCashUnbooked.mockResolvedValueOnce({
      ok: true,
      unbooked: [{ kind: 'customer_invoice', id: INV_A, invoice_number: '231' }],
    })
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: INV_A, document_type: 'invoice' }], error: null })

    await expect(
      allocate.execute(
        { transaction_id: TX_ID, allocations: [{ kind: 'customer_invoice', invoice_id: INV_A, amount: 62500 }] },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' } as never,
      ),
    ).rejects.toMatchObject({
      code: 'BATCH_CASH_METHOD_UNBOOKED_INVOICE',
      message: expect.stringMatching(/Obokförda fakturor: 231\..*gnubok_match_transaction_to_invoice/),
    })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('tells an agent which invoice cannot be paid in part, and why', async () => {
    mockFindCashUnbooked.mockResolvedValueOnce({ ok: true, unbooked: [{ kind: 'customer_invoice', id: INV_A, invoice_number: '231' }] })
    mockPlanCashLines.mockResolvedValueOnce({ ok: false, unsupported: 'tax_deduction', invoiceId: INV_A })
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: INV_A, document_type: 'invoice' }], error: null })
    await expect(
      allocate.execute(
        { transaction_id: TX_ID, allocations: [{ kind: 'customer_invoice', invoice_id: INV_A, amount: 400 }] },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' } as never,
      ),
    ).rejects.toMatchObject({
      code: 'BATCH_CASH_INSTALLMENT_UNSUPPORTED',
      message: expect.stringMatching(/Faktura 231 har ROT- eller RUT-avdrag/),
    })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  // PH 243: one such invoice per call books through the single match
  // (lib/transactions/__tests__/match-batch-single-supplier.test.ts); several
  // on one row are refused with that call as the way through.
  it('routes several unbooked kontantmetoden supplier invoices to one call each, not to the customer-invoice tool (crm#1510)', async () => {
    mockFindCashUnbooked.mockResolvedValueOnce({
      ok: true,
      unbooked: [
        { kind: 'supplier_invoice', id: INV_A, invoice_number: '74' },
        { kind: 'supplier_invoice', id: INV_B, invoice_number: '75' },
      ],
    })
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: INV_A, document_type: 'invoice' }], error: null })

    const refusal = allocate.execute(
      {
        transaction_id: TX_ID,
        allocations: [
          { kind: 'supplier_invoice', supplier_invoice_id: INV_A, amount: 2494 },
          { kind: 'supplier_invoice', supplier_invoice_id: INV_B, amount: 6 },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' } as never,
    )
    await expect(refusal).rejects.toMatchObject({
      code: 'BATCH_CASH_METHOD_UNBOOKED_INVOICE',
      message: expect.stringMatching(/Obokförda fakturor: 74, 75\..*en enda allocation per faktura/),
    })
    await expect(refusal).rejects.not.toMatchObject({ message: expect.stringContaining('gnubok_match_transaction_to_invoice') })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('keeps the tool description inside the catalog budget', () => {
    expect(allocate.description).toContain('expected_lines')
    expect(allocate.description.length).toBeLessThanOrEqual(280)
  })
})
