import { beforeEach, describe, expect, it, vi } from 'vitest'

// Every email claims its place in the month's free emails; the rule has its own tests (lib/usage).
vi.mock('@/lib/usage/free-email', () => import('@/tests/free-email-fake'))
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmailService } from '@/lib/email/service'

const mockUploadDocument = vi.fn()
const mockDeleteDocument = vi.fn()
const mockCreateServiceClient = vi.fn()
const mockGetSenderForCompany = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: (...args: unknown[]) => mockUploadDocument(...args),
  deleteDocument: (...args: unknown[]) => mockDeleteDocument(...args),
}))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => mockCreateServiceClient(),
}))
vi.mock('@/lib/email/brand-sender', () => ({
  getSenderForCompany: (...args: unknown[]) => mockGetSenderForCompany(...args),
}))

import {
  InvoiceDeliverySnapshotError,
  countImportedCopiesOnInvoiceOnly,
  fetchInvoicesWithImportedCopy,
  recordImportedInvoiceDelivery,
  recordManualInvoiceDelivery,
  releaseInvoiceDelivery,
  reserveInvoiceDelivery,
  sendTrackedInvoiceEmail,
} from '../invoice-deliveries'
import { claimFreeEmails, releaseFreeEmails } from '@/lib/usage/free-email'

function makeSupabase(options?: {
  reserveData?: string | null
  reserveError?: { message: string } | null
  snapshotData?: string | null
  snapshotError?: { message: string } | null
  releaseError?: { message: string } | null
  terminalData?: string | null
  terminalError?: { message: string } | null
  manualData?: Record<string, unknown> | null
  manualError?: { message: string } | null
}) {
  const rpcSpy = vi.fn((name: string) => {
    if (name === 'reserve_invoice_delivery') {
      return Promise.resolve({
        data: options?.reserveData === undefined ? 'delivery-1' : options.reserveData,
        error: options?.reserveError ?? null,
      })
    }
    if (name === 'release_invoice_delivery') {
      return Promise.resolve({ data: null, error: options?.releaseError ?? null })
    }
    if (name === 'capture_invoice_delivery_payload') {
      return Promise.resolve({
        data: options?.snapshotData === undefined ? 'delivery-1' : options.snapshotData,
        error: options?.snapshotError ?? null,
      })
    }
    if (name === 'finalize_invoice_delivery') {
      return Promise.resolve({
        data: options?.terminalData === undefined ? 'delivery-1' : options.terminalData,
        error: options?.terminalError ?? null,
      })
    }
    return Promise.resolve({
      data: options?.manualData === undefined
        ? { id: 'delivery-1', channel: 'manual', status: 'marked_sent' }
        : options.manualData,
      error: options?.manualError ?? null,
    })
  })
  mockCreateServiceClient.mockReturnValue({ rpc: rpcSpy })

  return {
    supabase: {} as SupabaseClient,
    rpcSpy,
  }
}

function makeInput(supabase: SupabaseClient, emailService: EmailService) {
  return {
    supabase,
    emailService,
    companyId: 'company-1',
    userId: 'user-1',
    invoiceId: 'invoice-1',
    deliveryId: 'delivery-1',
    to: 'customer@example.com',
    cc: ['accounting@example.com'],
    bcc: ['archive@example.com'],
    replyTo: 'sender@example.com',
    fromName: 'Example AB',
    subject: 'Faktura F-1001',
    html: '<p>Hej!</p>',
    text: 'Hej!',
    filename: 'faktura-f-1001.pdf',
    pdfBuffer: Buffer.from('exact-pdf'),
  }
}

function makeEmailService(sendEmail: EmailService['sendEmail']): EmailService {
  return { isConfigured: () => true, sendEmail }
}

