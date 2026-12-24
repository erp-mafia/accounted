import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  link: vi.fn(),
  reverse: vi.fn(async (..._args: unknown[]): Promise<'reversed' | 'stands'> => 'reversed'),
  lock: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ locked: false, fiscal_period_id: 'fp-1' })),
  inFlight: vi.fn(async (..._args: unknown[]) => new Set<string>()),
}))

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({
  unlinkedVerifikatRefusal: vi.fn(async () => null),
  unlinkedVerifikat: vi.fn(async () => new Map()),
}))
vi.mock('@/lib/posting/port', () => ({ postingPort: { postJournalEntry: (...args: unknown[]) => mocks.post(...args) } }))
vi.mock('@/lib/invoices/supplier-voucher-matching', () => ({
  linkSupplierInvoiceToVoucher: (...args: unknown[]) => mocks.link(...args),
}))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  reverseOrphanedJournalEntry: (...args: unknown[]) => mocks.reverse(...args),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: (...args: unknown[]) => mocks.lock(...args) }))
vi.mock('@/lib/invoices/counterparty-setoff/state', () => ({
  paymentInFlightSupplierInvoiceIds: (...args: unknown[]) => mocks.inFlight(...args),
}))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-06-01',
}))

import { bookCreditSetoff, canRegisterOwnCredit, ownCreditRegistration, readCreditSetoff } from '../book'
import { unlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'

const { supabase, enqueueMany, reset } = createQueuedMockSupabase()
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger
const ctx = { supabase: supabase as never, companyId: 'co-1', userId: 'user-1', log }

const row = (over: Record<string, unknown> = {}) => ({
  id: 'inv-1',
  supplier_id: 'sup-1',
  supplier_invoice_number: '4711',
  arrival_number: 7,
  status: 'registered',
  is_credit_note: false,
  currency: 'SEK',
  total: 1250,
  remaining_amount: 1250,
  invoice_date: '2026-05-01',
  due_date: '2026-05-31',
  registration_journal_entry_id: 'je-reg',
  bank_entered_at: null,
  default_dimensions: {},
  vat_amount_sek: 250,
  vat_treatment: 'standard_25',
  ...over,
})
const credit = (over: Record<string, unknown> = {}) =>
  row({
    id: 'cre-1',
    supplier_invoice_number: 'K-1',
    arrival_number: 8,
    total: -500,
    remaining_amount: -500,
    invoice_date: '2026-05-10',
    vat_amount_sek: -100,
    ...over,
  })
const accrual = { data: { accounting_method: 'accrual', defer_invoice_booking: false } }
/** Nothing to say about the registration verifikat: no year-end carry, none reversed. */
const noCarry = { data: [] }
const supplier = { data: { name: 'Leverantör AB' } }

const linked = (invoiceStatus: string, remainingAmount: number) => ({ ok: true, result: { invoiceStatus, remainingAmount } })

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mocks.post.mockResolvedValue({ id: 'je-1', voucher_series: 'A', voucher_number: 12 })
  mocks.lock.mockResolvedValue({ locked: false, fiscal_period_id: 'fp-1' })
  mocks.inFlight.mockResolvedValue(new Set())
})

