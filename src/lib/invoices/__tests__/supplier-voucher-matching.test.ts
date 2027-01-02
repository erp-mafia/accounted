import { describe, it, expect, beforeEach, vi } from 'vitest'

// A supplier's own open credit is read in its own module, tested in
// supplier-open-credit.test.ts; no voucher here registers one.
vi.mock('@/lib/invoices/supplier-open-credit', () => ({ openCreditRegistrationIds: vi.fn(async () => new Set()) }))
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
import {
  validateVoucherForSupplierInvoiceLink,
  linkSupplierInvoiceToVoucher,
  findMatchingVouchersForSupplierInvoice,
} from '../supplier-voucher-matching'
import {
  makeSupplierInvoice,
  createQueuedMockSupabase,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import {
  bookRegistrationBeforeSettlement,
  planRegistrationBeforeSettlementById,
} from '@/lib/supplier-invoices/registration-first'

// Issue #1259: settling the invoice retires the suggestion pointers at it.
// Mocked so it consumes no slot in the queued Supabase mock; the helper's own
// query shape is pinned by ./clear-settled-invoice-suggestions.test.ts.
const { mockClearSuggestions } = vi.hoisted(() => ({ mockClearSuggestions: vi.fn() }))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: mockClearSuggestions,
}))

// The retained-document anchoring after a link: mocked so it takes no slot in
// the queued Supabase mock; pinned by supplier-invoice-underlag.test.ts.
const { mockAnchorSupplierDoc } = vi.hoisted(() => ({ mockAnchorSupplierDoc: vi.fn() }))
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  anchorSupplierInvoiceDocument: mockAnchorSupplierDoc,
}))

// Which voucher line settles the invoice is a DB function
// (supplier_invoice_settlement_side, read through supplier-settlement-side.ts).
// Stubbed so the lookup takes no slot in the queued Supabase mock. Every test
// in this file is the 244x-debit side and is unchanged by issue #2854; the
// 19xx-credit side is in supplier-voucher-matching-kontantmetod.test.ts.
vi.mock('@/lib/invoices/supplier-settlement-side', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../supplier-settlement-side')>()
  return { ...actual, resolveSupplierSettlementSide: async () => actual.AP_DEBIT_SIDE }
})

// The signed bank payment read: mocked so it takes no slot in the queued
// Supabase mock; pinned by lib/payments/orders/__tests__/signed-payment.test.ts.
const { mockFindSignedBankPayment } = vi.hoisted(() => ({
  mockFindSignedBankPayment: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
}))
vi.mock('@/lib/payments/orders/signed-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/signed-payment')>()),
  findSignedBankPayment: (...args: unknown[]) => mockFindSignedBankPayment(...args),
}))

const SIGNED_ORDER = { id: 'order-1', status: 'accepted', requested_execution_date: '2026-11-03' }

describe('a bank payment signed for the invoice still executes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindSignedBankPayment.mockResolvedValue(null)
  })

  it('the link refuses before the RPC: the Befintlig verifikation tab pays the supplier twice otherwise', async () => {
    const { supabase } = createQueuedMockSupabase()
    mockFindSignedBankPayment.mockResolvedValueOnce(SIGNED_ORDER)

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-1',
      journalEntryId: 'je-1',
    })

    expect(result).toEqual({
      ok: false,
      code: 'SI_BANK_PAYMENT_UNDER_WAY',
      details: {
        payment_order_id: 'order-1',
        payment_order_status: 'accepted',
        requested_execution_date: '2026-11-03',
      },
    })
    expect(mockFindSignedBankPayment).toHaveBeenCalledWith(supabase, 'company-1', 'si-1')
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('the validator refuses it at staging, the way the commit will', async () => {
    const { supabase } = createQueuedMockSupabase()
    mockFindSignedBankPayment.mockResolvedValueOnce(SIGNED_ORDER)

    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      makeSupplierInvoice({ id: 'si-1', remaining_amount: 1000, total: 1000, currency: 'SEK' }) as never,
      'je-1',
    )

    expect(result).toMatchObject({ ok: false, code: 'SI_BANK_PAYMENT_UNDER_WAY' })
  })
})

