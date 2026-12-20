import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, makeInvoice } from '@/tests/helpers'
import { FiscalPeriodNotFoundError } from '@/lib/bookkeeping/errors'
import type { Logger } from '@/lib/logger'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

const mockCreateInvoiceJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoiceJournalEntry: (...args: unknown[]) =>
    mockCreateInvoiceJournalEntry(...args),
}))

const mockCreateSchedules = vi.fn()
vi.mock('@/lib/bookkeeping/accruals/from-invoices', async (importOriginal) => ({
  ACCRUAL_RELEASE_FAILED_WARNING: (await importOriginal<typeof import('@/lib/bookkeeping/accruals/from-invoices')>())
    .ACCRUAL_RELEASE_FAILED_WARNING,
  createSchedulesForCustomerInvoice: (...args: unknown[]) => mockCreateSchedules(...args),
}))

const mockCancelOrphan = vi.fn()
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  cancelOrphanedPaymentEntry: (...args: unknown[]) => mockCancelOrphan(...args),
}))

const mockLinkToJournalEntry = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({
  linkToJournalEntry: (...args: unknown[]) => mockLinkToJournalEntry(...args),
}))

import { bookInvoiceDeferred, INVOICE_BOOKABLE_STATUSES } from '../book-invoice-deferred'

const log: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => log,
}

function makeSentInvoice(overrides: Record<string, unknown> = {}) {
  return {
    ...makeInvoice({ id: 'inv-1', status: 'sent' }),
    journal_entry_id: null,
    credited_invoice_id: null,
    document_type: 'invoice' as const,
    customer: { name: 'Kunden AB' },
    items: [],
    ...overrides,
  }
}

/** A completed email delivery that archived the PDF it sent, as the summary readers list it. */
function sentDelivery(documentId: string, sentAt: string) {
  return { id: `delivery-${documentId}`, status: 'sent', document_attachment_id: documentId, sent_at: sentAt }
}

/** What the session's reader answers when there is no auth.uid(), as on the service role. */
const SESSION_REFUSAL = { code: '42501', message: 'not authorized to list invoice delivery summaries' }

function book(invoice = makeSentInvoice()) {
  return bookInvoiceDeferred({
    supabase: mockSupabase as never,
    companyId: 'company-1',
    userId: 'user-1',
    invoice: invoice as never,
    entityType: 'aktiebolag',
    log,
  })
}

