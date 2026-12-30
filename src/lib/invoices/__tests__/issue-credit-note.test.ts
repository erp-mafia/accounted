import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events'
import { createQueuedMockSupabase, makeInvoice } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import type { CreditNote } from '@/types'

const mockCreateCreditNoteJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createCreditNoteJournalEntry: (...args: unknown[]) =>
    mockCreateCreditNoteJournalEntry(...args),
}))

const mockCancelSchedulesForSource = vi.fn()
vi.mock('@/lib/bookkeeping/accruals/service', () => ({
  cancelSchedulesForSource: (...args: unknown[]) =>
    mockCancelSchedulesForSource(...args),
}))

const mockCheckPeriodLock = vi.fn()
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: (...args: unknown[]) => mockCheckPeriodLock(...args),
}))

const mockBookInvoice = vi.fn()
vi.mock('@/lib/invoices/book-service', () => ({
  bookInvoice: (...args: unknown[]) => mockBookInvoice(...args),
}))

const mockGetDeductionShareBooked = vi.fn()
vi.mock('@/lib/invoices/rot-rut-payout-recognition', () => ({
  getDeductionShareBookedByPayout: (...args: unknown[]) => mockGetDeductionShareBooked(...args),
}))

import {
  creditIssueFailureCode,
  creditNoteNeedsJournalEntry,
  issueCreditNote,
  creditDraftRefusal,
} from '@/lib/invoices/issue-credit-note'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const log: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
}

/** What the issue answers for a credit note dated 2027-01-07 where no fiscal year covers it. */
const NO_YEAR_SV =
  'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår och försök igen. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.'
const NO_YEAR_EN =
  'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years and try again. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.'

function makeCreditNote(overrides: Partial<CreditNote> = {}) {
  return {
    ...makeInvoice({
      id: 'credit-1',
      invoice_number: 'KR-F-100',
      invoice_date: '2026-07-14',
      status: 'draft',
      credited_invoice_id: 'invoice-1',
      subtotal: -1000,
      vat_amount: -250,
      total: -1250,
      ...overrides,
    }),
    customer: { name: 'Testkund' },
  } as CreditNote & { customer: { name: string } }
}

describe('creditDraftRefusal', () => {
  const original = { id: 'invoice-1', invoice_number: 'F-100', total: 1250, status: 'partially_paid', paid_amount: 400 }
  const full = { status: 'draft', total: -1250 }
  const partOf = { status: 'draft', total: -500 }

  it.each(['accrual', 'cash'] as const)('refuses a draft that credits a part-paid invoice in full (%s)', (method) => {
    expect(creditDraftRefusal(original, full, method)).toMatchObject({
      code: 'INVOICE_CREDIT_NOT_SENT',
      details: { current_status: 'partially_paid' },
      messageSv: expect.stringContaining('delbetald'),
      messageEn: expect.stringContaining('paid in part'),
    })
  })

  it('refuses a credit of some rows when only the payments have booked the sale (kontantmetoden)', () => {
    expect(creditDraftRefusal(original, partOf, 'cash')).toMatchObject({ code: 'INVOICE_CREDIT_NOT_SENT' })
  })

  it('lets a credit of some rows through when the whole sale is booked', () => {
    expect(creditDraftRefusal(original, partOf, 'accrual')).toBeNull()
    expect(creditDraftRefusal({ ...original, journal_entry_id: 'je-sale' }, partOf, 'cash')).toBeNull()
  })

  it('refuses a credit of some rows once the payment is reversed and nothing is booked (kontantmetoden)', () => {
    const unpaid = { ...original, status: 'sent', paid_amount: 0, journal_entry_id: null, paid_at: null }
    for (const status of ['sent', 'overdue']) {
      expect(creditDraftRefusal({ ...unpaid, status }, partOf, 'cash')).toMatchObject({
        code: 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED',
        details: { reason: 'cash_method_unpaid' },
      })
    }
    // The whole invoice can be credited then, and so can some rows of a sale that is booked.
    expect(creditDraftRefusal(unpaid, full, 'cash')).toBeNull()
    expect(creditDraftRefusal(unpaid, partOf, 'accrual')).toBeNull()
    expect(creditDraftRefusal({ ...unpaid, journal_entry_id: 'je-sale' }, partOf, 'cash')).toBeNull()
    expect(creditDraftRefusal({ ...unpaid, status: 'paid', paid_amount: 1250 }, partOf, 'cash')).toBeNull()
  })

  it('refuses any draft against an invoice written off as a customer loss: the loss has taken the claim and its VAT off the books', () => {
    const writtenOff = { ...original, status: 'written_off', paid_amount: 0, journal_entry_id: 'je-sale' }
    // Kontantmetoden: the decision on a never-booked invoice has no verifikat.
    const neverBooked = { ...writtenOff, journal_entry_id: null }
    for (const draft of [full, partOf]) {
      for (const [invoice, method] of [[writtenOff, 'accrual'], [writtenOff, 'cash'], [neverBooked, 'cash']] as const) {
        expect(creditDraftRefusal(invoice, draft, method)).toMatchObject({
          code: 'INVOICE_CREDIT_NOT_SENT',
          details: { current_status: 'written_off' },
          messageSv: expect.stringContaining('kundförlust'),
          messageEn: expect.stringContaining('customer loss'),
        })
      }
    }
    expect(creditDraftRefusal(writtenOff, { ...full, status: 'sent' }, 'accrual')).toBeNull()
  })

  it('asks nothing of a credit note that is issued already, or of an invoice in another state', () => {
    expect(creditDraftRefusal(original, { ...full, status: 'sent' }, 'cash')).toBeNull()
    for (const status of ['sent', 'overdue', 'paid', 'credited']) {
      expect(creditDraftRefusal({ ...original, status }, full, 'cash')).toBeNull()
    }
  })
})