// ============================================================
// validateVoucherForSupplierInvoiceLink: happy path + rejects
// ============================================================

describe('validateVoucherForSupplierInvoiceLink', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function setup(
    invoice = makeSupplierInvoice({ remaining_amount: 1000, total: 1000, currency: 'SEK' }),
  ) {
    return invoice
  }

  it('rejects when the invoice has nothing remaining', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup(
      makeSupplierInvoice({
        remaining_amount: 0,
        paid_amount: 1000,
        total: 1000,
        currency: 'SEK',
      }),
    )
    enqueue({ data: null }) // unused, short-circuits before any query
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_SI_VOUCHER_INVOICE_FULLY_PAID')
  })

  // A stored 0 is paid, as the RPC reads it: rounding drift across payments must
  // not read as a tiny amount still owed (storedRemaining).
  it('rejects when the stored remainder is 0 though total minus paid_amount is not', async () => {
    const { supabase } = createQueuedMockSupabase()
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      makeSupplierInvoice({ remaining_amount: 0, paid_amount: 999.99, total: 1000, currency: 'SEK' }) as never,
      'je-1',
    )
    expect(result).toEqual({ ok: false, code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID' })
  })

  it('answers a failed voucher read as LINK_SI_VOUCHER_DB_ERROR, not as a missing voucher', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const result = await validateVoucherForSupplierInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR' })
  })

  it('rejects when the voucher is missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: null, error: null }) // journal_entries.maybeSingle → null
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-missing',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_SI_VOUCHER_VOUCHER_NOT_FOUND')
  })

  it('rejects when the voucher is not posted', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'B',
        voucher_number: 12,
        entry_date: '2024-06-15',
        description: '',
        status: 'draft',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_SI_VOUCHER_NOT_POSTED')
  })

  it('rejects when the voucher has no AP debit on 2440', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    // journal_entries lookup
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'B',
        voucher_number: 12,
        entry_date: '2024-06-15',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    // journal_entry_lines: no 2440 line
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
        { account_number: '4010', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
      ],
    })
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_SI_VOUCHER_NO_AP_DEBIT')
  })

  it('rejects when the AP debit exceeds invoice remaining', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup(
      makeSupplierInvoice({
        remaining_amount: 1000,
        paid_amount: 0,
        total: 1000,
        currency: 'SEK',
      }),
    )
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'B',
        voucher_number: 12,
        entry_date: '2024-06-15',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    // 5 000 debit on 2440: overshoots a 1 000 invoice
    enqueue({
      data: [
        { account_number: '2440', debit_amount: 5000, credit_amount: 0, currency: 'SEK' },
        { account_number: '1930', debit_amount: 0, credit_amount: 5000, currency: 'SEK' },
      ],
    })
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING')
      expect(result.details?.ap_debit).toBe(5000)
      expect(result.details?.remaining).toBe(1000)
    }
  })

  it('accepts an exact-amount match and reports paymentAmount + isFullyPaid', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup(
      makeSupplierInvoice({
        remaining_amount: 1000,
        paid_amount: 0,
        total: 1000,
        currency: 'SEK',
      }),
    )
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'B',
        voucher_number: 12,
        entry_date: '2024-06-15',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '2440', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    // existingLinks lookup: none
    enqueue({ data: [], error: null })
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.apDebitAmount).toBe(1000)
      expect(result.paymentAmount).toBe(1000)
      expect(result.isFullyPaid).toBe(true)
      expect(result.remainingAfter).toBe(0)
    }
  })

  it('accepts a partial-payment voucher (debit < remaining) and reports partially_paid math', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup(
      makeSupplierInvoice({
        remaining_amount: 1000,
        paid_amount: 0,
        total: 1000,
        currency: 'SEK',
      }),
    )
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'B',
        voucher_number: 12,
        entry_date: '2024-06-15',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '2440', debit_amount: 400, credit_amount: 0, currency: 'SEK' },
        { account_number: '1930', debit_amount: 0, credit_amount: 400, currency: 'SEK' },
      ],
    })
    enqueue({ data: [], error: null })
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.paymentAmount).toBe(400)
      expect(result.isFullyPaid).toBe(false)
      expect(result.remainingAfter).toBe(600)
    }
  })

  it('rejects currency mismatch', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup(
      makeSupplierInvoice({
        remaining_amount: 200,
        paid_amount: 0,
        total: 200,
        currency: 'EUR',
      }),
    )
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'B',
        voucher_number: 12,
        entry_date: '2024-06-15',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '2440', debit_amount: 200, credit_amount: 0, currency: 'SEK' },
        { account_number: '1930', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
      ],
    })
    const result = await validateVoucherForSupplierInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_SI_VOUCHER_CURRENCY_MISMATCH')
  })
})

