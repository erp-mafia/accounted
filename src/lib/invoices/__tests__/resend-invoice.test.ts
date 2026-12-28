import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmailService } from '@/lib/email/service'
import {
  createQueuedMockSupabase,
  makeCompanySettings,
  makeCustomer,
  makeInvoice,
} from '@/tests/helpers'
import { createLogger } from '@/lib/logger'

const mockDownloadDocumentObject = vi.fn()
const mockComputeSHA256 = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({
  downloadDocumentObject: (...args: unknown[]) => mockDownloadDocumentObject(...args),
  computeSHA256: (...args: unknown[]) => mockComputeSHA256(...args),
}))

const mockReserveInvoiceDelivery = vi.fn()
const mockReleaseInvoiceDelivery = vi.fn()
const mockSendTrackedInvoiceEmail = vi.fn()
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  InvoiceDeliverySnapshotError: class InvoiceDeliverySnapshotError extends Error {},
  releaseInvoiceDelivery: (...args: unknown[]) => mockReleaseInvoiceDelivery(...args),
  reserveInvoiceDelivery: (...args: unknown[]) => mockReserveInvoiceDelivery(...args),
  sendTrackedInvoiceEmail: (...args: unknown[]) => mockSendTrackedInvoiceEmail(...args),
}))

const mockLoadInvoiceEmailAttachments = vi.fn()
vi.mock('@/lib/invoices/invoice-attachments', () => ({
  loadInvoiceEmailAttachments: (...args: unknown[]) => mockLoadInvoiceEmailAttachments(...args),
}))

vi.mock('@/lib/email/invoice-sender', () => ({
  resolveInvoiceSender: vi.fn().mockResolvedValue(undefined),
}))

const mockRenderStoredInvoicePdf = vi.fn()
vi.mock('@/lib/invoices/stored-invoice-pdf', () => ({
  renderStoredInvoicePdf: (...args: unknown[]) => mockRenderStoredInvoicePdf(...args),
}))

import { resendInvoiceEmail } from '../resend-invoice'

const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()

const customer = makeCustomer({ id: 'cust-1', name: 'Kund AB', email: 'kund@test.se', language: 'sv' })
const company = makeCompanySettings({ company_name: 'Acme AB', email: 'faktura@acme.se' })
const sentInvoice = makeInvoice({
  id: 'inv-1',
  invoice_number: '2026-0042',
  status: 'sent',
  customer,
})
const archivedDelivery = {
  id: 'delivery-1',
  channel: 'email',
  status: 'sent',
  document_attachment_id: 'doc-1',
  attachment_filename: 'Faktura-2026-0042.pdf',
  sent_at: '2026-10-01T08:00:00.000Z',
  created_at: '2026-10-01T07:59:58.000Z',
}
const archivedDocument = {
  id: 'doc-1',
  file_name: 'stored-name.pdf',
  storage_path: 'company-1/doc-1.pdf',
  sha256_hash: 'sha-of-the-sent-pdf',
}

function run() {
  return resendInvoiceEmail({
    supabase: supabase as unknown as SupabaseClient,
    emailService: { isConfigured: () => true, sendEmail: vi.fn() } as EmailService,
    companyId: 'company-1',
    userId: 'user-1',
    userEmail: 'owner@test.se',
    invoiceId: 'inv-1',
    log: createLogger('test'),
  })
}

/** Queue the reads of a resend in order: invoice, history, document, settings. */
function enqueueReads(overrides: {
  invoice?: unknown
  deliveries?: unknown
  deliveriesError?: unknown
  document?: unknown
} = {}) {
  enqueue({ data: 'invoice' in overrides ? overrides.invoice : sentInvoice })
  enqueue({
    data: 'deliveries' in overrides ? overrides.deliveries : [archivedDelivery],
    error: overrides.deliveriesError ?? null,
  })
  enqueue({ data: 'document' in overrides ? overrides.document : archivedDocument })
  enqueue({ data: company })
}

