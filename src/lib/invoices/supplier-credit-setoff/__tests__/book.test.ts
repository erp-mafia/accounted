import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BY_THE_PERSON, lookupsOver, OPENED, opened, PERSON, unopenedBooks } from '@/lib/bookkeeping/__tests__/unopened-year'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const mocks = vi.hoisted(() => ({
  postable: vi.fn(async (..._args: unknown[]) => {}),
  draft: vi.fn(),
  commit: vi.fn(),
  after: vi.fn(async (..._args: unknown[]) => null),
  lock: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ locked: false, fiscal_period_id: 'fp-1' })),
  inFlight: vi.fn(async (..._args: unknown[]) => new Set<string>()),
  findPeriod: vi.fn(),
  today: '2026-06-01',
}))

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({
  unlinkedVerifikatRefusal: vi.fn(async () => null),
  unlinkedVerifikat: vi.fn(async () => new Map()),
}))
vi.mock('@/lib/posting/port', () => ({
  postingPort: {
    draftJournalEntry: (...args: unknown[]) => mocks.draft(...args),
    commitSqlPosting: (...args: unknown[]) => mocks.commit(...args),
  },
}))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  assertEntryLinesPostable: (...args: unknown[]) => mocks.postable(...args),
  findFiscalPeriod: (...args: unknown[]) => mocks.findPeriod(...args),
}))
vi.mock('@/lib/invoices/supplier-voucher-matching', () => ({
  afterSupplierInvoiceLinked: (...args: unknown[]) => mocks.after(...args),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: (...args: unknown[]) => mocks.lock(...args) }))
vi.mock('@/lib/invoices/counterparty-setoff/state', () => ({
  paymentInFlightSupplierInvoiceIds: (...args: unknown[]) => mocks.inFlight(...args),
}))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => mocks.today,
}))

import { bookCreditSetoff, canRegisterOwnCredit, previewCreditSetoff, readCreditSetoff } from '../book'
import { BookkeepingDatabaseError, MandatoryDimensionMissingError } from '@/lib/bookkeeping/errors'
import { unlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'

/** A dimension rule on 2440 that the lines do not meet. */
const RULE = new MandatoryDimensionMissingError([])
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

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mocks.today = '2026-06-01'
  mocks.postable.mockResolvedValue(undefined)
  mocks.draft.mockResolvedValue({ id: 'je-1', status: 'draft' })
  mocks.commit.mockResolvedValue({ outcome: 'posted', entry: { id: 'je-1', voucher_series: 'A', voucher_number: 12 } })
  mocks.lock.mockResolvedValue({ locked: false, fiscal_period_id: 'fp-1' })
  mocks.inFlight.mockResolvedValue(new Set())
})