describe('issueCreditNote', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockCancelSchedulesForSource.mockResolvedValue({
      cancelledSchedules: 1,
      reversedEntries: 0,
      failedReversals: 0,
    })
  })

  it('books an accrual credit note, links it, cancels accruals, and marks the original', async () => {
    enqueue({ data: null, error: null })
    enqueue({ data: { voucher_series: 'A', voucher_number: 42 }, error: null })
    mockCreateCreditNoteJournalEntry.mockResolvedValue({ id: 'journal-1' })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })
    const emitSpy = vi.spyOn(eventBus, 'emit')

    const result = await issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote(),
      originalInvoice: {
        id: 'invoice-1',
        invoice_number: 'F-100',
        status: 'sent',
        journal_entry_id: 'original-journal-1',
      },
      entityType: 'enskild_firma',
      accountingMethod: 'accrual',
      deferInvoiceBooking: false,
      log,
    })

    expect(result).toEqual({
      complete: true,
      journalEntryId: 'journal-1',
      journalEntryRequired: true,
      repairRequired: false,
      failures: [],
    })
    expect(mockCreateCreditNoteJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'credit-1', status: 'sent' }),
      'enskild_firma',
      'Testkund',
      'A-42',
      expect.any(Function), // what the door saw, read by the posting port only while POSTING_EVENTS is on
      { deductionBookedSek: null },
    )
    expect(mockCancelSchedulesForSource).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      { invoiceId: 'invoice-1' },
      { reversalDate: '2026-07-14' },
    )
    expect(emitSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'credit_note.created' }),
    )
  })

  it('marks and emits a cash-method credit note without creating a journal entry', async () => {
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    const result = await issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote(),
      originalInvoice: { id: 'invoice-1', invoice_number: 'F-100', status: 'sent' },
      entityType: 'enskild_firma',
      accountingMethod: 'cash',
      deferInvoiceBooking: false,
      log,
    })

    expect(result).toEqual({
      complete: true,
      journalEntryId: null,
      journalEntryRequired: false,
      repairRequired: false,
      failures: [],
    })
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
    expect(mockCancelSchedulesForSource).not.toHaveBeenCalled()
  })

  // crm#1886: the original kept the amount it asked for before the credit, so
  // a reader of remaining_amount alone was told the customer still owed it.
  it('leaves nothing to pay on the credited original, in the write that moves it to credited', async () => {
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    await issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote(),
      originalInvoice: { id: 'invoice-1', invoice_number: 'F-100', status: 'sent' },
      entityType: 'enskild_firma',
      accountingMethod: 'cash',
      deferInvoiceBooking: false,
      log,
    })

    // One write on the original, compare-and-set on the statuses a credit may leave.
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'credited', remaining_amount: 0 }]])
    expect(findCalls('invoices', 'in')).toEqual([['status', ['sent', 'paid', 'overdue']]])
  })

  it('does not touch the original, its remaining amount included, when the credit could not be booked', async () => {
    enqueue({ data: null, error: null })
    mockCreateCreditNoteJournalEntry.mockRejectedValue(new Error('Perioden är låst'))

    const result = await issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote(),
      originalInvoice: { id: 'invoice-1', invoice_number: 'F-100', status: 'sent' },
      entityType: 'enskild_firma',
      accountingMethod: 'accrual',
      deferInvoiceBooking: false,
      log,
    })

    expect(result.complete).toBe(false)
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  it('does not cancel accrual schedules when the credit journal entry fails', async () => {
    enqueue({ data: null, error: null })
    mockCreateCreditNoteJournalEntry.mockRejectedValue(new Error('Perioden är låst'))

    const result = await issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote(),
      originalInvoice: { id: 'invoice-1', invoice_number: 'F-100', status: 'sent' },
      entityType: 'enskild_firma',
      accountingMethod: 'accrual',
      deferInvoiceBooking: false,
      log,
    })

    expect(result.journalEntryId).toBeNull()
    expect(result.complete).toBe(false)
    expect(result.failures).toEqual([
      { step: 'journal_entry', reason: 'Perioden är låst' },
    ])
    expect(mockCancelSchedulesForSource).not.toHaveBeenCalled()
  })

  it('books a paid cash-method original before marking it credited', async () => {
    enqueue({ data: null, error: null })
    mockCreateCreditNoteJournalEntry.mockResolvedValue({ id: 'journal-cash' })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    const result = await issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote(),
      originalInvoice: {
        id: 'invoice-1',
        invoice_number: 'F-100',
        status: 'paid',
        paid_at: '2026-07-01T00:00:00Z',
      },
      entityType: 'enskild_firma',
      accountingMethod: 'cash',
      deferInvoiceBooking: false,
      log,
    })

    expect(result.complete).toBe(true)
    expect(result.journalEntryId).toBe('journal-cash')
    expect(mockCreateCreditNoteJournalEntry).toHaveBeenCalledOnce()
    // Under kontantmetoden too: what was booked before a switch of method
    // keeps its periodisering, and the credit ends it.
    expect(mockCancelSchedulesForSource).toHaveBeenCalledWith(
      supabase, 'company-1', 'user-1', { invoiceId: 'invoice-1' }, { reversalDate: makeCreditNote().invoice_date },
    )
  })

  it('detects when cash-method credit notes need a reversal voucher', () => {
    const original = { id: 'invoice-1', invoice_number: 'F-100', status: 'sent' }
    expect(creditNoteNeedsJournalEntry('cash', original)).toBe(false)
    expect(creditNoteNeedsJournalEntry('cash', { ...original, status: 'paid' })).toBe(true)
    expect(creditNoteNeedsJournalEntry('cash', { ...original, paid_amount: 100 })).toBe(true)
    expect(creditNoteNeedsJournalEntry('accrual', original)).toBe(true)
  })

  it('reuses the posted voucher that wins a concurrent create race', async () => {
    enqueue({ data: null, error: null })
    mockCreateCreditNoteJournalEntry.mockRejectedValue(new Error('duplicate source'))
    enqueue({ data: { id: 'journal-winner' }, error: null })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    const result = await issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote(),
      originalInvoice: { id: 'invoice-1', invoice_number: 'F-100', status: 'sent' },
      entityType: 'enskild_firma',
      accountingMethod: 'accrual',
      deferInvoiceBooking: false,
      log,
    })

    expect(result.complete).toBe(true)
    expect(result.journalEntryId).toBe('journal-winner')
    expect(result.failures).toEqual([])
  })
})

