/**
 * invoices.send-digital-mailbox: send a customer invoice to the customer's
 * Kivra or Billo mailbox over v1, the send the invoice page, the invoice
 * list, a recurring invoice and an agent's approved send already run
 * (lib/invoices/digital-mailbox-send.ts). Every check, the usage gate and the
 * dispatch log are that send's; this file only translates its outcome.
 *
 * No MCP binding: gnubok_send_invoice already takes channel kivra or billo
 * and stages the same send.
 */
import { z } from 'zod'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import { checkInvoiceMailboxSend, sendInvoiceToDigitalMailbox } from '@/lib/invoices/digital-mailbox-send'
import { createServiceClient } from '@/lib/supabase/server'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const Provider = z.enum(['kivra', 'billo']).describe('The digital mailbox to send to: kivra or billo.')
const RecipientKind = z
  .enum(['company', 'person'])
  .describe('company: addressed by the customer\'s organisationsnummer; person: by a personnummer (a private person, or a sole trader whose organisationsnummer is the owner\'s).')

export const invoicesSendDigitalMailbox = defineOperation({
  id: 'invoices.send-digital-mailbox',
  kind: 'write',
  scope: 'invoices:write',
  // Delivers a legal invoice outside Accounted (billed per send past what
  // the month includes) and, for a draft, numbers, issues and books it.
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Send a customer invoice to the customer\'s Kivra or Billo mailbox.',
    description:
      'The send the invoice page makes when Kivra or Billo is chosen. Every check runs first and changes nothing: the company\'s sending through the provider is active, the usage gate, the invoice can go to a mailbox, the customer is identified (organisationsnummer for a Swedish company, personnummer for a private person or a sole trader) and the provider finds the customer\'s mailbox. Then a draft is numbered, issued and booked (status sent, the verifikat under faktureringsmetoden, the PDF archived as underlag), and only then is the invoice PDF delivered, with the payment details (bankgiro or plusgiro and the OCR or invoice number) when the PDF prints them. An invoice already issued and unpaid is delivered as it is. The dry run runs the checks, the provider\'s mailbox match included, and issues and sends nothing.',
    useWhen:
      'The customer receives invoices in Kivra or Billo, typically a customer whose invoice_send_way is kivra or billo (GET /customers/{id}), and the company has switched sending on for that provider in the app.',
    doNotUseFor:
      'Emailing the invoice (POST /invoices/{id}/send), a Peppol e-invoice (POST /invoices/{id}/send-peppol), recording one delivered another way (:mark-sent), credit notes, quotes, proformas, självfakturor or invoices in a currency other than SEK.',
    pitfalls: [
      'A company admin switches sending on for the provider in the app (Inställningar › Källor); until it is active, or while the provider has not yet accepted the request, the send answers 409 DIGITAL_MAILBOX_SENDING_NOT_ACTIVE, with what to do in remediation.',
      'The customer must be identifiable at the provider: a swedish_business customer by org_number (a sole trader, whose org_number is the owner\'s personnummer, reaches the owner\'s own mailbox), an individual by personal_number. Without one: 422 DIGITAL_MAILBOX_RECIPIENT_UNIDENTIFIED. A customer the provider has no mailbox for: 422 DIGITAL_MAILBOX_RECIPIENT_NOT_REACHABLE, and nothing is issued, so email a draft instead (POST /invoices/{id}/send, which takes drafts only). A failed lookup at the provider answers 502 DIGITAL_MAILBOX_PROVIDER_FAILED and is safe to retry.',
      'Only an invoice (document_type invoice, not a credit note or självfaktura) that is a draft or issued and unpaid can go: otherwise 409 DIGITAL_MAILBOX_INVOICE_NOT_SENDABLE. Kivra and Billo take kronor only: 422 DIGITAL_MAILBOX_CURRENCY_UNSUPPORTED for any other currency.',
      'Each delivered send counts toward what the month includes (a refusal or a failed delivery does not); past it the send answers 409 USAGE_SUBSCRIPTION_REQUIRED or USAGE_SUBSCRIPTION_STARTING without a subscription, or USAGE_LIMIT_REACHED for a paying company until the charge for more is open, whose remediation says what a person does in the app; an API key cannot open more.',
      'A draft is issued before delivery, fail closed: a refused issue (a missing seller or buyer address, a payment account, a locked period, an invoice date no fiscal year covers) returns that error with the invoice still a draft and nothing sent. The dry run does not run the issue checks.',
      'A delivery that fails after the issue answers 502 DIGITAL_MAILBOX_SEND_FAILED (413 DIGITAL_MAILBOX_DOCUMENT_TOO_LARGE for a PDF the provider refuses as too large) with details.issued (true when this call issued the draft) and details.journal_entry_id. The invoice stays issued (a posted verifikat is never undone). After a 502, sending again, with the same Idempotency-Key or a new one (a 5xx is never cached), delivers the issued invoice and issues nothing twice; a 502 can also follow a provider that timed out after taking the document, so a second send can reach the customer twice and count twice. After a 413 the invoice is issued and not delivered: POST /invoices/{id}/send takes drafts only, so email it from the invoice page in the app (Skicka igen) or deliver the PDF from GET /invoices/{id}/pdf yourself.',
      'Two calls on the same draft at once: one issues and delivers, the other answers 409 INVOICE_MARK_SENT_RACE. Read the invoice (GET /invoices/{id}) before sending again: it is issued now, and a new send delivers it a second time.',
      'Files attached to the invoice travel by email only: Kivra and Billo get the invoice PDF alone.',
      'A new call (a new Idempotency-Key) on an invoice already delivered delivers it again, and counts as another send.',
    ],
    example: {
      request: { provider: 'kivra' },
      response: {
        data: {
          invoice_id: '7d1e…',
          invoice_number: 'F-1042',
          invoice_status: 'sent',
          provider: 'kivra',
          recipient_kind: 'person',
          issued: true,
          journal_entry_id: '9a0b…',
          dispatch_id: '3c4d…',
          provider_ref: 'kivra-content-1',
        },
        meta: META,
      },
    },
  },
  input: z.object({
    invoice_id: z.string().uuid().describe('The customer invoice id, from GET /invoices.'),
    provider: Provider,
  }),
  output: z.object({
    invoice_id: z.string().uuid(),
    invoice_number: z.string().nullable().describe('The invoice number; null only when the invoice could not be read back after the delivery (GET /invoices/{id} has it).'),
    invoice_status: z.string().nullable().describe('The status the send left; null only when an invoice issued before this call could not be read back after the delivery.'),
    provider: Provider,
    recipient_kind: RecipientKind,
    issued: z.boolean().describe('True when this call numbered, issued and booked a draft before delivering it.'),
    journal_entry_id: z.string().uuid().nullable().describe('The verifikat this call posted when it issued the draft; null otherwise.'),
    dispatch_id: z.string().uuid().nullable().describe('The record of this delivery; null only if it could not be saved.'),
    provider_ref: z.string().nullable().describe('The provider\'s own reference for the delivered document.'),
  }),
  errorCodes: [
    'INVOICE_NOT_FOUND',
    'DIGITAL_MAILBOX_NOT_CONFIGURED',
    'DIGITAL_MAILBOX_SANDBOX',
    'DIGITAL_MAILBOX_SENDING_NOT_ACTIVE',
    'USAGE_SUBSCRIPTION_REQUIRED',
    'USAGE_SUBSCRIPTION_STARTING',
    'USAGE_LIMIT_REACHED',
    'DIGITAL_MAILBOX_INVOICE_NOT_SENDABLE',
    'DIGITAL_MAILBOX_CURRENCY_UNSUPPORTED',
    'DIGITAL_MAILBOX_RECIPIENT_UNIDENTIFIED',
    'DIGITAL_MAILBOX_RECIPIENT_NOT_REACHABLE',
    'DIGITAL_MAILBOX_PROVIDER_FAILED',
    'INVOICE_SEND_COMPANY_SETTINGS_MISSING',
    'INVOICE_SEND_SELLER_ADDRESS_MISSING',
    'INVOICE_SEND_BUYER_ADDRESS_MISSING',
    'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
    'INVOICE_SEND_PAYMENT_ACCOUNT_INVALID',
    'INVOICE_CREATE_NUMBER_ASSIGN_FAILED',
    'INVOICE_NUMBER_SERIES_BEHIND',
    'INVOICE_MARK_SENT_RACE',
    'INVOICE_CHANGED_DURING_ISSUE',
    'INVOICE_MARK_SENT_BOOK_FAILED',
    'INVOICE_MARK_SENT_BOOKING_UNREAD',
    'VOUCHER_POSTED_NOT_LINKED',
    'DIGITAL_MAILBOX_DOCUMENT_TOO_LARGE',
    'DIGITAL_MAILBOX_SEND_FAILED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/invoices/:id/send-digital-mailbox',
    pathParams: { id: 'invoice_id' },
  },
  run: async (ctx, { invoice_id, provider }, { dryRun }) => {
    const sendCtx = { supabase: ctx.supabase, service: createServiceClient(), companyId: ctx.companyId, log: ctx.log }
    if (dryRun) {
      const check = await checkInvoiceMailboxSend(sendCtx, invoice_id, provider)
      if (!check.ok) return check
      return {
        ok: true,
        dryRun: true,
        preview: {
          invoice_id,
          provider: check.data.provider,
          recipient_kind: check.data.recipient_kind,
          will_issue_invoice: check.data.will_issue,
        },
      }
    }

    const outcome = await sendInvoiceToDigitalMailbox({ ...sendCtx, userId: ctx.userId }, invoice_id, provider)
    if (!outcome.ok) {
      const { bookingError, ...refusal } = outcome
      // The engine's own refusal (a locked period, a required dimension)
      // reaches the caller as the engine said it, as on :send.
      return isBookkeepingError(bookingError) ? { ...refusal, error: bookingError } : refusal
    }

    // The number and status the send left on the invoice: a draft has both only now.
    // The delivery has happened, so a failed read is not an error: the answer
    // says only what is known (an issue always leaves status sent).
    const { data: invoice, error: readError } = await ctx.supabase
      .from('invoices')
      .select('invoice_number, status')
      .eq('id', invoice_id)
      .eq('company_id', ctx.companyId)
      .maybeSingle()
    if (readError) ctx.log.warn('invoice read-back after digital mailbox send failed', { invoiceId: invoice_id, reason: readError.message })
    const row = invoice as { invoice_number: string | null; status: string } | null
    return {
      ok: true,
      data: {
        invoice_id,
        invoice_number: row?.invoice_number ?? null,
        invoice_status: row?.status ?? (outcome.data.issued ? 'sent' : null),
        provider: outcome.data.provider,
        recipient_kind: outcome.data.recipient_kind,
        issued: outcome.data.issued,
        journal_entry_id: outcome.data.journal_entry_id,
        dispatch_id: outcome.data.dispatch_id,
        provider_ref: outcome.data.provider_ref,
      },
    }
  },
})
