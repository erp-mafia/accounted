import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmailService } from '@/lib/email/service'
import { createQueuedMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'

/**
 * The invoice list's send plans an email copy of an issued invoice only where
 * the copy send (POST /api/invoices/[id]/resend, resendInvoiceEmail) takes
 * it: both read invoiceCopyEmail. The list used to plan "E-post (kopia)" for
 * every unpaid invoice nothing had delivered yet, and the copy send refused
 * those it held no emailed file of and could not render as the invoice
 * (INVOICE_RESEND_NO_ARCHIVED_COPY), so each such row failed at send.
 * Each case runs one history through the plan and through the copy send.
 */

vi.mock('@/lib/core/documents/document-service', () => ({ downloadDocumentObject: vi.fn(), computeSHA256: vi.fn() }))
const mockSendTrackedInvoiceEmail = vi.fn()
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  InvoiceDeliverySnapshotError: class InvoiceDeliverySnapshotError extends Error {},
  releaseInvoiceDelivery: vi.fn(),
  reserveInvoiceDelivery: vi.fn().mockResolvedValue('delivery-2'),
  sendTrackedInvoiceEmail: (...args: unknown[]) => mockSendTrackedInvoiceEmail(...args),
}))
vi.mock('@/lib/invoices/invoice-attachments', () => ({ loadInvoiceEmailAttachments: vi.fn().mockResolvedValue({ ok: true, value: [] }) }))
vi.mock('@/lib/email/invoice-sender', () => ({ resolveInvoiceSender: vi.fn().mockResolvedValue(undefined) }))
const mockRenderStoredInvoicePdf = vi.fn()
vi.mock('@/lib/invoices/stored-invoice-pdf', () => ({
  renderStoredInvoicePdf: (...args: unknown[]) => mockRenderStoredInvoicePdf(...args),
}))

import { planBulkSend, type BulkSendDeliveryRow } from '../bulk-send-plan'
import { resendInvoiceEmail } from '../resend-invoice'

const customer = makeCustomer({ id: 'cust-1', email: 'kund@test.se', language: 'sv' })
// Issued in Accounted after the delivery history began, with rows of its own.
const invoice = makeInvoice({
  id: 'inv-1',
  invoice_number: '2026-0042',
  status: 'sent',
  customer,
  created_at: '2026-10-01T08:00:00.000Z',
  journal_entry_id: 'je-1',
})
const items = [{ id: 'line-1' }]

const markedByHand: BulkSendDeliveryRow = {
  id: 'd-marked',
  channel: 'manual',
  status: 'marked_sent',
  document_attachment_id: null,
  sent_at: '2026-10-02T08:00:00.000Z',
}
const emailed: BulkSendDeliveryRow = {
  id: 'd-email',
  channel: 'email',
  status: 'sent',
  document_attachment_id: 'doc-1',
  sent_at: '2026-10-01T09:00:00.000Z',
}
const failedEmail: BulkSendDeliveryRow = {
  id: 'd-failed',
  channel: 'email',
  status: 'failed',
  document_attachment_id: null,
  sent_at: null,
}

function plan(history: BulkSendDeliveryRow[], mailbox?: 'billo') {
  return planBulkSend(
    ['inv-1'],
    [
      {
        id: 'inv-1',
        status: 'sent',
        document_type: 'invoice',
        credited_invoice_id: null,
        total: invoice.total,
        currency: 'SEK',
        invoice_number: invoice.invoice_number,
        journal_entry_id: invoice.journal_entry_id,
        created_at: invoice.created_at,
        items,
        customer: mailbox
          ? { email: 'kund@test.se', invoice_send_way: mailbox, customer_type: 'swedish_business', org_number: '5560000001' }
          : { email: 'kund@test.se' },
        emailDeliveries: history,
        peppolDelivered: false,
        mailboxSent: [],
      },
    ],
    { canEmail: true, isSandbox: false, peppol: null, mailboxProviders: mailbox ? [mailbox] : [], sendOrder: null, sendsIssued: true },
  )[0]
}

describe('an email the provider gave no clear answer to', () => {
  const unconfirmed: BulkSendDeliveryRow = { id: 'd-pending', channel: 'email', status: 'pending', document_attachment_id: 'doc-1', sent_at: null }

  it('is never planned again from the list, whatever way the invoice would go now', () => {
    expect(plan([unconfirmed])).toEqual({ id: 'inv-1', action: 'skip', reason: 'maybe_sent', way: 'email' })
    expect(plan([markedByHand], 'billo')).toEqual({ id: 'inv-1', action: 'deliver', way: 'billo' })
    expect(plan([unconfirmed], 'billo')).toEqual({ id: 'inv-1', action: 'skip', reason: 'maybe_sent', way: 'email' })
  })
})

/** The copy send with this history and no archived file to read (none of these cases reaches one). */
function send(history: BulkSendDeliveryRow[]) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { ...invoice, items } })
  enqueue({ data: history })
  enqueue({ data: makeCompanySettings({ company_name: 'Acme AB' }) })
  return resendInvoiceEmail({
    supabase: supabase as unknown as SupabaseClient,
    emailService: { isConfigured: () => true, sendEmail: vi.fn() } as EmailService,
    companyId: 'company-1',
    userId: 'user-1',
    invoiceId: 'inv-1',
    log: createLogger('test'),
  })
}

describe('the list plans an email copy only where the copy send takes it', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSendTrackedInvoiceEmail.mockResolvedValue({ success: true, messageId: 'msg-2', deliveryId: 'delivery-2' })
    mockRenderStoredInvoicePdf.mockResolvedValue({ ok: true, buffer: Buffer.from('pdf'), filename: 'Faktura.pdf', invoice })
  })

  it('leaves out an unpaid invoice issued without a mark by hand (API, import): the send has no copy of it', async () => {
    expect(plan([])).toEqual({ id: 'inv-1', action: 'skip', reason: 'no_copy', way: null })
    expect(await send([])).toEqual({ ok: false, code: 'INVOICE_RESEND_NO_ARCHIVED_COPY' })
  })

  it('plans the first email of one whose only email failed: nothing went out', async () => {
    expect(plan([failedEmail])).toEqual({ id: 'inv-1', action: 'deliver', way: 'email', firstEmail: true })
    expect(await send([failedEmail])).toMatchObject({ ok: true, pdfSource: 'rendered' })
  })

  it('plans the copy of one marked sent by hand, which the send renders afresh', async () => {
    expect(plan([markedByHand])).toEqual({ id: 'inv-1', action: 'deliver', way: 'email' })
    expect(await send([markedByHand])).toMatchObject({ ok: true, pdfSource: 'rendered' })
  })

  it('offers no copy again of one emailed and then marked sent by hand: the mark hides the emailed file', async () => {
    expect(plan([markedByHand, emailed])).toMatchObject({ action: 'skip', reason: 'already_sent', resendable: false })
    expect(await send([markedByHand, emailed])).toEqual({ ok: false, code: 'INVOICE_RESEND_NO_ARCHIVED_COPY' })
  })
})
