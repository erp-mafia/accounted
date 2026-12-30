import { renderInvoicePdfBuffer } from '@/lib/invoices/render-invoice-pdf'
import { invoiceMailCompany } from '@/lib/email/invoice-email-look'
import { dbError } from '@/lib/errors/db-error'
import { noMailDomains, noMailDomainsMeanwhile, noMailWarnings } from '@/lib/email/no-mail-domains'
import { getEmailService } from '@/lib/email/service'
import { sendOutcome } from '@/lib/email/send-outcome'
import { resolveInvoiceSender } from '@/lib/email/invoice-sender'
import {
  generatePaymentConfirmationEmailHtml,
  generatePaymentConfirmationEmailSubject,
  generatePaymentConfirmationEmailText,
} from '@/lib/email/invoice-templates'
import { paymentConfirmationPdfFilename } from '@/lib/invoices/pdf-filename'
import { withPaymentOre } from '@/lib/invoices/paid-by-customer'
import { isPaymentConfirmationEligible } from '@/lib/invoices/payment-confirmation'
import {
  EMAIL_PATTERN,
  exceedsInvoiceEmailRecipientLimit,
  invoiceEmailRecipientCount,
  fixedInvoiceEmailRecipients,
  resolveInvoiceReplyTo,
} from '@/lib/invoices/email-recipients'
import {
  hasRequiredInvoicePaymentAccount,
  invoiceRequiresPaymentAccount,
} from '@/lib/cash-accounts/invoice-payment-accounts'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { claimFreeEmails, freeEmailLimitRefusal, releaseFreeEmails } from '@/lib/usage/free-email'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { CompanySettings, Customer, Invoice, InvoiceItem } from '@/types'

export interface PaymentConfirmationSent {
  invoice_id: string
  invoice_number: string | null
  sent_to: string
  message_id: string | null
  recipient_counts: { to: number; cc: number }
  /** What the sender should look at; never a reason it was not sent. */
  warnings?: Array<{ code: string; message: string }>
}

/**
 * Emails the customer a betalningsbekräftelse (#1693): the paid re-render of
 * the faktura (BETALD stamp, "Betalt / Att betala: 0") attached to a short
 * confirmation mail. A kontantfaktura reaches the customer this way: it is
 * issued paid (mark-sent with paid_at_issue), then this mails it. Same email
 * service, recipients and branding as the invoice send, but deliberately
 * none of its side effects: the invoice status, sent_at, journal entries and
 * the delivery history are untouched. The delivery history records what was
 * sent as the invoice, and a later confirmation must never be mistaken for
 * that file, so this writes nothing to the database and logs the send.
 *
 * Shared by the invoice page (POST /api/invoices/[id]/send-payment-confirmation)
 * and the v1 operation invoices.send-payment-confirmation. `senderEmail` is
 * the signed-in person's address, the last Reply-To fallback on the page; a
 * key has none, as on the v1 invoice send. A dry run makes every check and
 * renders and sends nothing.
 */