describe('invoice delivery tracking', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUploadDocument.mockResolvedValue({
      id: 'document-1',
      sha256_hash: 'sha256-exact-pdf',
    })
    mockDeleteDocument.mockResolvedValue({ ok: true })
    // Default: unbranded company (today's sender, byte for byte).
    mockGetSenderForCompany.mockResolvedValue({
      fromName: null,
      fromAddress: null,
      replyTo: null,
      brand: null,
    })
  })

  it('attaches the invoice PDF first, then the invoice\'s own files in order (crm#1269)', async () => {
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({ success: true, provider: 'resend', messageId: 'm-1' })
    const timeReport = { filename: 'tidrapport.pdf', content: Buffer.from('report'), contentType: 'application/pdf' }
    const receipt = { filename: 'kvitto tåg.jpg', content: Buffer.from('jpeg'), contentType: 'image/jpeg' }

    await sendTrackedInvoiceEmail({
      ...makeInput(supabase, makeEmailService(sendEmail)),
      extraAttachments: [timeReport, receipt],
    })

    const attachments = sendEmail.mock.calls[0]![0].attachments as Array<{ filename: string; content: Buffer }>
    expect(attachments.map((a) => a.filename)).toEqual(['faktura-f-1001.pdf', 'tidrapport.pdf', 'kvitto tåg.jpg'])
    expect(attachments[0]!.content).toEqual(Buffer.from('exact-pdf'))
    expect(attachments[2]).toEqual(receipt)
  })

  it('sends each of the invoice\'s own files with the extension of what it is', async () => {
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({ success: true, provider: 'resend', messageId: 'm-1' })
    const photo = { filename: 'kvitto.pdf', content: Buffer.from('jpeg'), contentType: 'image/jpeg' }
    const report = { filename: 'Tidrapport v.12', content: Buffer.from('report'), contentType: 'application/pdf' }
    const unknown = { filename: 'underlag.dat', content: Buffer.from('?'), contentType: 'application/octet-stream' }

    await sendTrackedInvoiceEmail({
      ...makeInput(supabase, makeEmailService(sendEmail)),
      extraAttachments: [photo, report, unknown],
    })

    expect(sendEmail.mock.calls[0]![0].attachments.slice(1)).toEqual([
      { ...photo, filename: 'kvitto.jpg' },
      { ...report, filename: 'Tidrapport v.12.pdf' },
      unknown,
    ])
  })

  it('sends only the PDF when the invoice carries no files', async () => {
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({ success: true, provider: 'resend', messageId: 'm-1' })

    await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail)))

    expect(sendEmail.mock.calls[0]![0].attachments).toHaveLength(1)
  })

  it('persists the exact payload before sending and records provider success', async () => {
    const { supabase, rpcSpy } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({
      success: true,
      provider: 'resend',
      messageId: 'provider-message-1',
    })

    const result = await sendTrackedInvoiceEmail(
      makeInput(supabase, makeEmailService(sendEmail)),
    )

    expect(rpcSpy).toHaveBeenNthCalledWith(
      1,
      'capture_invoice_delivery_payload',
      expect.objectContaining({
        p_to_addresses: ['customer@example.com'],
        p_cc_addresses: ['accounting@example.com'],
        p_bcc_addresses: ['archive@example.com'],
        p_subject: 'Faktura F-1001',
        p_body_text: 'Hej!',
        p_body_html: '<p>Hej!</p>',
        p_document_attachment_id: 'document-1',
        p_attachment_filename: 'faktura-f-1001.pdf',
        p_attachment_sha256: 'sha256-exact-pdf',
      }),
    )
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Faktura F-1001',
      text: 'Hej!',
      html: '<p>Hej!</p>',
      bcc: ['archive@example.com'],
      attachments: [expect.objectContaining({
        filename: 'faktura-f-1001.pdf',
        content: Buffer.from('exact-pdf'),
      })],
    }))
    expect(rpcSpy).toHaveBeenNthCalledWith(
      2,
      'finalize_invoice_delivery',
      expect.objectContaining({
        p_status: 'sent',
        p_provider: 'resend',
        p_provider_message_id: 'provider-message-1',
      }),
    )
    expect(result).toMatchObject({
      success: true,
      deliveryId: 'delivery-1',
      documentId: 'document-1',
    })
  })

  it('keeps the From header unbranded for a company without a brand', async () => {
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({ success: true, provider: 'resend' })

    await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail)))

    expect(mockGetSenderForCompany).toHaveBeenCalledWith('company-1')
    const options = sendEmail.mock.calls[0][0]
    expect(options.fromName).toBe('Example AB')
    expect(options.fromAddress).toBeUndefined()
    expect(options.replyTo).toBe('sender@example.com')
  })

  it('rides the verified brand sender domain while keeping the company display name', async () => {
    mockGetSenderForCompany.mockResolvedValue({
      fromName: 'Siffra',
      fromAddress: 'noreply@post.siffra.se',
      replyTo: 'support@siffra.se',
      brand: { appName: 'Siffra' },
    })
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({ success: true, provider: 'resend' })

    await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail)))

    const options = sendEmail.mock.calls[0][0]
    // The COMPANY stays the displayed sender; only the address is the brand's.
    expect(options.fromName).toBe('Example AB')
    expect(options.fromAddress).toBe('noreply@post.siffra.se')
    // Reply-to stays the company's own address, not the brand support box.
    expect(options.replyTo).toBe('sender@example.com')
  })

  it('does not attach a From address for an unverified brand sender domain', async () => {
    mockGetSenderForCompany.mockResolvedValue({
      fromName: 'Siffra',
      fromAddress: null,
      replyTo: 'support@siffra.se',
      brand: { appName: 'Siffra' },
    })
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({ success: true, provider: 'resend' })

    await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail)))

    const options = sendEmail.mock.calls[0][0]
    expect(options.fromName).toBe('Example AB')
    expect(options.fromAddress).toBeUndefined()
  })

  it('does not call the provider when the immutable snapshot cannot be saved', async () => {
    const { supabase } = makeSupabase({
      snapshotData: null,
      snapshotError: { message: 'update failed' },
    })
    const sendEmail = vi.fn()

    await expect(
      sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail))),
    ).rejects.toBeInstanceOf(InvoiceDeliverySnapshotError)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(mockDeleteDocument).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'document-1',
    )
  })

  it('records a failed provider attempt without changing the saved payload', async () => {
    const { supabase, rpcSpy } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({
      success: false,
      provider: 'resend',
      messageId: 'provider-returned-on-failure',
      error: 'provider rejected the request',
      outcomeUnknown: false,
    })

    const result = await sendTrackedInvoiceEmail(
      makeInput(supabase, makeEmailService(sendEmail)),
    )

    expect(rpcSpy).toHaveBeenCalledWith(
      'finalize_invoice_delivery',
      expect.objectContaining({
        p_status: 'failed',
        p_provider: 'resend',
        p_provider_message_id: null,
        p_error_code: 'provider_failed',
      }),
    )
    expect(mockDeleteDocument).toHaveBeenCalledWith(supabase, 'company-1', 'document-1')
    expect(result.success).toBe(false)
  })

  it('claims the email\'s place in the month\'s free emails just before the provider, and keeps it when the outcome is unknown', async () => {
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({ success: false, provider: 'resend', error: 'timeout' })

    await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail)))

    expect(claimFreeEmails).toHaveBeenCalledWith('company-1')
    expect(releaseFreeEmails).not.toHaveBeenCalled()
  })

  it.each([
    ['says so', () => Promise.resolve({ success: false, provider: 'resend', error: 'timeout', outcomeUnknown: true })],
    ['cannot tell', () => Promise.resolve({ success: false, error: 'SMTP error' })],
    ['throws', () => Promise.reject(new Error('socket hang up'))],
  ])('no clear answer is neither sent nor failed: the delivery stays pending and keeps its PDF (the service %s)', async (_, answer) => {
    const { supabase, rpcSpy } = makeSupabase()

    const result = await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(vi.fn().mockImplementation(answer))))

    expect(rpcSpy).not.toHaveBeenCalledWith('finalize_invoice_delivery', expect.anything())
    expect(mockDeleteDocument).not.toHaveBeenCalled()
    expect(releaseFreeEmails).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: false, deliveryId: 'delivery-1', documentId: 'document-1' })
    expect(result.outcomeUnknown).not.toBe(false)
  })

  it('gives the place back when the provider refused the email', async () => {
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn().mockResolvedValue({ success: false, provider: 'resend', error: 'rejected', outcomeUnknown: false })

    await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail)))

    expect(releaseFreeEmails).toHaveBeenCalledWith({ companyId: 'company-1', period: '2026-12', count: 1 })
  })

  it('sends nothing and records the delivery as failed when the month is full at the moment of sending', async () => {
    const { supabase, rpcSpy } = makeSupabase()
    const sendEmail = vi.fn()
    vi.mocked(claimFreeEmails).mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })

    const result = await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail)))

    expect(sendEmail).not.toHaveBeenCalled()
    expect(rpcSpy).toHaveBeenCalledWith(
      'finalize_invoice_delivery',
      expect.objectContaining({ p_status: 'failed', p_error_code: 'free_emails_sent' }),
    )
    expect(result).toMatchObject({ success: false, error: 'Månadens 25 mejl som ingår utan abonnemang är skickade.', outcomeUnknown: false })
  })

  it('sends nothing when the claim cannot be made', async () => {
    const { supabase } = makeSupabase()
    const sendEmail = vi.fn()
    vi.mocked(claimFreeEmails).mockResolvedValueOnce({ ok: false, code: 'EMAIL_FREE_CLAIM_FAILED', messageSv: 'Mejlet kunde inte skickas just nu. Försök igen om en stund.' })

    const result = await sendTrackedInvoiceEmail(makeInput(supabase, makeEmailService(sendEmail)))

    expect(sendEmail).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: false, outcomeUnknown: false })
  })

  it('surfaces a warning if a successful provider result cannot be finalized', async () => {
    const { supabase } = makeSupabase({ terminalError: { message: 'update failed' } })
    const sendEmail = vi.fn().mockResolvedValue({ success: true })

    const result = await sendTrackedInvoiceEmail(
      makeInput(supabase, makeEmailService(sendEmail)),
    )

    expect(result.trackingWarning).toBe('finalize_failed')
  })

  it('treats an unexpected terminal delivery id as a finalize failure', async () => {
    const { supabase } = makeSupabase({ terminalData: 'delivery-other' })
    const sendEmail = vi.fn().mockResolvedValue({ success: true })

    const result = await sendTrackedInvoiceEmail(
      makeInput(supabase, makeEmailService(sendEmail)),
    )

    expect(result.trackingWarning).toBe('finalize_failed')
  })

  it('does not delete the archived PDF when the failed terminal id is unexpected', async () => {
    const { supabase } = makeSupabase({ terminalData: 'delivery-other' })
    const sendEmail = vi.fn().mockResolvedValue({
      success: false,
      error: 'provider rejected the request',
      outcomeUnknown: false,
    })

    const result = await sendTrackedInvoiceEmail(
      makeInput(supabase, makeEmailService(sendEmail)),
    )

    expect(result.trackingWarning).toBe('failure_record_failed')
    expect(mockDeleteDocument).not.toHaveBeenCalled()
  })

  describe('resending an archived file (crm#1339)', () => {
    const archivedDocument = { id: 'archived-document', sha256Hash: 'sha256-archived' }

    it('points the delivery at the archived document instead of archiving a copy', async () => {
      const { supabase, rpcSpy } = makeSupabase()
      const sendEmail = vi.fn().mockResolvedValue({ success: true, provider: 'resend', messageId: 'm-2' })

      const result = await sendTrackedInvoiceEmail({
        ...makeInput(supabase, makeEmailService(sendEmail)),
        archivedDocument,
      })

      expect(mockUploadDocument).not.toHaveBeenCalled()
      expect(rpcSpy).toHaveBeenCalledWith(
        'capture_invoice_delivery_payload',
        expect.objectContaining({
          p_document_attachment_id: 'archived-document',
          p_attachment_sha256: 'sha256-archived',
        }),
      )
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        attachments: [expect.objectContaining({ content: Buffer.from('exact-pdf') })],
      }))
      expect(result).toMatchObject({ success: true, documentId: 'archived-document' })
    })

    it('never deletes the archived document when the provider fails', async () => {
      const { supabase } = makeSupabase()
      const sendEmail = vi.fn().mockResolvedValue({ success: false, error: 'provider rejected the request', outcomeUnknown: false })

      const result = await sendTrackedInvoiceEmail({
        ...makeInput(supabase, makeEmailService(sendEmail)),
        archivedDocument,
      })

      expect(result.success).toBe(false)
      expect(result.trackingWarning).toBeUndefined()
      expect(mockDeleteDocument).not.toHaveBeenCalled()
    })

    it('never deletes the archived document when the snapshot cannot be saved', async () => {
      const { supabase } = makeSupabase({ snapshotData: null, snapshotError: { message: 'update failed' } })
      const sendEmail = vi.fn()

      await expect(
        sendTrackedInvoiceEmail({ ...makeInput(supabase, makeEmailService(sendEmail)), archivedDocument }),
      ).rejects.toBeInstanceOf(InvoiceDeliverySnapshotError)
      expect(sendEmail).not.toHaveBeenCalled()
      expect(mockDeleteDocument).not.toHaveBeenCalled()
    })
  })

  it('returns the reservation selected by the privileged RPC', async () => {
    const { supabase } = makeSupabase({
      reserveData: 'delivery-existing',
    })

    await expect(reserveInvoiceDelivery({
      supabase,
      companyId: 'company-1',
      userId: 'user-1',
      invoiceId: 'invoice-1',
    })).resolves.toBe('delivery-existing')
  })

  it('releases a reservation for the person who made it', async () => {
    const { rpcSpy } = makeSupabase({})

    await releaseInvoiceDelivery({ companyId: 'company-1', userId: 'user-1', deliveryId: 'delivery-1' })
    expect(rpcSpy).toHaveBeenCalledWith('release_invoice_delivery', {
      p_company_id: 'company-1',
      p_delivery_id: 'delivery-1',
      p_actor_user_id: 'user-1',
    })
  })

  it('a release that fails never replaces the answer of the send', async () => {
    makeSupabase({ releaseError: { message: 'connection lost' } })

    await expect(
      releaseInvoiceDelivery({ companyId: 'company-1', userId: 'user-1', deliveryId: 'delivery-1' }),
    ).resolves.toBeUndefined()
  })

  it('records manual delivery without inventing recipient or content details', async () => {
    const manualDelivery = {
      id: 'delivery-1',
      channel: 'manual',
      status: 'marked_sent',
    }
    const { supabase, rpcSpy } = makeSupabase({ manualData: manualDelivery })

    await recordManualInvoiceDelivery({
      supabase,
      companyId: 'company-1',
      userId: 'user-1',
      invoiceId: 'invoice-1',
      sentAt: '2026-07-22T10:30:00.000Z',
    })

    expect(rpcSpy).toHaveBeenCalledWith('record_manual_invoice_delivery', {
      p_company_id: 'company-1',
      p_actor_user_id: 'user-1',
      p_invoice_id: 'invoice-1',
      p_sent_at: '2026-07-22T10:30:00.000Z',
    })
  })
})