describe('resendInvoiceEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockDownloadDocumentObject.mockResolvedValue({
      blob: new Blob(['the-sent-pdf']),
      error: null,
      resolvedPath: archivedDocument.storage_path,
    })
    mockComputeSHA256.mockResolvedValue('sha-of-the-sent-pdf')
    mockLoadInvoiceEmailAttachments.mockResolvedValue({ ok: true, value: [] })
    mockReserveInvoiceDelivery.mockResolvedValue('delivery-2')
    mockSendTrackedInvoiceEmail.mockResolvedValue({
      success: true,
      messageId: 'msg-2',
      deliveryId: 'delivery-2',
      documentId: 'doc-1',
    })
  })

  it('emails the archived file as a copy and records it against the same document', async () => {
    enqueueReads()

    const result = await run()

    expect(result).toEqual({
      ok: true,
      deliveryId: 'delivery-2',
      messageId: 'msg-2',
      recipientCounts: { to: 1, cc: 0 },
      pdfSource: 'archived',
    })
    expect(mockRenderStoredInvoicePdf).not.toHaveBeenCalled()
    expect(mockDownloadDocumentObject).toHaveBeenCalledWith(supabase, 'company-1/doc-1.pdf', 'company-1')
    const sent = mockSendTrackedInvoiceEmail.mock.calls[0][0]
    expect(sent).toMatchObject({
      deliveryId: 'delivery-2',
      to: ['kund@test.se'],
      subject: 'Kopia: Faktura 2026-0042 från Acme AB',
      filename: 'Faktura-2026-0042.pdf',
      archivedDocument: { id: 'doc-1', sha256Hash: 'sha-of-the-sent-pdf' },
    })
    expect(sent.pdfBuffer.toString()).toBe('the-sent-pdf')
    expect(sent.text).toContain('Det här är en kopia av faktura 2026-0042 som skickades 2026-10-01.')
  })

  it('throws a failed company settings read instead of answering the settings missing, and sends nothing', async () => {
    enqueue({ data: sentInvoice })
    enqueue({ data: [archivedDelivery], error: null })
    enqueue({ data: archivedDocument })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    await expect(run()).rejects.toMatchObject({ code: '57014' })
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
  })

  it('still answers the settings missing when the company has no settings row', async () => {
    enqueue({ data: sentInvoice })
    enqueue({ data: [archivedDelivery], error: null })
    enqueue({ data: archivedDocument })
    enqueue({ data: null, error: null })

    expect(await run()).toMatchObject({ ok: false, code: 'INVOICE_SEND_COMPANY_SETTINGS_MISSING' })
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('changes nothing on the invoice itself', async () => {
    enqueueReads()

    await run()

    expect(calls.filter((c) => ['update', 'insert', 'upsert', 'delete'].includes(c.method))).toEqual([])
  })

  it('carries the files the invoice was emailed with', async () => {
    const timeReport = { filename: 'tidrapport.pdf', content: Buffer.from('report'), contentType: 'application/pdf' }
    mockLoadInvoiceEmailAttachments.mockResolvedValue({ ok: true, value: [timeReport] })
    enqueueReads()

    await run()

    expect(mockSendTrackedInvoiceEmail.mock.calls[0][0].extraAttachments).toEqual([timeReport])
  })

  it('refuses an invoice that does not exist in the company', async () => {
    enqueue({ data: null })

    expect(await run()).toEqual({ ok: false, code: 'INVOICE_NOT_FOUND' })
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it.each(['paid', 'partially_paid', 'credited', 'draft'] as const)('refuses a %s invoice', async (status) => {
    enqueueReads({ invoice: { ...sentInvoice, status } })

    expect(await run()).toEqual({
      ok: false,
      code: 'INVOICE_RESEND_NOT_ELIGIBLE',
      details: { currentStatus: status },
    })
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
  })

  it('refuses when the customer has no email address', async () => {
    enqueueReads({ invoice: { ...sentInvoice, customer: { ...customer, email: null } } })

    expect(await run()).toMatchObject({ ok: false, code: 'INVOICE_SEND_NO_CUSTOMER_EMAIL' })
  })

  describe('an invoice marked sent by hand, never emailed from here', () => {
    const markedByHand = [
      { id: 'manual', channel: 'manual', status: 'marked_sent', document_attachment_id: null, sent_at: '2026-10-01T08:00:00Z' },
    ]
    // Created after the delivery history began, with rows of its own.
    const handMarkedInvoice = { ...sentInvoice, created_at: '2026-09-30T08:00:00.000Z', items: [{ id: 'line-1' }] }

    /** Queue the reads: invoice, history (no archived copy), settings; the render is mocked. */
    function enqueueMarkedReads(invoice: unknown = handMarkedInvoice, history: unknown = markedByHand) {
      enqueue({ data: invoice })
      enqueue({ data: history })
      enqueue({ data: company })
    }

    beforeEach(() => {
      mockRenderStoredInvoicePdf.mockResolvedValue({
        ok: true,
        buffer: Buffer.from('the-download-pdf'),
        filename: 'Faktura-2026-0042-rendered.pdf',
        invoice: sentInvoice,
      })
    })

    it('emails the PDF the download gives, marked as a copy without a send date', async () => {
      enqueueMarkedReads()

      const result = await run()

      expect(result).toEqual({
        ok: true,
        deliveryId: 'delivery-2',
        messageId: 'msg-2',
        recipientCounts: { to: 1, cc: 0 },
        pdfSource: 'rendered',
      })
      expect(mockRenderStoredInvoicePdf).toHaveBeenCalledWith(supabase, 'company-1', 'inv-1', expect.anything())
      expect(mockDownloadDocumentObject).not.toHaveBeenCalled()
      // The rows are read with the invoice: they say whether its render is the invoice.
      expect(calls).toContainEqual({ table: 'invoices', method: 'select', args: ['*, customer:customers(*), items:invoice_items(id)'] })
      const sent = mockSendTrackedInvoiceEmail.mock.calls[0][0]
      expect(sent).toMatchObject({
        deliveryId: 'delivery-2',
        to: ['kund@test.se'],
        subject: 'Kopia: Faktura 2026-0042 från Acme AB',
        filename: 'Faktura-2026-0042-rendered.pdf',
      })
      // The delivery archives the fresh render as its own file.
      expect(sent).not.toHaveProperty('archivedDocument')
      expect(sent.pdfBuffer.toString()).toBe('the-download-pdf')
      expect(sent.text).toContain('Det här är en kopia av faktura 2026-0042.')
      expect(sent.text).not.toContain('som skickades')
    })

    it('changes nothing on the invoice itself', async () => {
      enqueueMarkedReads()

      await run()

      expect(calls.filter((c) => ['update', 'insert', 'upsert', 'delete'].includes(c.method))).toEqual([])
    })

    it('sends nothing when the PDF cannot be rendered', async () => {
      mockRenderStoredInvoicePdf.mockResolvedValue({
        ok: false,
        code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
        details: { currency: 'SEK' },
      })
      enqueueMarkedReads()

      expect(await run()).toEqual({
        ok: false,
        code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
        details: { currency: 'SEK' },
      })
      expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
      expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    })

    it.each([
      ['a credit note, which has its own send', { ...handMarkedInvoice, credited_invoice_id: 'inv-0', total: -1250 }],
      ['a self-billed invoice: the document is the customer\'s', { ...handMarkedInvoice, is_self_billed: true }],
      ['an invoice registered from the books, without rows', { ...handMarkedInvoice, journal_entry_id: 'je-1', items: [] }],
      ['an invoice without a number', { ...handMarkedInvoice, invoice_number: null }],
      ['an invoice from before the delivery history, maybe emailed without a row', { ...handMarkedInvoice, created_at: '2026-06-01T08:00:00.000Z' }],
    ])('refuses %s', async (_label, invoice) => {
      enqueueMarkedReads(invoice)

      expect(await run()).toEqual({ ok: false, code: 'INVOICE_RESEND_NO_ARCHIVED_COPY' })
      expect(mockRenderStoredInvoicePdf).not.toHaveBeenCalled()
      expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    })

    it('refuses when an email of it is still pending: that send holds the file it carried', async () => {
      enqueueMarkedReads(handMarkedInvoice, [
        { id: 'pending', channel: 'email', status: 'pending', document_attachment_id: 'doc-p', sent_at: null },
        ...markedByHand,
      ])

      expect(await run()).toEqual({ ok: false, code: 'INVOICE_RESEND_NO_ARCHIVED_COPY' })
      expect(mockRenderStoredInvoicePdf).not.toHaveBeenCalled()
    })

    it('sends the invoice itself, not a copy, when its only email failed before it left', async () => {
      enqueueMarkedReads(handMarkedInvoice, [
        { id: 'failed', channel: 'email', status: 'failed', document_attachment_id: 'doc-f', sent_at: null },
      ])

      expect(await run()).toMatchObject({ ok: true, pdfSource: 'rendered' })
      // The refused email's file is not sent: the invoice may have a new due date since.
      expect(mockDownloadDocumentObject).not.toHaveBeenCalled()
      const sent = mockSendTrackedInvoiceEmail.mock.calls[0][0]
      expect(sent.subject).toBe('Faktura 2026-0042 från Acme AB')
      expect(sent.text).not.toContain('kopia')
      expect(sent.html).not.toContain('kopia')
      expect(calls.filter((c) => ['update', 'insert', 'upsert', 'delete'].includes(c.method))).toEqual([])
    })

    it('refuses an issued invoice with an empty history', async () => {
      enqueueMarkedReads(handMarkedInvoice, [])

      expect(await run()).toEqual({ ok: false, code: 'INVOICE_RESEND_NO_ARCHIVED_COPY' })
      expect(mockRenderStoredInvoicePdf).not.toHaveBeenCalled()
    })
  })

  it('refuses when the delivery history cannot be read, never rendering in its place', async () => {
    enqueueReads({ deliveries: null, deliveriesError: { message: 'rpc failed' } })

    expect(await run()).toEqual({ ok: false, code: 'INVOICE_RESEND_ARCHIVE_UNAVAILABLE' })
    expect(mockRenderStoredInvoicePdf).not.toHaveBeenCalled()
  })

  it('never sends a file that does not match the archived checksum', async () => {
    mockComputeSHA256.mockResolvedValue('some-other-hash')
    enqueueReads()

    expect(await run()).toEqual({ ok: false, code: 'INVOICE_RESEND_ARCHIVE_UNAVAILABLE' })
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('refuses when the archived file cannot be downloaded', async () => {
    mockDownloadDocumentObject.mockResolvedValue({ blob: null, error: { message: 'gone' }, resolvedPath: null })
    enqueueReads()

    expect(await run()).toEqual({ ok: false, code: 'INVOICE_RESEND_ARCHIVE_UNAVAILABLE' })
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('gives its reservation back when the email is refused before it leaves', async () => {
    mockSendTrackedInvoiceEmail.mockRejectedValue(new Error('storage is down'))
    enqueueReads()

    expect(await run()).toMatchObject({ ok: false, code: 'INVOICE_SEND_SNAPSHOT_FAILED' })
    expect(mockReleaseInvoiceDelivery).toHaveBeenCalledExactlyOnceWith({
      companyId: 'company-1',
      userId: 'user-1',
      deliveryId: 'delivery-2',
    })
  })

  it('has nothing to give back when the reservation itself was refused', async () => {
    mockReserveInvoiceDelivery.mockRejectedValue(new Error('invoice delivery is already being prepared'))
    enqueueReads()

    expect(await run()).toMatchObject({ ok: false, code: 'INVOICE_SEND_SNAPSHOT_FAILED' })
    expect(mockReleaseInvoiceDelivery).not.toHaveBeenCalled()
  })

  it('no clear answer from the provider is never a failure to retry: the copy may have arrived', async () => {
    mockSendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'timeout',
      outcomeUnknown: true,
      deliveryId: 'delivery-2',
      documentId: 'doc-1',
    })
    enqueueReads()

    expect(await run()).toEqual({ ok: false, code: 'INVOICE_SEND_UNCONFIRMED' })
  })

  it('reports a refusal by the provider as retryable', async () => {
    mockSendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'rejected',
      outcomeUnknown: false,
      deliveryId: 'delivery-2',
      documentId: 'doc-1',
    })
    enqueueReads()

    expect(await run()).toEqual({
      ok: false,
      code: 'INVOICE_SEND_PROVIDER_FAILED',
      details: { retryable: true },
    })
  })
})
