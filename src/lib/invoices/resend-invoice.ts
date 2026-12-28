import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import type { EmailService } from '@/lib/email/service'
import { sendOutcome } from '@/lib/email/send-outcome'
import type { Logger } from '@/lib/logger'
import { resolveInvoiceSender } from '@/lib/email/invoice-sender'
import {
  generateInvoiceEmailHtml,
  generateInvoiceEmailSubject,
  generateInvoiceEmailText,
} from '@/lib/email/invoice-templates'
import { resolveInvoiceEmailLogo } from '@/lib/email/invoice-email-logo'
import {
  EMAIL_PATTERN,
  exceedsInvoiceEmailRecipientLimit,
  invoiceEmailRecipientCount,
  resolveInvoiceEmailRecipients,
  resolveInvoiceReplyTo,
} from '@/lib/invoices/email-recipients'
import { loadArchivedInvoicePdf } from '@/lib/invoices/archived-invoice-pdf'
import { loadInvoiceEmailAttachments } from '@/lib/invoices/invoice-attachments'
import { invoiceLacksCustomer } from '@/lib/invoices/invoice-customer'
import {
  InvoiceDeliverySnapshotError,
  releaseInvoiceDelivery,
  reserveInvoiceDelivery,
  sendTrackedInvoiceEmail,
} from '@/lib/invoices/invoice-deliveries'
import { invoiceCopyEmail, isInvoiceResendEligible } from '@/lib/invoices/resend-eligibility'
import { renderStoredInvoicePdf } from '@/lib/invoices/stored-invoice-pdf'
import type { CompanySettings, Customer, Invoice } from '@/types'

/**
 * Which PDF a copy carried: the archived file of the earlier email, or a
 * fresh render (the download's PDF) for an invoice never emailed from here.
 */
export type ResendPdfSource = 'archived' | 'rendered'

export type ResendInvoiceResult =
  | {
      ok: true
      deliveryId: string
      messageId?: string
      recipientCounts: { to: number; cc: number }
      pdfSource: ResendPdfSource
      trackingWarning?: string
    }
  | { ok: false; code: string; details?: Record<string, unknown> }

function fail(code: string, details?: Record<string, unknown>): ResendInvoiceResult {
  return details ? { ok: false, code, details } : { ok: false, code }
}

/**
 * Email an issued invoice to the customer again (crm#1339): "Skicka igen".
 *
 * When Accounted emailed it, the attachment is the exact file the customer
 * was first emailed, read from the archive and checked against its stored
 * SHA-256, never a re-render: a re-render reads today's invoice, customer and
 * company rows and can be a different document under the same number
 * (lib/invoices/invoice-pdf-source.ts). An archive that cannot be read is
 * refused, never replaced by a re-render.
 *
 * When it was marked sent by hand and never emailed from here, there is no
 * such file: an unpaid faktura whose render is the invoice is then emailed
 * with a fresh render, the PDF the download gives (renderStoredInvoicePdf),
 * and the person is told so before the send. The same goes for one whose
 * email the provider refused after it was booked, but that email is the
 * customer's first, so it goes as an ordinary invoice email and not as a copy
 * (InvoiceCopyEmail.firstEmail). Anything else without one is
 * refused (isFreshCopyEligible): a kreditfaktura, a self-billed or registered
 * invoice, one that may have been emailed without a row or whose email is
 * still pending. The fresh copy's delivery never counts as the issued file
 * (latestSentDeliveryDocumentId).
 *
 * Same recipients as the invoice send (the customer, the company's and the
 * customer's fixed CC and BCC) and the files the invoice carries. A copy's
 * subject is marked "Kopia:" and the message says it is a copy, and when the original
 * went out when Accounted sent it. The send is recorded as a new email
 * delivery pointing at the archived document, or at the fresh render, which
 * the delivery archives as it does on every send. Nothing else changes: no
 * status, no sent_at, no verifikat, no event, and no reminder (a påminnelse
 * is its own flow with its own fee and wording).
 */
