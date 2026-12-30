import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import {
  resolveEffectiveChannel,
  resolveMailboxReady,
  resolvePeppolChannel,
  type ChannelContext,
  type MailboxChannel,
  type MailboxCustomerFacts,
  type PeppolSending,
} from '@/lib/invoices/editor/channel'
import type { InvoicePdfDelivery } from '@/lib/invoices/invoice-pdf-source'
import { priorEmailSends, type PriorEmailSendRow } from '@/lib/invoices/prior-email-sends'
import type { InvoiceEmailCopies } from '@/lib/invoices/email-recipients'
import { invoiceCopyEmail, isInvoiceResendEligible } from '@/lib/invoices/resend-eligibility'
import { sendOrderForCustomer } from '@/lib/invoices/send-order'
import type { BulkSendStep } from '@/lib/invoices/bulk-send-steps'
import type { Invoice, InvoiceDocumentType } from '@/types'

/**
 * What the invoice list's send needs to know about the company, read once:
 * the same facts the invoice editor picks its channel from.
 */
export interface BulkSendCompanyFacts {
  /** Email sending: on every plan, without email_send while the month's free emails last; outside the sandbox, with an email service configured. */
  canEmail: boolean
  isSandbox: boolean
  /** The company's e-faktura sending; null when it cannot send (no transport, no access). */
  peppol: PeppolSending | null
  /** The mailbox providers the company sends through. */
  mailboxProviders: readonly MailboxChannel[]
  /** company_settings.invoice_send_order as stored. */
  sendOrder: unknown
  /**
   * The person may send an invoice that is already issued: their role reaches
   * the routes that do. False plans drafts only (the invoicing role).
   */
  sendsIssued: boolean
  /** The company's fixed copies of invoice email; null when they could not be read. */
  emailCopies?: InvoiceEmailCopies | null
}

export interface BulkSendPlanOptions {
  /**
   * E-fakturor an earlier part of the same batch already planned: a batch is
   * planned a slice of ids at a time, and the month's sends left are counted
   * down across all of it.
   */
  peppolPlanned?: number
}

/** A row of an issued invoice's delivery history, as list_invoice_delivery_summaries lists it. */
export type BulkSendDeliveryRow = PriorEmailSendRow & InvoicePdfDelivery

/** One ticked invoice, as the plan reads it. */
export interface BulkSendInvoiceFacts {
  id: string
  status: Invoice['status']
  document_type?: InvoiceDocumentType | null
  credited_invoice_id?: string | null
  /** A självfaktura: the customer issued it on the company's behalf, so Accounted never sends it. */
  is_self_billed?: boolean | null
  total?: number | null
  currency?: string | null
  /** Set when the invoice is made under a VAT registration in another country. */
  vat_registration_id?: string | null
  /** What the copy send reads of an issued invoice (invoiceCopyEmail): its number, its link, its age and its rows. */
  invoice_number?: string | null
  journal_entry_id?: string | null
  created_at?: string | null
  items?: readonly unknown[] | null
  customer:
    | (MailboxCustomerFacts & InvoiceEmailCopies & {
        email?: string | null
        /** Skickas som (customers.invoice_send_way). */
        invoice_send_way?: string | null
      })
    | null
  /** An issued invoice: its delivery history, newest first, as the copy send reads it. Empty for a draft. */
  emailDeliveries?: readonly BulkSendDeliveryRow[]
  /** An issued invoice: the e-faktura network has a submission of it that did not fail. */
  peppolDelivered?: boolean
  /** An issued invoice: the mailboxes it went to. */
  mailboxSent?: readonly MailboxChannel[]
}

/**
 * The way an issued invoice already went, if Accounted delivered it: an email
 * that went out, an e-faktura the network took, a mailbox send. Null when it
 * was only marked sent (or every try failed).
 */
function deliveredWay(invoice: BulkSendInvoiceFacts): { way: 'email' | 'peppol' | MailboxChannel; lastSentOn: string | null } | null {
  const emailed = priorEmailSends(invoice.emailDeliveries ?? [])
  if (emailed.count > 0) return { way: 'email', lastSentOn: emailed.lastSentOn }
  if (invoice.peppolDelivered) return { way: 'peppol', lastSentOn: null }
  const mailbox = invoice.mailboxSent?.[0]
  return mailbox ? { way: mailbox, lastSentOn: null } : null
}

