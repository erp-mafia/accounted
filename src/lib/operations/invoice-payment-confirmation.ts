/**
 * invoices.send-payment-confirmation: email a paid faktura to the customer
 * as its betalningsbekräftelse, from v1. Before this operation the step was
 * on the invoice page only (POST /api/invoices/[id]/send-payment-confirmation),
 * so an API customer could issue a kontantfaktura (mark-sent with
 * paid_at_issue) but never email it from Accounted.
 *
 * The rule lives in lib/invoices/payment-confirmation-send.ts, shared with
 * the page: only a fully paid faktura, the same recipients and branding as
 * the invoice send, nothing written to the invoice or the books.
 */
import { z } from 'zod'
import { sendInvoicePaymentConfirmation } from '@/lib/invoices/payment-confirmation-send'
import { FREE_EMAILS_PER_MONTH } from '@/lib/usage/kinds'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

export const invoicesSendPaymentConfirmation = defineOperation({
  id: 'invoices.send-payment-confirmation',
  kind: 'write',
  scope: 'invoices:write',
  // Nothing reaches the ledger or the invoice; an email to the customer
  // cannot be taken back.
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Email a paid invoice to the customer as a payment confirmation (betalningsbekräftelse).',
    description:
      'Emails the customer the paid copy of the invoice (stamped BETALD, nothing left to pay, no payment QR code) with a short confirmation text, to the same recipients and with the same sender and branding as POST /invoices/{id}/send. This is how a kontantfaktura reaches the customer by email: issue it already paid with POST /invoices/{id}/mark-sent and paid_at_issue, then call this. Nothing is written: the invoice status, its journal entries and its delivery history stay as they are, so it can be sent again. Dry-runnable: the dry run makes every check up to the send (the sandbox, the month\'s free emails, the invoice, the recipients and the payment account) and neither renders the PDF nor claims a free email, so the send itself can still fail on the PDF render or on the claim.',
    useWhen:
      'An invoice is fully paid (status paid) and the customer should get it as a receipt: a kontantfaktura issued with paid_at_issue, or an invoice paid after it was sent.',
    doNotUseFor:
      'Sending an unpaid invoice (POST /invoices/{id}/send) or a credit note. Partly paid invoices are refused: the customer still owes money.',
    pitfalls: [
      'Only a faktura with status paid: anything else is 409 INVOICE_PAYMENT_CONFIRMATION_NOT_PAID with details.currentStatus.',
      'Idempotency-Key is mandatory; each new key sends one more email.',
      'A failed send says whether the email may have gone out: 502 INVOICE_SEND_PROVIDER_FAILED is a refusal (nothing was sent, safe to retry); 502 INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED is a send with no clear answer from the provider, so the customer may already have it: check with them before sending again.',
      'The customer needs an email address (400 INVOICE_SEND_NO_CUSTOMER_EMAIL), and the email service must be configured (503 INVOICE_SEND_EMAIL_NOT_CONFIGURED).',
      'warnings holds RECIPIENT_DOMAIN_NO_MAIL when the domain of the customer or of a CC address receives no email by DNS, a mistyped one for example. The confirmation was sent anyway: check the address. A DNS lookup that is slow or fails adds nothing.',
      'There are no per-request recipients: the customer, plus the CC and BCC configured on the company and the customer card. Addresses an earlier send added with additional_cc or additional_bcc do not get the confirmation.',
      `Refused with 403 from the sandbox company (INVOICE_PAYMENT_CONFIRMATION_SANDBOX). Without a subscription a company sends ${FREE_EMAILS_PER_MONTH} emails a month, every kind together (invoices, credit notes, copies, reminders, payment confirmations, payslips): past that it is refused, dry run too (409 EMAIL_FREE_LIMIT_REACHED, details.left).`,
    ],
    example: {
      response: {
        data: {
          invoice_id: '0e9c…',
          invoice_number: '2026-0042',
          sent_to: 'finance@acme.test',
          message_id: 're_abc123',
          recipient_counts: { to: 1, cc: 0 },
        },
        meta: META,
      },
    },
  },
  input: z.object({ invoice_id: z.string().uuid().describe('The customer invoice id.') }),
  output: z.object({
    invoice_id: z.string().uuid(),
    invoice_number: z.string().nullable(),
    sent_to: z.string().describe('The customer email the confirmation went to.'),
    message_id: z.string().nullable().describe('The email provider\'s message id.'),
    recipient_counts: z.object({ to: z.number(), cc: z.number() }),
    warnings: z
      .array(z.object({ code: z.string(), message: z.string() }))
      .optional()
      .describe('Only when there is something to look at: RECIPIENT_DOMAIN_NO_MAIL.'),
  }),
  errorCodes: [
    'INVOICE_PAID_NOT_FOUND',
    'INVOICE_PAYMENT_CONFIRMATION_NOT_PAID',
    'INVOICE_PAYMENT_CONFIRMATION_SANDBOX',
    'EMAIL_FREE_LIMIT_REACHED',
    'EMAIL_FREE_CLAIM_FAILED',
    'INVOICE_SEND_EMAIL_NOT_CONFIGURED',
    'INVOICE_SEND_NO_CUSTOMER_EMAIL',
    'INVOICE_SEND_COMPANY_SETTINGS_MISSING',
    'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
    'INVOICE_SEND_TOO_MANY_RECIPIENTS',
    'INVOICE_PDF_RENDER_FAILED',
    'INVOICE_SEND_PROVIDER_FAILED',
    'INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/invoices/:id/send-payment-confirmation',
    pathParams: { id: 'invoice_id' },
  },
  run: (ctx, { invoice_id }, { dryRun }) => sendInvoicePaymentConfirmation(ctx, invoice_id, { dryRun }),
})