// A kreditfaktura dated a day no open fiscal year covers: the verifikat
// builder answers null. That is the person's to fix (create the year), not a
// failure of the server, so the issue answers the date as every issue door
// does. A credit note keeps the day it was made, so the year is the way on.
describe('issueCreditNote: a credit note dated where no open fiscal year exists', () => {
  function issueDated(invoiceDate: string) {
    enqueue({ data: null, error: null }) // no credit verifikat yet
    enqueue({ data: { voucher_series: 'A', voucher_number: 42 }, error: null }) // the original's verifikat
    return issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote({ invoice_date: invoiceDate }),
      originalInvoice: {
        id: 'invoice-1',
        invoice_number: 'F-100',
        status: 'sent',
        journal_entry_id: 'original-journal-1',
      },
      entityType: 'aktiebolag',
      accountingMethod: 'accrual',
      deferInvoiceBooking: false,
      log,
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockCreateCreditNoteJournalEntry.mockResolvedValue(null)
  })

  it('refuses with INVOICE_BOOK_NO_FISCAL_PERIOD, naming the date and the year to create', async () => {
    mockCheckPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })

    const result = await issueDated('2027-01-07')

    expect(result).toEqual({
      complete: false,
      journalEntryId: null,
      journalEntryRequired: true,
      repairRequired: false,
      failures: [
        {
          step: 'journal_entry',
          code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
          details: { invoiceDate: '2027-01-07' },
          reason: NO_YEAR_SV,
          messageSv: NO_YEAR_SV,
          messageEn: NO_YEAR_EN,
        },
      ],
    })
    expect(mockCheckPeriodLock).toHaveBeenCalledWith(expect.anything(), 'company-1', '2027-01-07')
    expect(creditIssueFailureCode(result, { draftRestored: true })).toEqual({
      code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv: NO_YEAR_SV,
      messageEn: NO_YEAR_EN,
    })
    // The original is not touched.
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  // The sentence is the person's to act on only on a draft: a credit note
  // the door did not put back keeps the server's failure, as an invoice does.
  it('keeps the server failure when the credit note was not put back to draft', async () => {
    mockCheckPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })

    const result = await issueDated('2027-01-07')

    expect(creditIssueFailureCode(result, { draftRestored: false })).toEqual({
      code: 'INVOICE_CREDIT_ISSUE_INCOMPLETE',
      details: { failure_steps: ['journal_entry'] },
    })
    expect(creditIssueFailureCode(result)).toEqual(creditIssueFailureCode(result, { draftRestored: false }))
  })

  it('refuses a date in a closed year with PERIOD_LOCKED, as the Bokför step does', async () => {
    mockCheckPeriodLock.mockResolvedValue({ locked: true, reason: 'period_is_closed', fiscal_period_id: 'fp-2025' })

    const result = await issueDated('2025-12-30')

    const details = { reason: 'period_is_closed', fiscal_period_id: 'fp-2025', invoice_date: '2025-12-30' }
    expect(result.failures).toEqual([
      { step: 'journal_entry', code: 'PERIOD_LOCKED', details, reason: 'Bokföringen är låst för perioden.' },
    ])
    expect(creditIssueFailureCode(result, { draftRestored: true })).toEqual({ code: 'PERIOD_LOCKED', details })
  })

  it.each([
    [{ locked: true, reason: 'lookup_failed' }],
    [{ locked: false, fiscal_period_id: 'fp-2027' }],
  ])('keeps the server failure when the periods cannot be read, or the date has an open year by now (%o)', async (verdict) => {
    mockCheckPeriodLock.mockResolvedValue(verdict)

    const result = await issueDated('2027-01-07')

    expect(result.failures).toEqual([
      { step: 'journal_entry', reason: 'Ingen öppen bokföringsperiod hittades för kreditfakturans datum.' },
    ])
    expect(creditIssueFailureCode(result, { draftRestored: true })).toEqual({
      code: 'INVOICE_CREDIT_ISSUE_INCOMPLETE',
      details: { failure_steps: ['journal_entry'] },
    })
  })
})