/**
 * One step per id, in the order given: how the list's send handles each
 * ticked invoice.
 *
 * A draft of a faktura goes the way the invoice editor would send it without
 * a pick by hand: the customer's own way (Skickas som) when the invoice can
 * use it, then the company's saved send order, then e-post
 * (sendOrderForCustomer and resolveEffectiveChannel, the editor's own rules).
 *
 * An unpaid faktura that was only marked sent (isInvoiceResendEligible: sent
 * or overdue) goes the same way as it stands: by email as a copy, as the
 * invoice page's "Mejla fakturan". It is never sent twice unasked: one
 * Accounted already delivered, by any way, is left out as already sent; when
 * that was an email and its way is still e-post the person may choose to
 * send a copy again (resendable, the invoice page's "Skicka igen"). An email
 * copy is planned or offered only where the copy send takes it
 * (invoiceCopyEmail, the send's own rule); one it would refuse is left out
 * as no_copy.
 *
 * One whose email got no clear answer from the mail provider may have
 * arrived: it is left out as maybe_sent, whatever its way is now.
 *
 * An invoice no way is open for (no email address, and the card's way cannot
 * be used) is left out with that reason, as is anything else. The routes
 * check every rule again at send.
 *
 * E-fakturor left this month are counted down as invoices take them, so a
 * batch larger than what is left sends the rest the next way in the order,
 * as the editor would once the sends are used up.
 */
export function planBulkSend(
  ids: readonly string[],
  invoices: readonly BulkSendInvoiceFacts[],
  company: BulkSendCompanyFacts,
  options: BulkSendPlanOptions = {},
): BulkSendStep[] {
  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]))
  const planned = Math.max(0, options.peppolPlanned ?? 0)
  let peppol: PeppolSending | null = company.peppol
    ? { remainingSends: company.peppol.remainingSends === null ? null : Math.max(0, company.peppol.remainingSends - planned) }
    : null

  return ids.map((id): BulkSendStep => {
    const invoice = byId.get(id)
    if (!invoice) return { id, action: 'skip', reason: 'not_found', way: null }
    const documentType = invoice.document_type || 'invoice'
    const isDraft = invoice.status === 'draft'
    if (
      documentType !== 'invoice' ||
      isCreditNoteDocument(invoice) ||
      invoice.is_self_billed === true ||
      (!isDraft && (!company.sendsIssued || !isInvoiceResendEligible(invoice)))
    ) {
      return { id, action: 'skip', reason: 'not_sendable', way: null }
    }
    const customer = invoice.customer
    if (!customer) return { id, action: 'skip', reason: 'no_way', way: null }

    const context: ChannelContext = {
      documentType,
      canEmail: company.canEmail,
      isSandbox: company.isSandbox,
      customerSelected: true,
      customerEmail: customer.email ?? null,
      peppol: resolvePeppolChannel({
        sending: peppol,
        documentType,
        isCreditNote: false,
        currency: invoice.currency,
        customer,
        registeredAbroad: Boolean(invoice.vat_registration_id),
      }),
      mailboxReady: resolveMailboxReady({
        activeProviders: company.mailboxProviders,
        documentType,
        isCreditNote: false,
        currency: invoice.currency,
        customer,
      }),
    }
    const channel = resolveEffectiveChannel(
      null,
      context,
      sendOrderForCustomer(customer.invoice_send_way, company.sendOrder),
    )
    if (channel === 'manual') return { id, action: 'skip', reason: 'no_way', way: null }
    if (!isDraft) {
      const copy = invoiceCopyEmail(invoice, invoice.items, invoice.emailDeliveries ?? [])
      const copyTaken = copy !== null
      const delivered = deliveredWay(invoice)
      if (delivered) {
        return {
          id,
          action: 'skip',
          reason: 'already_sent',
          way: delivered.way,
          lastSentOn: delivered.lastSentOn,
          resendable: delivered.way === 'email' && channel === 'email' && copyTaken,
        }
      }
      // No clear answer from the mail provider: the customer may have it, so
      // no way sends it again from the list.
      if (priorEmailSends(invoice.emailDeliveries ?? []).unconfirmed > 0) {
        return { id, action: 'skip', reason: 'maybe_sent', way: 'email' }
      }
      if (channel === 'email' && !copyTaken) return { id, action: 'skip', reason: 'no_copy', way: null }
      if (channel === 'email' && copy?.source === 'rendered' && copy.firstEmail) {
        return { id, action: 'deliver', way: 'email', firstEmail: true }
      }
    }
    if (channel === 'peppol' && peppol && peppol.remainingSends !== null) {
      peppol = { remainingSends: peppol.remainingSends - 1 }
    }
    return { id, action: isDraft ? 'issue' : 'deliver', way: channel }
  })
}