describe('previewCreditSetoff', () => {
  const ask = () =>
    previewCreditSetoff(ctx, {
      creditId: 'cre-1',
      allocations: [
        { supplierInvoiceId: 'inv-1', amount: 400 },
        { supplierInvoiceId: 'inv-2', amount: 80 },
      ],
    })
  const reads = [
    { data: [credit(), row(), row({ id: 'inv-2', supplier_invoice_number: null, arrival_number: 9, total: 80, remaining_amount: 80 })] },
    accrual,
    noCarry,
    supplier,
  ]

  it('states the verifikat bookCreditSetoff posts, each invoice with its amount, and what is left; nothing is written', async () => {
    enqueueMany(reads)
    const outcome = await ask()
    enqueueMany([...reads, { data: [] }])
    await bookCreditSetoff(ctx, {
      creditId: 'cre-1',
      allocations: [
        { supplierInvoiceId: 'inv-1', amount: 400 },
        { supplierInvoiceId: 'inv-2', amount: 80 },
      ],
    })
    const { input } = mocks.draft.mock.calls[0]![0] as { input: { lines: unknown[]; entry_date: string } }

    expect(mocks.draft).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: 'cre-1',
        supplier_invoice_number: 'K-1',
        supplier_name: 'Leverantör AB',
        setoff_date: '2026-06-01',
        amount: 480,
        credit_remaining_after: 20,
        invoices: [
          { supplier_invoice_id: 'inv-1', amount: 400, remaining_after: 850 },
          { supplier_invoice_id: 'inv-2', arrival_number: 9, amount: 80, remaining_after: 0 },
        ],
        journal_entry: { entry_date: input.entry_date, lines: input.lines, total_debit: 480, total_credit: 480, balanced: true },
      },
    })
    if (!outcome.ok) throw new Error('refused')
    const against = outcome.preview.set_off_against as string[]
    expect(against.map((text) => text.replace(/\s/g, ' '))).toEqual(['4711: 400 kr', 'ankomstnr 9: 80 kr'])
  })

  it('refuses what the booking would: more than the credit has left, a locked day, an account rule', async () => {
    enqueueMany([{ data: [credit({ remaining_amount: -100 }), ...(reads[0]!.data as unknown[]).slice(1)] }, accrual, noCarry])
    expect(await ask()).toMatchObject({ ok: false, code: 'SETOFF_AMOUNT_EXCEEDS_REMAINING' })
    reset()

    mocks.lock.mockResolvedValueOnce({ locked: true, reason: 'locked' })
    enqueueMany(reads)
    expect(await ask()).toMatchObject({ ok: false, code: 'SETOFF_PERIOD_LOCKED' })
    reset()

    mocks.postable.mockRejectedValueOnce(RULE)
    enqueueMany(reads)
    expect(await ask()).toMatchObject({ ok: false, code: 'SETOFF_BOOKING_FAILED' })
    reset()

    // Rules that could not be read refuse nothing.
    mocks.postable.mockRejectedValueOnce(new Error('dimension rules could not be read'))
    enqueueMany(reads)
    expect(await ask()).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(mocks.draft).not.toHaveBeenCalled()
  })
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
    // Unread is not refused: a proposal keeps waiting.
    expect(await ask()).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    reset()
    mocks.lock.mockResolvedValueOnce({ locked: true, reason: 'lookup_failed' })
    expect(await ask()).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(mocks.draft).not.toHaveBeenCalled()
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

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(mocks.draft).not.toHaveBeenCalled()
    expect(mocks.commit).not.toHaveBeenCalled()
  })

  it('posts one balanced verifikat on 2440 and settles the credit and each invoice with it, in one commit', async () => {
    enqueueMany([
      { data: [credit({ default_dimensions: { '6': 'P1' } }), row(), row({ id: 'inv-2', supplier_invoice_number: null, arrival_number: 9, total: 80, remaining_amount: 80 })] },
      accrual,
      noCarry,
      supplier,
      {
        data: [
          credit({ status: 'partially_paid', remaining_amount: -20 }),
          row({ status: 'partially_paid', remaining_amount: 850 }),
          row({ id: 'inv-2', status: 'paid', remaining_amount: 0 }),
        ],
      },
    ])

    const outcome = await bookCreditSetoff(ctx, {
      creditId: 'cre-1',
      allocations: [
        { supplierInvoiceId: 'inv-1', amount: 400 },
        { supplierInvoiceId: 'inv-2', amount: 80 },
      ],
      setoffDate: '2026-05-20',
    })

    const { input } = mocks.draft.mock.calls[0]![0] as { input: Record<string, unknown> }
    expect(mocks.postable).toHaveBeenCalledWith(supabase, 'co-1', input)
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
    // The credit first: two bookings of one credit meet there.
    expect(mocks.commit.mock.calls).toEqual([
      [
        {
          supabase,
          companyId: 'co-1',
          userId: 'user-1',
          fn: 'commit_supplier_credit_setoff',
          args: [
            { id: 'je-1', status: 'draft' },
            [
              { supplierInvoiceId: 'cre-1', amount: 480, remainingAfter: -20 },
              { supplierInvoiceId: 'inv-1', amount: 400, remainingAfter: 850 },
              { supplierInvoiceId: 'inv-2', amount: 80, remainingAfter: 0 },
            ],
          ],
        },
      ],
    ])
    expect(mocks.after.mock.calls.map((c) => c[3])).toEqual([
      { supplierInvoiceId: 'cre-1', journalEntryId: 'je-1', invoiceStatus: 'partially_paid', paymentAmount: -480 },
      { supplierInvoiceId: 'inv-1', journalEntryId: 'je-1', invoiceStatus: 'partially_paid', paymentAmount: 400 },
      { supplierInvoiceId: 'inv-2', journalEntryId: 'je-1', invoiceStatus: 'paid', paymentAmount: 80 },
    ])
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

  /** A company nobody has opened 2027 for, on `today`. */
  const unopened = (today: string) => {
    mocks.today = today
    const db = unopenedBooks('co-1', {
      supplier_invoices: [credit({ company_id: 'co-1' }), row({ company_id: 'co-1' })],
      company_settings: [{ company_id: 'co-1', ...accrual.data }],
      suppliers: [{ company_id: 'co-1', id: 'sup-1', ...supplier.data }],
    })
    const lookups = lookupsOver(db.years)
    mocks.findPeriod.mockImplementation(lookups.findFiscalPeriod)
    mocks.lock.mockImplementation((...args) => lookups.checkPeriodLock(...(args as [unknown, string, string])))
    return { db, ctx: { ...ctx, supabase: db.supabase } }
  }
  const setOff400 = { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 400 }] }

  it('opens the räkenskapsår a person books it in, once the lines can be posted', async () => {
    const book = async (today: string) => {
      const books = unopened(today)
      const outcome = await runWithActor(PERSON, () => bookCreditSetoff(books.ctx, setOff400))
      return { outcome, years: opened(books.db.years()) }
    }
    expect(await book('2027-01-04')).toMatchObject({ outcome: { ok: true, data: { journal_entry_id: 'je-1' } }, years: BY_THE_PERSON })
    expect(mocks.draft.mock.calls[0]![0].input).toMatchObject({ fiscal_period_id: 'fy-2027', entry_date: '2027-01-04' })

    mocks.draft.mockClear()
    expect(await book('2028-01-04')).toMatchObject({ outcome: { ok: false, code: 'SETOFF_NO_FISCAL_PERIOD' }, years: [] })
    mocks.postable.mockRejectedValue(RULE)
    expect(await book('2027-01-04')).toMatchObject({ outcome: { ok: false, code: 'SETOFF_BOOKING_FAILED' }, years: [] })
    expect(mocks.draft).not.toHaveBeenCalled()
  })

  it('names the year in a proposal, which still holds when another booking has opened it since', async () => {
    const books = unopened('2027-01-04')
    const proposal = await runWithActor(PERSON, () => previewCreditSetoff(books.ctx, setOff400))
    expect(proposal).toMatchObject({ ok: true, preview: { setoff_date: '2027-01-04', opens_fiscal_year: OPENED } })
    expect(opened(books.db.years())).toEqual([])
    if (!proposal.ok) throw new Error('refused')

    books.db.tables.fiscal_periods.push({ id: 'fy-2027', company_id: 'co-1', period_start: OPENED.start, period_end: OPENED.end, is_closed: false, locked_at: null })
    const approved = { ...setOff400, setoffDate: '2027-01-04', expectedFingerprint: proposal.preview.fingerprint as string }
    expect(await runWithActor(PERSON, () => bookCreditSetoff(books.ctx, approved))).toMatchObject({ ok: true })
    expect(mocks.draft.mock.calls[0]![0].input).toMatchObject({ fiscal_period_id: 'fy-2027' })
  })

  it('takes an invoice from before the SIE import: no registration link, in a company that books at registration', async () => {
    enqueueMany([{ data: [credit(), row({ registration_journal_entry_id: null })] }, accrual, noCarry, supplier])
    const outcome = await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] })
    expect(outcome.ok).toBe(true)
    expect(mocks.draft.mock.calls[0]![0].input.entry_date).toBe('2026-06-01')
  })

  it.each([
    ['kontantmetoden', { accounting_method: 'cash', defer_invoice_booking: false }],
    ['a company that books in a separate step', { accounting_method: 'accrual', defer_invoice_booking: true }],
  ])('refuses an invoice not booked under %s, and posts nothing', async (_name, settings) => {
    enqueueMany([{ data: [credit(), row({ registration_journal_entry_id: null })] }, { data: settings }, noCarry])
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SETOFF_INVOICE_NOT_BOOKED' })
    expect(mocks.draft).not.toHaveBeenCalled()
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
    expect(mocks.draft).not.toHaveBeenCalled()
  })

  it('refuses an invoice with a payment on its way', async () => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry])
    mocks.inFlight.mockResolvedValue(new Set(['inv-1']))
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SETOFF_PAYMENT_IN_FLIGHT' })
    expect(mocks.draft).not.toHaveBeenCalled()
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
    expect(mocks.draft).not.toHaveBeenCalled()
  })

  it.each([
    ['the lines are refused, before a draft is written', () => mocks.postable.mockRejectedValueOnce(RULE)],
    ['the draft is refused', () => mocks.draft.mockRejectedValueOnce(new BookkeepingDatabaseError('create_draft_entry', 'no'))],
    ['the commit is refused', () => mocks.commit.mockRejectedValueOnce(new Error('no'))],
  ])('nothing follows when %s', async (name, refuse) => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry, supplier])
    refuse()
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'SETOFF_BOOKING_FAILED' })
    expect(mocks.draft).toHaveBeenCalledTimes(name.startsWith('the lines') ? 0 : 1)
    expect(mocks.after).not.toHaveBeenCalled()
  })

  it('leaves a proposal waiting when a read failed before the draft was written', async () => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry, supplier])
    mocks.draft.mockRejectedValueOnce(new BookkeepingDatabaseError('load_fiscal_period', 'statement timeout', '57014'))
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(mocks.commit).not.toHaveBeenCalled()
  })

  it('says of an old remainder that ends in half an öre what the database leaves of it', async () => {
    enqueueMany([{ data: [credit({ remaining_amount: -100.005 }), row({ remaining_amount: 200.005 })] }, accrual, noCarry, supplier, { data: [] }])
    await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 50 }] })
    const { args } = mocks.commit.mock.calls[0]![0] as { args: [unknown, unknown] }
    expect(args[1]).toEqual([
      { supplierInvoiceId: 'cre-1', amount: 50, remainingAfter: -50.01 },
      { supplierInvoiceId: 'inv-1', amount: 50, remainingAfter: 150.01 },
    ])
  })

  it('names the invoice that could no longer be settled: nothing was booked', async () => {
    enqueueMany([{ data: [credit(), row(), row({ id: 'inv-2' })] }, accrual, noCarry, supplier])
    mocks.commit.mockResolvedValueOnce({ outcome: 'refused', code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID', supplierInvoiceId: 'inv-2' })
    expect(
      await bookCreditSetoff(ctx, {
        creditId: 'cre-1',
        allocations: [
          { supplierInvoiceId: 'inv-1', amount: 300 },
          { supplierInvoiceId: 'inv-2', amount: 200 },
        ],
      }),
    ).toEqual({
      ok: false,
      code: 'SI_SETOFF_INVOICE_CHANGED',
      details: { supplier_invoice_id: 'inv-2', reason: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID' },
    })
    expect(mocks.after).not.toHaveBeenCalled()
  })

  it('answers a booked set-off as booked when the invoices cannot be read back', async () => {
    enqueueMany([{ data: [credit(), row()] }, accrual, noCarry, supplier, { data: null, error: { message: 'timeout' } }])
    expect(
      await bookCreditSetoff(ctx, { creditId: 'cre-1', allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }] }),
    ).toMatchObject({
      ok: true,
      data: {
        voucher_number: 12,
        credit: { status: 'paid', remaining_amount: 0 },
        invoices: [{ supplier_invoice_id: 'inv-1', status: 'partially_paid', remaining_amount: 750 }],
      },
    })
    expect(mocks.after).toHaveBeenCalledTimes(2)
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
    expect(mocks.draft).not.toHaveBeenCalled()
  })
})

describe('canRegisterOwnCredit', () => {
  const reading = (currency: string | null) => ({ invoice: { currency } })

  it.each([
    ['a company that books at registration', { accounting_method: 'accrual', defer_invoice_booking: false }, true],
    ['a company that books in a separate step', { accounting_method: 'accrual', defer_invoice_booking: true }, true],
    ['kontantmetoden', { accounting_method: 'cash', defer_invoice_booking: false }, false],
  ])('%s', async (_name, settings, expected) => {
    enqueueMany([{ data: settings }])
    expect(await canRegisterOwnCredit(supabase as never, 'co-1', reading('SEK'))).toBe(expected)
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