// accounted#45: under faktureringsmetoden with defer_invoice_booking a sent
// invoice can still lack its verifikat. Its credit must not reverse a sale
// the books never recorded: the original is booked first (the Bokför step),
// then the credit posts.
describe('issueCreditNote: a deferred original that was never booked', () => {
  const unbookedOriginal = {
    id: 'invoice-1',
    invoice_number: 'F-100',
    status: 'sent',
    journal_entry_id: null,
    paid_at: null,
    paid_amount: 0,
  }

  function issueDeferred(overrides: Partial<Parameters<typeof issueCreditNote>[0]> = {}) {
    return issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: makeCreditNote(),
      originalInvoice: unbookedOriginal,
      entityType: 'aktiebolag',
      accountingMethod: 'accrual',
      deferInvoiceBooking: true,
      log,
      ...overrides,
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockCancelSchedulesForSource.mockResolvedValue({ cancelledSchedules: 0, reversedEntries: 0, failedReversals: 0 })
    mockCheckPeriodLock.mockResolvedValue({ locked: false, fiscal_period_id: 'fp-1' })
    mockBookInvoice.mockResolvedValue({
      ok: true,
      data: { invoice: { id: 'invoice-1' }, journal_entry_id: 'original-journal-1' },
      warnings: [],
    })
    mockCreateCreditNoteJournalEntry.mockResolvedValue({ id: 'credit-journal-1' })
  })

  it('books the original first through the Bokför step, then the credit that refers to it', async () => {
    enqueue({ data: null, error: null }) // no credit verifikat yet
    enqueue({ data: { voucher_series: 'A', voucher_number: 7 }, error: null }) // the new original verifikat
    enqueue({ data: [{ id: 'credit-1' }], error: null }) // credit link
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // original flipped to credited

    const result = await issueDeferred()

    expect(result).toEqual({
      complete: true,
      journalEntryId: 'credit-journal-1',
      journalEntryRequired: true,
      repairRequired: false,
      failures: [],
      originalJournalEntryId: 'original-journal-1',
    })
    expect(mockBookInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      'invoice-1',
    )
    // The credit is checked on its own date before the original is booked.
    expect(mockCheckPeriodLock).toHaveBeenCalledWith(expect.anything(), 'company-1', '2026-07-14')
    // Order: the original's verifikat, then the credit's, which names it.
    expect(mockBookInvoice.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateCreditNoteJournalEntry.mock.invocationCallOrder[0],
    )
    expect(mockCreateCreditNoteJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'credit-1', status: 'sent' }),
      'aktiebolag',
      'Testkund',
      'A-7',
      expect.any(Function), // what the door saw, read by the posting port only while POSTING_EVENTS is on
      { deductionBookedSek: null },
    )
  })

  it('refuses the credit when the original is in a locked period: nothing posts, the original stays as it was', async () => {
    enqueue({ data: null, error: null })
    mockBookInvoice.mockResolvedValue({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: 'period_is_closed', fiscal_period_id: 'fp-old', invoice_date: '2026-03-16' },
    })

    const result = await issueDeferred()

    expect(result.complete).toBe(false)
    expect(result.journalEntryId).toBeNull()
    expect(result.repairRequired).toBe(false)
    expect(result).not.toHaveProperty('originalJournalEntryId')
    expect(result.failures).toEqual([
      expect.objectContaining({
        step: 'original_booking',
        code: 'INVOICE_CREDIT_ORIGINAL_PERIOD_LOCKED',
        details: expect.objectContaining({ original_invoice_id: 'invoice-1', reason: 'period_is_closed', invoice_date: '2026-03-16' }),
      }),
    ])
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
    expect(mockCancelSchedulesForSource).not.toHaveBeenCalled()
    expect(creditIssueFailureCode(result)).toEqual({
      code: 'INVOICE_CREDIT_ORIGINAL_PERIOD_LOCKED',
      details: expect.objectContaining({ failure_steps: ['original_booking'] }),
    })
  })

  it('refuses with the Bokför step\'s own code when the original cannot be booked for another reason', async () => {
    enqueue({ data: null, error: null })
    mockBookInvoice.mockResolvedValue({ ok: false, code: 'INVOICE_BOOK_NO_FISCAL_PERIOD', details: { invoiceDate: '2026-07-01' } })

    const result = await issueDeferred()

    expect(result.failures).toEqual([
      expect.objectContaining({
        step: 'original_booking',
        code: 'INVOICE_CREDIT_ORIGINAL_BOOK_FAILED',
        details: expect.objectContaining({ original_booking_code: 'INVOICE_BOOK_NO_FISCAL_PERIOD' }),
      }),
    ])
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
  })

  it('does not book the original when the credit\'s own date cannot take its verifikat', async () => {
    enqueue({ data: null, error: null })
    mockCheckPeriodLock.mockResolvedValue({ locked: true, reason: 'period_locked_at_set', fiscal_period_id: 'fp-1' })

    const result = await issueDeferred()

    expect(result.complete).toBe(false)
    expect(result.failures).toEqual([expect.objectContaining({ step: 'journal_entry' })])
    expect(mockBookInvoice).not.toHaveBeenCalled()
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
    // The lock on the credit's own date is named, as the Bokför step names it.
    expect(creditIssueFailureCode(result, { draftRestored: true })).toEqual({
      code: 'PERIOD_LOCKED',
      details: { reason: 'period_locked_at_set', fiscal_period_id: 'fp-1', invoice_date: '2026-07-14' },
    })
  })

  it('names the date when no fiscal year covers the credit\'s own date, and books nothing', async () => {
    enqueue({ data: null, error: null })
    mockCheckPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })

    const result = await issueDeferred({ creditNote: makeCreditNote({ invoice_date: '2027-01-07' }) })

    expect(result.complete).toBe(false)
    expect(mockBookInvoice).not.toHaveBeenCalled()
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
    expect(creditIssueFailureCode(result, { draftRestored: true })).toEqual({
      code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv: NO_YEAR_SV,
      messageEn: NO_YEAR_EN,
    })
  })

  it('keeps the server failure when the periods of the credit\'s date cannot be read', async () => {
    enqueue({ data: null, error: null })
    mockCheckPeriodLock.mockResolvedValue({ locked: true, reason: 'lookup_failed' })

    const result = await issueDeferred()

    expect(mockBookInvoice).not.toHaveBeenCalled()
    expect(result.failures).toEqual([expect.objectContaining({ step: 'journal_entry' })])
    expect(creditIssueFailureCode(result, { draftRestored: true }).code).toBe('INVOICE_CREDIT_ISSUE_INCOMPLETE')
  })

  it('keeps the booked original and says so when the credit itself then fails', async () => {
    enqueue({ data: null, error: null })
    enqueue({ data: { voucher_series: 'A', voucher_number: 7 }, error: null })
    mockCreateCreditNoteJournalEntry.mockRejectedValue(new Error('Perioden är låst'))
    enqueue({ data: null, error: null }) // recovery lookup finds no credit verifikat

    const result = await issueDeferred()

    expect(result.complete).toBe(false)
    expect(result.journalEntryId).toBeNull()
    expect(result.originalJournalEntryId).toBe('original-journal-1')
    expect(result.failures).toEqual([
      { step: 'journal_entry', reason: 'Perioden är låst Originalfakturan har bokförts. Försök kreditera igen.' },
    ])
  })

  it('reverses the verifikat a concurrent Bokför posted instead of failing', async () => {
    enqueue({ data: null, error: null })
    mockBookInvoice.mockResolvedValue({ ok: false, code: 'INVOICE_BOOK_ALREADY_BOOKED' })
    enqueue({ data: { journal_entry_id: 'concurrent-journal-1' }, error: null })
    enqueue({ data: { voucher_series: 'A', voucher_number: 9 }, error: null })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    const result = await issueDeferred()

    expect(result.complete).toBe(true)
    expect(result.originalJournalEntryId).toBe('concurrent-journal-1')
    expect(mockCreateCreditNoteJournalEntry.mock.calls[0][6]).toBe('A-9')
  })

  it('refuses, posting no reversal, when the verifikat a concurrent Bokför posted cannot be read', async () => {
    enqueue({ data: null, error: null })
    mockBookInvoice.mockResolvedValue({ ok: false, code: 'INVOICE_BOOK_ALREADY_BOOKED' })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const result = await issueDeferred()

    expect(result.complete).toBe(false)
    expect(result.failures).toEqual([
      expect.objectContaining({ step: 'original_booking', code: 'INVOICE_CREDIT_ORIGINAL_BOOK_FAILED' }),
    ])
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
  })

  it('repairs an issued credit without booking anything again', async () => {
    enqueue({ data: { id: 'credit-journal-1' }, error: null }) // the credit verifikat exists
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    const result = await issueDeferred()

    expect(result.complete).toBe(true)
    expect(mockBookInvoice).not.toHaveBeenCalled()
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
  })

  it('leaves a booked original on the plain reversal path', async () => {
    enqueue({ data: null, error: null })
    enqueue({ data: { voucher_series: 'A', voucher_number: 42 }, error: null })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    const result = await issueDeferred({
      originalInvoice: { ...unbookedOriginal, journal_entry_id: 'original-journal-42' },
    })

    expect(result.complete).toBe(true)
    expect(result).not.toHaveProperty('originalJournalEntryId')
    expect(mockBookInvoice).not.toHaveBeenCalled()
    expect(mockCreateCreditNoteJournalEntry.mock.calls[0][6]).toBe('A-42')
  })

  it('books nothing first for a company that books at issue: an unlinked original there is in the ledger already', async () => {
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    const result = await issueDeferred({ deferInvoiceBooking: false })

    expect(result.complete).toBe(true)
    expect(mockBookInvoice).not.toHaveBeenCalled()
    expect(mockCreateCreditNoteJournalEntry).toHaveBeenCalledOnce()
  })

  it('keeps kontantmetoden as it was: an unpaid original is credited without any verifikat', async () => {
    enqueue({ data: [{ id: 'invoice-1' }], error: null })

    const result = await issueDeferred({ accountingMethod: 'cash' })

    expect(result).toEqual({
      complete: true,
      journalEntryId: null,
      journalEntryRequired: false,
      repairRequired: false,
      failures: [],
    })
    expect(mockBookInvoice).not.toHaveBeenCalled()
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
  })
})