describe('imported invoice originals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('records the imported PDF through the service-only RPC', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 'delivery-import-1', error: null })
    mockCreateServiceClient.mockReturnValue({ rpc })

    await expect(recordImportedInvoiceDelivery({
      companyId: 'company-1',
      userId: 'user-1',
      invoiceId: 'invoice-1',
      provider: 'fortnox',
      providerMessageId: 'invoice:1001:invoice-1',
      documentId: 'document-1',
    })).resolves.toBe('delivery-import-1')

    // Only references: the RPC reads file name, type and hash from the stored document.
    expect(rpc).toHaveBeenCalledWith('record_imported_invoice_delivery', {
      p_company_id: 'company-1',
      p_invoice_id: 'invoice-1',
      p_actor_user_id: 'user-1',
      p_provider: 'fortnox',
      p_provider_message_id: 'invoice:1001:invoice-1',
      p_document_attachment_id: 'document-1',
    })
  })

  it('answers null when the invoice already holds its imported original', async () => {
    mockCreateServiceClient.mockReturnValue({ rpc: vi.fn().mockResolvedValue({ data: null, error: null }) })

    await expect(recordImportedInvoiceDelivery({
      companyId: 'company-1',
      userId: 'user-1',
      invoiceId: 'invoice-1',
      provider: 'fortnox',
      providerMessageId: 'invoice:1001:invoice-1',
      documentId: 'document-1',
    })).resolves.toBeNull()
  })

  it('throws when the RPC refuses, so the caller can discard its unlinked copy', async () => {
    mockCreateServiceClient.mockReturnValue({
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'invoice not found in company' } }),
    })

    await expect(recordImportedInvoiceDelivery({
      companyId: 'company-1',
      userId: 'user-1',
      invoiceId: 'invoice-1',
      provider: 'fortnox',
      providerMessageId: 'invoice:1001:invoice-1',
      documentId: 'document-1',
    })).rejects.toBeInstanceOf(InvoiceDeliverySnapshotError)
  })

  it('lists every invoice with an imported original in the company, whoever imported it', async () => {
    const filters: Array<[string, unknown]> = []
    const node = {
      select: () => node,
      eq: (column: string, value: unknown) => {
        filters.push([column, value])
        return node
      },
      order: () => node,
      range: () => Promise.resolve({
        data: [
          { id: 'd1', invoice_id: 'invoice-1' },
          { id: 'd2', invoice_id: 'invoice-2' },
        ],
        error: null,
      }),
    }
    const from = vi.fn(() => node)
    mockCreateServiceClient.mockReturnValue({ from })

    const invoiceIds = await fetchInvoicesWithImportedCopy('company-1')

    expect([...invoiceIds]).toEqual(['invoice-1', 'invoice-2'])
    expect(from).toHaveBeenCalledWith('invoice_deliveries')
    expect(filters).toEqual([['company_id', 'company-1'], ['channel', 'import']])
  })
})

