import { describe, it, expect, vi, beforeEach } from 'vitest'

// A payment on a date no open fiscal period covers is refused for what it is,
// INVOICE_PAID_NO_FISCAL_PERIOD (400), with nothing written: never the
// generic INVOICE_PAID_BOOK_FAILED (500) the generated entries' null answer
// used to become. The case that showed it: a kontantfaktura issued paid on a
// fakturadatum before the company's first fiscal year.

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

const { mockHasActiveCreditNote } = vi.hoisted(() => ({ mockHasActiveCreditNote: vi.fn(async (..._args: unknown[]) => false) }))
vi.mock('@/lib/invoices/active-credit-note', () => ({ invoiceCreditedInFull: mockHasActiveCreditNote }))
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
}))
vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoicePaymentJournalEntry: vi.fn(),
  createInvoiceCashEntry: vi.fn(),
  createInvoiceCashPartialEntry: vi.fn(),
  checkPriorCashRecognition: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn(),
  findFiscalPeriod: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  cancelOrphanedPaymentEntry: vi.fn(),
}))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: vi.fn(),
}))
vi.mock('@/lib/invoices/duplicate-guard-history', () => ({
  recordInvoiceDuplicateGuardBypass: vi.fn(),
}))

import { createQueuedMockSupabase, makeInvoice } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Invoice } from '@/types'
import { createInvoiceCashEntry, createInvoicePaymentJournalEntry } from '@/lib/bookkeeping/invoice-entries'
import { findFiscalPeriod } from '@/lib/bookkeeping/engine'
import { settleInvoicePayment } from '@/lib/invoices/settle-invoice-payment'
import { eventBus } from '@/lib/events'

function unpaidInvoice(overrides: Partial<Invoice> = {}) {
  return {
    ...makeInvoice({ id: 'inv-1', status: 'sent', total: 5990, currency: 'SEK', invoice_date: '2026-11-02' }),
    remaining_amount: 5990,
    paid_amount: 0,
    customer: { name: 'Kund AB' },
    ...overrides,
  } as Invoice & { customer?: { name?: string | null } | null }
}

describe('settleInvoicePayment: a payment date no open fiscal period covers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    // What the real helpers answer for such a date: they look the period up
    // themselves and return null without throwing.
    vi.mocked(createInvoiceCashEntry).mockResolvedValue(null)
    vi.mocked(createInvoicePaymentJournalEntry).mockResolvedValue(null)
    vi.mocked(findFiscalPeriod).mockResolvedValue(null)
  })

  it('refuses a kontantfaktura issued paid before the first fiscal year, naming the cause', async () => {
    const { supabase } = createQueuedMockSupabase()
    const result = await settleInvoicePayment(supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      invoice: unpaidInvoice({ journal_entry_id: null } as Partial<Invoice>),
      paymentAmountInInvoiceCurrency: 5990,
      paymentDate: '2026-11-02',
      accountingMethod: 'cash',
      entityType: 'aktiebolag',
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
      recognizeSaleAtPayment: true,
    })

    expect(result).toEqual({
      ok: false,
      code: 'INVOICE_PAID_NO_FISCAL_PERIOD',
      details: { paymentDate: '2026-11-02' },
    })
    expect(findFiscalPeriod).toHaveBeenCalledWith(supabase, 'company-1', '2026-11-02')
    // Nothing written: no payment row, no status change.
    expect(supabase.from).not.toHaveBeenCalledWith('invoice_payments')
    expect(supabase.from).not.toHaveBeenCalledWith('invoices')
  })

  it('refuses a payment of an invoice booked at send the same way', async () => {
    const { supabase } = createQueuedMockSupabase()
    const result = await settleInvoicePayment(supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      invoice: unpaidInvoice({ journal_entry_id: 'je-sale' } as Partial<Invoice>),
      paymentAmountInInvoiceCurrency: 5990,
      paymentDate: '2026-11-20',
      accountingMethod: 'accrual',
      entityType: 'aktiebolag',
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
    })

    expect(result).toEqual({
      ok: false,
      code: 'INVOICE_PAID_NO_FISCAL_PERIOD',
      details: { paymentDate: '2026-11-20' },
    })
    expect(supabase.from).not.toHaveBeenCalledWith('invoice_payments')
  })

  it('keeps INVOICE_PAID_BOOK_FAILED when a period is open and the entry still failed', async () => {
    vi.mocked(findFiscalPeriod).mockResolvedValue('fp-1')
    const { supabase } = createQueuedMockSupabase()
    const result = await settleInvoicePayment(supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      invoice: unpaidInvoice({ journal_entry_id: 'je-sale' } as Partial<Invoice>),
      paymentAmountInInvoiceCurrency: 5990,
      paymentDate: '2026-12-02',
      accountingMethod: 'accrual',
      entityType: 'aktiebolag',
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
    })

    expect(result).toEqual({
      ok: false,
      code: 'INVOICE_PAID_BOOK_FAILED',
      details: { reason: 'no_journal_entry_created' },
    })
    expect(createInvoicePaymentJournalEntry).toHaveBeenCalledTimes(1)
  })

  it('books as before when an open period covers the date', async () => {
    vi.mocked(findFiscalPeriod).mockResolvedValue('fp-1')
    vi.mocked(createInvoiceCashEntry).mockResolvedValue({ id: 'je-cash' } as never)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }] }) // CAS update matched

    const result = await settleInvoicePayment(supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      invoice: unpaidInvoice({ journal_entry_id: null } as Partial<Invoice>),
      paymentAmountInInvoiceCurrency: 5990,
      paymentDate: '2026-12-02',
      accountingMethod: 'cash',
      entityType: 'aktiebolag',
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
      recognizeSaleAtPayment: true,
    })

    expect(result).toMatchObject({ ok: true, journalEntryId: 'je-cash', newStatus: 'paid' })
    expect(createInvoiceCashEntry).toHaveBeenCalledTimes(1)
  })
})
