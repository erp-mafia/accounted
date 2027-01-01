/**
 * A proposal that goes past a duplicate warning (allow_duplicate, force) says
 * so on its approval card, with what the check found when it was staged.
 * Without the flag nothing is said. The detections are stubbed (they have
 * their own suites).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const { mockPayment, mockRefund, mockBooking } = vi.hoisted(() => ({ mockPayment: vi.fn(), mockRefund: vi.fn(), mockBooking: vi.fn() }))
vi.mock('@/lib/invoices/active-credit-note', () => ({ invoiceCreditedInFull: vi.fn(async () => false) }))
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
}))
vi.mock('@/lib/invoices/duplicate-payment-candidates', () => ({ findDuplicatePaymentCandidatesForInvoice: mockPayment }))
vi.mock('@/lib/invoices/refund-credit-note', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/refund-credit-note')>()),
  refundCreditNote: mockRefund,
}))
vi.mock('@/lib/transactions/booking-duplicate-detection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: mockBooking,
}))
vi.mock('@/lib/bookkeeping/account-validation', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn().mockResolvedValue({ locked: false }) }))
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => []),
}))
vi.mock('@/lib/pending-operations/transaction-claims', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pending-operations/transaction-claims')>()),
  checkTransactionClaims: vi.fn(async () => ({ kind: 'clear' })),
}))
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({ stagedFiledVatNote: async () => null }))

import { tools } from '../server'

const ID = '33333333-3333-4333-8333-333333333333'
const TX_2 = '44444444-4444-4444-8444-444444444444'
const BOOKED = {
  transaction_id: null, journal_entry_id: 'je-1', voucher_label: 'A142', entry_date: '2026-06-01', description: null,
  amount: -700, account_number: '1930', currency: null, amount_in_currency: null, amount_verified: true, unverified_reason: null,
}
const ROW = {
  id: ID, date: '2026-06-02', amount: -700, currency: 'SEK', amount_sek: null, exchange_rate: null, description: 'Testbutik',
  merchant_name: null, cash_account_id: null, document_id: null, journal_entry_id: null, is_business: true,
}

const INVOICE = {
  id: ID, invoice_number: 'F-1001', status: 'sent', document_type: 'invoice', credited_invoice_id: null,
  journal_entry_id: 'je-issue', payment_cash_account_id: null, total: 12500, total_sek: 12500, subtotal: 10000,
  subtotal_sek: 10000, vat_amount: 2500, vat_amount_sek: 2500, currency: 'SEK', exchange_rate: null,
  vat_treatment: 'standard_25', paid_amount: 0, remaining_amount: 12500, customer: { id: 'cust-1', name: 'Testkund AB' },
}

function setup(over: Record<string, { data: unknown }> = {}) {
  return createTableMockSupabase({
    invoices: { data: INVOICE },
    invoice_items: { data: [] },
    company_settings: {
      data: { accounting_method: 'accrual', entity_type: 'aktiebolag', bookkeeping_locked_through: null, dimensions_enabled: false, fiscal_year_start_month: 1 },
    },
    cash_accounts: { data: [] },
    chart_of_accounts: { data: [] },
    fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null } },
    pending_operations: { data: { id: 'op-1' } },
    ...over,
  })
}

async function cardNote(tool: string, args: Record<string, unknown>, over?: Record<string, { data: unknown }>) {
  const { supabase, findCall } = setup(over)
  await tools.find((t) => t.name === tool)!.execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never)
  const row = findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown>; preview_data: { compliance_warning?: string } }
  return { note: row.preview_data.compliance_warning, params: row.params }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockPayment.mockResolvedValue([])
  mockBooking.mockResolvedValue(null)
})

describe('the card of a proposal that goes past a duplicate warning', () => {
  it('a payment: names the bank row', async () => {
    mockPayment.mockResolvedValue([
      { id: 'tx-9', date: '2026-09-14', amount: 12500, currency: 'SEK', journal_entry_id: 'je-9', match_reason: 'already_booked' },
    ])
    const { note, params } = await cardNote('gnubok_mark_invoice_as_paid', { invoice_id: ID, payment_date: '2026-09-15', allow_duplicate: true })
    expect(note).toMatch(/Varningen för dubbel betalning hoppas över: banktransaktionen 2026-09-14 på 12.500.kr \(redan bokförd\)/)
    expect(params.allow_duplicate).toBe(true)
  })

  it('a payment: a check that cannot be read is said, and still stages', async () => {
    mockPayment.mockRejectedValue(new Error('read failed'))
    const { note } = await cardNote('gnubok_mark_invoice_as_paid', { invoice_id: ID, payment_date: '2026-09-15', allow_duplicate: true })
    expect(note).toContain('kunde inte göras när förslaget skapades')
  })

  it('a payment of an invoice whose customer is gone: the note says the check was not made', async () => {
    mockPayment.mockRejectedValue(new Error('no payer name to look for'))
    const { note } = await cardNote(
      'gnubok_mark_invoice_as_paid',
      { invoice_id: ID, payment_date: '2026-09-15', allow_duplicate: true },
      { invoices: { data: { ...INVOICE, customer: null } } },
    )
    expect(mockPayment.mock.calls[0][1].invoice.customer_name).toBeNull()
    expect(note).toContain('kunde inte göras när förslaget skapades')
  })

  it('a payment without the flag: nothing is said', async () => {
    const { note } = await cardNote('gnubok_mark_invoice_as_paid', { invoice_id: ID, payment_date: '2026-09-15' })
    expect(note).toBeUndefined()
  })

  it('a refund: names the verifikat', async () => {
    mockRefund.mockResolvedValue({
      ok: true, dryRun: true, amount: 12500, owedAfter: 0, lines: [], journalEntryId: null, paidAmount: -12500, refundedAt: null,
      skippedGuard: { found: [{ journal_entry_id: 'je-1', entry_date: '2026-10-19', voucher: 'A1077', source_type: 'bank_transaction' }], unread: false },
    })
    const { note } = await cardNote(
      'gnubok_mark_invoice_as_paid',
      { invoice_id: ID, payment_date: '2026-10-20', allow_duplicate: true },
      {
        invoices: {
          data: {
            id: ID, invoice_number: 'KR-1001', status: 'sent', document_type: 'invoice', credited_invoice_id: TX_2, journal_entry_id: 'je-credit',
            payment_cash_account_id: null, total: -12500, currency: 'SEK', paid_amount: null, remaining_amount: 0, customer: { id: 'cust-1', name: 'Testkund AB' },
          },
        },
      },
    )
    expect(note).toContain('Varningen för dubbel återbetalning hoppas över: verifikat A1077 (2026-10-19)')
  })

  it('a categorization: names the verifikat', async () => {
    mockBooking.mockResolvedValue(BOOKED)
    const { note } = await cardNote(
      'gnubok_categorize_transaction',
      { transaction_id: ID, category: 'expense_software', vat_treatment: 'exempt', allow_duplicate: true },
      { transactions: { data: ROW }, journal_entries: { data: [] } },
    )
    expect(note).toMatch(/Varningen för dubbel bokföring hoppas över: verifikat A142 \(2026-06-01\) bokför redan 700,00 kr/)
  })

  it('a bulk booking of underlag: counts the rows and names the verifikat', async () => {
    mockBooking.mockResolvedValueOnce(BOOKED)
    const { note } = await cardNote(
      'gnubok_bulk_book_inbox_items',
      { item_ids: ['i1', 'i2'], category: 'expense_software', allow_duplicate: true },
      {
        invoice_inbox_items: {
          data: [ID, TX_2].map((tx, i) => ({ id: `i${i + 1}`, matched_transaction_id: tx, created_journal_entry_id: null, created_supplier_invoice_id: null })),
        },
        transactions: { data: [ROW, { ...ROW, id: TX_2 }] },
      },
    )
    expect(note).toContain('hoppas över för 1 av 2 transaktioner, som redan kan vara bokförda på verifikat A142 (2026-06-01)')
  })

  it('a samlingsverifikat: counts the rows and names the verifikat', async () => {
    mockBooking.mockResolvedValue(BOOKED)
    const { note, params } = await cardNote(
      'gnubok_bulk_book_transactions',
      {
        tx_ids: [ID, TX_2],
        entry_description: 'Testbutik',
        manual_lines: [
          { account_number: '6540', debit_amount: 1400, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1400 },
        ],
        force: true,
      },
      {
        transactions: { data: [ROW, { ...ROW, id: TX_2 }] },
        chart_of_accounts: { data: ['6540', '1930'].map((account_number) => ({ account_number, is_active: true, account_name: account_number })) },
        journal_entries: { data: [] },
        account_dimension_rules: { data: [] },
      },
    )
    expect(note).toContain('hoppas över för 2 av 2 transaktioner, som redan kan vara bokförda på verifikat A142 (2026-06-01)')
    expect(params.force).toBe(true)
  })
})