// ============================================================
// linkSupplierInvoiceToVoucher: end-to-end advancement
// ============================================================

describe('linkSupplierInvoiceToVoucher', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // The implementation now delegates the lock + validate + UPDATE + INSERT
  // sequence to the link_supplier_invoice_to_voucher PL/pgSQL RPC (PR #602
  // review fix). The TS wrapper only translates the RPC's structured jsonb
  // return into the lib's typed Result type and emits the paid event. These
  // tests mock the RPC response directly.

  it('rejects with INVOICE_NOT_FOUND when the RPC reports the invoice is missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: { ok: false, code: 'LINK_SI_VOUCHER_INVOICE_NOT_FOUND' },
      error: null,
    })
    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-missing',
      journalEntryId: 'je-1',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_SI_VOUCHER_INVOICE_NOT_FOUND')
    expect(mockAnchorSupplierDoc).not.toHaveBeenCalled()
  })

  it('hands a door\'s named basis to the RPC, and sends none for a person', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { ok: false, code: 'LINK_SI_VOUCHER_INVOICE_NOT_FOUND' }, error: null })
    enqueue({ data: { ok: false, code: 'LINK_SI_VOUCHER_INVOICE_NOT_FOUND' }, error: null })
    const params = { supplierInvoiceId: 'si-1', journalEntryId: 'je-1' }

    await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', { ...params, linkBasis: 'rule_counterparty' })
    await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', params)

    const calls = vi.mocked(supabase.rpc).mock.calls.filter(([fn]) => fn === 'link_supplier_invoice_to_voucher')
    expect(calls[0][1]).toMatchObject({ p_link_basis: 'rule_counterparty' })
    expect(calls[1][1]).not.toHaveProperty('p_link_basis')
  })

  it('rejects with INVOICE_FULLY_PAID when the RPC reports the invoice is already paid', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        ok: false,
        code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID',
        details: { status: 'paid' },
      },
      error: null,
    })
    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-1',
      journalEntryId: 'je-1',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('LINK_SI_VOUCHER_INVOICE_FULLY_PAID')
      expect(result.details?.status).toBe('paid')
    }
  })

  it('returns LINK_SI_VOUCHER_DB_ERROR when the RPC raises an error', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'connection lost' } })
    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-1',
      journalEntryId: 'je-1',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('LINK_SI_VOUCHER_DB_ERROR')
      expect(result.details?.reason).toBe('connection lost')
    }
  })

  it('returns success + emits supplier_invoice.paid on the happy path (full payment)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = makeSupplierInvoice({
      status: 'paid',
      paid_amount: 1000,
      remaining_amount: 0,
      total: 1000,
      currency: 'SEK',
    })

    // 1. RPC returns the happy path
    enqueue({
      data: {
        ok: true,
        payment_id: 'sip-1',
        invoice_status: 'paid',
        paid_amount: 1000,
        remaining_amount: 0,
        payment_amount: 1000,
        journal_entry_id: 'je-1',
        currency: 'SEK',
      },
      error: null,
    })
    // 2. Lightweight invoice re-fetch for the event payload
    enqueue({ data: invoice, error: null })

    const emitSpy = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: invoice.id,
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.result.invoiceStatus).toBe('paid')
      expect(result.result.paidAmount).toBe(1000)
      expect(result.result.remainingAmount).toBe(0)
      expect(result.result.paymentAmount).toBe(1000)
      expect(result.result.journalEntryId).toBe('je-1')
      expect(result.result.paymentId).toBe('sip-1')
    }

    // supplier_invoice.paid only: a link with no kursdifferens posts no
    // verifikat, so it announces no journal_entry.committed.
    expect(emitSpy).toHaveBeenCalledTimes(1)
    expect(emitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'supplier_invoice.paid',
        payload: expect.objectContaining({ paymentAmount: 1000, userId: 'user-1' }),
      }),
    )

    // Issue #1259: the invoice is settled, so no transaction may keep pointing
    // at it as a match suggestion.
    expect(mockClearSuggestions).toHaveBeenCalledTimes(1)
    expect(mockClearSuggestions).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'supplier_invoice',
      invoice.id,
    )

    // The invoice's retained document is anchored to its verifikat right away
    // instead of waiting for the daily floating-document sweep.
    expect(mockAnchorSupplierDoc).toHaveBeenCalledWith(supabase, 'company-1', invoice.id)
  })

  // The link posts nothing of its own, except the kursdifferens verifikat
  // (3960/7960) a foreign invoice settled on 244x at another rate needs. That
  // one is posted in SQL, so the engine door announces it.
  it('announces the kursdifferens verifikat the link posts with journal_entry.committed', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const fxEntry = { id: 'je-fx', company_id: 'company-1', status: 'posted', voucher_series: 'A', voucher_number: 32, lines: [] }
    enqueue({
      data: {
        ok: true,
        payment_id: 'sip-fx',
        invoice_status: 'paid',
        paid_amount: 100,
        remaining_amount: 0,
        payment_amount: 100,
        journal_entry_id: 'je-1',
        currency: 'EUR',
        settlement_side: 'ap_debit',
        fx_settled_sek: 1150,
        fx_residual_sek: 12.5,
        fx_journal_entry_id: 'je-fx',
        fx_voucher_number: 32,
      },
      error: null,
    })
    enqueue({ data: fxEntry, error: null }) // the engine door reloads the kursdifferens verifikat
    enqueue({ data: null, error: null }) // post-link invoice re-fetch

    const emitSpy = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-fx',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(emitSpy).toHaveBeenCalledTimes(1)
    expect(emitSpy).toHaveBeenCalledWith({
      type: 'journal_entry.committed',
      payload: { entry: fxEntry, userId: 'user-1', companyId: 'company-1' },
    })
    // The first journal_entries read is the door's reload, scoped to the
    // company; later ones belong to the bank-feed reconcile.
    expect(findCalls('journal_entries', 'eq').slice(0, 2)).toEqual([
      ['id', 'je-fx'],
      ['company_id', 'company-1'],
    ])
  })

  it('still returns success even if the post-link invoice re-fetch is empty (event is best-effort)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        ok: true,
        payment_id: 'sip-2',
        invoice_status: 'partially_paid',
        paid_amount: 400,
        remaining_amount: 600,
        payment_amount: 400,
        journal_entry_id: 'je-1',
        currency: 'SEK',
      },
      error: null,
    })
    enqueue({ data: null, error: null })

    const emitSpy = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-2',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.result.invoiceStatus).toBe('partially_paid')
      expect(result.result.remainingAmount).toBe(600)
    }
    // Event NOT emitted when re-fetch found nothing
    expect(emitSpy).not.toHaveBeenCalled()
    // Issue #1259: a partially paid invoice is still matchable, so the
    // suggestions pointing at it must survive.
    expect(mockClearSuggestions).not.toHaveBeenCalled()
  })

  it('does not emit supplier_invoice.paid when the link only pays part of the invoice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        ok: true,
        payment_id: 'sip-3',
        invoice_status: 'partially_paid',
        paid_amount: 400,
        remaining_amount: 600,
        payment_amount: 400,
        journal_entry_id: 'je-1',
        currency: 'SEK',
      },
      error: null,
    })
    // The re-fetch finds the invoice: still no event, money is owed.
    enqueue({
      data: makeSupplierInvoice({ id: 'si-3', status: 'partially_paid', paid_amount: 400, remaining_amount: 600 }),
      error: null,
    })

    const emitSpy = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-3',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(emitSpy).not.toHaveBeenCalled()
  })
})