describe('bookInvoiceDeferred', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockCreateSchedules.mockResolvedValue({ created: 0, failed: 0 })
    mockLinkToJournalEntry.mockResolvedValue({ id: 'document-1' })
  })

  it('exports the bookable statuses the routes guard on', () => {
    expect(INVOICE_BOOKABLE_STATUSES).toEqual(['sent', 'overdue'])
  })

  describe('a received självfaktura', () => {
    const selfBilled = () => makeSentInvoice({ is_self_billed: true, invoice_number: null, external_invoice_number: 'KUND-55012' })

    it('is linked to the verifikat its registration posted, and no second one is posted', async () => {
      enqueue({ data: { id: 'je-standing', status: 'posted' } }) // journal_entries by source_id
      enqueue({ data: { ...selfBilled(), journal_entry_id: 'je-standing' }, error: null }) // CAS link
      enqueue({ data: [], error: null }) // deliveries

      expect(await book(selfBilled())).toMatchObject({ ok: true, journalEntryId: 'je-standing' })
      expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    })

    it('is not booked when that cannot be read', async () => {
      enqueue({ error: { message: 'canceling statement due to statement timeout' } })
      enqueue({ error: { message: 'canceling statement due to statement timeout' } })
      expect(await book(selfBilled())).toEqual({ ok: false, kind: 'code', errorCode: 'INVOICE_BOOK_FAILED' })
      expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    })

    it('keeps the verifikat that stood when the link is lost to another request', async () => {
      enqueue({ data: { id: 'je-standing', status: 'posted' } })
      enqueue({ data: null, error: null }) // CAS link: no row
      expect(await book(selfBilled())).toMatchObject({ ok: false, errorCode: 'INVOICE_BOOK_CONFLICT' })
      expect(mockCancelOrphan).not.toHaveBeenCalled()
    })

    it.each([
      ['linked the verifikat posted here', { data: { journal_entry_id: 'je-1' } }, 0],
      ['linked one of its own', { data: { journal_entry_id: 'je-other' } }, 1],
      ['cannot be read for what it linked', { error: { message: 'statement timeout' } }, 0],
    ])('when another request took the link and %s', async (_what, invoiceRead, cancelled) => {
      enqueue({ data: null }) // nothing stands
      mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
      enqueue({ data: null, error: null }) // CAS link: no row
      enqueue(invoiceRead)
      expect(await book(selfBilled())).toMatchObject({ ok: false, errorCode: 'INVOICE_BOOK_CONFLICT' })
      expect(mockCancelOrphan).toHaveBeenCalledTimes(cancelled)
    })

    it('is booked under its own text when nothing stands, a reversed verifikat included', async () => {
      enqueue({ data: { id: 'je-old', status: 'reversed' } })
      mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
      enqueue({ data: { ...selfBilled(), journal_entry_id: 'je-1' }, error: null })
      enqueue({ data: [], error: null })
      expect(await book(selfBilled())).toMatchObject({ ok: true, journalEntryId: 'je-1' })
      expect(mockCreateInvoiceJournalEntry.mock.calls[0][6]).toMatchObject({ descriptionPrefix: 'Självfaktura', numberOverride: 'KUND-55012' })
    })
  })

  it('links the verifikat that stands for an invoice of our own, and posts no second one', async () => {
    enqueue({ data: { id: 'je-standing', status: 'posted' } })
    enqueue({ data: { ...makeSentInvoice(), journal_entry_id: 'je-standing' }, error: null }) // CAS link
    enqueue({ data: [], error: null }) // deliveries

    expect(await book()).toMatchObject({ ok: true, journalEntryId: 'je-standing' })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('books the revenue entry, claims the invoice and links the delivered PDF', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null }) // CAS link
    enqueue({ data: [sentDelivery('document-1', '2026-11-25T16:33:41+00:00')], error: null }) // the session's delivery history

    const result = await book(invoice)

    expect(result).toEqual({
      ok: true,
      invoice: expect.objectContaining({ journal_entry_id: 'je-1' }),
      journalEntryId: 'je-1',
      warnings: [],
    })
    expect(mockCreateInvoiceJournalEntry).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'inv-1' }),
      'aktiebolag',
      'Kunden AB',
      { posting: expect.any(Function) }, // what the door saw, read by the posting port only while POSTING_EVENTS is on
    )
    expect(mockLinkToJournalEntry).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'document-1',
      'je-1',
      { link_basis: 'system_derived', link_evidence: null },
    )
    expect(mockSupabase.rpc).toHaveBeenCalledWith('list_invoice_delivery_summaries', {
      p_company_id: 'company-1',
      p_invoice_id: 'inv-1',
    })
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('list_invoice_delivery_summaries_for_service', expect.anything())
    expect(mockCreateSchedules).toHaveBeenCalled()
  })

  // The MCP, v1 and grant doors book on the service role, where auth.uid() is
  // null: the session's reader refuses (42501) and the emailed PDF used to be
  // left off the verifikat with a PDF_LINK_FAILED warning.
  it('links the delivered PDF when the booking runs on the service role', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null }) // CAS link
    enqueue({ data: null, error: SESSION_REFUSAL }) // the session's reader: no auth.uid()
    enqueue({
      // Newest first, as the reader lists them: a later manual mark keeps no
      // file, so the emailed copy is the one the verifikat gets.
      data: [
        { id: 'delivery-3', status: 'marked_sent', document_attachment_id: null, sent_at: '2026-11-26T09:00:00+00:00' },
        sentDelivery('document-2', '2026-11-25T16:33:41+00:00'),
        { id: 'delivery-x', status: 'failed', document_attachment_id: null, sent_at: null },
        sentDelivery('document-1', '2026-11-20T08:00:00+00:00'),
      ],
      error: null,
    })

    const result = await book(invoice)

    expect(result).toEqual(expect.objectContaining({ ok: true, journalEntryId: 'je-1', warnings: [] }))
    expect(mockSupabase.rpc).toHaveBeenCalledWith('list_invoice_delivery_summaries_for_service', {
      p_company_id: 'company-1',
      p_user_id: 'user-1',
      p_invoice_id: 'inv-1',
    })
    expect(mockLinkToJournalEntry).toHaveBeenCalledTimes(1)
    expect(mockLinkToJournalEntry).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'document-2',
      'je-1',
      { link_basis: 'system_derived', link_evidence: null },
    )
  })

  it('books and warns when neither reader can read the delivery history', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null }) // CAS link
    enqueue({ data: null, error: SESSION_REFUSAL })
    // A session has no EXECUTE on the service sibling.
    const serviceRefusal = {
      code: '42501',
      message: 'permission denied for function list_invoice_delivery_summaries_for_service',
    }
    enqueue({ data: null, error: serviceRefusal })

    const result = await book(invoice)

    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        journalEntryId: 'je-1',
        warnings: [expect.objectContaining({ code: 'PDF_LINK_FAILED' })],
      }),
    )
    expect(mockLinkToJournalEntry).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith(
      'failed to find delivered invoice PDF for deferred booking',
      serviceRefusal,
      expect.objectContaining({ invoiceId: 'inv-1', sessionReadCode: '42501', sessionReadError: SESSION_REFUSAL.message }),
    )
  })

  it('does not ask the service reader when the session read fails for another reason', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null }) // CAS link
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    enqueue({ data: null, error: timeout })

    const result = await book(invoice)

    expect(result).toEqual(
      expect.objectContaining({ ok: true, warnings: [expect.objectContaining({ code: 'PDF_LINK_FAILED' })] }),
    )
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('list_invoice_delivery_summaries_for_service', expect.anything())
    expect(mockLinkToJournalEntry).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith(
      'failed to find delivered invoice PDF for deferred booking',
      timeout,
      { invoiceId: 'inv-1' },
    )
  })

  it('links nothing and warns nothing when no delivery kept a file', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null }) // CAS link
    enqueue({ data: null, error: SESSION_REFUSAL })
    enqueue({
      data: [{ id: 'delivery-1', status: 'marked_sent', document_attachment_id: null, sent_at: '2026-11-25T16:33:40+00:00' }],
      error: null,
    })

    const result = await book(invoice)

    expect(result).toEqual(expect.objectContaining({ ok: true, warnings: [] }))
    expect(mockLinkToJournalEntry).not.toHaveBeenCalled()
  })

  // "Mejla fakturan": a render emailed after the invoice was marked sent by
  // hand is a copy, never the issued file the verifikat takes.
  it('links no copy emailed after the invoice was marked sent by hand', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null }) // CAS link
    enqueue({
      data: [
        { ...sentDelivery('fresh-render', '2026-11-27T10:00:00+00:00'), created_at: '2026-11-27T09:59:58+00:00' },
        {
          id: 'delivery-mark',
          status: 'marked_sent',
          document_attachment_id: null,
          sent_at: '2026-11-26T09:00:00+00:00',
          created_at: '2026-11-26T09:00:00+00:00',
        },
      ],
      error: null,
    })

    const result = await book(invoice)

    expect(result).toEqual(expect.objectContaining({ ok: true, warnings: [] }))
    expect(mockLinkToJournalEntry).not.toHaveBeenCalled()
  })

  // The document import of a migration records the previous system's PDF,
  // the issued original, after a mark made here: the verifikat takes it.
  it('links the original imported from the previous system although the import ran after a manual mark', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null }) // CAS link
    enqueue({
      data: [
        {
          ...sentDelivery('imported-original', '2026-11-22T14:00:00+00:00'),
          channel: 'import',
          created_at: '2026-11-22T14:00:00+00:00',
        },
        {
          id: 'delivery-mark',
          channel: 'manual',
          status: 'marked_sent',
          document_attachment_id: null,
          sent_at: '2026-11-21T09:00:00+00:00',
          created_at: '2026-11-21T09:00:00+00:00',
        },
      ],
      error: null,
    })

    const result = await book(invoice)

    expect(result).toEqual(expect.objectContaining({ ok: true, warnings: [] }))
    expect(mockLinkToJournalEntry).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'imported-original',
      'je-1',
      { link_basis: 'system_derived', link_evidence: null },
    )
  })

  it('returns INVOICE_BOOK_NO_FISCAL_PERIOD when no period covers the date', async () => {
    enqueue({ data: null }) // nothing stands
    mockCreateInvoiceJournalEntry.mockResolvedValue(null)

    const result = await book()

    expect(result).toEqual({
      ok: false,
      kind: 'code',
      errorCode: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2024-06-15' },
    })
  })

  it('cancels the orphaned entry and reports a conflict when the CAS claim loses', async () => {
    enqueue({ data: null }) // nothing stands
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: null, error: { message: 'no rows' } }) // CAS link fails

    const result = await book()

    expect(result).toEqual({ ok: false, kind: 'code', errorCode: 'INVOICE_BOOK_CONFLICT' })
    expect(mockCancelOrphan).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      'je-1',
      expect.any(String),
    )
  })

  it('passes typed bookkeeping errors through as domain failures', async () => {
    enqueue({ data: null }) // nothing stands
    const domainError = new FiscalPeriodNotFoundError()
    mockCreateInvoiceJournalEntry.mockRejectedValue(domainError)

    const result = await book()

    expect(result).toEqual({ ok: false, kind: 'domain', error: domainError })
    expect(mockCancelOrphan).not.toHaveBeenCalled()
  })

  it('maps unknown engine failures to INVOICE_BOOK_FAILED', async () => {
    enqueue({ data: null }) // nothing stands
    mockCreateInvoiceJournalEntry.mockRejectedValue(new Error('network down'))

    const result = await book()

    expect(result).toEqual({ ok: false, kind: 'code', errorCode: 'INVOICE_BOOK_FAILED' })
  })

  it('reports accrual-schedule failures as warnings, not errors', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null })
    enqueue({ data: null, error: null }) // no delivered PDF found
    mockCreateSchedules.mockResolvedValue({ created: 0, failed: 1 })

    const result = await book(invoice)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.warnings).toEqual([
        expect.objectContaining({ code: 'ACCRUAL_SCHEDULE_FAILED' }),
      ])
    }
  })

  it('warns when an upplupen intäkt month could not post right after the booking (#62)', async () => {
    enqueue({ data: null }) // nothing stands
    const invoice = makeSentInvoice()
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, journal_entry_id: 'je-1' }, error: null })
    enqueue({ data: null, error: null }) // no delivered PDF found
    mockCreateSchedules.mockResolvedValue({ created: 1, failed: 0, releasesFailed: 1 })

    const result = await book(invoice)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.warnings).toEqual([
        expect.objectContaining({ code: 'ACCRUAL_RELEASE_FAILED', message: expect.stringMatching(/Bokför förfallna/) }),
      ])
    }
  })
})
