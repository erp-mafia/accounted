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
import { sendOrderForCustomer } from '@/lib/invoices/send-order'
import type { BulkSendStep } from '@/lib/invoices/bulk-send-steps'
import type { InvoiceDocumentType } from '@/types'

/**
 * What the invoice list's send needs to know about the company, read once:
 * the same facts the invoice editor picks its channel from.
 */
export interface BulkSendCompanyFacts {
  /** The plan's email sending (email_send), outside the sandbox, with an email service configured. */
  canEmail: boolean
  isSandbox: boolean
  /** The company's e-faktura sending; null when it cannot send (no transport, no access). */
  peppol: PeppolSending | null
  /** The mailbox providers the company sends through. */
  mailboxProviders: readonly MailboxChannel[]
  /** company_settings.invoice_send_order as stored. */
  sendOrder: unknown
}

/** One ticked invoice, as the plan reads it. */
export interface BulkSendInvoiceFacts {
  id: string
  status: string
  document_type?: InvoiceDocumentType | null
  credited_invoice_id?: string | null
  total?: number | null
  currency?: string | null
  customer:
    | (MailboxCustomerFacts & {
        email?: string | null
        /** Skickas som (customers.invoice_send_way). */
        invoice_send_way?: string | null
      })
    | null
}

/**
 * One step per id, in the order given: how the list's send handles each
 * ticked invoice.
 *
 * A draft of a faktura goes the way the invoice editor would send it without
 * a pick by hand: the customer's own way (Skickas som) when the invoice can
 * use it, then the company's saved send order, then e-post
 * (sendOrderForCustomer and resolveEffectiveChannel, the editor's own rules).
 * A draft no way is open for (no email address, and the card's way cannot be
 * used) is left out with that reason, as is anything that is not a draft of a
 * faktura. The routes check every rule again at send.
 *
 * E-fakturor left this month are counted down as drafts take them, so a
 * batch larger than what is left sends the rest the next way in the order,
 * as the editor would once the sends are used up.
 */
export function planBulkSend(
  ids: readonly string[],
  invoices: readonly BulkSendInvoiceFacts[],
  company: BulkSendCompanyFacts,
): BulkSendStep[] {
  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]))
  let peppol: PeppolSending | null = company.peppol ? { ...company.peppol } : null

  return ids.map((id): BulkSendStep => {
    const invoice = byId.get(id)
    if (!invoice) return { id, action: 'skip', reason: 'not_found', way: null }
    const documentType = invoice.document_type || 'invoice'
    if (documentType !== 'invoice' || isCreditNoteDocument(invoice) || invoice.status !== 'draft') {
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
    if (channel === 'peppol' && peppol && peppol.remainingSends !== null) {
      peppol = { remainingSends: peppol.remainingSends - 1 }
    }
    return { id, action: 'issue', way: channel }
  })
}
