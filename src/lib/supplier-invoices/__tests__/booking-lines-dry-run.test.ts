/**
 * The preview runs the real Bokför step (book-service.ts) as a dry run: it
 * must write nothing, not even the one write that step makes before it books,
 * handing the invoice back to a registration that still stands. And the dry
 * run says a line's amount in its own currency where the line will store one
 * (a foreign invoice's skuld), without changing how an invoice in kronor
 * previews.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()

const mockStanding = vi.fn()
vi.mock('@/lib/supplier-invoices/standing-registration', () => ({
  findStandingRegistration: (...args: unknown[]) => mockStanding(...args),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn().mockResolvedValue({ locked: false }),
}))
const mockBuild = vi.fn()
const mockCreate = vi.fn()
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({
  buildSupplierInvoiceRegistrationEntryInput: (...args: unknown[]) => mockBuild(...args),
  createSupplierInvoiceRegistrationEntry: (...args: unknown[]) => mockCreate(...args),
}))

import { bookSupplierInvoice } from '../book-service'
import { readSupplierInvoiceBookingLines } from '../booking-lines'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: log as never }
const SI = 'si-1'

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])

/** bookSupplierInvoice's first read: the invoice with its rows and supplier. */
function bookStepInvoice(overrides: Record<string, unknown> = {}) {
  enqueue({
    data: {
      id: SI,
      company_id: 'company-1',
      registration_journal_entry_id: null,
      is_credit_note: false,
      status: 'registered',
      invoice_date: '2026-03-01',
      currency: 'SEK',
      total: 12500,
      arrival_number: 7,
      supplier_invoice_number: '881',
      // One row: the registration is built from the rows (SI_BOOK_NO_ROWS without).
      items: [{ id: 'item-1', description: 'Konsulttjänst', account_number: '6540', line_total: 10000, vat_rate: 0.25, vat_amount: 2500 }],
      supplier: { id: 'sup-1', name: 'Leverantören AB', supplier_type: 'company' },
      ...overrides,
    },
  })
}

function unbookedInvoice(overrides: Record<string, unknown> = {}) {
  // readSupplierInvoiceBookingLines: the invoice, then (no registration
  // stands) the method.
  enqueue({ data: { id: SI, registration_journal_entry_id: null } })
  enqueue({ data: { accounting_method: 'accrual' } })
  bookStepInvoice(overrides)
}

/** The registration of a 200 EUR invoice at 11.50 under reverse charge, as the builder stamps it: the currency on 2440 only. */
const EUR_REGISTRATION = {
  fiscal_period_id: 'fp-1',
  entry_date: '2026-04-10',
  description: 'Leverantörsfaktura EU-31',
  source_type: 'supplier_invoice_registered',
  source_id: SI,
  lines: [
    { account_number: '6540', debit_amount: 2300, credit_amount: 0, line_description: 'Leverantörsfaktura EU-31' },
    { account_number: '2645', debit_amount: 575, credit_amount: 0, line_description: 'Fiktiv moms' },
    { account_number: '2614', debit_amount: 0, credit_amount: 575, line_description: 'Fiktiv moms' },
    {
      account_number: '2440',
      debit_amount: 0,
      credit_amount: 2300,
      line_description: 'Leverantörsfaktura EU-31',
      currency: 'EUR',
      amount_in_currency: 200,
      exchange_rate: 11.5,
    },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockStanding.mockResolvedValue(null)
})