describe('bookCreditSetoff', () => {
  it('posts nothing when the books already hold a payment of one of them, or cannot be read', async () => {
    const refusal = { code: 'VOUCHER_POSTED_NOT_LINKED' as const, details: { journal_entry_id: 'je-1', voucher: 'A7', invoice_id: 'inv-1' } }
    vi.mocked(unlinkedVerifikatRefusal).mockResolvedValueOnce(refusal).mockRejectedValueOnce(new Error('timeout'))
    const ask = () => {
      enqueueMany([{ data: [credit(), row()] }, accrual, noCarry])
      return bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 400 }], setoffDate: '2026-05-20' })
    }
    expect(await ask()).toEqual({ ok: false, ...refusal })
    expect([...vi.mocked(unlinkedVerifikatRefusal).mock.calls[0][2]].sort()).toEqual(['cre-1', 'inv-1'])
    reset()
    expect(await ask()).toMatchObject({ ok: false })
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("posts nothing when the supplier's name cannot be read: it would be missing from the verifikat for good", async () => {
    enqueueMany([
      { data: [credit(), row()] },
      accrual,
      noCarry,
      { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    ])

    const outcome = await bookCreditSetoff(ctx, {
      creditId: 'cre-1',
      allocations: [{ supplierInvoiceId: 'inv-1', amount: 400 }],
      setoffDate: '2026-05-20',
    })

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.link).not.toHaveBeenCalled()
  })

  it('posts one balanced verifikat on 2440 and links the credit and each invoice to it with its share', async () => {
    enqueueMany([
      { data: [credit({ default_dimensions: { '6': 'P1' } }), row(), row({ id: 'inv-2', supplier_invoice_number: null, arrival_number: 9, total: 80, remaining_amount: 80 })] },
      accrual,
      noCarry,
      supplier,
    ])
    mocks.link
      .mockResolvedValueOnce(linked('partially_paid', -20))
      .mockResolvedValueOnce(linked('partially_paid', 850))
      .mockResolvedValueOnce(linked('paid', 0))

    const outcome = await bookCreditSetoff(ctx, {
      creditId: 'cre-1',
      allocations: [
        { supplierInvoiceId: 'inv-1', amount: 400 },
        { supplierInvoiceId: 'inv-2', amount: 80 },
      ],
      setoffDate: '2026-05-20',
    })

    const { input } = mocks.post.mock.calls[0]![0] as { input: Record<string, unknown> }
    expect(input).toMatchObject({
      fiscal_period_id: 'fp-1',
      entry_date: '2026-05-20',
      source_type: 'supplier_invoice_paid',
      description: 'Kvittning kreditfaktura K-1, Leverantör AB',
    })
    // A samlingsverifikat: it names no invoice, its payment rows do.
    expect(input.source_id).toBeUndefined()
    expect(input.lines).toEqual([
      { account_number: '2440', debit_amount: 400, credit_amount: 0, line_description: 'Leverantörsfaktura 4711, Leverantör AB' },
      { account_number: '2440', debit_amount: 80, credit_amount: 0, line_description: 'Leverantörsfaktura ankomstnr 9, Leverantör AB' },
      {
        account_number: '2440',
        debit_amount: 0,
        credit_amount: 480,
        line_description: 'Kreditfaktura K-1, Leverantör AB',
        dimensions: { '6': 'P1' },
      },
    ])
    expect(mocks.link.mock.calls.map((c) => c[3])).toEqual([
      { supplierInvoiceId: 'cre-1', journalEntryId: 'je-1', amount: 480 },
      { supplierInvoiceId: 'inv-1', journalEntryId: 'je-1', amount: 400 },
      { supplierInvoiceId: 'inv-2', journalEntryId: 'je-1', amount: 80 },
    ])
    expect(mocks.reverse).not.toHaveBeenCalled()
    expect(outcome).toEqual({
      ok: true,
      data: {
        journal_entry_id: 'je-1',
        voucher_series: 'A',
        voucher_number: 12,
        setoff_date: '2026-05-20',
        amount: 480,
        credit: { supplier_invoice_id: 'cre-1', status: 'partially_paid', remaining_amount: 20 },
        invoices: [
          { supplier_invoice_id: 'inv-1', amount: 400, status: 'partially_paid', remaining_amount: 850 },
          { supplier_invoice_id: 'inv-2', amount: 80, status: 'paid', remaining_amount: 0 },
        ],
      },
    })
  })

  it('takes an invoice from before the SIE import: no registration link, in a company that books at registration', async () => {
    enqueueMany([{ data: [credit(), row({ registration_journal_entry_id: null })] }, accrual, noCarry, supplier])
    mocks.link.mockResolvedValue(linked('partially_paid', 750))
    const outcome = await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] })
    expect(outcome.ok).toBe(true)
    expect(mocks.post.mock.calls[0]![0].input.entry_date).toBe('2026-06-01')
  })

  it.each([
    ['kontantmetoden', { accounting_method: 'cash', defer_invoice_booking: false }],
    ['a company that books in a separate step', { accounting_method: 'accrual', defer_invoice_booking: true }],
  ])('refuses an invoice not booked under %s, and posts nothing', async (_name, settings) => {
    enqueueMany([{ data: [credit(), row({ registration_journal_entry_id: null })] }, { data: settings }, noCarry])
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SETOFF_INVOICE_NOT_BOOKED' })
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('refuses an invoice whose registration was reversed: it is no longer on 2440', async () => {
    enqueueMany([
      { data: [credit({ registration_journal_entry_id: 'je-cre' }), row()] },
      accrual,
      { data: [{ id: 'je-reg', entry_date: '2026-05-01', source_type: 'supplier_invoice_registered', status: 'reversed' }] },
    ])
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SETOFF_INVOICE_NOT_BOOKED', details: { supplier_invoice_id: 'inv-1' } })
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('refuses an invoice with a payment on its way', async () => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry])
    mocks.inFlight.mockResolvedValue(new Set(['inv-1']))
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SETOFF_PAYMENT_IN_FLIGHT' })
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("answers not found for a credit that is not the company's", async () => {
    enqueueMany([{ data: [row()] }])
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SETOFF_SUPPLIER_INVOICE_NOT_FOUND' })
  })

  it.each([
    [{ locked: true, reason: 'period_is_closed' }, 'SETOFF_PERIOD_LOCKED'],
    [{ locked: false, reason: 'no_fiscal_period' }, 'SETOFF_NO_FISCAL_PERIOD'],
  ])('refuses a day that takes no verifikat', async (verdict, code) => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry])
    mocks.lock.mockResolvedValue(verdict)
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code })
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('links nothing when the verifikat is refused', async () => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry, supplier])
    mocks.post.mockRejectedValue(new Error('no'))
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SETOFF_BOOKING_FAILED' })
    expect(mocks.link).not.toHaveBeenCalled()
    expect(mocks.reverse).not.toHaveBeenCalled()
  })

  it('reverses the verifikat when an invoice refuses its link, and links no further', async () => {
    enqueueMany([{ data: [credit(), row(), row({ id: 'inv-2' })] }, accrual, noCarry, supplier])
    mocks.reverse.mockResolvedValueOnce('reversed')
    mocks.link
      .mockResolvedValueOnce(linked('paid', 0))
      .mockResolvedValueOnce({ ok: false, code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID' })
    const outcome = await bookCreditSetoff(ctx, {
      creditId: 'cre-1',
      allocations: [
        { supplierInvoiceId: 'inv-1', amount: 300 },
        { supplierInvoiceId: 'inv-2', amount: 200 },
      ],
    })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'SI_SETOFF_REVERSED',
      details: { supplier_invoice_id: 'inv-1', journal_entry_id: 'je-1', reason: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID' },
    })
    expect(mocks.link).toHaveBeenCalledTimes(2)
    expect(mocks.reverse.mock.calls[0]!.slice(1, 4)).toEqual(['co-1', 'user-1', 'je-1'])
  })

  it('reverses the verifikat when a link throws', async () => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry, supplier])
    mocks.reverse.mockResolvedValueOnce('reversed')
    mocks.link.mockResolvedValueOnce(linked('paid', 0)).mockRejectedValueOnce(new Error('read failed'))
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SI_SETOFF_REVERSED', details: { reason: 'LINK_FAILED' } })
    expect(mocks.reverse).toHaveBeenCalledTimes(1)
  })

  it('never says the set-off was reversed when the verifikat still stands', async () => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry, supplier])
    mocks.reverse.mockResolvedValueOnce('stands')
    mocks.link.mockResolvedValueOnce({ ok: false, code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID' })
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SI_SETOFF_INCOMPLETE', details: { journal_entry_id: 'je-1' } })
  })

  it('posts nothing on or before the year-end carry that says the invoice stood unpaid', async () => {
    const carried = [{ data: [credit(), row()] }, { data: { accounting_method: 'cash' } }, { data: [{ id: 'je-reg', entry_date: '2026-05-31', source_type: 'year_end', status: 'posted' }] }]
    enqueueMany(carried)
    const input = { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }
    expect(await bookCreditSetoff(ctx, { ...input, setoffDate: '2026-05-31' })).toMatchObject({
      ok: false,
      code: 'SETOFF_DATE_INVALID',
      details: { earliest: '2026-06-01' },
    })
    expect(mocks.post).not.toHaveBeenCalled()
  })
})

