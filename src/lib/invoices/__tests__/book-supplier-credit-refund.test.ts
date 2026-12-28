import { beforeEach, describe, expect, it, vi } from 'vitest'

const { postJournalEntry, cancel, link, previewPeriod, bookingPeriod } = vi.hoisted(() => ({
  postJournalEntry: vi.fn(),
  cancel: vi.fn(),
  link: vi.fn(),
  previewPeriod: vi.fn(),
  bookingPeriod: vi.fn(),
}))

vi.mock('@/lib/bookkeeping/booking-period', () => ({ fiscalPeriodForBooking: bookingPeriod }))
vi.mock('@/lib/company/accounting-method', () => ({ checkAccountingMethod: () => ({ ok: true, accountingMethod: 'cash' }) }))
vi.mock('@/lib/invoices/supplier-link-guards', () => ({ latestPayableCutoffEnd: async () => null, cutoffCovers: () => false }))
vi.mock('@/lib/bookkeeping/settlement-account', () => ({ resolveSettlementAccount: async () => '1930' }))
vi.mock('@/lib/transactions/is-booked', () => ({
  decideBankRowRebooking: async () => ({ outcome: 'book' }),
  bankRowRefusalCode: vi.fn(),
}))
vi.mock('@/lib/invoices/duplicate-payment-detection', () => ({ detectDuplicatePaymentVoucher: async () => null }))
vi.mock('@/lib/posting/port', () => ({ postingPort: { postJournalEntry } }))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({ cancelOrphanedPaymentEntry: cancel }))
vi.mock('@/lib/invoices/supplier-settlement-side', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  supplierInvoiceLinePostingAccounts: async () => ['6212'],
}))
vi.mock('@/lib/invoices/supplier-voucher-matching', () => ({ linkSupplierInvoiceToVoucher: link }))

import { bookSupplierCreditRefund, planSupplierCreditRefund } from '../book-supplier-credit-refund'
import { createQueuedMockSupabase } from '@/tests/helpers'

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as never
const transaction = { id: 't-1', amount: 2234, currency: 'SEK', date: '2026-12-20', cash_account_id: null } as never
const invoice = {
  id: 'c-1', status: 'registered', currency: 'SEK', total: -2234, remaining_amount: -2234, paid_amount: 0,
  is_credit_note: false, registration_journal_entry_id: null, invoice_date: '2026-12-01',
  supplier_invoice_number: '20635522269', arrival_number: 1, supplier: { name: 'Telia', supplier_type: 'swedish_business' },
  items: [{ account_number: '6212', line_total: -1787.2, vat_amount: -446.8, vat_rate: 0.25, amount: -1787.2 }],
} as never

describe('supplier credit refund', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    bookingPeriod.mockResolvedValue('fp-1')
    postJournalEntry.mockResolvedValue({ id: 'je-1' })
  })

  it('previews a year the booking would open without opening it', async () => {
    previewPeriod.mockResolvedValue('')
    const { supabase } = createQueuedMockSupabase()
    const plan = await planSupplierCreditRefund(supabase as never, {
      transaction, invoice, companyId: 'co', log, findPeriod: previewPeriod,
    })
    expect(plan).not.toMatchObject({ code: 'INVOICE_PAID_NO_FISCAL_PERIOD' })
    expect(bookingPeriod).not.toHaveBeenCalled()
  })

  it('refuses edited rows that take in less than the bank row', async () => {
    const { supabase } = createQueuedMockSupabase()
    const result = await bookSupplierCreditRefund(supabase as never, {
      transaction, invoice, companyId: 'co', userId: 'u', log,
      customLines: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0 },
        { account_number: '6212', debit_amount: 0, credit_amount: 1000 },
      ],
    })
    expect(result).toMatchObject({ ok: false, code: 'BANK_BOOKING_SETTLEMENT_CHANGED' })
    expect(postJournalEntry).not.toHaveBeenCalled()
  })

  it.each([
    ['take no purchase back', [
      { account_number: '1930', debit_amount: 2234, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 2234 },
    ], 'LINK_SI_VOUCHER_NO_BANK_DEBIT'],
    ['put a credit beside the bank debit', [
      { account_number: '1930', debit_amount: 3234, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      { account_number: '6212', debit_amount: 0, credit_amount: 2234 },
    ], 'BANK_BOOKING_SETTLEMENT_CHANGED'],
  ])('refuses edited rows that %s, before posting', async (_name, customLines, code) => {
    const { supabase } = createQueuedMockSupabase()
    const result = await bookSupplierCreditRefund(supabase as never, {
      transaction, invoice, companyId: 'co', userId: 'u', log, customLines,
    })
    expect(result).toMatchObject({ ok: false, code })
    expect(postJournalEntry).not.toHaveBeenCalled()
  })

  it('names a voucher that could not be cancelled', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([])
    link.mockResolvedValue({ ok: false, code: 'LINK_SI_VOUCHER_NOT_POSTED' })
    cancel.mockResolvedValue(false)
    const result = await bookSupplierCreditRefund(supabase as never, {
      transaction, invoice, companyId: 'co', userId: 'u', log,
    })
    expect(result).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: 'je-1' } })
  })
})
