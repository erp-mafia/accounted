/**
 * transactions.match-batch (the dashboard's and v1's match-batch, the MCP tool
 * gnubok_match_batch_allocate and its approval) on a bank row the bank names as
 * the payment of an invoice that is not in the batch: asked about on a dry run
 * and a booking alike, and booked only with the payment order the refusal named
 * (lib/payments/orders/row-names-payment.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import type { SupabaseClient } from '@supabase/supabase-js'

const { mockCommitBatch } = vi.hoisted(() => ({ mockCommitBatch: vi.fn() }))
vi.mock('@/lib/bookkeeping/engine', () => ({ commitMatchBatchAllocation: mockCommitBatch }))
vi.mock('@/lib/supplier-invoices/registration-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supplier-invoices/registration-first')>()),
  planRegistrationsBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
  bookRegistrationsBeforeBatchSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryIds: {},
    postedJournalEntryIds: {},
    warnings: [],
  })),
}))
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
  bookSalesBeforeBatchSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryIds: {},
    postedJournalEntryIds: {},
    warnings: [],
  })),
}))
vi.mock('@/lib/transactions/batch-allocation-events', () => ({ emitBatchAllocationEvents: vi.fn(async () => undefined) }))
vi.mock('@/lib/invoices/clear-settled-batch-allocations', () => ({
  clearSettledBatchAllocationSuggestions: vi.fn(async () => undefined),
}))
vi.mock('@/lib/transactions/inbox-underlag', () => ({ propagateUnderlagForBookedTransaction: vi.fn(async () => undefined) }))
vi.mock('@/lib/collections/forward-hook', () => ({ scheduleCollectionForwardDrain: vi.fn() }))

import { transactionsMatchBatch } from '@/lib/operations/transactions'
import type { MatchBatchInput } from '@/lib/transactions/match-batch'

const TX_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_SI = '33333333-3333-4333-8333-333333333333'
const SI_ID = '44444444-4444-4444-8444-444444444444'
const CI_ID = '55555555-5555-4555-8555-555555555555'
const ORDER = '66666666-6666-4666-8666-666666666666'
const BANK_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as unknown as Logger
;(log.child as ReturnType<typeof vi.fn>).mockReturnValue(log)

const BATCH = { allocations: [{ kind: 'supplier_invoice', supplier_invoice_id: SI_ID, amount: 1000 }] } as MatchBatchInput

const OTHER_ORDER = {
  id: ORDER,
  purpose: 'supplier_invoice',
  status: 'executed',
  supplier_invoice_id: OTHER_SI,
  requested_execution_date: '2026-11-20',
  amount: 1000,
  currency: 'SEK',
  payee_name: 'Leverantören AB',
  end_to_end_id: 'ACC' + '1'.repeat(32),
  provider_payment_id: BANK_ID,
  supplier_invoice: { supplier_invoice_number: 'F-1000' },
}

function run(input: MatchBatchInput, options: { dryRun: boolean }, order: Record<string, unknown> = OTHER_ORDER) {
  const outgoing = input.allocations[0]?.kind === 'supplier_invoice'
  const invoice = {
    id: outgoing ? SI_ID : CI_ID,
    document_type: 'invoice',
    credited_invoice_id: null,
    credit_notes: [],
    currency: 'SEK',
    exchange_rate: null,
    remaining_amount: 1000,
    total: 1000,
  }
  const mock = createTableMockSupabase({
    invoices: { data: [invoice], error: null },
    supplier_invoices: { data: [invoice], error: null },
    transactions: {
      data: {
        id: TX_ID,
        journal_entry_id: null,
        reconciliation_method: null,
        is_ignored: false,
        currency: 'SEK',
        amount: outgoing ? -1000 : 1000,
        date: '2026-11-20',
        description: `Betalning EndToEndID: ${BANK_ID.replace(/-/g, '')}`,
        original_description: null,
        reference: null,
        end_to_end_id: null,
        merchant_name: null,
        cash_account_id: null,
      },
      error: null,
    },
    transaction_voucher_links: { data: [], error: null },
    journal_entries: { data: [], error: null },
    company_settings: { data: { accounting_method: 'accrual' }, error: null },
    cash_accounts: { data: [], error: null },
    'rpc:document_carried_sek': { data: null, error: null },
    payment_orders: { data: [order], error: null },
  })
  return transactionsMatchBatch.run(
    { supabase: mock.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log },
    { transaction_id: TX_ID, ...input },
    options,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockCommitBatch.mockResolvedValue({
    data: { ok: true, tx_id: TX_ID, journal_entry_id: 'je-batch', voucher_series: 'A', voucher_number: 12, allocations: [], total_allocated: 1000, leftover: 0 },
    error: null,
  })
})

describe('transactions.match-batch on a row the bank names as another payment', () => {
  it.each([{ dryRun: true }, { dryRun: false }])('asks before it books (%o), naming the payment', async (options) => {
    expect(await run(BATCH, options)).toMatchObject({
      ok: false,
      code: 'BANK_ROW_NAMES_OTHER_PAYMENT',
      messageSv: expect.stringContaining('F-1000'),
      details: { payment_order_id: ORDER, supplier_invoice_id: OTHER_SI, supplier_invoice_number: 'F-1000', amount: 1000 },
    })
    expect(mockCommitBatch).not.toHaveBeenCalled()
  })

  it('books with the payment the refusal named, and the dry run tells the approver', async () => {
    const answered = { ...BATCH, expected_payment_order_id: ORDER } as MatchBatchInput
    const dry = await run(answered, { dryRun: true })
    expect(dry).toMatchObject({ ok: true, dryRun: true, preview: { names_other_payment: { payment_order_id: ORDER } } })
    const extras = transactionsMatchBatch.mcp!.stage!.extras!(
      { transaction_id: TX_ID, ...answered } as never,
      (dry as { preview: Record<string, unknown> }).preview,
    ) as { complianceNote?: string }
    expect(extras.complianceNote).toContain('F-1000')

    expect(await run(answered, { dryRun: false })).toMatchObject({ ok: true, data: { journal_entry_id: 'je-batch' } })
  })

  it('does not ask when the payment is of an invoice in the batch, or in a customer batch', async () => {
    expect(await run(BATCH, { dryRun: true }, { ...OTHER_ORDER, supplier_invoice_id: SI_ID })).toMatchObject({ ok: true })
    const customer = { allocations: [{ kind: 'customer_invoice', invoice_id: CI_ID, amount: 1000 }] } as MatchBatchInput
    expect(await run(customer, { dryRun: true })).toMatchObject({ ok: true })
  })

  it('tells an agent both ids in the message: the MCP envelope carries no details', async () => {
    const refused = await run(BATCH, { dryRun: true })
    const error = transactionsMatchBatch.mcp!.stage!.refusal!(refused as never, { transaction_id: TX_ID, ...BATCH } as never)
    expect(error?.message).toContain(`expected_payment_order_id="${ORDER}"`)
    expect(error?.message).toContain(`supplier_invoice_id="${OTHER_SI}"`)
  })
})