describe('canRegisterOwnCredit', () => {
  const reading = (currency: string | null) => ({ invoice: { currency } })

  it.each([
    ['a company that books at registration', { accounting_method: 'accrual', defer_invoice_booking: false }, true],
    ['a company that books in a separate step', { accounting_method: 'accrual', defer_invoice_booking: true }, true],
    ['kontantmetoden, where it waits for the refund', { accounting_method: 'cash', defer_invoice_booking: false }, true],
  ])('%s', async (_name, settings, expected) => {
    enqueueMany([{ data: settings }])
    expect(await canRegisterOwnCredit(supabase as never, 'co-1', reading('SEK'))).toBe(expected)
  })

  it.each([
    [{ accounting_method: 'accrual', defer_invoice_booking: false }, 'books'],
    [{ accounting_method: 'accrual', defer_invoice_booking: true }, 'books'],
    [{ accounting_method: 'cash', defer_invoice_booking: false }, 'waits_for_refund'],
  ])('says how it is registered: %o', async (settings, expected) => {
    enqueueMany([{ data: settings }])
    expect(await ownCreditRegistration(supabase as never, 'co-1', reading('SEK'))).toBe(expected)
  })

  it('books an EU goods credit at registration under kontantmetoden, as the conversion does', async () => {
    const cash = { accounting_method: 'cash', defer_invoice_booking: false }
    const euGoods = { invoice: { currency: 'SEK', reverse_charge_kind: 'eu_goods' } }
    enqueueMany([{ data: cash }, { data: { supplier_type: 'eu_business' } }])
    expect(await ownCreditRegistration(supabase as never, 'co-1', euGoods, 'sup-1')).toBe('books')
    // EU services, and a Swedish supplier, wait for the refund.
    enqueueMany([{ data: cash }, { data: { supplier_type: 'eu_business' } }])
    expect(await ownCreditRegistration(supabase as never, 'co-1', reading('SEK'), 'sup-1')).toBe('waits_for_refund')
    enqueueMany([{ data: cash }, { data: { supplier_type: 'swedish_business' } }])
    expect(await ownCreditRegistration(supabase as never, 'co-1', euGoods, 'sup-1')).toBe('waits_for_refund')
    // A supplier that cannot be read offers nothing.
    enqueueMany([{ data: cash }, { data: null, error: { message: 'down' } }])
    expect(await ownCreditRegistration(supabase as never, 'co-1', euGoods, 'sup-1')).toBe('none')
  })

  it('offers nothing in a foreign currency, nor on settings that cannot be read', async () => {
    expect(await canRegisterOwnCredit(supabase as never, 'co-1', reading('EUR'))).toBe(false)
    enqueueMany([{ data: null, error: { message: 'down' } }])
    expect(await canRegisterOwnCredit(supabase as never, 'co-1', reading(null))).toBe(false)
  })
})