describe('countImportedCopiesOnInvoiceOnly', () => {
  const service = (answer: { count: number | null; error: { message: string; code: string } | null }) => {
    const calls: unknown[][] = []
    const node = {
      select: (...args: unknown[]) => (calls.push(['select', ...args]), node),
      eq: (...args: unknown[]) => (calls.push(['eq', ...args]), node),
      is: (...args: unknown[]) => (calls.push(['is', ...args]), Promise.resolve(answer)),
    }
    const from = vi.fn(() => node)
    mockCreateServiceClient.mockReturnValue({ from })
    return { calls, from }
  }

  it("counts the provider's imported copies whose document is on no verifikat", async () => {
    const { calls, from } = service({ count: 46, error: null })

    expect(await countImportedCopiesOnInvoiceOnly('company-1', 'visma')).toBe(46)
    expect(from).toHaveBeenCalledWith('invoice_deliveries')
    expect(calls).toEqual([
      ['select', 'id, document_attachments!inner(journal_entry_id)', { count: 'exact', head: true }],
      ['eq', 'company_id', 'company-1'],
      ['eq', 'channel', 'import'],
      ['eq', 'provider', 'visma'],
      ['is', 'document_attachments.journal_entry_id', null],
    ])
  })

  it('never answers a failed read as none', async () => {
    service({ count: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    await expect(countImportedCopiesOnInvoiceOnly('company-1', 'visma')).rejects.toThrow('statement timeout')
  })
})
