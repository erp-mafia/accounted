import type { SupabaseClient } from '@supabase/supabase-js'
import type { CompanySettings, Currency, Customer, InvoiceItem, SalesOrder } from '@/types'
import type { PrintedPdfInvoice } from '@/lib/invoices/pdf-template'
import type { Logger } from '@/lib/logger'
import { computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import { getEmailService } from '@/lib/email/service'
import { sendOutcome } from '@/lib/email/send-outcome'
import { getSenderForCompany } from '@/lib/email/brand-sender'
import { resolveInvoiceSender } from '@/lib/email/invoice-sender'
import {
  generateInvoiceEmailHtml,
  generateInvoiceEmailSubject,
  generateInvoiceEmailText,
  invoiceEmailMessage,
  type InvoiceEmailData,
} from '@/lib/email/invoice-templates'
import { resolveInvoiceEmailLook } from '@/lib/email/invoice-email-look'
import {
  EMAIL_PATTERN,
  exceedsInvoiceEmailRecipientLimit,
  invoiceEmailRecipientCount,
  resolveInvoiceEmailRecipients,
  resolveInvoiceReplyTo,
} from '@/lib/invoices/email-recipients'
import { invoicePdfFilename } from '@/lib/invoices/pdf-filename'
import { roundOre, sumOre } from '@/lib/money'
import { renderInvoicePdfBuffer } from '@/lib/invoices/render-invoice-pdf'
import { smallBusinessExemptionApplies } from '@/lib/invoices/small-business-exemption'
import { deriveInvoiceVatHeader, resolveInvoiceVatRules, type VatRule } from '@/lib/invoices/vat-rules'
import { claimFreeEmails, freeEmailLimitRefusal, releaseFreeEmails } from '@/lib/usage/free-email'
import { customerVatChanged } from './customer-vat'
import { ensureSalesOrderNumber } from './ensure-order-number'
import { normalizeSalesOrderLines } from './lines'
import { loadSalesOrder } from './load'
import { fail, failDb, type ServiceResult } from './result'
import { requireSalesOrderVat } from './vat-statement'

/**
 * The order confirmation (orderbekräftelse) of a confirmed kundorder: the
 * order as a PDF, and the email that sends it. It books nothing, takes no
 * number of its own and leaves the order's status and quantities alone; the
 * one thing a send writes is sales_orders.confirmation_sent_at.
 *
 * The PDF and the email are the invoice's own templates, as for a quote, with
 * document_type 'order_confirmation'. The order is laid out as the invoice it
 * will become: the same VAT treatment and notice (deriveInvoiceVatHeader), and
 * no VAT from a seller that is not VAT-registered, whatever rate the order
 * line holds, since buildInvoiceWriteData charges none.
 *
 * The order's Anteckningar stay off it: nothing in the order form says they
 * reach the customer, and the invoice does not carry them either.
 */
export interface OrderConfirmation {
  order: SalesOrder
  customer: Customer
  company: CompanySettings
  invoice: PrintedPdfInvoice
  items: InvoiceItem[]
}

/** The order as the document the invoice templates read. */
export function orderConfirmationDocument(
  order: SalesOrder,
  customer: Customer,
  company: CompanySettings,
  /** The order's VAT treatment for this customer. */
  vatRules: VatRule,
): { invoice: PrintedPdfInvoice; items: InvoiceItem[] } {
  const vatRegistered = company.vat_registered !== false
  const items = (order.items ?? []).map((item): InvoiceItem => {
    const vatRate = item.line_type === 'text' || !vatRegistered ? 0 : item.vat_rate
    return {
      id: item.id,
      invoice_id: order.id,
      sort_order: item.sort_order,
      line_type: item.line_type,
      description: item.description,
      quantity: item.quantity,
      unit: item.unit,
      unit_price: item.unit_price,
      discount_percent: item.discount_percent,
      line_total: item.line_total,
      vat_rate: vatRate,
      vat_amount: computeLineVat(item.line_total, vatRate),
      created_at: item.created_at,
    }
  })
  const amountLines = items.filter((item) => item.line_type !== 'text')
  const lineRates = [...new Set(amountLines.map((item) => item.vat_rate ?? 0))]
  // The totals of the rows it prints, summed as the invoice sums them
  // (buildInvoiceWriteData), not the order's header: an order edit that saved
  // its header and then failed on a line leaves the two apart (write.ts), and
  // the document must not state amounts its rows do not add up to.
  const subtotal = sumOre(amountLines.map((item) => item.line_total))
  const vatAmount = sumOre(amountLines.map((item) => item.vat_amount ?? 0))
  const vatHeader = deriveInvoiceVatHeader(
    vatRules,
    lineRates,
    {
      vatRegistered,
      smallBusinessExemption: smallBusinessExemptionApplies(
        company.vat_small_business_exemption === true,
        customer,
        order.items ?? [],
      ),
    },
  )

  const invoice = {
    id: order.id,
    user_id: order.user_id,
    customer_id: customer.id,
    document_type: 'order_confirmation',
    status: 'sent',
    invoice_number: order.order_number,
    invoice_date: order.order_date,
    // An order has no due date; the templates print none.
    due_date: order.order_date,
    delivery_date: order.requested_delivery_date,
    currency: order.currency as Currency,
    exchange_rate: null,
    exchange_rate_date: null,
    subtotal,
    subtotal_sek: null,
    vat_amount: vatAmount,
    vat_amount_sek: null,
    total: roundOre(subtotal + vatAmount),
    total_sek: null,
    vat_treatment: vatHeader.vat_treatment,
    vat_rate: lineRates.length > 1 ? null : (lineRates[0] ?? 0),
    moms_ruta: vatHeader.moms_ruta,
    reverse_charge_text: vatHeader.reverse_charge_text,
    your_reference: order.your_reference,
    our_reference: order.our_reference,
    invoice_marking: order.invoice_marking,
    invoice_design_id: order.invoice_design_id ?? null,
    notes: null,
    default_dimensions: order.default_dimensions,
    payment_details: null,
    // The order's exact total, as the order page shows it.
    ore_rounding: false,
    credited_invoice_id: null,
    converted_from_id: null,
    paid_at: null,
    paid_amount: null,
    deduction_total: 0,
    created_at: order.created_at,
    updated_at: order.updated_at,
  } as PrintedPdfInvoice
  return { invoice, items }
}

/**
 * The order, its customer, the company and the document, or why it has no
 * confirmation. allocateNumber is for the send only: a read (the PDF, the
 * email preview) writes nothing, so a role that may only read gets the
 * document of an order whose number was never allocated, marked as a preview.
 */
export async function loadOrderConfirmation(
  supabase: SupabaseClient,
  companyId: string,
  orderId: string,
  { allocateNumber = false }: { allocateNumber?: boolean } = {},
): Promise<ServiceResult<{ confirmation: OrderConfirmation }>> {
  const loaded = await loadSalesOrder(supabase, companyId, orderId)
  if (!loaded.ok) return loaded
  const { order } = loaded
  // A draft is not confirmed yet, a cancelled order confirms nothing, and a
  // completed one is already on its invoices, which say what the customer pays.
  if (order.status !== 'confirmed') {
    return fail('SALES_ORDER_INVALID_STATE', { status: order.status, action: 'confirmation' })
  }
  const customer = order.customer
  if (!customer) return fail('SALES_ORDER_CUSTOMER_MISSING')
  const vatChanged = customerVatChanged(order, customer)
  if (vatChanged) return vatChanged
  const vat = requireSalesOrderVat(order, customer)
  if (!vat.ok) return vat
  const resolvedVat = resolveInvoiceVatRules(customer, vat.statement)
  if (!resolvedVat.ok) return fail(resolvedVat.code, resolvedVat.details)
  // A rate the treatment does not permit is refused here as on the invoice:
  // an order from before the statement was recorded can have one.
  const lines = normalizeSalesOrderLines(order.items ?? [], customer, vat.statement)
  if (!lines.ok) return fail(lines.code, lines.details)
  // createSalesOrder keeps an order whose number could not be allocated. The
  // email names the order, so it gets its number at the send at the latest.
  if (!order.order_number && allocateNumber) {
    try {
      order.order_number = await ensureSalesOrderNumber(supabase, companyId, orderId)
    } catch (err) {
      return failDb(err)
    }
  }

  const { data: company, error } = await supabase
    .from('company_settings')
    .select('*')
    .eq('company_id', companyId)
    .maybeSingle<CompanySettings>()
  if (error) return failDb(error)
  if (!company) return fail('INVOICE_SEND_COMPANY_SETTINGS_MISSING')

  return {
    ok: true,
    confirmation: { order, customer, company, ...orderConfirmationDocument(order, customer, company, resolvedVat.rules) },
  }
}

/** Renders the confirmation and names the file. Throws when the render fails. */
export async function renderOrderConfirmationPdf(
  supabase: SupabaseClient,
  companyId: string,
  { order, customer, company, invoice, items }: OrderConfirmation,
): Promise<{ buffer: Buffer; filename: string }> {
  const { buffer } = await renderInvoicePdfBuffer({ supabase, companyId, invoice, customer, items, company })
  return {
    buffer,
    filename: invoicePdfFilename({
      companyName: company.company_name,
      customerName: customer.name,
      invoiceNumber: order.order_number,
      invoiceId: order.id,
      invoiceDate: order.order_date,
      documentType: 'order_confirmation',
    }),
  }
}

function confirmationEmailData(
  { customer, company, invoice }: OrderConfirmation,
  senderEmail: string | null | undefined,
  overrides?: InvoiceEmailData['overrides'],
): InvoiceEmailData {
  return { invoice, customer, company, replyTo: resolveInvoiceReplyTo(company, senderEmail) ?? null, overrides }
}

/** The subject and message the confirmation is emailed with, unless this send has its own. */
export function orderConfirmationEmailText(
  confirmation: OrderConfirmation,
  senderEmail: string | null | undefined,
): { subject: string; message: string } {
  const data = confirmationEmailData(confirmation, senderEmail)
  return { subject: generateInvoiceEmailSubject(data), message: invoiceEmailMessage(data) }
}

export interface OrderConfirmationSent {
  sent_to: string
  sent_at: string
  /** False when the email went out but the time could not be saved on the order. */
  recorded: boolean
}

/**
 * Emails the confirmation to the customer, with the mail service, recipients
 * and branding of the invoice send. It can be sent again, for an order that
 * changed or a mail that never arrived. The caller has refused the sandbox.
 */
export async function sendOrderConfirmation(
  supabase: SupabaseClient,
  params: {
    companyId: string
    orderId: string
    /** The signed-in person's address: the last Reply-To fallback. */
    senderEmail?: string | null
    overrides?: InvoiceEmailData['overrides']
    log: Logger
  },
): Promise<ServiceResult<{ sent: OrderConfirmationSent }>> {
  const { companyId, orderId, log } = params
  // Every plan emails: without email_send, up to the month's free emails.
  const emailLimit = await freeEmailLimitRefusal(companyId)
  if (emailLimit) return emailLimit
  const emailService = await getEmailService()
  if (!emailService.isConfigured()) return fail('INVOICE_SEND_EMAIL_NOT_CONFIGURED')

  const loaded = await loadOrderConfirmation(supabase, companyId, orderId, { allocateNumber: true })
  if (!loaded.ok) return loaded
  const { confirmation } = loaded
  const { customer, company } = confirmation

  const address = customer.email?.trim() ?? ''
  if (!EMAIL_PATTERN.test(address)) return fail('INVOICE_SEND_NO_CUSTOMER_EMAIL', { customerId: customer.id })
  const recipients = resolveInvoiceEmailRecipients({
    to: address,
    configuredCc: company.invoice_email_cc_addresses,
    configuredBcc: company.invoice_email_bcc_addresses,
    customerCc: customer.invoice_email_cc_addresses,
    customerBcc: customer.invoice_email_bcc_addresses,
  })
  if (exceedsInvoiceEmailRecipientLimit(recipients)) {
    return fail('INVOICE_SEND_TOO_MANY_RECIPIENTS', { recipient_count: invoiceEmailRecipientCount(recipients) })
  }

  let pdf: { buffer: Buffer; filename: string }
  try {
    pdf = await renderOrderConfirmationPdf(supabase, companyId, confirmation)
  } catch (err) {
    log.error('order confirmation PDF render failed', err as Error)
    return fail('SALES_ORDER_CONFIRMATION_PDF_FAILED')
  }

  const emailData = {
    ...confirmationEmailData(confirmation, params.senderEmail, params.overrides),
    ...(await resolveInvoiceEmailLook(company, { supabase, companyId, invoice: confirmation.invoice })),
  }
  // The invoice mail's sender: the company by name, from its own verified
  // address, else the brand's, else the platform's.
  const brandSender = await getSenderForCompany(companyId)
  const from = await resolveInvoiceSender(supabase, companyId, company.company_name)
  // Claimed just before the provider, so sends at the same moment never pass
  // the month's limit together (lib/usage/free-email.ts).
  const claimed = await claimFreeEmails(companyId)
  if (!claimed.ok) return claimed
  const result = await emailService.sendEmail({
    to: recipients.to,
    cc: recipients.cc,
    bcc: recipients.bcc,
    subject: generateInvoiceEmailSubject(emailData),
    html: generateInvoiceEmailHtml(emailData),
    text: generateInvoiceEmailText(emailData),
    replyTo: emailData.replyTo ?? undefined,
    fromName: company.company_name ?? undefined,
    ...(brandSender.fromAddress ? { fromAddress: brandSender.fromAddress } : {}),
    from,
    attachments: [{ filename: pdf.filename, content: pdf.buffer, contentType: 'application/pdf' }],
  })
  if (!result.success) {
    log.error('email provider failed to send order confirmation', new Error(result.error || 'Unknown'))
    // Only a refusal says that nothing went out. Anything else may have
    // reached the customer, and the answer must not invite a second one.
    if (sendOutcome(result) === 'unknown') return fail('SALES_ORDER_CONFIRMATION_UNCONFIRMED')
    await releaseFreeEmails(claimed.claim)
    return fail('INVOICE_SEND_PROVIDER_FAILED', { retryable: true })
  }

  // The email has left: a failed write never turns that into a failed send,
  // which would invite a second one. The caller says what is missing. Only
  // while the order is still in the round it was confirmed in (confirmed_at),
  // not cancelled, for the customer it went to: an order that got another
  // customer, or was cancelled or reopened and confirmed again during the
  // send, was cleared (write.ts, transitions.ts), and this send was not its
  // confirmation. An order invoiced in full meanwhile (completed) still is.
  const sentAt = new Date().toISOString()
  const { confirmed_at: round } = confirmation.order
  const stamp = supabase
    .from('sales_orders')
    .update({ confirmation_sent_at: sentAt })
    .eq('id', orderId)
    .eq('company_id', companyId)
    .eq('customer_id', customer.id)
    .in('status', ['confirmed', 'completed'])
  const { data: stamped, error: stampError } = await (round
    ? stamp.eq('confirmed_at', round)
    : stamp.is('confirmed_at', null)
  ).select('id')
  const recorded = !stampError && (stamped?.length ?? 0) > 0
  if (!recorded) log.error('order confirmation sent but its time was not saved', stampError ?? new Error('no row updated'))
  log.info('order confirmation sent', {
    messageId: result.messageId,
    recipientCounts: { to: recipients.to.length, cc: recipients.cc.length },
  })
  return { ok: true, sent: { sent_to: address, sent_at: sentAt, recorded } }
}
