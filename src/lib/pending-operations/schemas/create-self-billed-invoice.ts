import { z } from 'zod'
import { CreateSelfBillingInvoiceSchema, SelfBillingInvoiceItemSchema } from '@/lib/api/schemas'
import type { SelfBilledSaleFailure } from '@/lib/invoices/self-billed-sale'

export const CreateSelfBilledInvoiceParamsSchema = CreateSelfBillingInvoiceSchema.strict().extend({
  invoice_date: z.iso.date(),
  received_date: z.iso.date().describe('Date the company received the document, YYYY-MM-DD.'),
  due_date: z.iso.date(),
  items: SelfBillingInvoiceItemSchema.strict().array().min(1, 'At least one item is required'),
  // Resolved to the document's own id at staging (an inbox item id is taken
  // too), so an id that is none is answered with where to find one.
  document_id: z.string().trim().min(1).optional()
    .describe('The received invoice as stored in Accounted: document id or inbox item id. Approval puts it on the voucher it posts, or links it to the invoice under the cash method.'),
})

export function selfBilledInvoiceFailure(failure: SelfBilledSaleFailure) {
  switch (failure.code) {
    case 'duplicate':
      return { code: 'SELF_BILLED_INVOICE_DUPLICATE', message: 'This customer invoice number is already registered.' }
    case 'review_changed':
      return { code: 'SELF_BILLED_INVOICE_REVIEW_CHANGED', message: 'Stage the self-billed invoice again for review.' }
    case 'vat_breakdown_mismatch':
      return { code: 'VAT_BREAKDOWN_MISMATCH', message: 'VAT by rate does not match the invoice lines.' }
    case 'customer_not_found':
      return { code: 'INVOICE_CUSTOMER_NOT_FOUND', message: 'Customer not found. Use gnubok_list_customers to find valid IDs.' }
    case 'vat_rule_violation':
      return {
        code: 'INVOICE_CREATE_VAT_RULE_VIOLATION',
        message: `VAT rate ${failure.attemptedRate}% is not allowed for ${failure.customerType}. Allowed rates: ${failure.allowedRates.join(', ')}.`,
      }
    case 'fx_rate_unavailable':
      return {
        code: 'SELF_BILLED_INVOICE_FX_RATE_UNAVAILABLE',
        message: `No exchange rate for ${failure.currency} on the invoice date (${failure.invoiceDate}).`,
      }
    case 'no_fiscal_period':
      return { code: 'INVOICE_BOOK_NO_FISCAL_PERIOD', message: 'No open fiscal period covers the invoice date.' }
    case 'kept_unread':
      return { code: 'SELF_BILLED_INVOICE_KEPT_UNREAD', message: 'The invoice was saved, but whether its voucher was posted could not be read. Do not register it again.' }
    case 'insert_failed':
      return { code: 'INVOICE_CREATE_INSERT_FAILED', message: 'Could not register the self-billed invoice.' }
    case 'items_failed':
      return { code: 'INVOICE_CREATE_ITEMS_FAILED', message: 'Could not register the self-billed invoice items.' }
  }
}