describe('readCreditSetoff', () => {
  it("gives what the credit has left and the supplier's open invoices in due order, with why one cannot take part", async () => {
    enqueueMany([
      { data: [credit()] },
      { data: [{ id: 'inv-2' }, { id: 'inv-1' }] },
      { data: [row(), row({ id: 'inv-2', currency: 'EUR' })] },
      accrual,
      noCarry,
    ])
    expect(await readCreditSetoff(ctx, 'cre-1')).toMatchObject({
      ok: true,
      data: {
        credit: { supplier_invoice_id: 'cre-1', remaining_amount: 500, ineligible_reason: null },
        invoices: [
          { supplier_invoice_id: 'inv-2', ineligible_reason: 'currency' },
          { supplier_invoice_id: 'inv-1', remaining_amount: 1250, ineligible_reason: null },
        ],
      },
    })
  })

  it('answers with no invoices when the supplier has none open', async () => {
    enqueueMany([{ data: [credit()] }, { data: [] }, accrual, noCarry])
    expect(await readCreditSetoff(ctx, 'cre-1')).toMatchObject({ ok: true, data: { invoices: [] } })
  })

  it('refuses an ordinary invoice and one that does not exist', async () => {
    enqueueMany([{ data: [row({ id: 'cre-1' })] }])
    expect(await readCreditSetoff(ctx, 'cre-1')).toMatchObject({ ok: false, code: 'SI_SETOFF_NOT_A_CREDIT' })
    enqueueMany([{ data: [] }])
    expect(await readCreditSetoff(ctx, 'cre-1')).toMatchObject({ ok: false, code: 'SETOFF_SUPPLIER_INVOICE_NOT_FOUND' })
  })
})