// Kontantmetodens two steps (ML 2023:200 7 kap. 16 §): an original whose
// payment booked only the customer's share is credited for that share and
// what its payout booked of Skatteverket's, nothing more.
describe('issueCreditNote: a kontantmetod ROT/RUT original', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockCancelSchedulesForSource.mockResolvedValue({ cancelledSchedules: 0, reversedEntries: 0, failedReversals: 0 })
  })

  const rotCreditNote = () =>
    makeCreditNote({
      items: [{
        id: 'item-1', invoice_id: 'credit-1', sort_order: 0, description: 'Arbete', quantity: -1, unit: 'st',
        unit_price: 10000, line_total: -10000, vat_rate: 25, vat_amount: -2500,
        deduction_type: 'rot', deduction_amount: 3750, created_at: '2026-07-01T00:00:00Z',
      }],
    } as never)

  async function issue(accountingMethod: 'cash' | 'accrual') {
    enqueue({ data: null, error: null }) // existing credit verifikat lookup
    mockCreateCreditNoteJournalEntry.mockResolvedValue({ id: 'journal-1' })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })
    return issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: rotCreditNote(),
      originalInvoice: { id: 'invoice-1', invoice_number: 'F-100', status: 'paid', journal_entry_id: null, paid_amount: 8750 },
      entityType: 'enskild_firma',
      accountingMethod,
      deferInvoiceBooking: false,
      log,
    })
  }

  it('credits the customer share alone while Skatteverket\'s share is unbooked', async () => {
    mockGetDeductionShareBooked.mockResolvedValue({ ok: true, bookedSek: 0 })
    const result = await issue('cash')
    expect(result.complete).toBe(true)
    expect(mockGetDeductionShareBooked).toHaveBeenCalledWith(
      supabase,
      'company-1',
      { id: 'invoice-1', journal_entry_id: null },
      '2026-07-14',
    )
    expect(mockCreateCreditNoteJournalEntry.mock.calls[0][8]).toEqual({ deductionBookedSek: 0 })
  })

  it('credits what a partial payout booked of the share (issue #93), and all of it once paid in full', async () => {
    mockGetDeductionShareBooked.mockResolvedValue({ ok: true, bookedSek: 3000 })
    await issue('cash')
    expect(mockCreateCreditNoteJournalEntry.mock.calls[0][8]).toEqual({ deductionBookedSek: 3000 })

    vi.clearAllMocks()
    reset()
    mockGetDeductionShareBooked.mockResolvedValue({ ok: true, bookedSek: null })
    await issue('cash')
    expect(mockCreateCreditNoteJournalEntry.mock.calls[0][8]).toEqual({ deductionBookedSek: null })
  })

  it('refuses before posting when a partial beslut over several invoices names no per-invoice amounts', async () => {
    mockGetDeductionShareBooked.mockResolvedValue({
      ok: false,
      code: 'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN',
      details: { request_id: 'req-1', reason: 'per_invoice_amounts_unknown' },
    })
    enqueue({ data: null, error: null }) // existing credit verifikat lookup
    const result = await issueCreditNote({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      creditNote: rotCreditNote(),
      originalInvoice: { id: 'invoice-1', invoice_number: 'F-100', status: 'paid', journal_entry_id: null, paid_amount: 8750 },
      entityType: 'enskild_firma',
      accountingMethod: 'cash',
      deferInvoiceBooking: false,
      log,
    })
    expect(result.complete).toBe(false)
    expect(result.journalEntryId).toBeNull()
    expect(result.failures).toEqual([
      expect.objectContaining({ step: 'journal_entry', code: 'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN' }),
    ])
    expect(mockCreateCreditNoteJournalEntry).not.toHaveBeenCalled()
  })

  it('faktureringsmetoden never asks', async () => {
    await issue('accrual')
    expect(mockGetDeductionShareBooked).not.toHaveBeenCalled()
    expect(mockCreateCreditNoteJournalEntry.mock.calls[0][8]).toEqual({ deductionBookedSek: null })
  })
})