export async function resendInvoiceEmail(args: {
  supabase: SupabaseClient
  emailService: EmailService
  companyId: string
  userId: string
  userEmail?: string | null
  invoiceId: string
  log: Logger
}): Promise<ResendInvoiceResult> {
  const { supabase, emailService, companyId, userId, invoiceId, log } = args

  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    // The rows only say whether the invoice has a render of its own (isFreshCopyEligible).
    .select('*, customer:customers(*), items:invoice_items(id)')
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (invoiceError && invoiceError.code !== '22P02') throw dbError(invoiceError, 'Failed to read the invoice to send again')
  if (!invoice) return fail('INVOICE_NOT_FOUND')

  if (!isInvoiceResendEligible(invoice as Invoice)) {
    return fail('INVOICE_RESEND_NOT_ELIGIBLE', { currentStatus: (invoice as Invoice).status })
  }

  if (invoiceLacksCustomer(invoice)) return fail('INVOICE_CUSTOMER_MISSING')
  const customer = invoice.customer as Customer
  if (!customer.email?.trim() || !EMAIL_PATTERN.test(customer.email.trim())) {
    return fail('INVOICE_SEND_NO_CUSTOMER_EMAIL', { customerId: customer.id })
  }

  const archive = await loadArchivedInvoicePdf(supabase, companyId, invoiceId, log)
  const fresh =
    !archive.ok && archive.code === 'INVOICE_RESEND_NO_ARCHIVED_COPY'
      ? invoiceCopyEmail(invoice as Invoice, (invoice as Invoice).items, archive.history)
      : null
  const firstEmail = fresh?.source === 'rendered' && fresh.firstEmail
  let pdf: {
    source: ResendPdfSource
    filename: string
    bytes: Buffer
    archived: { deliveryId: string; sentAt: string | null; document: { id: string; sha256Hash: string } } | null
  }
  if (archive.ok) {
    pdf = {
      source: 'archived',
      filename: archive.value.filename,
      bytes: Buffer.from(archive.value.bytes),
      archived: {
        deliveryId: archive.value.delivery.id,
        sentAt: archive.value.delivery.sent_at,
        document: archive.value.document,
      },
    }
  } else if (fresh?.source === 'rendered') {
    // Never emailed from here (marked sent by hand, or its email failed): the
    // PDF the download gives, rendered now.
    const rendered = await renderStoredInvoicePdf(supabase, companyId, invoiceId, log)
    if (!rendered.ok) {
      return rendered.code === 'DB_ERROR'
        ? fail('INVOICE_PDF_RENDER_FAILED')
        : fail(rendered.code === 'NOT_FOUND' ? 'INVOICE_NOT_FOUND' : rendered.code, rendered.details)
    }
    pdf = { source: 'rendered', filename: rendered.filename, bytes: rendered.buffer, archived: null }
  } else {
    return fail(archive.code)
  }

  const { data: company, error: companyError } = await supabase
    .from('company_settings')
    .select('*')
    .eq('company_id', companyId)
    .maybeSingle()
  if (companyError) throw dbError(companyError, 'Failed to read the company settings to send the invoice again')
  if (!company) return fail('INVOICE_SEND_COMPANY_SETTINGS_MISSING')

  const recipients = resolveInvoiceEmailRecipients({
    to: customer.email,
    configuredCc: company.invoice_email_cc_addresses,
    configuredBcc: company.invoice_email_bcc_addresses,
    customerCc: customer.invoice_email_cc_addresses,
    customerBcc: customer.invoice_email_bcc_addresses,
  })
  if (recipients.to.length === 0) {
    return fail('INVOICE_SEND_NO_CUSTOMER_EMAIL', { customerId: customer.id })
  }
  if (exceedsInvoiceEmailRecipientLimit(recipients)) {
    return fail('INVOICE_SEND_TOO_MANY_RECIPIENTS', {
      recipient_count: invoiceEmailRecipientCount(recipients),
    })
  }

  // Every email delivery of an invoice carries its files (crm#1269).
  const extraAttachments = await loadInvoiceEmailAttachments(supabase, companyId, invoiceId)
  if (!extraAttachments.ok) return fail(extraAttachments.code)

  let deliveryId: string
  try {
    deliveryId = await reserveInvoiceDelivery({ supabase, companyId, userId, invoiceId })
  } catch (err) {
    log.error('resend: failed to reserve the delivery', err as Error)
    return fail('INVOICE_SEND_SNAPSHOT_FAILED', {
      retryable: err instanceof InvoiceDeliverySnapshotError,
    })
  }

  const replyTo = resolveInvoiceReplyTo(company as CompanySettings, args.userEmail)
  const emailData = {
    invoice: invoice as Invoice,
    customer,
    company: company as CompanySettings,
    replyTo,
    // A fresh render names no send date: Accounted never saw the original go
    // out. The first email of an invoice is no copy at all.
    ...(firstEmail ? {} : { copyOf: { sentAt: pdf.archived?.sentAt ?? null } }),
    logo: await resolveInvoiceEmailLogo(company as CompanySettings),
  }

  let result
  try {
    result = await sendTrackedInvoiceEmail({
      supabase,
      emailService,
      companyId,
      userId,
      invoiceId,
      deliveryId,
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject: generateInvoiceEmailSubject(emailData),
      html: generateInvoiceEmailHtml(emailData),
      text: generateInvoiceEmailText(emailData),
      replyTo,
      fromName: company.company_name,
      from: await resolveInvoiceSender(supabase, companyId, company.company_name),
      filename: pdf.filename,
      pdfBuffer: pdf.bytes,
      extraAttachments: extraAttachments.value,
      // A fresh render is archived by this delivery, as every send archives its file.
      ...(pdf.archived ? { archivedDocument: pdf.archived.document } : {}),
    })
  } catch (err) {
    // Thrown before the email was handed over. Once captured, nothing is released.
    await releaseInvoiceDelivery({ companyId, userId, deliveryId })
    log.error('resend: failed to persist the delivery snapshot', err as Error)
    return fail('INVOICE_SEND_SNAPSHOT_FAILED', {
      retryable: err instanceof InvoiceDeliverySnapshotError,
    })
  }

  const outcome = sendOutcome(result)
  if (outcome !== 'sent') {
    log.error('resend: email provider failed', new Error(result.error || 'Unknown'), {
      deliveryId: result.deliveryId,
      trackingWarning: result.trackingWarning,
      outcome,
    })
    return outcome === 'unknown'
      ? fail('INVOICE_SEND_UNCONFIRMED')
      : fail('INVOICE_SEND_PROVIDER_FAILED', { retryable: true })
  }

  if (result.trackingWarning) {
    log.warn('resend: delivery snapshot not finalised', {
      deliveryId: result.deliveryId,
      warning: result.trackingWarning,
    })
  }

  log.info('invoice resent', {
    deliveryId: result.deliveryId,
    messageId: result.messageId,
    pdfSource: pdf.source,
    firstEmail,
    originalDeliveryId: pdf.archived?.deliveryId ?? null,
    recipientCounts: { to: recipients.to.length, cc: recipients.cc.length },
  })

  return {
    ok: true,
    deliveryId: result.deliveryId,
    messageId: result.messageId,
    recipientCounts: { to: recipients.to.length, cc: recipients.cc.length },
    pdfSource: pdf.source,
    ...(result.trackingWarning ? { trackingWarning: result.trackingWarning } : {}),
  }
}