// ============================================================
// findMatchingVouchersForSupplierInvoice: candidate search
// ============================================================

describe('findMatchingVouchersForSupplierInvoice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  /**
   * Enqueue the two pages the two-step entry-lines fetch reads
   * (lib/bookkeeping/entry-lines.ts): the parent entries first, then the bare
   * lines keyed by journal_entry_id. Fixtures stay embed-shaped; the helper
   * reattaches the parent under `journal_entries`, which is exactly what the
   * old `journal_entries!inner(...)` embed produced.
   */
  function enqueueApLines(
    enqueue: (result: { data?: unknown; error?: unknown }) => void,
    rows: Array<{
      id: string
      account_number: string
      debit_amount: number
      currency: string | null
      entry: {
        id: string
        voucher_series: string
        voucher_number: number
        entry_date: string
        description: string
        status: string
        source_type: string | null
        fiscal_period_id: string
      }
    }>,
  ) {
    const entries = [...new Map(rows.map((r) => [r.entry.id, r.entry])).values()]
    enqueue({ data: entries, error: null })
    if (entries.length === 0) return
    enqueue({
      data: rows.map((r) => ({
        id: r.id,
        journal_entry_id: r.entry.id,
        account_number: r.account_number,
        debit_amount: r.debit_amount,
        credit_amount: 0,
        currency: r.currency,
      })),
      error: null,
    })
  }

  /**
   * Record the column list handed to `.select()` per table.
   *
   * The queued mock's proxy chain accepts any column string and still returns
   * the enqueued rows, so a phantom column passes every mocked assertion while
   * PostgREST answers 42703 in production. `fiscal_periods.status` was exactly
   * that: the lock lookup returned null and the advisory flag never fired.
   * Asserting the select string is the only guard available at this layer.
   */
  function recordSelects(supabase: ReturnType<typeof createQueuedMockSupabase>['supabase']) {
    const selects: Array<{ table: string; columns: string }> = []
    const inner = supabase.from
    supabase.from = vi.fn((table: string) => {
      const chain = inner(table) as object
      return new Proxy(chain, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver)
          if (prop !== 'select') return value
          return (...args: unknown[]) => {
            selects.push({ table, columns: String(args[0] ?? '') })
            return (value as (...a: unknown[]) => unknown)(...args)
          }
        },
      })
    }) as typeof supabase.from
    return selects
  }

  const entryFixture = (over: Partial<{ id: string; description: string; entry_date: string; source_type: string | null }> = {}) => ({
    id: over.id ?? 'je-ap-1',
    voucher_series: 'A',
    voucher_number: 42,
    entry_date: over.entry_date ?? '2026-03-10',
    description: over.description ?? 'Betalning leverantor',
    status: 'posted',
    source_type: over.source_type ?? 'bank_transaction',
    fiscal_period_id: 'period-1',
  })

  const invoice = () =>
    makeSupplierInvoice({
      id: 'si-find-1',
      total: 1000,
      paid_amount: 0,
      remaining_amount: 1000,
      currency: 'SEK',
      due_date: '2026-03-12',
      supplier_invoice_number: 'F-9001',
    })

  it('returns a scored candidate built from the reattached parent entry', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueApLines(enqueue, [
      {
        id: 'line-1',
        account_number: '2440',
        debit_amount: 1000,
        currency: 'SEK',
        entry: entryFixture({ description: 'Betalning faktura F-9001' }),
      },
    ])
    enqueue({ data: [], error: null }) // supplier_invoice_payments links
    // fiscal_periods: real shape, open period (not closed, never locked)
    enqueue({ data: [{ id: 'period-1', is_closed: false, locked_at: null }], error: null })

    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      invoice() as never,
    )

    // The entry side is queried first: no query starts on journal_entry_lines
    // with the tenant scope buried in an embed.
    const tables = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(tables[0]).toBe('journal_entries')
    expect(tables[1]).toBe('journal_entry_lines')

    expect(result).toHaveLength(1)
    expect(result[0].journal_entry_id).toBe('je-ap-1')
    expect(result[0].voucher_series).toBe('A')
    expect(result[0].voucher_number).toBe(42)
    expect(result[0].entry_date).toBe('2026-03-10')
    expect(result[0].ap_debit_amount).toBe(1000)
    expect(result[0].ap_line_currency).toBe('SEK')
    expect(result[0].period_locked).toBe(false)
  })

  it('sums several 244x debits on the same samlingsverifikat into one candidate', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueApLines(enqueue, [
      { id: 'line-1', account_number: '2440', debit_amount: 600, currency: 'SEK', entry: entryFixture() },
      { id: 'line-2', account_number: '2441', debit_amount: 400, currency: 'SEK', entry: entryFixture() },
    ])
    enqueue({ data: [], error: null })
    enqueue({
      data: [{ id: 'period-1', is_closed: false, locked_at: '2026-04-01T00:00:00Z' }],
      error: null,
    })

    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      invoice() as never,
    )

    expect(result).toHaveLength(1)
    expect(result[0].ap_debit_amount).toBe(1000)
    expect(result[0].period_locked).toBe(true)
  })

  it('drops storno and opening_balance vouchers', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueApLines(enqueue, [
      {
        id: 'line-1',
        account_number: '2440',
        debit_amount: 1000,
        currency: 'SEK',
        entry: entryFixture({ id: 'je-storno', source_type: 'storno' }),
      },
    ])

    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      invoice() as never,
    )

    expect(result).toEqual([])
  })

  it('reads the fiscal_periods columns that actually exist (is_closed, locked_at)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const selects = recordSelects(supabase)
    enqueueApLines(enqueue, [
      {
        id: 'line-1',
        account_number: '2440',
        debit_amount: 1000,
        currency: 'SEK',
        entry: entryFixture(),
      },
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [{ id: 'period-1', is_closed: false, locked_at: null }], error: null })

    await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      invoice() as never,
    )

    const periodSelect = selects.find((s) => s.table === 'fiscal_periods')
    expect(periodSelect).toBeDefined()
    const columns = (periodSelect?.columns ?? '').split(',').map((c) => c.trim())
    expect(columns).toContain('id')
    expect(columns).toContain('is_closed')
    expect(columns).toContain('locked_at')
    // fiscal_periods has no `status` column: asking for it is a 42703.
    expect(columns).not.toContain('status')
  })

  it('flags a candidate whose period is closed (is_closed)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueApLines(enqueue, [
      {
        id: 'line-1',
        account_number: '2440',
        debit_amount: 1000,
        currency: 'SEK',
        entry: entryFixture(),
      },
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [{ id: 'period-1', is_closed: true, locked_at: null }], error: null })

    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      invoice() as never,
    )

    expect(result).toHaveLength(1)
    expect(result[0].period_locked).toBe(true)
  })

  it('does not claim the period is open when the lock lookup fails', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueApLines(enqueue, [
      {
        id: 'line-1',
        account_number: '2440',
        debit_amount: 1000,
        currency: 'SEK',
        entry: entryFixture(),
      },
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: null, error: { message: 'column does not exist' } })

    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      invoice() as never,
    )

    // The candidate still surfaces (linking mutates no journal entry), but the
    // advisory flag stays conservative instead of promising an open period.
    expect(result).toHaveLength(1)
    expect(result[0].period_locked).toBe(true)
  })

  it('returns [] without a line query when no entry matches the window', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [], error: null }) // entry page, empty

    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      invoice() as never,
    )

    expect(result).toEqual([])
    const tables = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(tables).not.toContain('journal_entry_lines')
  })

  // ============================================================
  // Reference matching: whole numbers, and the amount has to agree
  //
  // Desk crm#64 (2026-09-16): the substring test read ankomstnummer 14
  // inside "(1814)" and auto-linked a Tele2 payment of 859 kr as a partial
  // payment on a Postronic invoice of 3 156 kr at "99 % säkerhet". All 31
  // arrival-number auto-links in production were of that kind.
  // ============================================================

  describe('reference matching', () => {
    type ApRow = Parameters<typeof enqueueApLines>[1][number]
    async function search(rows: ApRow[], inv: ReturnType<typeof makeSupplierInvoice>) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueueApLines(enqueue, rows)
      enqueue({ data: [], error: null }) // supplier_invoice_payments links
      enqueue({ data: [{ id: 'period-1', is_closed: false, locked_at: null }], error: null })
      return findMatchingVouchersForSupplierInvoice(supabase as never, 'company-1', inv as never)
    }
    const apRow = (debit: number, description: string): ApRow => ({
      id: 'line-1',
      account_number: '2440',
      debit_amount: debit,
      currency: 'SEK',
      entry: entryFixture({ description }),
    })

    it('does not read ankomstnummer 14 inside "(1814)": the Tele2 payment stays off the Postronic invoice', async () => {
      const postronic = makeSupplierInvoice({
        id: 'si-postronic',
        total: 3156,
        paid_amount: 0,
        remaining_amount: 3156,
        currency: 'SEK',
        due_date: '2026-05-20',
        supplier_invoice_number: '1813',
        arrival_number: 14,
      })
      const result = await search([apRow(859, 'Levbet Tele2 Sverige AB (1814)')], postronic)
      expect(result).toEqual([])
    })

    it('counts an ankomstnummer only when the amount settles the invoice', async () => {
      const inv14 = makeSupplierInvoice({
        id: 'si-14',
        total: 1000,
        paid_amount: 0,
        remaining_amount: 1000,
        currency: 'SEK',
        due_date: '2026-03-12',
        supplier_invoice_number: '',
        arrival_number: 14,
      })
      const partial = await search([apRow(400, 'Levbet faktura 14')], inv14)
      expect(partial).toEqual([])

      const full = await search([apRow(1000, 'Levbet faktura 14')], inv14)
      expect(full).toHaveLength(1)
      expect(full[0].confidence).toBe(0.99)
      expect(full[0].match_reason).toContain('Ankomstnummer 14')
      expect(full[0].match_reason).toContain('beloppet stämmer')
    })

    it('keeps an invoice number with another amount as a 0.90 hint, below the auto-link bar', async () => {
      const result = await search([apRow(400, 'Betalning faktura F-9001')], invoice())
      expect(result).toHaveLength(1)
      expect(result[0].confidence).toBe(0.9)
      expect(result[0].match_reason).toContain('Fakturanummer F-9001')
      expect(result[0].match_reason).toContain('avviker')
    })

    it('does not read invoice number F-900 inside F-9001', async () => {
      const inv = makeSupplierInvoice({
        id: 'si-900',
        total: 1000,
        paid_amount: 0,
        remaining_amount: 1000,
        currency: 'SEK',
        due_date: '2026-03-12',
        supplier_invoice_number: 'F-900',
      })
      const result = await search([apRow(1000, 'Betalning faktura F-9001')], inv)
      // The amount alone still matches (0.80): the reference must not lift it.
      expect(result).toHaveLength(1)
      expect(result[0].confidence).toBeLessThan(0.9)
      expect(result[0].match_reason).not.toContain('Fakturanummer')
    })

    it('still matches an OCR typed in groups against the same digits run together', async () => {
      const inv = makeSupplierInvoice({
        id: 'si-ocr',
        total: 1000,
        paid_amount: 0,
        remaining_amount: 1000,
        currency: 'SEK',
        due_date: '2026-03-12',
        supplier_invoice_number: '1234 5678',
      })
      const result = await search([apRow(1000, 'OCR 12345678')], inv)
      expect(result).toHaveLength(1)
      expect(result[0].confidence).toBe(0.99)
    })
  })
})

