/**
 * The preview runs the real Bokför step (book-service.ts) as a dry run: it
 * must write nothing, not even the one write that step makes before it books,
 * handing the invoice back to a registration that still stands.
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
function bookStepInvoice() {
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
      items: [],
      supplier: { id: 'sup-1', name: 'Leverantören AB', supplier_type: 'company' },
    },
  })
}

function unbookedInvoice() {
  // readSupplierInvoiceBookingLines: the invoice, then (no registration
  // stands) the method.
  enqueue({ data: { id: SI, registration_journal_entry_id: null } })
  enqueue({ data: { accounting_method: 'accrual' } })
  bookStepInvoice()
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
