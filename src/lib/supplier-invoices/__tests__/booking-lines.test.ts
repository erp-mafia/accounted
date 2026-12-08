import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const mockBook = vi.fn()
vi.mock('@/lib/supplier-invoices/book-service', () => ({
  bookSupplierInvoice: (...args: unknown[]) => mockBook(...args),
}))
const mockStanding = vi.fn()
vi.mock('@/lib/supplier-invoices/standing-registration', () => ({
  findStandingRegistration: (...args: unknown[]) => mockStanding(...args),
}))

import { readSupplierInvoiceBookingLines } from '../booking-lines'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: log as never }
const SI = 'si-1'

/** The invoice row, then (unbooked) the company's method: the reads before the Bokför dry run. */
function unbooked(method: string = 'accrual') {
  enqueue({ data: { id: SI, registration_journal_entry_id: null } })
  enqueue({ data: { accounting_method: method } })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockStanding.mockResolvedValue(null)
})

describe('readSupplierInvoiceBookingLines', () => {
  it('is SI_NOT_FOUND for an invoice that is not the company\'s, and runs no dry run', async () => {
    enqueue({ data: null })
    await expect(readSupplierInvoiceBookingLines(ctx, SI)).resolves.toEqual({ ok: false, code: 'SI_NOT_FOUND' })
    expect(findCalls('supplier_invoices', 'eq')).toEqual([
      ['id', SI],
      ['company_id', 'company-1'],
    ])
    expect(mockBook).not.toHaveBeenCalled()
  })

  it('shows a booked invoice\'s registration verifikat as posted, in line order, with its number', async () => {
    enqueue({ data: { id: SI, registration_journal_entry_id: 'je-1' } })
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 12,
        entry_date: '2026-03-15',
        status: 'posted',
        reversed_by_id: null,
        lines: [
          { account_number: '2440', debit_amount: 0, credit_amount: '1250.00', currency: 'EUR', amount_in_currency: '110.00', sort_order: 2 },
          { account_number: '6540', debit_amount: '1000.00', credit_amount: 0, currency: 'SEK', amount_in_currency: null, sort_order: 0 },
          { account_number: '2641', debit_amount: 250, credit_amount: 0, currency: 'SEK', amount_in_currency: null, sort_order: 1 },
        ],
      },
    })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read).toEqual({
      ok: true,
      view: {
        state: 'booked',
        journal_entry: { id: 'je-1', voucher: 'A12', entry_date: '2026-03-15', reversed: false },
        lines: [
          { account_number: '6540', debit_amount: 1000, credit_amount: 0, currency: 'SEK', amount_in_currency: null },
          { account_number: '2641', debit_amount: 250, credit_amount: 0, currency: 'SEK', amount_in_currency: null },
          { account_number: '2440', debit_amount: 0, credit_amount: 1250, currency: 'EUR', amount_in_currency: 110 },
        ],
      },
    })
    // The verifikat is read as the company's, and nothing is previewed for a booked invoice.
    expect(findCalls('journal_entries', 'eq')).toEqual([
      ['id', 'je-1'],
      ['company_id', 'company-1'],
    ])
    expect(mockBook).not.toHaveBeenCalled()
  })

  it.each([
    ['reversed', null],
    ['posted', 'je-storno'],
  ])('says a registration verifikat in status %s (reversed_by_id %s) was reversed', async (status, reversedBy) => {
    enqueue({ data: { id: SI, registration_journal_entry_id: 'je-1' } })
    enqueue({ data: { id: 'je-1', voucher_series: 'A', voucher_number: 3, entry_date: '2026-01-02', status, reversed_by_id: reversedBy, lines: [] } })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read.ok && read.view.state === 'booked' && read.view.journal_entry.reversed).toBe(true)
  })

  it('shows a kontantmetoden invoice, once paid, as its payment verifikat booked it', async () => {
    enqueue({ data: { id: SI, registration_journal_entry_id: null, payment_journal_entry_id: 'je-cash' } })
    enqueue({
      data: {
        id: 'je-cash',
        source_type: 'supplier_invoice_cash_payment',
        voucher_series: 'E',
        voucher_number: 4,
        entry_date: '2026-04-30',
        status: 'posted',
        reversed_by_id: null,
        lines: [
          { account_number: '6110', debit_amount: 1000, credit_amount: 0, currency: 'SEK', amount_in_currency: null, sort_order: 0 },
          { account_number: '2641', debit_amount: 250, credit_amount: 0, currency: 'SEK', amount_in_currency: null, sort_order: 1 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1250, currency: 'SEK', amount_in_currency: null, sort_order: 2 },
        ],
      },
    })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read).toMatchObject({
      ok: true,
      view: {
        state: 'booked',
        journal_entry: { id: 'je-cash', voucher: 'E4', entry_date: '2026-04-30', reversed: false },
        lines: [{ account_number: '6110' }, { account_number: '2641' }, { account_number: '1930', credit_amount: 1250 }],
      },
    })
    // Booked: neither the method nor the Bokför step is asked.
    expect(findCalls('company_settings', 'eq')).toEqual([])
    expect(mockBook).not.toHaveBeenCalled()
  })

  it('shows an invoice paid with private funds as the utlägg verifikat that booked it', async () => {
    enqueue({ data: { id: SI, registration_journal_entry_id: null, payment_journal_entry_id: 'je-claim' } })
    enqueue({
      data: {
        id: 'je-claim',
        source_type: 'expense_claim',
        voucher_series: 'A',
        voucher_number: 31,
        entry_date: '2026-05-04',
        status: 'posted',
        reversed_by_id: null,
        lines: [
          { account_number: '5410', debit_amount: 800, credit_amount: 0, currency: 'SEK', amount_in_currency: null, sort_order: 0 },
          { account_number: '2641', debit_amount: 200, credit_amount: 0, currency: 'SEK', amount_in_currency: null, sort_order: 1 },
          { account_number: '2893', debit_amount: 0, credit_amount: 1000, currency: 'SEK', amount_in_currency: null, sort_order: 2 },
        ],
      },
    })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read).toMatchObject({
      ok: true,
      view: { state: 'booked', journal_entry: { id: 'je-claim', voucher: 'A31' }, lines: [{ account_number: '5410' }, { account_number: '2641' }, { account_number: '2893' }] },
    })
    expect(mockBook).not.toHaveBeenCalled()
  })

  it('shows the registration that stands for the invoice before asking the method or Bokför, whatever its status', async () => {
    // Bokför asks about credit notes and status before it looks for a
    // standing registration: a paid invoice, or one under kontantmetoden
    // since, would read unbookable while its registration stands.
    enqueue({ data: { id: SI, registration_journal_entry_id: null, payment_journal_entry_id: null } })
    mockStanding.mockResolvedValue({ id: 'je-standing' })
    enqueue({ data: { id: 'je-standing', source_type: 'supplier_invoice_registered', voucher_series: 'A', voucher_number: 7, entry_date: '2026-02-10', status: 'posted', reversed_by_id: null, lines: [{ account_number: '2440', debit_amount: 0, credit_amount: 500, currency: 'SEK', amount_in_currency: null, sort_order: 0 }] } })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(mockStanding).toHaveBeenCalledWith(supabase, 'company-1', SI)
    expect(read).toMatchObject({ ok: true, view: { state: 'booked', journal_entry: { id: 'je-standing', voucher: 'A7' } } })
    expect(findCalls('company_settings', 'eq')).toEqual([])
    expect(mockBook).not.toHaveBeenCalled()
  })

  it('shows a registration booked between the reads, where Bokför answers already booked', async () => {
    unbooked()
    mockStanding.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'je-standing' })
    mockBook.mockResolvedValue({ ok: false, code: 'SI_BOOK_ALREADY_BOOKED' })
    enqueue({ data: { id: 'je-standing', source_type: 'supplier_invoice_registered', voucher_series: 'A', voucher_number: 7, entry_date: '2026-02-10', status: 'posted', reversed_by_id: null, lines: [{ account_number: '2440', debit_amount: 0, credit_amount: 500, currency: 'SEK', amount_in_currency: null, sort_order: 0 }] } })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read).toMatchObject({ ok: true, view: { state: 'booked', journal_entry: { id: 'je-standing' } } })
  })

  it('says already booked when no registration stands after all', async () => {
    unbooked()
    mockBook.mockResolvedValue({ ok: false, code: 'SI_BOOK_ALREADY_BOOKED' })
    mockStanding.mockResolvedValue(null)
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read).toMatchObject({ ok: true, view: { state: 'none', code: 'SI_BOOK_ALREADY_BOOKED' } })
  })

  it('does not take a plain payment verifikat for the booking: the invoice is previewed as unbooked', async () => {
    enqueue({ data: { id: SI, registration_journal_entry_id: null, payment_journal_entry_id: 'je-pay' } })
    enqueue({ data: { id: 'je-pay', source_type: 'supplier_invoice_paid', voucher_series: 'C', voucher_number: 9, entry_date: '2026-04-30', status: 'posted', reversed_by_id: null, lines: [] } })
    enqueue({ data: { accounting_method: 'accrual' } })
    mockBook.mockResolvedValue({ ok: false, code: 'SI_BOOK_INVALID_STATUS', details: { status: 'paid' } })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(mockBook).toHaveBeenCalledWith(ctx, SI, { dryRun: true })
    expect(read).toMatchObject({ ok: true, view: { state: 'none', code: 'SI_BOOK_INVALID_STATUS' } })
  })

  it('previews an unbooked invoice with the Bokför step\'s own dry run, never a booking', async () => {
    unbooked()
    mockBook.mockResolvedValue({
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: SI,
        creates_accrual_schedules: true,
        journal_entry: {
          entry_date: '2026-03-01',
          description: 'Leverantörsfaktura 881',
          balanced: true,
          total_debit: 12500,
          total_credit: 12500,
          note: 'n',
          lines: [
            { account_number: '1790', debit_amount: 10000, credit_amount: 0, line_description: 'x' },
            { account_number: '2641', debit_amount: 2500, credit_amount: 0, line_description: 'x' },
            { account_number: '2440', debit_amount: 0, credit_amount: 12500, line_description: 'x' },
          ],
        },
      },
    })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(mockBook).toHaveBeenCalledTimes(1)
    expect(mockBook).toHaveBeenCalledWith(ctx, SI, { dryRun: true })
    expect(read).toEqual({
      ok: true,
      view: {
        state: 'preview',
        entry_date: '2026-03-01',
        balanced: true,
        creates_accrual_schedules: true,
        // As the posted lines read: a line in kronor stores SEK and no amount beside it.
        lines: [
          { account_number: '1790', debit_amount: 10000, credit_amount: 0, currency: 'SEK', amount_in_currency: null },
          { account_number: '2641', debit_amount: 2500, credit_amount: 0, currency: 'SEK', amount_in_currency: null },
          { account_number: '2440', debit_amount: 0, credit_amount: 12500, currency: 'SEK', amount_in_currency: null },
        ],
      },
    })
  })

  it('shows a foreign invoice\'s amount in its own currency on the previewed line that will store one, as the posted line does', async () => {
    unbooked()
    mockBook.mockResolvedValue({
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: SI,
        creates_accrual_schedules: false,
        journal_entry: {
          entry_date: '2026-04-10',
          balanced: true,
          // The Bokför dry run names the currency only on the line that stores it: the skuld.
          lines: [
            { account_number: '6540', debit_amount: 2300, credit_amount: 0, line_description: 'x' },
            { account_number: '2645', debit_amount: 575, credit_amount: 0, line_description: 'x' },
            { account_number: '2614', debit_amount: 0, credit_amount: 575, line_description: 'x' },
            { account_number: '2440', debit_amount: 0, credit_amount: 2300, line_description: 'x', currency: 'EUR', amount_in_currency: 200 },
          ],
        },
      },
    })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    if (!read.ok || read.view.state !== 'preview') throw new Error('expected a preview')
    expect(read.view.lines).toEqual([
      { account_number: '6540', debit_amount: 2300, credit_amount: 0, currency: 'SEK', amount_in_currency: null },
      { account_number: '2645', debit_amount: 575, credit_amount: 0, currency: 'SEK', amount_in_currency: null },
      { account_number: '2614', debit_amount: 0, credit_amount: 575, currency: 'SEK', amount_in_currency: null },
      { account_number: '2440', debit_amount: 0, credit_amount: 2300, currency: 'EUR', amount_in_currency: 200 },
    ])
    // What the Kontering card draws from them (voucherLineViews, the one path
    // for both states): the text the booked verifikat shows beside its skuld,
    // and nothing beside a line in kronor.
    expect(voucherLineViews(read.view.lines).map((line) => line.foreignAmount?.replace(/\s/g, ' ') ?? null)).toEqual([
      null,
      null,
      null,
      '200,00 EUR',
    ])
  })

  it('shows the amount in the invoice\'s currency as the engine stores it: to the öre, and a zero is an amount', async () => {
    unbooked()
    mockBook.mockResolvedValue({
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: SI,
        creates_accrual_schedules: false,
        journal_entry: {
          entry_date: '2026-04-10',
          balanced: true,
          lines: [
            { account_number: '6540', debit_amount: 1150.06, credit_amount: 0 },
            { account_number: '2440', debit_amount: 0, credit_amount: 1150.06, currency: 'EUR', amount_in_currency: 100.005 },
            { account_number: '1940', debit_amount: 0, credit_amount: 0, currency: 'USD', amount_in_currency: 0 },
          ],
        },
      },
    })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    if (!read.ok || read.view.state !== 'preview') throw new Error('expected a preview')
    expect(read.view.lines.map((l) => [l.account_number, l.currency, l.amount_in_currency])).toEqual([
      ['6540', 'SEK', null],
      // roundOre's half-öre, as journal_entry_lines stores it.
      ['2440', 'EUR', 100.01],
      // A foreign line that moves no currency keeps its 0 (line-side.ts amountInCurrencyToStore).
      ['1940', 'USD', 0],
    ])
  })

  it('shows each previewed amount as the engine stores it, rounded to the öre', async () => {
    unbooked()
    mockBook.mockResolvedValue({
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: SI,
        creates_accrual_schedules: false,
        journal_entry: {
          entry_date: '2026-03-01',
          balanced: true,
          lines: [
            { account_number: '6540', debit_amount: 100.005, credit_amount: 0 },
            { account_number: '2440', debit_amount: 0, credit_amount: 100.005 },
          ],
        },
      },
    })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    if (!read.ok || read.view.state !== 'preview') throw new Error('expected a preview')
    // roundOre's half-öre: 100.005 stores as 100.01, where a binary round gives 100.00.
    expect(read.view.lines.map((l) => [l.debit_amount, l.credit_amount])).toEqual([
      [100.01, 0],
      [0, 100.01],
    ])
  })

  it('says kontantmetoden books at payment, as the Bokför step answers', async () => {
    unbooked('cash')
    mockBook.mockResolvedValue({ ok: false, code: 'SI_BOOK_CASH_METHOD' })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read).toEqual({
      ok: true,
      view: {
        state: 'none',
        code: 'SI_BOOK_CASH_METHOD',
        message_sv: 'Vid kontantmetoden bokförs fakturan när den betalas.',
        message_en: 'Under the cash method the invoice is booked when it is paid.',
      },
    })
    expect(mockBook).toHaveBeenCalledWith(ctx, SI, { dryRun: true })
  })

  it('keeps Bokför\'s own answer for a credit note under kontantmetoden, not booked at payment', async () => {
    unbooked('cash')
    mockBook.mockResolvedValue({ ok: false, code: 'SI_BOOK_NOT_BOOKABLE' })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read).toMatchObject({
      ok: true,
      view: { state: 'none', code: 'SI_BOOK_NOT_BOOKABLE', message_sv: 'Kreditfakturor bokförs inte via detta steg.' },
    })
  })

  it('says so when the accounting method cannot be read, instead of guessing one', async () => {
    enqueue({ data: { id: SI, registration_journal_entry_id: null } })
    enqueue({ error: { message: 'boom', code: 'XX000' } })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read.ok && read.view.state).toBe('none')
    expect(read.ok && read.view.state === 'none' && read.view.code).toBe('SETTINGS_ACCOUNTING_METHOD_UNREADABLE')
    expect(mockBook).not.toHaveBeenCalled()
  })

  it('words a refusal the way Bokför answers it: a locked period', async () => {
    unbooked()
    mockBook.mockResolvedValue({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: 'period_locked', invoice_date: '2025-12-15' },
    })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    expect(read.ok).toBe(true)
    if (!read.ok || read.view.state !== 'none') throw new Error('expected a refusal')
    expect(read.view.code).toBe('PERIOD_LOCKED')
    for (const message of [read.view.message_sv, read.view.message_en]) {
      expect(message.trim()).not.toBe('')
      expect(message).not.toBe('PERIOD_LOCKED')
    }
  })

  it('words a generator failure from its own error: an account missing from the chart', async () => {
    unbooked()
    mockBook.mockResolvedValue({ ok: false, code: 'SI_BOOK_FAILED', error: new AccountsNotInChartError(['6999']) })
    const read = await readSupplierInvoiceBookingLines(ctx, SI)
    if (!read.ok || read.view.state !== 'none') throw new Error('expected a refusal')
    expect(read.view.code).toBe('SI_BOOK_FAILED')
    expect(read.view.message_sv).toContain('6999')
    // The registry's English, never the raw exception text.
    expect(read.view.message_en).toMatch(/chart of accounts/)
    expect(read.view.message_en).not.toMatch(/^Accounts not enabled/)
  })

  it('is SI_NOT_FOUND when the invoice went away between the reads', async () => {
    unbooked()
    mockBook.mockResolvedValue({ ok: false, code: 'SI_NOT_FOUND' })
    await expect(readSupplierInvoiceBookingLines(ctx, SI)).resolves.toEqual({ ok: false, code: 'SI_NOT_FOUND' })
  })

  it('refuses to pass off a booking as a preview', async () => {
    unbooked()
    mockBook.mockResolvedValue({ ok: true, data: { supplier_invoice: {}, journal_entry_id: 'je-9' } })
    await expect(readSupplierInvoiceBookingLines(ctx, SI)).rejects.toThrow(/dry run answered with a booking/)
  })

  it('throws a failed invoice read instead of answering not found', async () => {
    enqueue({ error: { message: 'boom', code: 'XX000' } })
    await expect(readSupplierInvoiceBookingLines(ctx, SI)).rejects.toThrow(/invoice read failed/)
  })
})