// ============================================================
// linkSupplierInvoiceToVoucher: a deferred invoice is booked first
// ============================================================

describe('linkSupplierInvoiceToVoucher: a deferring company whose invoice is not booked yet', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const requiredPlan = {
    ok: true as const,
    required: true as const,
    supplierInvoiceId: 'si-1',
    entry: {
      entry_date: '2024-06-01',
      description: 'Leverantörsfaktura',
      lines: [
        { account_number: '4010', debit_amount: 800, credit_amount: 0, line_description: null },
        { account_number: '2641', debit_amount: 200, credit_amount: 0, line_description: null },
        { account_number: '2440', debit_amount: 0, credit_amount: 1000, line_description: null },
      ],
      total_debit: 1000,
      total_credit: 1000,
      balanced: true,
      note: '',
    },
    payableSek: 1000,
    createsAccrualSchedules: false,
  }
  const postedVoucher = {
    id: 'je-1',
    voucher_series: 'B',
    voucher_number: 12,
    entry_date: '2024-06-15',
    description: '',
    status: 'posted',
    source_type: 'manual',
    fiscal_period_id: 'fp-1',
    company_id: 'company-1',
  }
  const rpcOk = {
    ok: true,
    payment_id: 'sip-1',
    invoice_status: 'paid',
    paid_amount: 1000,
    remaining_amount: 0,
    payment_amount: 1000,
    journal_entry_id: 'je-1',
    currency: 'SEK',
  }
  const unbookedInvoice = () =>
    makeSupplierInvoice({ id: 'si-1', remaining_amount: 1000, paid_amount: 0, total: 1000, currency: 'SEK' })

  it('validates the link, books the registration, then links the voucher', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    vi.mocked(planRegistrationBeforeSettlementById).mockResolvedValueOnce(requiredPlan)
    const warnings = [{ code: 'ACCRUAL_SCHEDULE_FAILED', message_sv: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }]
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: true,
      journalEntryId: 'je-registration',
      bookedHere: true,
      warnings,
    })
    enqueue({ data: unbookedInvoice() }) // the invoice, for the link validation
    enqueue({ data: postedVoucher })
    enqueue({
      data: [
        { account_number: '2440', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: [], error: null }) // existing links on the voucher
    enqueue({ data: [], error: null }) // this invoice's own links to it
    enqueue({ data: rpcOk, error: null }) // link_supplier_invoice_to_voucher
    enqueue({ data: unbookedInvoice(), error: null }) // re-fetch for the event
    vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (result.ok) expect(result.result.registrationJournalEntryId).toBe('je-registration')
    // What the registration could not finish goes on with the link.
    expect(result).toMatchObject({ warnings })
    expect(vi.mocked(planRegistrationBeforeSettlementById)).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      'si-1',
    )
    expect(vi.mocked(bookRegistrationBeforeSettlement)).toHaveBeenCalledWith(expect.anything(), requiredPlan)
  })

  it('a voucher that does not fit refuses before the registration is booked', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    vi.mocked(planRegistrationBeforeSettlementById).mockResolvedValueOnce(requiredPlan)
    enqueue({ data: unbookedInvoice() })
    enqueue({ data: null, error: null }) // the voucher is missing

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-1',
      journalEntryId: 'je-missing',
    })

    expect(result).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_VOUCHER_NOT_FOUND' })
    expect(vi.mocked(bookRegistrationBeforeSettlement)).not.toHaveBeenCalled()
  })

  it('a refused registration refuses the link with the Bokför code: no voucher is linked', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    vi.mocked(planRegistrationBeforeSettlementById).mockResolvedValueOnce({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { invoice_date: '2024-06-01', registration_first: true, supplier_invoice_id: 'si-1' },
    })
    // Would be the RPC's answer if it were (wrongly) called.
    enqueue({ data: rpcOk, error: null })

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-1',
      journalEntryId: 'je-1',
    })

    expect(result).toMatchObject({ ok: false, code: 'PERIOD_LOCKED', details: { registration_first: true } })
    expect(mockAnchorSupplierDoc).not.toHaveBeenCalled()
  })

  it('a typed bookkeeping error from the registration answers with its own code', async () => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(planRegistrationBeforeSettlementById).mockResolvedValueOnce({
      ok: false,
      code: 'SI_BOOK_FAILED',
      error: Object.assign(new Error('accrual month locked'), { code: 'SI_ACCRUED_COST_PERIOD_LOCKED' }),
      details: { registration_first: true, supplier_invoice_id: 'si-1' },
    })

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      supplierInvoiceId: 'si-1',
      journalEntryId: 'je-1',
    })

    expect(result).toMatchObject({ ok: false, code: 'SI_ACCRUED_COST_PERIOD_LOCKED' })
  })

  it('the provider-migration pass never books a registration: it came in with the SIE journal', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: rpcOk, error: null })
    enqueue({ data: unbookedInvoice(), error: null })
    vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)

    const result = await linkSupplierInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      registrationInLedger: true,
      supplierInvoiceId: 'si-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(vi.mocked(planRegistrationBeforeSettlementById)).not.toHaveBeenCalled()
    if (result.ok) expect(result.result.registrationJournalEntryId).toBeNull()
  })
})