export async function sendInvoicePaymentConfirmation(
  ctx: OperationContext,
  invoiceId: string,
  options: { dryRun: boolean; senderEmail?: string | null } = { dryRun: false },
): Promise<OperationOutcome<PaymentConfirmationSent>> {
  const { supabase, companyId, log } = ctx
  const opLog = log.child({ invoiceId })

  // The sandbox must never deliver a real email to a real customer.
  if (await isSandboxCompany(supabase, companyId)) {
    return { ok: false, code: 'INVOICE_PAYMENT_CONFIRMATION_SANDBOX' }
  }
  // Every plan emails: without email_send, up to the month's free emails
  // (lib/usage/free-email.ts), read here before anything else is read.
  const emailLimit = await freeEmailLimitRefusal(companyId)
  if (emailLimit) return emailLimit

  const emailService = await getEmailService()
  if (!emailService.isConfigured()) return { ok: false, code: 'INVOICE_SEND_EMAIL_NOT_CONFIGURED' }

  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .select(`
      *,
      customer:customers(*),
      items:invoice_items(*)
    `)
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (invoiceError && invoiceError.code !== '22P02') throw dbError(invoiceError, 'Failed to read the invoice for the payment confirmation')
  if (!invoice) return { ok: false, code: 'INVOICE_PAID_NOT_FOUND' }

  if (!isPaymentConfirmationEligible(invoice as Invoice)) {
    return {
      ok: false,
      code: 'INVOICE_PAYMENT_CONFIRMATION_NOT_PAID',
      details: { currentStatus: (invoice as Invoice).status },
    }
  }

  const customer = invoice.customer as Customer | null
  if (!customer?.email?.trim() || !EMAIL_PATTERN.test(customer.email.trim())) {
    return { ok: false, code: 'INVOICE_SEND_NO_CUSTOMER_EMAIL', details: { customerId: customer?.id ?? null } }
  }

  const { data: company, error: companyError } = await supabase
    .from('company_settings')
    .select('*')
    .eq('company_id', companyId)
    .maybeSingle()

  if (companyError) throw dbError(companyError, 'Failed to read the company settings for the payment confirmation')
  if (!company) return { ok: false, code: 'INVOICE_SEND_COMPANY_SETTINGS_MISSING' }

  // The paid copy still prints the payment block, so it needs the same
  // account data the invoice render does.
  const paymentAccountRequired = invoiceRequiresPaymentAccount(invoice as Invoice)
  if (!hasRequiredInvoicePaymentAccount(company as CompanySettings, invoice as Invoice)) {
    return {
      ok: false,
      code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
      details: { currency: (invoice as Invoice).currency },
    }
  }

  // Same fixed routing as the invoice send (company/customer CC and BCC,
  // the company's own copy). No per-request recipients: this is a
  // one-click resend of a document the customer already has a right to.
  const recipients = fixedInvoiceEmailRecipients(company, customer)
  if (recipients.to.length === 0) {
    return { ok: false, code: 'INVOICE_SEND_NO_CUSTOMER_EMAIL', details: { customerId: customer.id } }
  }
  if (exceedsInvoiceEmailRecipientLimit(recipients)) {
    return {
      ok: false,
      code: 'INVOICE_SEND_TOO_MANY_RECIPIENTS',
      details: { recipient_count: invoiceEmailRecipientCount(recipients) },
    }
  }

  const recipientCounts = { to: recipients.to.length, cc: recipients.cc.length }
  // Never a blind copy: the answer reaches people who do not see them.
  const namedRecipients = [...recipients.to, ...recipients.cc]
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number,
        sent_to: customer.email,
        recipient_counts: recipientCounts,
        attachment: paymentConfirmationPdfFilename(invoice.invoice_number),
        ...noMailWarnings(await noMailDomains(namedRecipients), 'payment confirmation'),
      },
    }
  }

  const knownNoMail = noMailDomainsMeanwhile(namedRecipients)

  const items = (invoice.items as InvoiceItem[]).sort((a, b) => a.sort_order - b.sort_order)
  // What the customer paid, read once: the mail and the attached PDF state it.
  const paidInvoice = await withPaymentOre(supabase, companyId, invoice as Invoice)

  let pdfBuffer: Buffer
  try {
    // The PAID re-render: the resolver gives a paid invoice no QR code
    // (not_payable), so the confirmation never carries a pay-again code.
    pdfBuffer = (
      await renderInvoicePdfBuffer({
        supabase,
        companyId,
        invoice: paidInvoice,
        customer,
        items,
        company: company as CompanySettings,
        paymentAccountRequired,
      })
    ).buffer
  } catch (err) {
    opLog.error('payment confirmation PDF render failed', err as Error)
    return { ok: false, code: 'INVOICE_PDF_RENDER_FAILED' }
  }

  const replyTo = resolveInvoiceReplyTo(company as CompanySettings, options.senderEmail)
  const emailData = {
    invoice: paidInvoice,
    customer,
    company: await invoiceMailCompany(company as CompanySettings, { supabase, companyId, invoice: paidInvoice }),
    replyTo,
  }

  // The email's place in the month's free emails, claimed just before the
  // provider so sends at the same moment never pass the limit together
  // (lib/usage/free-email.ts); a company with email_send claims nothing.
  const claimed = await claimFreeEmails(companyId)
  if (!claimed.ok) return claimed
  const result = await emailService.sendEmail({
    to: recipients.to,
    cc: recipients.cc,
    bcc: recipients.bcc,
    subject: generatePaymentConfirmationEmailSubject(emailData),
    html: generatePaymentConfirmationEmailHtml(emailData),
    text: generatePaymentConfirmationEmailText(emailData),
    replyTo,
    fromName: company.company_name,
    from: await resolveInvoiceSender(supabase, companyId, company.company_name),
    attachments: [
      {
        filename: paymentConfirmationPdfFilename(invoice.invoice_number),
        content: pdfBuffer,
        contentType: 'application/pdf',
      },
    ],
  })

  if (!result.success) {
    opLog.error('email provider failed to send payment confirmation', new Error(result.error || 'Unknown'))
    // Only a refusal says that nothing went out. Anything else may have
    // reached the customer, and the answer must not invite a second one.
    if (sendOutcome(result) === 'unknown') return { ok: false, code: 'INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED' }
    await releaseFreeEmails(claimed.claim)
    return { ok: false, code: 'INVOICE_SEND_PROVIDER_FAILED', details: { retryable: true } }
  }

  // The delivery history has no kind column for confirmations, and writing
  // one there as an email delivery would make it the "sent invoice" to the
  // archive logic. Logged instead; a typed history entry is a follow-up.
  opLog.info('payment confirmation sent', {
    userId: ctx.userId,
    invoiceNumber: invoice.invoice_number,
    messageId: result.messageId,
    recipientCounts,
  })

  return {
    ok: true,
    data: {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      sent_to: customer.email,
      message_id: result.messageId ?? null,
      recipient_counts: recipientCounts,
      ...noMailWarnings(knownNoMail(), 'payment confirmation'),
    },
  }
}