describe('booking lines preview: the Bokför dry run writes nothing', () => {
  it('previews the builder\'s lines and books nothing', async () => {
    unbookedInvoice()
    enqueue({ data: { accounting_method: 'accrual' } })
    mockBuild.mockResolvedValue({
      fiscal_period_id: 'fp-1',
      entry_date: '2026-03-01',
      description: 'Leverantörsfaktura 881',
      source_type: 'supplier_invoice_registered',
      source_id: SI,
      lines: [
        { account_number: '6540', debit_amount: 10000, credit_amount: 0, line_description: 'Leverantörsfaktura 881' },
        { account_number: '2641', debit_amount: 2500, credit_amount: 0, line_description: 'Ingående moms 25%' },
        { account_number: '2440', debit_amount: 0, credit_amount: 12500, line_description: 'Leverantörsfaktura 881' },
      ],
    })

    const read = await readSupplierInvoiceBookingLines(ctx, SI)

    expect(read).toMatchObject({
      ok: true,
      view: {
        state: 'preview',
        entry_date: '2026-03-01',
        balanced: true,
        creates_accrual_schedules: false,
        lines: [
          { account_number: '6540', debit_amount: 10000, credit_amount: 0 },
          { account_number: '2641', debit_amount: 2500, credit_amount: 0 },
          { account_number: '2440', debit_amount: 0, credit_amount: 12500 },
        ],
      },
    })
    expect(mockCreate).not.toHaveBeenCalled()
    expect(calls.filter((c) => WRITES.has(c.method))).toEqual([])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('previews a foreign invoice with its amount in the invoice\'s currency on the line that will store it', async () => {
    unbookedInvoice({ currency: 'EUR', total: 200, exchange_rate: 11.5, supplier_invoice_number: 'EU-31' })
    enqueue({ data: { accounting_method: 'accrual' } })
    mockBuild.mockResolvedValue(EUR_REGISTRATION)

    const read = await readSupplierInvoiceBookingLines(ctx, SI)

    expect(read).toEqual({
      ok: true,
      view: {
        state: 'preview',
        entry_date: '2026-04-10',
        balanced: true,
        creates_accrual_schedules: false,
        // The posted lines read the same: kronor on every line, 200 EUR beside the skuld.
        lines: [
          { account_number: '6540', debit_amount: 2300, credit_amount: 0, currency: 'SEK', amount_in_currency: null },
          { account_number: '2645', debit_amount: 575, credit_amount: 0, currency: 'SEK', amount_in_currency: null },
          { account_number: '2614', debit_amount: 0, credit_amount: 575, currency: 'SEK', amount_in_currency: null },
          { account_number: '2440', debit_amount: 0, credit_amount: 2300, currency: 'EUR', amount_in_currency: 200 },
        ],
      },
    })
    expect(mockCreate).not.toHaveBeenCalled()
    expect(calls.filter((c) => WRITES.has(c.method))).toEqual([])
  })

  it('adds the currency to the Bokför dry run only where a line stores one: every other line and field is as before', async () => {
    bookStepInvoice({ currency: 'EUR', total: 200, exchange_rate: 11.5, supplier_invoice_number: 'EU-31' })
    enqueue({ data: { accounting_method: 'accrual' } })
    mockBuild.mockResolvedValue(EUR_REGISTRATION)

    const outcome = await bookSupplierInvoice(ctx as never, SI, { dryRun: true })

    if (!outcome.ok || !outcome.dryRun) throw new Error(`expected a dry run: ${JSON.stringify(outcome)}`)
    expect(outcome.preview).toEqual({
      supplier_invoice_id: SI,
      arrival_number: 7,
      supplier_invoice_number: 'EU-31',
      supplier_name: 'Leverantören AB',
      total: 200,
      currency: 'EUR',
      status: 'registered',
      journal_entry: {
        fiscal_period_id: 'fp-1',
        entry_date: '2026-04-10',
        description: 'Leverantörsfaktura EU-31',
        lines: [
          { account_number: '6540', debit_amount: 2300, credit_amount: 0, line_description: 'Leverantörsfaktura EU-31' },
          { account_number: '2645', debit_amount: 575, credit_amount: 0, line_description: 'Fiktiv moms' },
          { account_number: '2614', debit_amount: 0, credit_amount: 575, line_description: 'Fiktiv moms' },
          {
            account_number: '2440',
            debit_amount: 0,
            credit_amount: 2300,
            line_description: 'Leverantörsfaktura EU-31',
            currency: 'EUR',
            amount_in_currency: 200,
          },
        ],
        total_debit: 2875,
        total_credit: 2875,
        balanced: true,
        note: expect.any(String),
      },
      creates_accrual_schedules: false,
    })
  })

  it('leaves the Bokför dry run of an invoice in kronor exactly as it was: no line names a currency', async () => {
    bookStepInvoice()
    enqueue({ data: { accounting_method: 'accrual' } })
    mockBuild.mockResolvedValue({
      fiscal_period_id: 'fp-1',
      entry_date: '2026-03-01',
      description: 'Leverantörsfaktura 881',
      source_type: 'supplier_invoice_registered',
      source_id: SI,
      lines: [
        { account_number: '6540', debit_amount: 10000, credit_amount: 0, line_description: 'Leverantörsfaktura 881' },
        { account_number: '2641', debit_amount: 2500, credit_amount: 0, line_description: 'Ingående moms 25%' },
        { account_number: '2440', debit_amount: 0, credit_amount: 12500, line_description: 'Leverantörsfaktura 881' },
      ],
    })

    const outcome = await bookSupplierInvoice(ctx as never, SI, { dryRun: true })

    if (!outcome.ok || !outcome.dryRun) throw new Error(`expected a dry run: ${JSON.stringify(outcome)}`)
    expect((outcome.preview as { journal_entry: { lines: unknown[] } }).journal_entry.lines).toEqual([
      { account_number: '6540', debit_amount: 10000, credit_amount: 0, line_description: 'Leverantörsfaktura 881' },
      { account_number: '2641', debit_amount: 2500, credit_amount: 0, line_description: 'Ingående moms 25%' },
      { account_number: '2440', debit_amount: 0, credit_amount: 12500, line_description: 'Leverantörsfaktura 881' },
    ])
  })

  it('does not hand the invoice back to a standing registration: the dry run answers already booked and writes nothing', async () => {
    bookStepInvoice()
    mockStanding.mockResolvedValue({ id: 'je-standing' })

    const outcome = await bookSupplierInvoice(ctx as never, SI, { dryRun: true })

    expect(outcome).toEqual({ ok: false, code: 'SI_BOOK_ALREADY_BOOKED' })
    expect(calls.filter((c) => WRITES.has(c.method))).toEqual([])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('shows a standing registration without running the Bokför step, and writes nothing', async () => {
    enqueue({ data: { id: SI, registration_journal_entry_id: null } })
    mockStanding.mockResolvedValue({ id: 'je-standing' })
    // The standing registration's verifikat, read for the kontering.
    enqueue({
      data: {
        id: 'je-standing',
        source_type: 'supplier_invoice_registered',
        voucher_series: 'A',
        voucher_number: 7,
        entry_date: '2026-03-01',
        status: 'posted',
        reversed_by_id: null,
        lines: [{ account_number: '2440', debit_amount: 0, credit_amount: 12500, currency: 'SEK', amount_in_currency: null, sort_order: 0 }],
      },
    })

    const read = await readSupplierInvoiceBookingLines(ctx, SI)

    expect(read).toMatchObject({ ok: true, view: { state: 'booked', journal_entry: { id: 'je-standing', voucher: 'A7' } } })
    expect(calls.filter((c) => WRITES.has(c.method))).toEqual([])
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(mockBuild).not.toHaveBeenCalled()
    expect(mockCreate).not.toHaveBeenCalled()
  })
})
